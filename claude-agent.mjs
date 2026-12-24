/**
 * Claude Code CLI 适配器
 *
 * 把本机安装的 `claude` 命令（Claude Code）当作一个 agent 后端：
 *  - 通过 `claude -p --output-format stream-json --include-partial-messages` 非交互调用
 *  - 把 NDJSON 事件翻译成与 pi SDK 相同的前端事件（text_delta / thinking_delta / tool_start / tool_end ...）
 *  - 用 `--resume <sessionId>` 续接同一会话，会话 id 与展示用历史持久化到 ~/.pi/agent/pi-webui-claude.json
 */

import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { findExecutable, buildSpawnSpec, loadAgentState, saveAgentState } from "./agent-common.mjs";

export { findExecutable };

const STATE_FILE = join(homedir(), ".pi", "agent", "pi-webui-claude.json");
const MAX_KEEP_MESSAGES = 200;
const MAX_TOOL_RESULT_CHARS = 8000;

/** 读取 Claude Code 已配置的模型（settings.json 的 env.ANTHROPIC_MODEL / model，其次 ~/.claude.json） */
export function detectClaudeModel() {
  try {
    const settings = JSON.parse(readFileSync(join(homedir(), ".claude", "settings.json"), "utf8")) || {};
    const env = settings.env || {};
    const m = env.ANTHROPIC_MODEL || settings.model;
    if (m && typeof m === "string") return m;
  } catch (_) {
    /* ignore */
  }
  try {
    const cfg = JSON.parse(readFileSync(join(homedir(), ".claude.json"), "utf8")) || {};
    if (cfg.model && typeof cfg.model === "string") return cfg.model;
  } catch (_) {
    /* ignore */
  }
  return "";
}

/** 检测本机 claude 命令是否可用，并读取版本号 */
export function detectClaude() {
  const binary = findExecutable("claude");
  if (!binary) return { available: false, binary: null, version: "" };
  let version = "";
  try {
    const spec = buildSpawnSpec(binary, ["--version"]);
    const res = spawnSync(spec.cmd, spec.args, {
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim,
      timeout: 8000,
      encoding: "utf8",
    });
    const out = String((res.stdout || "") + (res.stderr || "")).trim();
    const m = out.match(/\d+\.\d+\.\d+[\w.-]*/);
    if (m) version = m[0];
  } catch (_) {
    /* 版本拿不到不影响使用 */
  }
  return { available: true, binary, version };
}

export class ClaudeAgent {
  /**
   * @param {object} opts
   * @param {string} opts.cwd        工作目录（claude 子进程的 cwd）
   * @param {string} opts.binary     claude 可执行文件路径
   * @param {boolean} opts.readonly  只读模式（禁用写入类工具）
   * @param {(payload:object)=>void} opts.broadcast  SSE 广播函数
   */
  constructor({ cwd, binary, readonly = false, broadcast }) {
    this.cwd = cwd;
    this.binary = binary;
    this.readonly = readonly;
    this.broadcast = broadcast;

    this.sessionId = null;
    this.messages = []; // 展示用历史（{ id, role, timestamp, text, toolCalls?, attachments?, folders? }）
    this.model = detectClaudeModel();
    this.streaming = false;
    this.proc = null;
    this.abortRequested = false;
    this.turn = null; // 当前流式 assistant 消息
    this.lastPromptText = "";
    this.retryWithoutResume = false;

    this.load();
  }

  /* ---------------- 持久化 ---------------- */
  load() {
    const st = loadAgentState(STATE_FILE, this.cwd);
    if (st) {
      this.sessionId = st.sessionId || null;
      this.messages = Array.isArray(st.messages) ? st.messages : [];
      if (st.model) this.model = st.model;
    }
  }

  save() {
    saveAgentState(STATE_FILE, this.cwd, {
      sessionId: this.sessionId,
      model: this.model || "",
      messages: this.messages.slice(-MAX_KEEP_MESSAGES),
      updatedAt: Date.now(),
    });
  }

  /* ---------------- 对外接口 ---------------- */
  buildState() {
    const messages = this.messages.map((m) => {
      const out = { id: m.id, role: m.role, timestamp: m.timestamp, text: m.text || "" };
      if (m.attachments && m.attachments.length) out.attachments = m.attachments;
      if (m.folders && m.folders.length) out.folders = m.folders;
      if (m.toolCalls && m.toolCalls.length) {
        out.toolCalls = m.toolCalls.map((t) => ({ id: t.id, name: t.name, input: t.input }));
      }
      return out;
    });
    return {
      messages,
      streaming: this.streaming,
      sessionId: this.sessionId,
      model: this.model || "",
      sessionPath: STATE_FILE,
    };
  }

  async prompt({ text, displayText, attachments, folders }) {
    if (this.streaming) throw new Error("Claude 正在处理上一条消息，请稍候或先点击停止");
    if (!text || !String(text).trim()) throw new Error("prompt 不能为空");

    const userMsg = {
      id: randomUUID(),
      role: "user",
      timestamp: Date.now(),
      text: displayText || text,
    };
    if (attachments && attachments.length) userMsg.attachments = attachments;
    if (folders && folders.length) userMsg.folders = folders;

    this.messages.push(userMsg);
    this.streaming = true;
    this.save();

    this.broadcast({ type: "agent_start" });
    this.broadcast({ type: "message_start", message: userMsg });
    this.startProcess(String(text));
  }

  abort() {
    if (!this.proc) return;
    this.abortRequested = true;
    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/PID", String(this.proc.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      } else {
        this.proc.kill("SIGTERM");
      }
    } catch (_) {
      try {
        this.proc.kill();
      } catch (_) {
        /* ignore */
      }
    }
  }

  newSession() {
    if (this.proc) {
      this.abort();
    }
    this.sessionId = null;
    this.messages = [];
    this.turn = null;
    this.save();
  }

  dispose() {
    if (this.proc) {
      try {
        this.abort();
      } catch (_) {
        /* ignore */
      }
    }
  }

  /* ---------------- 子进程 ---------------- */
  startProcess(promptText) {
    this.lastPromptText = promptText;

    const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
    if (this.readonly) {
      args.push("--permission-mode", "dontAsk", "--allowedTools", "Read,Glob,Grep,ListAgents");
    } else {
      args.push("--permission-mode", "bypassPermissions");
    }
    if (this.sessionId) args.push("--resume", this.sessionId);

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE; // 避免影响 claude 内部启动的 node

    // 构造子进程：Windows 下 claude 是 .cmd 批处理，用 cmd.exe /d /s /c 启动
    const spec = buildSpawnSpec(this.binary, args);

    let proc;
    try {
      proc = spawn(spec.cmd, spec.args, {
        cwd: this.cwd,
        env,
        windowsHide: true,
        windowsVerbatimArguments: spec.verbatim,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      this.finishRun({ error: "启动 claude 失败：" + (e && e.message) });
      return;
    }

    this.proc = proc;
    this.abortRequested = false;
    const ctx = { sawResult: false, errored: null };
    let stderr = "";
    let buffer = "";

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        this.handleLine(line, ctx);
      }
    });

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (d) => {
      stderr = (stderr + d).slice(-4000);
    });

    proc.on("error", (err) => {
      ctx.errored = "启动 claude 失败：" + err.message;
    });

    proc.on("close", (code) => {
      if (buffer.trim()) {
        try {
          this.handleLine(buffer, ctx);
        } catch (_) {
          /* ignore */
        }
        buffer = "";
      }
      this.proc = null;
      const aborted = this.abortRequested;
      this.abortRequested = false;

      // 会话 id 失效时自动用新会话重试一次
      if (this.retryWithoutResume && !aborted) {
        this.retryWithoutResume = false;
        this.sessionId = null;
        this.closeTurn();
        this.broadcast({ type: "notice", message: "Claude 会话已失效，改为新会话重试…" });
        this.save();
        this.startProcess(this.lastPromptText);
        return;
      }
      this.retryWithoutResume = false;

      this.closeTurn();
      this.streaming = false;

      if (aborted) {
        this.broadcast({ type: "notice", message: "已中断当前操作" });
      } else if (ctx.errored) {
        this.broadcast({ type: "error", message: ctx.errored });
      } else if (!ctx.sawResult && code !== 0) {
        const tail = stderr.trim().split("\n").slice(-6).join("\n");
        this.broadcast({ type: "error", message: `claude 退出（code=${code}）${tail ? "：" + tail : ""}` });
      }

      this.save();
      this.broadcast({ type: "agent_end" });
    });

    try {
      proc.stdin.write(promptText);
      proc.stdin.end();
    } catch (e) {
      ctx.errored = "向 claude 写入 prompt 失败：" + (e && e.message);
    }
  }

  finishRun({ error }) {
    this.streaming = false;
    this.closeTurn();
    if (error) this.broadcast({ type: "error", message: error });
    this.broadcast({ type: "agent_end" });
  }

  /* ---------------- NDJSON 事件翻译 ---------------- */
  handleLine(line, ctx) {
    if (!line || !line.trim()) return;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch (_) {
      return; // 非 JSON 行（告警等）直接忽略
    }
    if (!ev || typeof ev !== "object") return;

    if (typeof ev.session_id === "string" && ev.session_id) this.sessionId = ev.session_id;

    switch (ev.type) {
      case "system": {
        if (ev.subtype === "init") {
          // init 事件里的 model 是实际生效的模型（优先于本地配置推断）
          if (ev.model && typeof ev.model === "string" && ev.model !== this.model) {
            this.model = ev.model;
          }
          this.save();
        }
        return;
      }
      case "stream_event": {
        const se = ev.event || {};
        if (se.type === "message_start") {
          const id = (se.message && se.message.id) || randomUUID();
          this.beginTurn(id);
        } else if (se.type === "content_block_delta") {
          const d = se.delta || {};
          if (d.type === "text_delta") {
            if (this.turn) this.turn.sawTextDelta = true;
            this.appendDelta("text", d.text || "");
          } else if (d.type === "thinking_delta") {
            if (this.turn) this.turn.sawThinkingDelta = true;
            this.appendDelta("thinking", d.thinking || "");
          }
        } else if (se.type === "message_stop") {
          this.closeTurn();
        }
        return;
      }
      case "assistant": {
        const msg = ev.message || {};
        const id = msg.id || (this.turn && this.turn.id) || randomUUID();
        if (!this.turn || this.turn.id !== id) this.beginTurn(id);
        for (const block of msg.content || []) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "text") {
            if (!this.turn.sawTextDelta && block.text) this.appendDelta("text", block.text);
          } else if (block.type === "thinking") {
            if (!this.turn.sawThinkingDelta && block.thinking) this.appendDelta("thinking", block.thinking);
          } else if (block.type === "tool_use") {
            this.addToolUse(block);
          }
        }
        return;
      }
      case "user": {
        const content = (ev.message && ev.message.content) || [];
        for (const block of content) {
          if (block && block.type === "tool_result") this.finishToolResult(block);
        }
        return;
      }
      case "result": {
        ctx.sawResult = true;
        if (ev.session_id) this.sessionId = ev.session_id;
        if (ev.is_error) {
          const text = String(ev.result || ev.subtype || "claude 返回错误");
          if (this.sessionId && /No conversation found|session/i.test(text) && !this.retryWithoutResume) {
            this.retryWithoutResume = true;
          } else {
            this.broadcast({ type: "error", message: text.slice(0, 4000) });
          }
        }
        this.closeTurn();
        this.save();
        return;
      }
      default:
        return;
    }
  }

  beginTurn(id) {
    if (this.turn && this.turn.id === id) return;
    this.closeTurn();
    const msg = {
      id,
      role: "assistant",
      timestamp: Date.now(),
      text: "",
      thinking: "",
      toolCalls: [],
    };
    this.messages.push(msg);
    this.turn = { id, msg, sawTextDelta: false, sawThinkingDelta: false };
    this.broadcast({ type: "message_start", message: { id, role: "assistant", text: "" } });
  }

  closeTurn() {
    if (!this.turn) return;
    const { msg } = this.turn;
    this.turn = null;
    this.broadcast({
      type: "message_end",
      message: { id: msg.id, role: "assistant", text: msg.text, thinking: msg.thinking },
    });
  }

  appendDelta(kind, delta) {
    if (!delta) return;
    if (!this.turn) this.beginTurn(randomUUID());
    this.turn.msg[kind] += delta;
    this.broadcast({ type: kind === "text" ? "text_delta" : "thinking_delta", delta });
  }

  addToolUse(block) {
    if (!this.turn) this.beginTurn(randomUUID());
    const msg = this.turn.msg;
    const id = block.id || randomUUID();
    if (msg.toolCalls.some((t) => t.id === id)) return;
    const tc = {
      id,
      name: block.name || "tool",
      input: block.input ?? {},
      result: "",
      isError: false,
      status: "running",
    };
    msg.toolCalls.push(tc);
    this.broadcast({ type: "tool_start", toolCallId: id, toolName: tc.name, args: tc.input });
  }

  finishToolResult(block) {
    const toolId = block.tool_use_id;
    const raw = block.content;
    let text = "";
    if (typeof raw === "string") text = raw;
    else if (Array.isArray(raw)) {
      text = raw
        .map((c) => {
          if (!c) return "";
          if (typeof c === "string") return c;
          if (c.type === "image") return "[图片]";
          return c.text || "";
        })
        .join("");
    } else if (raw != null) {
      try {
        text = JSON.stringify(raw);
      } catch (_) {
        text = String(raw);
      }
    }
    const result = text.slice(0, MAX_TOOL_RESULT_CHARS);

    let found = null;
    for (const m of this.messages) {
      if (m.role !== "assistant" || !Array.isArray(m.toolCalls)) continue;
      const t = m.toolCalls.find((x) => x.id === toolId);
      if (t) {
        found = t;
        break;
      }
    }
    if (found) {
      found.result = result;
      found.isError = !!block.is_error;
      found.status = "done";
    }
    this.broadcast({
      type: "tool_end",
      toolCallId: toolId,
      toolName: found ? found.name : "tool",
      isError: !!block.is_error,
      result,
    });
  }
}
