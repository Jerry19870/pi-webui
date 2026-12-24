/**
 * pi-webui —— 调用 pi SDK 的 Web 界面后端
 *
 * 技术方案：
 *  - 通过 @earendil-works/pi-coding-agent 的 SDK 创建 AgentSession
 *  - 用 SSE（Server-Sent Events）把 agent 事件实时推送到浏览器
 *  - 前端通过 POST 发送 prompt / abort / 切换模型等
 *
 * 运行：node server.mjs  （需要 Node >= 22.19.0）
 */

import { createServer } from "node:http";
import { readFile, writeFile, mkdir, readdir, stat, rm } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, extname, resolve, relative, basename, sep } from "node:path";
import { tmpdir, homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { ClaudeAgent, detectClaude, detectClaudeModel } from "./claude-agent.mjs";
import { DshAgent, detectDsh, detectDshModel, resolveDeepSeekKey } from "./dsh-agent.mjs";
import { detectLauncherApps } from "./app-launchers.mjs";
import { spawn } from "node:child_process";

// 动态加载 pi SDK，依赖未安装或 Node 版本过低时给出清晰提示
let createAgentSession, ModelRuntime, SessionManager;
try {
  const sdk = await import("@earendil-works/pi-coding-agent");
  ({ createAgentSession, ModelRuntime, SessionManager } = sdk);
} catch (e) {
  console.error("");
  console.error("  ❌ 无法加载 pi SDK（@earendil-works/pi-coding-agent）");
  console.error("     错误信息：" + e.message);
  console.error("     请按以下顺序排查：");
  console.error("       1) 在项目目录执行：npm install   （安装依赖）");
  console.error("       2) 确认 Node.js >= 22.19.0（当前 " + process.version + "）");
  console.error("");
  process.exit(1);
}

// Node 版本检查
{
  const m = process.version.match(/^v(\d+)\.(\d+)/);
  if (m && (Number(m[1]) < 22 || (Number(m[1]) === 22 && Number(m[2]) < 19))) {
    console.warn("  ⚠️  当前 Node.js " + process.version + " 低于 SDK 要求的 22.19.0，可能无法正常运行，建议升级 Node。");
  }
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, "public");
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const TOKEN = process.env.PI_WEBUI_TOKEN || "";
const CWD = process.env.PI_WEBUI_CWD || process.cwd();
// 设为 1 时只暴露只读工具，禁止 bash/edit/write
const READONLY = process.env.PI_WEBUI_READONLY === "1";

/* ---------------- 附件 / 文件夹快照配置 ---------------- */
const UPLOAD_DIR = join(tmpdir(), "pi-webui-uploads");
// 单个上传文件上限（视频等大文件也走这里）
const MAX_UPLOAD_BYTES = Number(process.env.PI_WEBUI_MAX_UPLOAD || 512 * 1024 * 1024);
// 一次 prompt 里最多几张图片（模型原生视觉输入）
const MAX_IMAGES = Number(process.env.PI_WEBUI_MAX_IMAGES || 8);
// 单张图片上限（超过则退回“只给路径”模式）
const MAX_IMAGE_BYTES = Number(process.env.PI_WEBUI_MAX_IMAGE_BYTES || 6 * 1024 * 1024);
// 文本类附件直接内联进 prompt 的上限
const MAX_INLINE_ATTACH = Number(process.env.PI_WEBUI_MAX_INLINE_ATTACH || 48 * 1024);

// 文件夹扫描限额
const SCAN = {
  maxFiles: Number(process.env.PI_WEBUI_FOLDER_MAX_FILES || 600),
  maxDepth: Number(process.env.PI_WEBUI_FOLDER_MAX_DEPTH || 12),
  maxInlineFiles: Number(process.env.PI_WEBUI_FOLDER_MAX_INLINE || 120),
  maxFileBytes: Number(process.env.PI_WEBUI_FOLDER_MAX_FILE_BYTES || 48 * 1024),
  maxInlineBytes: Number(process.env.PI_WEBUI_FOLDER_MAX_INLINE_BYTES || 400 * 1024),
};

// 扫描时跳过的目录（减少噪音与 token 浪费）
const IGNORE_DIRS = new Set([
  "node_modules", ".git", ".svn", ".hg", "dist", "build", "out", "target",
  "bin", "obj", ".next", ".nuxt", ".output", ".venv", "venv", "env",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".gradle",
  ".idea", ".cache", ".turbo", "coverage", ".parcel-cache", "vendor",
]);

// 二进制扩展名（不内联内容，只列进目录树）
const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tiff", ".avif",
  ".mp4", ".mov", ".avi", ".mkv", ".webm", ".flv", ".wmv", ".m4v",
  ".mp3", ".wav", ".flac", ".ogg", ".m4a", ".aac",
  ".pdf", ".zip", ".rar", ".7z", ".tar", ".gz", ".bz2", ".xz", ".zst",
  ".exe", ".dll", ".so", ".dylib", ".node", ".bin", ".obj", ".o", ".a",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".class", ".jar", ".pyc", ".wasm",
  ".db", ".sqlite", ".sqlite3", ".lockb",
]);

// 文本类扩展名（可安全内联）
const TEXT_EXT = new Set([
  ".txt", ".md", ".markdown", ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf",
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".vue", ".svelte", ".astro",
  ".py", ".rb", ".php", ".go", ".rs", ".java", ".kt", ".kts", ".swift", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".m", ".mm",
  ".sh", ".bash", ".zsh", ".ps1", ".bat", ".cmd", ".sql", ".graphql", ".proto",
  ".html", ".htm", ".css", ".scss", ".sass", ".less", ".svg", ".xml", ".csv", ".tsv",
  ".env", ".gitignore", ".dockerignore", ".editorconfig", ".prettierrc", ".eslintrc",
  ".lua", ".dart", ".ex", ".exs", ".erl", ".clj", ".hs", ".scala", ".r", ".jl", ".nim", ".zig",
]);

// 已上传附件的登记表：id -> 文件信息（避免前端回传任意路径）
const uploads = new Map();
// 文件夹快照登记表：id -> 快照信息
const folderBundles = new Map();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/* ---------------- 模型运行时与会话 ---------------- */
let modelRuntime;
let availableModels = [];
let session;

// 会话工厂：按给定的 SessionManager 创建 AgentSession（持久化到 ~/.pi/agent/sessions/）
function makeSession(sessionManager) {
  return createAgentSession({
    modelRuntime,
    cwd: CWD,
    sessionManager,
    ...(READONLY ? { tools: ["read", "grep", "find", "ls"] } : {}),
  });
}

// 若未从设置恢复模型，则回退到第一个可用模型
async function ensureModel(s) {
  if (!s.model && availableModels.length) {
    try {
      await s.setModel(availableModels[0]);
    } catch (e) {
      console.warn("设置默认模型失败：", e.message);
    }
  }
}

try {
  modelRuntime = await ModelRuntime.create();

  try {
    availableModels = await modelRuntime.getAvailable();
  } catch (e) {
    console.warn("获取可用模型失败：", e.message);
  }

  // 启动时继续最近会话（无历史则新建），实现重启后恢复历史
  session = (await makeSession(SessionManager.continueRecent(CWD))).session;
  await ensureModel(session);
} catch (e) {
  const msg = String((e && e.message) || e);
  console.error("");
  console.error("  ❌ 启动失败：" + msg);
  if (/bash|shell/i.test(msg)) {
    console.error("     可能是缺少 bash shell（Windows 请安装 Git for Windows：https://git-scm.com/download/win）");
  }
  console.error("");
  process.exit(1);
}

/* ---------------- SSE 客户端管理 ---------------- */
const clients = new Set();

function broadcast(payload) {
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(data);
    } catch (_) {
      clients.delete(res);
    }
  }
}

/* ---------------- 事件转发 ---------------- */
function textOf(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (!c) return "";
        if (typeof c === "string") return c;
        if (c.type === "text") return c.text || "";
        if (c.type === "image") return "[图片]";
        if (typeof c.text === "string") return c.text;
        return "";
      })
      .join("");
  }
  return String(content);
}

function summarizeToolResult(result) {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (typeof result.text === "string") return result.text;

  const parts = [];
  if (Array.isArray(result.content)) {
    for (const c of result.content) {
      if (c && typeof c === "object" && typeof c.text === "string") parts.push(c.text);
    }
  }
  let text = parts.join("\n");

  if (!text && result.details) {
    const d = result.details;
    if (typeof d === "string") text = d;
    else if (typeof d.content === "string") text = d.content;
    else if (d.stdout !== undefined || d.stderr !== undefined) {
      text = [d.stdout, d.stderr ? "\nSTDERR:\n" + d.stderr : ""].filter(Boolean).join("\n");
    } else {
      try { text = JSON.stringify(d, null, 2); } catch (_) { text = String(d); }
    }
  }
  if (!text) {
    try { text = JSON.stringify(result, null, 2); } catch (_) { text = String(result); }
  }
  return text.slice(0, 8000);
}

function serializeMessage(msg) {
  if (!msg) return null;
  // 我们自己注入的上下文（文件夹快照等）不进聊天记录，它的信息会挂到相邻用户消息上
  if (msg.role === "custom") return null;
  const out = { id: msg.id, role: msg.role, timestamp: msg.timestamp, text: textOf(msg.content) };
  const toolCalls = [];
  const toolResults = [];
  if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "toolCall") {
        toolCalls.push({ id: part.id || part.toolCallId, name: part.name, input: part.input ?? part.args });
      } else if (part.type === "toolResult") {
        toolResults.push({ toolCallId: part.toolCallId, isError: !!part.isError, content: textOf(part.content) });
      }
    }
  }
  if (toolCalls.length) out.toolCalls = toolCalls;
  if (toolResults.length) out.toolResults = toolResults;
  return out;
}

function forwardEvent(event) {
  switch (event.type) {
    case "agent_start":
      return { type: "agent_start" };
    case "agent_end":
      return { type: "agent_end" };
    case "agent_settled":
      return { type: "agent_settled" };
    case "message_start":
      return { type: "message_start", message: serializeMessage(event.message) };
    case "message_end":
      return { type: "message_end", message: serializeMessage(event.message) };
    case "message_update": {
      const ae = event.assistantMessageEvent;
      if (ae && ae.type === "text_delta") return { type: "text_delta", delta: ae.delta ?? "" };
      if (ae && ae.type === "thinking_delta") return { type: "thinking_delta", delta: ae.delta ?? "" };
      return null;
    }
    case "tool_execution_start":
      return { type: "tool_start", toolCallId: event.toolCallId, toolName: event.toolName, args: event.args };
    case "tool_execution_update":
      return { type: "tool_update", toolCallId: event.toolCallId, toolName: event.toolName, partial: summarizeToolResult(event.partialResult) };
    case "tool_execution_end":
      return {
        type: "tool_end",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
        result: summarizeToolResult(event.result),
      };
    case "queue_update":
      return { type: "queue_update", steering: [...event.steering], followUp: [...event.followUp] };
    case "thinking_level_changed":
      return { type: "thinking_level_changed", level: event.level };
    case "auto_retry_start":
      return { type: "notice", message: `自动重试（第 ${event.attempt}/${event.maxAttempts} 次）…` };
    case "compaction_start":
      return { type: "notice", message: "正在压缩上下文…" };
    default:
      return null;
  }
}

function bindSessionEvents() {
  return session.subscribe((event) => {
    const msg = forwardEvent(event);
    if (msg) broadcast(msg);
    // 模型请求失败（如 API key 无效）时，把错误信息提示到前端
    if (event.type === "message_end" && event.message && event.message.role === "assistant") {
      const m = event.message;
      if (m.stopReason === "error" || m.errorMessage) {
        broadcast({ type: "error", message: String(m.errorMessage || "模型请求失败").slice(0, 2000) });
      }
    }
  });
}

let unsubscribe = bindSessionEvents();

/* ---------------- 本机 agent 注册表（pi SDK / Claude Code / DeepSeek Harness 等） ---------------- */
const claudeInfo = detectClaude();
const dshInfo = detectDsh();
const launcherApps = detectLauncherApps();
const AGENTS = [
  {
    id: "pi",
    label: "pi (内置 SDK)",
    kind: "chat",
    available: true,
    capabilities: { models: true, thinking: true, sessions: true, images: true },
  },
  {
    id: "claude",
    label: claudeInfo.available
      ? `Claude Code${claudeInfo.version ? " " + claudeInfo.version : ""}`
      : "Claude Code（未安装）",
    kind: "chat",
    available: claudeInfo.available,
    binary: claudeInfo.binary,
    capabilities: { models: false, thinking: false, sessions: false, images: false },
  },
  {
    id: "dsh",
    label: dshInfo.available
      ? `DeepSeek Harness${dshInfo.version ? " " + dshInfo.version : ""}`
      : "DeepSeek Harness（未安装）",
    kind: "chat",
    available: dshInfo.available,
    binary: dshInfo.binary,
    capabilities: { models: false, thinking: false, sessions: false, images: false },
  },
  // GUI 应用（无 headless CLI）：选择时直接启动 App
  ...launcherApps.map((a) => ({
    id: a.id,
    label: a.available ? a.label : `${a.label}（未安装）`,
    kind: "launcher",
    available: a.available,
    binary: a.binary,
    openCwd: a.openCwd,
    capabilities: { models: false, thinking: false, sessions: false, images: false },
  })),
];

const EXTERNAL_AGENT_IDS = new Set(["claude", "dsh"]);
const externalAgentInstances = new Map();

let currentAgentId =
  process.env.PI_WEBUI_AGENT &&
  AGENTS.some((a) => a.id === process.env.PI_WEBUI_AGENT && a.available && a.kind === "chat")
    ? process.env.PI_WEBUI_AGENT
    : "pi";

function getAgentInfo(id) {
  return AGENTS.find((a) => a.id === id) || AGENTS[0];
}

/** 启动本机 GUI 应用（detached，不影响服务端） */
function launchApp(binary, args = []) {
  if (!binary) throw new Error("找不到应用路径");
  const env = { ...process.env };
  // 服务端作为 Electron 子进程运行时带有 ELECTRON_RUN_AS_NODE=1，不能传给目标 App
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(binary, args, {
    cwd: dirname(binary),
    env,
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();
}

/** 获取（必要时创建）外部 CLI agent 实例：claude / dsh */
function ensureExternalAgent(id) {
  const info = getAgentInfo(id);
  if (!EXTERNAL_AGENT_IDS.has(info.id)) throw new Error("不是外部 agent：" + id);
  if (!info.available || !info.binary) {
    throw new Error(`${info.label} 不可用（未在本机找到可执行文件）`);
  }
  let inst = externalAgentInstances.get(info.id);
  if (!inst) {
    detachPiSession();
    if (info.id === "claude") {
      inst = new ClaudeAgent({ cwd: CWD, binary: info.binary, readonly: READONLY, broadcast });
    } else {
      inst = new DshAgent({ cwd: CWD, binary: info.binary, readonly: READONLY, broadcast });
    }
    externalAgentInstances.set(info.id, inst);
  }
  return inst;
}

function currentExternalAgent() {
  return EXTERNAL_AGENT_IDS.has(currentAgentId) ? externalAgentInstances.get(currentAgentId) || null : null;
}

if (currentAgentId !== "pi") {
  try {
    ensureExternalAgent(currentAgentId);
  } catch (e) {
    console.warn("[agent] 无法启用 " + currentAgentId + "，回退到 pi：" + e.message);
    currentAgentId = "pi";
  }
}


/* ---------------- 会话管理 ---------------- */
function detachPiSession() {
  if (unsubscribe) { unsubscribe(); unsubscribe = null; }
}

function bindPiSession() {
  if (!unsubscribe) unsubscribe = bindSessionEvents();
}

async function activateSession(sessionManager) {
  if (unsubscribe) { unsubscribe(); unsubscribe = null; }
  try { session.dispose(); } catch (_) {}
  const result = await makeSession(sessionManager);
  session = result.session;
  await ensureModel(session);
  unsubscribe = bindSessionEvents();
  broadcast({ type: "reset", state: buildStatePayload() });
}

async function newSession() {
  await activateSession(SessionManager.create(CWD));
}

async function switchSession(path) {
  await activateSession(SessionManager.open(path, undefined, CWD));
}

/* ---------------- 状态载荷 ---------------- */
function modelPayload(m) {
  return { provider: m.provider, id: m.id, name: m.name || m.id };
}

function buildStatePayload() {
  const agentInfo = getAgentInfo(currentAgentId);
  const agentsPayload = AGENTS.map((a) => ({
    id: a.id,
    label: a.label,
    kind: a.kind || "chat",
    available: a.available,
    capabilities: a.capabilities,
  }));
  const common = {
    agent: { id: agentInfo.id, label: agentInfo.label, capabilities: agentInfo.capabilities },
    agents: agentsPayload,
    limits: {
      maxUploadBytes: MAX_UPLOAD_BYTES,
      maxImages: MAX_IMAGES,
      maxImageBytes: MAX_IMAGE_BYTES,
      folderMaxFiles: SCAN.maxFiles,
    },
    cwd: CWD,
    readonly: READONLY,
  };

  // 其他本机 agent（Claude Code CLI / DeepSeek Harness 等）状态
  if (currentAgentId !== "pi") {
    const inst = currentExternalAgent();
    const st = inst ? inst.buildState() : { messages: [], streaming: false, sessionId: null, sessionPath: null, model: "" };
    // 同步该 agent 自身配置的模型到模型下拉框（只读展示，不可切换）
    const modelStr = String(st.model || "");
    let extModel = null;
    if (modelStr) {
      const slash = modelStr.indexOf("/");
      extModel =
        slash > 0
          ? { provider: modelStr.slice(0, slash), id: modelStr.slice(slash + 1), name: modelStr }
          : { provider: agentInfo.id, id: modelStr, name: modelStr };
    }
    return {
      ...common,
      model: extModel,
      models: extModel ? [extModel] : [],
      supportsImages: false,
      thinkingLevel: "medium",
      messages: st.messages,
      streaming: st.streaming,
      sessionId: st.sessionId,
      sessionPath: st.sessionPath,
      sessionName: null,
    };
  }

  const current = session.model ? modelPayload(session.model) : null;

  // 把注入的上下文（custom 消息）里的附件信息挂回上一条用户消息，以便刷新后仍能看到附件标签
  const messages = [];
  for (const raw of session.messages || []) {
    if (raw && raw.role === "custom") {
      const d = raw.details;
      if (d && (d.attachments || d.folders) && messages.length) {
        const prev = messages[messages.length - 1];
        if (prev.role === "user") {
          if (d.attachments && d.attachments.length) prev.attachments = d.attachments;
          if (d.folders && d.folders.length) prev.folders = d.folders;
        }
      }
      continue;
    }
    const s = serializeMessage(raw);
    if (s) messages.push(s);
  }

  return {
    ...common,
    model: current,
    models: availableModels.map(modelPayload),
    // 当前模型是否支持图片视觉输入
    supportsImages: Array.isArray(session.model?.input) && session.model.input.includes("image"),
    thinkingLevel: session.thinkingLevel,
    messages,
    streaming: session.isStreaming,
    sessionId: session.sessionId,
    sessionPath: session.sessionFile || null,
    sessionName: session.sessionName || null,
  };
}

/* ---------------- 附件 / 文件夹工具 ---------------- */

const MIME_BY_EXT = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".bmp": "image/bmp", ".svg": "image/svg+xml", ".avif": "image/avif",
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4",
  ".pdf": "application/pdf", ".zip": "application/zip", ".json": "application/json",
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".html": "text/html",
};

/** 只允许本机访问敏感接口（目录浏览/文件夹扫描） */
function isLoopback(req) {
  const a = req.socket.remoteAddress || "";
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1" || a === "localhost";
}

function extOf(name) {
  const e = extname(String(name || "")).toLowerCase();
  return e;
}

function mimeOf(name, fallback = "application/octet-stream") {
  return MIME_BY_EXT[extOf(name)] || fallback;
}

/** 推断附件类别，用于提示词里的处理建议 */
function kindOf(name) {
  const e = extOf(name);
  if (/^image\//.test(mimeOf(name, ""))) return "image";
  if (/^video\//.test(mimeOf(name, ""))) return "video";
  if (/^audio\//.test(mimeOf(name, ""))) return "audio";
  if (e === ".pdf") return "pdf";
  if ([".zip", ".rar", ".7z", ".tar", ".gz"].includes(e)) return "archive";
  if (TEXT_EXT.has(e) || mimeOf(name, "").startsWith("text/")) return "text";
  return "binary";
}

/** 文件名消毒：去掉路径分隔符与非法字符 */
function safeFileName(name) {
  const base = basename(String(name || "file"));
  return base.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 120) || "file";
}

/** 判断内容是否为二进制（前 8KB 含 NUL 字节） */
function looksBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** 递归扫描文件夹，返回目录树 + 可内联的文件内容 */
async function scanFolder(rootPath, opts = {}) {
  const root = resolve(rootPath);
  const st = await stat(root);
  if (!st.isDirectory()) throw new Error("不是文件夹：" + root);

  const cfg = {
    maxFiles: opts.maxFiles || SCAN.maxFiles,
    maxDepth: opts.maxDepth || SCAN.maxDepth,
    maxInlineFiles: SCAN.maxInlineFiles,
    maxFileBytes: SCAN.maxFileBytes,
    maxInlineBytes: SCAN.maxInlineBytes,
  };

  const files = []; // { rel, abs, size, ext, binary }
  let truncated = false;
  let dirsSeen = 0;

  async function walk(dir, depth) {
    if (depth > cfg.maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const ent of entries) {
      if (files.length >= cfg.maxFiles) { truncated = true; return; }
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name)) continue;
        dirsSeen++;
        await walk(abs, depth + 1);
      } else if (ent.isFile()) {
        let size = 0;
        try { size = (await stat(abs)).size; } catch (_) { continue; }
        files.push({
          rel: relative(root, abs).split(sep).join("/"),
          abs,
          size,
          ext: extOf(ent.name),
          binary: BINARY_EXT.has(extOf(ent.name)),
        });
      }
    }
  }

  await walk(root, 0);

  // 内联文本内容（按路径排序，控制总量）
  const inlined = [];
  let inlineBytes = 0;
  const candidates = files
    .filter((f) => !f.binary && f.size > 0 && f.size <= cfg.maxFileBytes)
    .sort((a, b) => a.size - b.size);

  for (const f of candidates) {
    if (inlined.length >= cfg.maxInlineFiles) break;
    if (inlineBytes + f.size > cfg.maxInlineBytes) continue;
    try {
      const buf = await readFile(f.abs);
      if (looksBinary(buf)) continue;
      const content = buf.toString("utf8");
      inlined.push({ rel: f.rel, size: f.size, content });
      inlineBytes += f.size;
    } catch (_) { /* 读失败就跳过 */ }
  }

  // 构建目录树文本（先建嵌套结构，再渲染）
  const treeRoot = { dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.rel.split("/");
    let node = treeRoot;
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts[i];
      if (!node.dirs.has(name)) node.dirs.set(name, { dirs: new Map(), files: [] });
      node = node.dirs.get(name);
    }
    node.files.push({ name: parts[parts.length - 1], size: f.size });
  }

  const lines = [`${basename(root) || root}/`];
  const renderTree = (node, prefix) => {
    const dirs = [...node.dirs.keys()].sort();
    const fs_ = node.files.slice().sort((a, b) => a.name.localeCompare(b.name));
    const items = [
      ...dirs.map((d) => ({ type: "dir", name: d })),
      ...fs_.map((f) => ({ type: "file", name: f.name })),
    ];
    items.forEach((it, idx) => {
      const last = idx === items.length - 1;
      lines.push(prefix + (last ? "└─ " : "├─ ") + it.name + (it.type === "dir" ? "/" : ""));
      if (it.type === "dir") {
        renderTree(node.dirs.get(it.name), prefix + (last ? "   " : "│  "));
      }
    });
  };
  renderTree(treeRoot, "");

  return {
    root,
    tree: lines.join("\n"),
    files: files.map((f) => ({ rel: f.rel, size: f.size, binary: f.binary })),
    inlined,
    stats: {
      fileCount: files.length,
      dirCount: dirsSeen,
      inlineCount: inlined.length,
      inlineBytes,
      totalBytes: files.reduce((s, f) => s + f.size, 0),
      truncated,
    },
  };
}

/** 把扫描结果拼成上下文文本，同时落盘一份快照供 agent 后续读取 */
async function buildFolderBundle(scan) {
  const id = randomUUID();
  const dir = join(UPLOAD_DIR, "folders", id);
  await mkdir(dir, { recursive: true });
  const snapshotPath = join(dir, "FOLDER_SNAPSHOT.md");

  const parts = [];
  parts.push(`# 文件夹快照：${scan.root}`);
  parts.push(
    `共 ${scan.stats.fileCount} 个文件（已内联 ${scan.stats.inlineCount} 个文本文件内容，约 ${(scan.stats.inlineBytes / 1024).toFixed(1)} KB）` +
      (scan.stats.truncated ? `，已达到扫描上限 ${SCAN.maxFiles} 个文件，列表可能不完整` : ""),
  );
  parts.push("\n## 目录结构\n```");
  parts.push(scan.tree);
  parts.push("```");

  if (scan.inlined.length) {
    parts.push("\n## 文件内容");
    for (const f of scan.inlined) {
      parts.push(`\n### ${f.rel}`);
      parts.push("```" + (f.rel.split(".").pop() || ""));
      parts.push(f.content.replace(/\s+$/, ""));
      parts.push("```");
    }
  }

  const text = parts.join("\n");
  await writeFile(snapshotPath, text, "utf8");

  const bundle = {
    id,
    root: scan.root,
    snapshotPath,
    text,
    fileCount: scan.stats.fileCount,
    inlineCount: scan.stats.inlineCount,
    inlineBytes: scan.stats.inlineBytes,
    totalBytes: scan.stats.totalBytes,
    truncated: scan.stats.truncated,
    createdAt: Date.now(),
  };

  folderBundles.set(id, bundle);
  // 只保留最近 20 个快照，避免内存无限增长
  if (folderBundles.size > 20) {
    const oldest = [...folderBundles.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
    folderBundles.delete(oldest.id);
  }
  return bundle;
}

/** 按 id 取回已上传附件 */
function getUpload(id) {
  return uploads.get(String(id || "")) || null;
}

/** 把附件/图片/文件夹组装成最终 prompt 文本 */
async function composePrompt(rawText, attachments, folderIds) {
  const blocks = [];
  const text = String(rawText || "").trim();

  const files = [];
  for (const a of attachments || []) {
    const up = getUpload(a && a.id);
    if (up) files.push(up);
  }

  // 文本类附件直接内联，方便模型立即看到内容
  const inlineBlocks = [];
  const fileLines = [];
  for (const f of files) {
    const kind = kindOf(f.name);
    fileLines.push(`- \`${f.path}\`（${kind}，${(f.size / 1024).toFixed(1)} KB）`);
    if (kind === "text" && f.size <= MAX_INLINE_ATTACH) {
      try {
        const buf = await readFile(f.path);
        if (!looksBinary(buf)) {
          inlineBlocks.push(`#### ${f.name}\n\`\`\`\n${buf.toString("utf8").replace(/\s+$/, "")}\n\`\`\``);
        }
      } catch (_) { /* 忽略 */ }
    }
  }

  if (fileLines.length) {
    blocks.push(
      ["## 用户附加的文件", ...fileLines, "", "需要用 bash 或 read 工具按上述绝对路径访问。"].join("\n"),
    );
  }
  if (inlineBlocks.length) {
    blocks.push("## 附加文件内容\n" + inlineBlocks.join("\n\n"));
  }

  for (const fid of folderIds || []) {
    const b = folderBundles.get(String(fid || ""));
    if (!b) continue;
    blocks.push(
      [
        `## 文件夹上下文（根目录：${b.root}）`,
        b.text,
        "",
        `完整快照也存于：${b.snapshotPath}`,
        `需要修改代码时，请直接对 \`${b.root}\` 下的真实文件使用 read/grep/edit/write 工具，不要修改临时快照目录。`,
      ].join("\n"),
    );
  }

  const context = blocks.join("\n\n");
  if (!context) return text;
  if (!text) return context;
  return context + "\n\n---\n\n" + text;
}

/* ---------------- HTTP 处理 ---------------- */
function sendJson(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      // 40MB：足够容纳多图 base64 或大段上下文（真正的二进制走 /api/upload）
      if (data.length > 40 * 1024 * 1024) { req.destroy(); reject(new Error("请求体过大")); }
    });
    req.on("end", () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error("无效的 JSON")); }
    });
    req.on("error", reject);
  });
}

/** 读取原始二进制请求体（用于文件上传，边读边写盘，避免 base64 膨胀与内存堆积） */
async function saveRawBody(req, destPath, maxBytes = MAX_UPLOAD_BYTES) {
  await mkdir(dirname(destPath), { recursive: true });
  const handle = createWriteStream(destPath);
  let total = 0;
  let drained = null;

  return new Promise((resolve, reject) => {
    let failed = false;
    const fail = (err) => {
      if (failed) return;
      failed = true;
      handle.destroy();
      rm(destPath, { force: true }).catch(() => {});
      reject(err);
    };

    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        return fail(new Error(`文件超过上限（${(maxBytes / 1024 / 1024).toFixed(0)} MB）`));
      }
      if (!handle.write(chunk) && !drained) {
        req.pause();
        drained = () => {
          drained = null;
          req.resume();
        };
        handle.once("drain", drained);
      }
    });
    req.on("end", () => handle.end(() => (failed ? undefined : resolve(total))));
    req.on("error", fail);
    handle.on("error", fail);
  });
}

function authorize(req) {
  if (!TOKEN) return true;
  const h = req.headers["authorization"] || "";
  if (h === `Bearer ${TOKEN}`) return true;
  const url = new URL(req.url, "http://x");
  return url.searchParams.get("token") === TOKEN;
}

async function serveStatic(req, res, pathname) {
  const filePath = pathname === "/" ? join(PUBLIC_DIR, "index.html") : join(PUBLIC_DIR, pathname);
  try {
    const data = await readFile(filePath);
    res.writeHead(200, { "Content-Type": MIME[extname(filePath)] || "application/octet-stream" });
    res.end(data);
  } catch (_) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("404 Not Found");
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const pathname = url.pathname;

  if (!authorize(req)) {
    return sendJson(res, 401, { error: "未授权：缺少或错误的 token" });
  }

  // SSE 事件流
  if (pathname === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });
    res.write(": connected\n\n");
    clients.add(res);
    const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch (_) { clearInterval(ping); clients.delete(res); } }, 25000);
    req.on("close", () => { clearInterval(ping); clients.delete(res); });
    return;
  }

  // 状态
  if (pathname === "/api/state" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, ...buildStatePayload() });
  }

  // 模型列表
  if (pathname === "/api/models" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, models: availableModels.map(modelPayload), current: session.model ? modelPayload(session.model) : null });
  }

  // 上传附件（原始二进制流，直接落盘）
  if (pathname === "/api/upload" && req.method === "POST") {
    try {
      const rawName = url.searchParams.get("name") || "file";
      const name = safeFileName(rawName);
      const id = randomUUID();
      const dir = join(UPLOAD_DIR, id);
      const dest = join(dir, name);
      const size = await saveRawBody(req, dest);
      if (!size) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        return sendJson(res, 400, { error: "文件为空" });
      }
      const info = {
        id,
        name,
        path: dest,
        size,
        mime: req.headers["content-type"] || mimeOf(name),
        kind: kindOf(name),
        uploadedAt: Date.now(),
      };
      uploads.set(id, info);
      // 只保留最近 200 个上传记录
      if (uploads.size > 200) {
        const oldest = [...uploads.values()].sort((a, b) => a.uploadedAt - b.uploadedAt)[0];
        uploads.delete(oldest.id);
      }
      return sendJson(res, 200, { ok: true, ...info, mime: info.mime });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // 浏览目录（仅限本机，供文件夹选择器使用）
  if (pathname === "/api/browse" && req.method === "POST") {
    if (!isLoopback(req)) return sendJson(res, 403, { error: "目录浏览仅限本机访问" });
    try {
      const body = await readBody(req);
      let target = String(body.path || "").trim();

      // 未指定路径时列出可用盘符 / 常用位置
      if (!target) {
        const shortcuts = [
          { path: CWD, label: "当前工作目录" },
          { path: homedir(), label: "用户主目录" },
          { path: join(homedir(), "Desktop"), label: "桌面" },
          { path: join(homedir(), "Documents"), label: "文档" },
        ].filter((s) => s.path);
        const drives = [];
        if (process.platform === "win32") {
          for (const letter of "CDEFGHIJKLMNOPQRSTUVWXYZ".split("")) {
            const p = letter + ":\\";
            try {
              const st = await stat(p);
              if (st.isDirectory()) drives.push({ path: p, label: p });
            } catch (_) { /* 不存在 */ }
          }
        } else {
          drives.push({ path: "/", label: "/" });
        }
        return sendJson(res, 200, { ok: true, path: "", parent: null, dirs: [...shortcuts, ...drives], files: [], isRoot: true });
      }

      const dir = resolve(target);
      const st = await stat(dir);
      if (!st.isDirectory()) return sendJson(res, 400, { error: "不是文件夹：" + dir });

      const entries = await readdir(dir, { withFileTypes: true });
      const dirs = [];
      const files = [];
      for (const ent of entries) {
        if (ent.isDirectory()) {
          dirs.push({ path: join(dir, ent.name), label: ent.name, ignored: IGNORE_DIRS.has(ent.name) });
        } else if (ent.isFile()) {
          files.push({ path: join(dir, ent.name), label: ent.name, ext: extOf(ent.name) });
        }
      }
      dirs.sort((a, b) => a.label.localeCompare(b.label));
      files.sort((a, b) => a.label.localeCompare(b.label));

      const parent = dirname(dir);
      return sendJson(res, 200, {
        ok: true,
        path: dir,
        parent: parent === dir ? null : parent,
        dirs: dirs.slice(0, 500),
        files: files.slice(0, 500),
        isRoot: false,
      });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // 把文件夹扫描成快照上下文
  if (pathname === "/api/attach-folder" && req.method === "POST") {
    if (!isLoopback(req)) return sendJson(res, 403, { error: "文件夹扫描仅限本机访问" });
    try {
      const body = await readBody(req);
      const target = String(body.path || "").trim();
      if (!target) return sendJson(res, 400, { error: "缺少 path" });
      const scan = await scanFolder(target, { maxFiles: body.maxFiles });
      const bundle = await buildFolderBundle(scan);
      return sendJson(res, 200, {
        ok: true,
        id: bundle.id,
        root: bundle.root,
        name: basename(bundle.root) || bundle.root,
        tree: scan.tree,
        fileCount: bundle.fileCount,
        inlineCount: bundle.inlineCount,
        inlineBytes: bundle.inlineBytes,
        totalBytes: bundle.totalBytes,
        truncated: bundle.truncated,
        snapshotPath: bundle.snapshotPath,
      });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // 发送 prompt
  if (pathname === "/api/prompt" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const rawText = (body.text || "").toString();

      // 图片附件：优先作为模型原生视觉输入
      const imageRefs = Array.isArray(body.images) ? body.images : [];
      const images = [];
      const imageLines = [];
      const modelSupportsImage =
        currentAgentId === "pi" && Array.isArray(session.model?.input) && session.model.input.includes("image");

      for (const ref of imageRefs) {
        const up = getUpload(ref && ref.id);
        if (!up) continue;
        const mime = up.mime || mimeOf(up.name);
        if (!/^image\//.test(mime)) continue;

        if (images.length >= MAX_IMAGES) {
          imageLines.push(`- \`${up.path}\`（超出单次 ${MAX_IMAGES} 张上限，未附送，可按路径读取）`);
          continue;
        }
        if (up.size > MAX_IMAGE_BYTES) {
          imageLines.push(`- \`${up.path}\`（超过 ${(MAX_IMAGE_BYTES / 1024 / 1024).toFixed(0)} MB，未内嵌，请用 read 工具查看）`);
          continue;
        }
        if (!modelSupportsImage) {
          imageLines.push(`- \`${up.path}\`（当前模型不支持视觉输入，只能提供路径）`);
          continue;
        }
        try {
          const buf = await readFile(up.path);
          images.push({ type: "image", data: buf.toString("base64"), mimeType: mime });
          imageLines.push(`- \`${up.path}\`（已作为图片输入提供）`);
        } catch (_) {
          imageLines.push(`- \`${up.path}\`（读取失败）`);
        }
      }

      const attachmentIds = (Array.isArray(body.attachments) ? body.attachments : [])
        .filter((a) => !imageRefs.some((i) => i && a && i.id === a.id));

      // 上下文（附件路径/内容、文件夹快照）作为 nextTurn 附带消息注入：
      // 模型能看到，但聊天记录里只留用户真正输入的文字
      const contextText = await composePrompt("", attachmentIds, body.folders);

      let ctxNotes = "";
      if (imageLines.length) {
        ctxNotes = "## 用户附加的图片\n" + imageLines.join("\n");
      }

      const fullContext = [ctxNotes, contextText].filter(Boolean).join("\n\n");

      // 用户文字的展示用副本（进会话记录的 user 消息）
      let text = String(rawText || "").trim();

      if (!text && !images.length && !fullContext) {
        return sendJson(res, 400, { error: "prompt 不能为空" });
      }

      // 只有附件/文件夹、没有输入文字时，给模型一个明确的行动指令
      if (!text.trim()) {
        text = fullContext
          ? "请查看我附加的上下文内容，并先简要确认你看到了什么。"
          : "请查看附加的图片。";
      }

      if (images.length && !modelSupportsImage) {
        images.length = 0;
      }

      const uploadedFiles = attachmentIds.map((a) => getUpload(a && a.id)).filter(Boolean);
      const displayAttachments = uploadedFiles.map((f) => ({ name: f.name, kind: kindOf(f.name) }));
      const displayFolders = (body.folders || [])
        .map((fid) => {
          const b = folderBundles.get(String(fid || ""));
          return b ? { name: basename(b.root) || b.root, fileCount: b.fileCount } : null;
        })
        .filter(Boolean);

      // 非 pi agent（Claude Code CLI / DeepSeek Harness 等）：把上下文直接内联进 prompt
      if (currentAgentId !== "pi") {
        const agent = ensureExternalAgent(currentAgentId);
        const promptText = [fullContext, text].filter(Boolean).join("\n\n---\n\n");
        await agent.prompt({
          text: promptText,
          displayText: rawText.trim() || text,
          attachments: displayAttachments,
          folders: displayFolders,
        });
        return sendJson(res, 200, {
          ok: true,
          streaming: true,
          imageCount: 0,
          supportsImages: false,
        });
      }

      // 先把上下文排入下一轮（nextTurn），再发用户消息
      if (fullContext) {
        try {
          await session.sendCustomMessage(
            {
              customType: "pi-webui-context",
              content: [{ type: "text", text: fullContext }],
              display: false,
              details: {
                attachments: displayAttachments,
                folders: displayFolders,
              },
            },
            { deliverAs: "nextTurn" },
          );
        } catch (e) {
          console.warn("注入上下文失败，退回为内联方式：", e.message);
          text = fullContext + "\n\n---\n\n" + text;
        }
      }

      const opts = images.length ? { images } : undefined;
      const run = session.isStreaming
        ? session.prompt(text, {
            ...(opts || {}),
            streamingBehavior: body.mode === "steer" ? "steer" : "followUp",
          })
        : session.prompt(text, opts);

      run.catch((err) => broadcast({ type: "error", message: err?.message || String(err) }));
      return sendJson(res, 200, {
        ok: true,
        streaming: session.isStreaming,
        imageCount: images.length,
        supportsImages: !!modelSupportsImage,
      });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // 切换 agent（本机已安装的 agent 后端）
  if (pathname === "/api/agent" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const id = String(body.id || "").trim();
      const info = AGENTS.find((a) => a.id === id);
      if (!info) return sendJson(res, 404, { error: "未知的 agent：" + id });
      if (!info.available) return sendJson(res, 400, { error: `${info.label} 不可用（未在本机找到）` });

      // GUI 应用：直接启动，不切换当前对话后端
      if (info.kind === "launcher") {
        try {
          const args = info.openCwd ? [CWD] : [];
          launchApp(info.binary, args);
        } catch (e) {
          return sendJson(res, 500, { error: "启动失败：" + e.message });
        }
        console.log(`[agent] 已启动应用：${info.label}（${info.binary}${info.openCwd ? " " + CWD : ""}）`);
        return sendJson(res, 200, {
          ok: true,
          launched: true,
          app: { id: info.id, label: info.label },
          agent: getAgentInfo(currentAgentId),
        });
      }

      if (id === currentAgentId) {
        return sendJson(res, 200, { ok: true, agent: getAgentInfo(currentAgentId) });
      }

      // 切换前先中断当前 agent 正在进行的操作
      if (currentAgentId !== "pi") {
        const cur = currentExternalAgent();
        if (cur) cur.abort();
      } else if (session.isStreaming) {
        try {
          await session.abort();
        } catch (_) {
          /* ignore */
        }
      }

      if (id !== "pi") ensureExternalAgent(id);
      currentAgentId = id;
      if (id !== "pi") detachPiSession();
      else bindPiSession();
      broadcast({ type: "reset", state: buildStatePayload() });
      return sendJson(res, 200, { ok: true, agent: getAgentInfo(currentAgentId) });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // 中断
  if (pathname === "/api/abort" && req.method === "POST") {
    try {
      if (currentAgentId !== "pi") {
        const cur = currentExternalAgent();
        if (cur) cur.abort();
      } else {
        await session.abort();
      }
    } catch (e) { /* ignore */ }
    return sendJson(res, 200, { ok: true });
  }

  // 切换模型（仅 pi 后端支持）
  if (pathname === "/api/model" && req.method === "POST") {
    if (currentAgentId !== "pi") {
      return sendJson(res, 400, { error: "当前 agent 不支持切换模型（由 agent 自身配置决定）" });
    }
    try {
      const body = await readBody(req);
      const model = modelRuntime.getModel(body.provider, body.id);
      if (!model) return sendJson(res, 404, { error: "模型不存在" });
      await session.setModel(model);
      return sendJson(res, 200, { ok: true, model: modelPayload(session.model) });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // 切换思考等级（仅 pi 后端支持）
  if (pathname === "/api/thinking" && req.method === "POST") {
    if (currentAgentId !== "pi") {
      return sendJson(res, 400, { error: "当前 agent 不支持设置思考等级" });
    }
    try {
      const body = await readBody(req);
      session.setThinkingLevel(body.level);
      return sendJson(res, 200, { ok: true, thinkingLevel: session.thinkingLevel });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // 新会话
  if (pathname === "/api/new-session" && req.method === "POST") {
    try {
      if (currentAgentId !== "pi") {
        const agent = ensureExternalAgent(currentAgentId);
        agent.newSession();
        broadcast({ type: "reset", state: buildStatePayload() });
      } else {
        await newSession();
      }
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
    return sendJson(res, 200, { ok: true });
  }

  // 会话列表
  if (pathname === "/api/sessions" && req.method === "GET") {
    try {
      if (currentAgentId !== "pi") {
        return sendJson(res, 200, { ok: true, sessions: [], current: null });
      }
      const list = await SessionManager.list(CWD);
      const sessions = list
        .map((s) => ({
          path: s.path,
          id: s.id,
          name: s.name || "",
          created: s.created,
          modified: s.modified,
          messageCount: s.messageCount,
          firstMessage: (s.firstMessage || "").slice(0, 120),
        }))
        .sort((a, b) => new Date(b.modified) - new Date(a.modified));
      return sendJson(res, 200, { ok: true, sessions, current: session.sessionFile || null });
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }

  // 切换会话
  if (pathname === "/api/session/switch" && req.method === "POST") {
    if (currentAgentId !== "pi") {
      return sendJson(res, 400, { error: "当前 agent 不支持会话列表切换" });
    }
    try {
      const body = await readBody(req);
      if (!body.path) return sendJson(res, 400, { error: "缺少 path" });
      await switchSession(body.path);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // 重命名会话
  if (pathname === "/api/session/rename" && req.method === "POST") {
    if (currentAgentId !== "pi") {
      return sendJson(res, 400, { error: "当前 agent 不支持重命名会话" });
    }
    try {
      const body = await readBody(req);
      const name = (body.name || "").toString().trim();
      if (!name) return sendJson(res, 400, { error: "名称不能为空" });
      session.setSessionName(name);
      return sendJson(res, 200, { ok: true, name: session.sessionName });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // 静态文件
  if (req.method === "GET") {
    return serveStatic(req, res, pathname);
  }

  return sendJson(res, 404, { error: "Not Found" });
});

server.listen(PORT, HOST, () => {
  console.log("");
  console.log("  pi-webui 已启动");
  console.log(`  地址: http://${HOST}:${PORT}`);
  console.log(`  工作目录: ${CWD}`);
  console.log(`  可用 agent: ${AGENTS.filter((a) => a.available && a.kind === "chat").map((a) => a.label).join(" / ")}（当前：${getAgentInfo(currentAgentId).label}）`);
  console.log(
    `  可启动应用: ${AGENTS.filter((a) => a.kind === "launcher" && a.available).map((a) => a.label).join(" / ") || "（未检测到）"}`,
  );
  if (claudeInfo.available) {
    console.log(`  Claude Code 配置模型: ${detectClaudeModel() || "（未读取到）"}`);
  }
  if (dshInfo.available) {
    console.log(`  DeepSeek Harness 配置模型: ${detectDshModel(dshInfo.binary) || "（未读取到）"}`);
    const hasKey = !!resolveDeepSeekKey();
    console.log(`  DeepSeek Harness 凭据: ${hasKey ? "已找到 DEEPSEEK_API_KEY（环境变量或 pi auth.json）" : "未找到，请设置 DEEPSEEK_API_KEY 环境变量"}`);
  }
  console.log(`  工具模式: ${READONLY ? "只读（read/grep/find/ls）" : "完整（read/bash/edit/write）"}`);
  console.log(`  会话持久化: 已启用（${session.sessionFile || "内存模式"}）`);
  console.log(`  模型: ${session.model ? `${session.model.provider}/${session.model.id}` : "（未设置，请在页面选择）"}`);
  const canSeeImages = Array.isArray(session.model?.input) && session.model.input.includes("image");
  console.log(`  粘贴/拖拽: 已启用（图片${canSeeImages ? "可直接理解" : "当前模型不支持视觉，仅传路径"}，其他文件上传到临时目录后给路径）`);
  console.log(`  文件夹上下文: 已启用（上限 ${SCAN.maxFiles} 个文件，内联 ${(SCAN.maxInlineBytes / 1024).toFixed(0)} KB）`);
  if (TOKEN) console.log(`  访问令牌: 已启用（?token=... 或 Authorization: Bearer ...）`);
  console.log("");
});
