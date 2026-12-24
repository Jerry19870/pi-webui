/**
 * DeepSeek Harness（dsh）CLI 适配器
 *
 * 把本机安装的 DeepSeek Harness 自带的 headless CLI 当作 agent 后端：
 *  - 通过 `dsh headless --json -` 非交互调用（prompt 走 stdin）
 *  - 把 NDJSON 事件翻译成与 pi SDK 相同的前端事件（text_delta / thinking_delta / tool_start / tool_end ...）
 *  - 用 `--session-id <id>` 续接同一会话，会话 id 与展示用历史持久化到 ~/.pi/agent/pi-webui-dsh.json
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { findExecutable, buildSpawnSpec, loadAgentState, saveAgentState } from "./agent-common.mjs";

const STATE_FILE = join(homedir(), ".pi", "agent", "pi-webui-dsh.json");
const MAX_KEEP_MESSAGES = 200;
const MAX_TOOL_RESULT_CHARS = 8000;

/** 找到 DeepSeek Harness 自带的 dsh 命令 */
export function findDshBinary() {
  const exe = findExecutable("dsh");
  if (exe) return exe;
  const candidates = [];
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    candidates.push(
      join(local, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd"),
      join(local, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh"),
    );
  } else {
    candidates.push(
      "/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh",
      join(homedir(), ".local", "bin", "dsh"),
    );
  }
  for (const p of candidates) {
    try {
      if (existsSync(p)) return p;
    } catch (_) {
      /* ignore */
    }
  }
  return null;
}

/** 检测本机 DeepSeek Harness 是否可用，并读取版本号 */
export function detectDsh() {
  const binary = findDshBinary();
  if (!binary) return { available: false, binary: null, version: "" };
  let version = "";
  try {
    const spec = buildSpawnSpec(binary, ["--version"]);
    const res = spawnSync(spec.cmd, spec.args, {
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim,
      timeout: 15000,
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

/** 读取 DeepSeek API key：优先环境变量，其次 pi 的 auth.json 中 deepseek 配置 */
export function resolveDeepSeekKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  try {
    const auth = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "auth.json"), "utf8")) || {};
    const deepseek = auth.deepseek || auth["deepseek-official"];
    if (deepseek && (deepseek.key || deepseek.apiKey)) return deepseek.key || deepseek.apiKey;
    for (const v of Object.values(auth)) {
      if (v && typeof v.key === "string" && v.key.startsWith("sk-")) return v.key;
    }
  } catch (_) {
    /* 忽略 */
  }
  return "";
}

/** 解析 dsh 当前 profile 配置的模型（provider/model），来自 `dsh --profile headless --dump-config` */
let cachedDshModel;
export function detectDshModel(binary) {
  if (cachedDshModel !== undefined) return cachedDshModel;
  cachedDshModel = "";
  try {
    const spec = buildSpawnSpec(binary, ["--profile", "headless", "--dump-config"]);
    const res = spawnSync(spec.cmd, spec.args, {
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim,
      timeout: 20000,
      encoding: "utf8",
    });
    const out = String(res.stdout || "");
    const lines = out.split("\n");
    const idx = lines.findIndex((l) => /id:\s*agent-default-model/.test(l));
    let provider = "";
    let model = "";
    if (idx >= 0) {
      for (let i = idx + 1; i < lines.length && i < idx + 12; i++) {
        const line = lines[i];
        if (/^-\s+id:/.test(line)) break;
        const pm = line.match(/^\s*provider:\s*['"]?([^'"\s#]+)['"]?/);
        const mm = line.match(/^\s*model:\s*['"]?([^'"\s#]+)['"]?/);
        if (pm && !provider) provider = pm[1];
        if (mm && !model) model = mm[1];
      }
    }
    if (model) cachedDshModel = provider ? `${provider}/${model}` : model;
  } catch (_) {
    /* 读取失败则留空 */
  }
  return cachedDshModel;
}

export class DshAgent {
  /**
   * @param {object} opts
   * @param {string} opts.cwd        工作目录（dsh 子进程的 cwd）
   * @param {string} opts.binary     dsh 可执行文件路径
   * @param {boolean} opts.readonly  只读模式
   * @param {(payload:object)=>void} opts.broadcast  SSE 广播函数
   */
  constructor({ cwd, binary, readonly = false, broadcast }) {
    this.cwd = cwd;
    this.binary = binary;
    this.readonly = readonly;
    this.broadcast = broadcast;

    this.sessionId = null;
    this.messages = [];
    this.model = detectDshModel(binary);
    this.streaming = false;
    this.proc = null;
    this.abortRequested = false;
    this.turn = null;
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
    }
  }

  save() {
    saveAgentState(STATE_FILE, this.cwd, {
      sessionId: this.sessionId,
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
    if (this.streaming) throw new Error("DeepSeek Harness 正在处理上一条消息，请稍候或先点击停止");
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
    if (this.proc) this.abort();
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

    const args = ["headless", "--json"];
    if (this.readonly) {
      args.push("--permission-mode", "read-only");
    } else {
      args.push("--permission-mode", "danger-full-access");
    }
    args.push("--approval-policy", "never");
    if (this.sessionId) args.push("--session-id", this.sessionId);
    args.push("-"); // 从 stdin 读取任务文本

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const key = resolveDeepSeekKey();
    if (key) env.DEEPSEEK_API_KEY = key;
    // 子进程临时目录可能与服务端不同，保留系统默认即可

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
      this.finishRun({ error: "启动 dsh 失败：" + (e && e.message) });
      return;
    }

    this.proc = proc;
    this.abortRequested = false;
    const ctx = { sawFinal: false, errored: null, finished: false };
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
      ctx.errored = "启动 dsh 失败：" + err.message;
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
        this.broadcast({ type: "notice", message: "DeepSeek Harness 会话已失效，改为新会话重试…" });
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
      } else if (!ctx.sawFinal && code !== 0) {
        const tail = stderr.trim().split("\n").slice(-6).join("\n");
        this.broadcast({ type: "error", message: `dsh 退出（code=${code}）${tail ? "：" + tail : ""}` });
      }

      this.save();
      if (!ctx.finished) {
        ctx.finished = true;
        this.broadcast({ type: "agent_end" });
      }
    });

    try {
      proc.stdin.write(promptText);
      proc.stdin.end();
    } catch (e) {
      ctx.errored = "向 dsh 写入 prompt 失败：" + (e && e.message);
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
      return;
    }
    if (!ev || typeof ev !== "object") return;

    switch (ev.type) {
      case "session": {
        if (ev.sessionId) {
          this.sessionId = ev.sessionId;
          this.save();
        }
        return;
      }
      case "status": {
        if (ev.phase === "step_start") {
          this.beginTurn(randomUUID());
        } else if (ev.phase === "step_end") {
          this.closeTurn();
        } else if (ev.phase === "turn_end") {
          const reason = ev.reason || {};
          if (reason.kind === "error") {
            const text = String((reason.error && reason.error.message) || "DeepSeek Harness 返回错误");
            ctx.errorText = text;
            if (/unknown id|session/i.test(text) && this.sessionId && !this.retryWithoutResume) {
              this.retryWithoutResume = true;
            } else {
              this.broadcast({ type: "error", message: text.slice(0, 4000) });
            }
          }
        }
        return;
      }
      case "thinking": {
        if (ev.text) this.appendDelta("thinking", ev.text);
        return;
      }
      case "text": {
        if (ev.text) this.appendDelta("text", ev.text);
        return;
      }
      case "tool_call": {
        if (!this.turn) this.beginTurn(randomUUID());
        this.addToolUse({ id: ev.callId, name: ev.tool, input: ev.input });
        return;
      }
      case "tool_result": {
        const status = String(ev.status || "completed");
        const isError = status === "error" || status === "failed" || status === "denied";
        let text = "";
        const raw = ev.result;
        if (typeof raw === "string") text = raw;
        else if (raw != null) {
          try {
            text = JSON.stringify(raw, null, 2);
          } catch (_) {
            text = String(raw);
          }
        }
        this.finishToolResult(ev.callId, text, isError, ev.tool);
        return;
      }
      case "final": {
        ctx.sawFinal = true;
        if (ev.sessionId) this.sessionId = ev.sessionId;
        const reason = ev.reason || {};
        if (reason.kind === "error") {
          const text = String((reason.error && reason.error.message) || "DeepSeek Harness 返回错误");
          if (!ctx.errorText || ctx.errorText !== text) {
            if (/unknown id|session/i.test(text) && this.sessionId && !this.retryWithoutResume) {
              this.retryWithoutResume = true;
            } else {
              this.broadcast({ type: "error", message: text.slice(0, 4000) });
            }
          }
        }
        this.closeTurn();
        this.save();
        ctx.finished = true;
        this.streaming = false;
        this.broadcast({ type: "agent_end" });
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
    this.turn = { id, msg };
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

  finishToolResult(toolId, text, isError, toolName) {
    const result = String(text || "").slice(0, MAX_TOOL_RESULT_CHARS);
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
      found.isError = !!isError;
      found.status = "done";
    }
    this.broadcast({
      type: "tool_end",
      toolCallId: toolId,
      toolName: (found && found.name) || toolName || "tool",
      isError: !!isError,
      result,
    });
  }
}
