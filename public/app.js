/* =========================================================
 * pi-webui 前端：SSE 流式渲染 pi agent 输出
 * ========================================================= */

const chatEl = document.getElementById("chat");
const messagesEl = document.getElementById("messages");
const emptyState = document.getElementById("emptyState");
const inputEl = document.getElementById("input");
const btnSend = document.getElementById("btnSend");
const btnStop = document.getElementById("btnStop");
const btnNewSession = document.getElementById("btnNewSession");
const modelSelect = document.getElementById("modelSelect");
const agentSelect = document.getElementById("agentSelect");
const thinkingSelect = document.getElementById("thinkingSelect");
const connStatus = document.getElementById("connStatus");
const cwdLabel = document.getElementById("cwdLabel");
const statusHint = document.getElementById("statusHint");
const btnSessions = document.getElementById("btnSessions");
const sessionPanel = document.getElementById("sessionPanel");
const sessionList = document.getElementById("sessionList");
const btnRefreshSessions = document.getElementById("btnRefreshSessions");
const btnTheme = document.getElementById("btnTheme");
const btnAttach = document.getElementById("btnAttach");
const btnFolder = document.getElementById("btnFolder");
const filePicker = document.getElementById("filePicker");
const attachTray = document.getElementById("attachTray");
const dropOverlay = document.getElementById("dropOverlay");
const folderModal = document.getElementById("folderModal");
const folderPath = document.getElementById("folderPath");
const folderList = document.getElementById("folderList");
const folderHint = document.getElementById("folderHint");
const folderUp = document.getElementById("folderUp");
const folderCwd = document.getElementById("folderCwd");
const folderPick = document.getElementById("folderPick");
const folderClose = document.getElementById("folderClose");
const folderCancel = document.getElementById("folderCancel");
const btnWorkDir = document.getElementById("btnWorkDir");
const workDirModal = document.getElementById("workDirModal");
const workDirPathEl = document.getElementById("workDirPath");
const workDirRecent = document.getElementById("workDirRecent");
const workDirList = document.getElementById("workDirList");
const workDirHint = document.getElementById("workDirHint");
const workDirUp = document.getElementById("workDirUp");
const workDirHome = document.getElementById("workDirHome");
const workDirCurrent = document.getElementById("workDirCurrent");
const workDirPick = document.getElementById("workDirPick");
const workDirClose = document.getElementById("workDirClose");
const workDirCancel = document.getElementById("workDirCancel");

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const urlParams = new URLSearchParams(window.location.search);
const AUTH_TOKEN = urlParams.get("token") || "";

const state = {
  messages: [],          // { id, role, text, thinking, toolCalls, done, pending }
  streaming: false,
  currentAssistantId: null,
  models: [],
  currentModel: null,
  agents: [],
  agent: null,
  thinkingLevel: "medium",
  supportsImages: false,
  cwd: "",
  limits: { maxUploadBytes: 512 * 1024 * 1024, maxImages: 8, maxImageBytes: 6 * 1024 * 1024, folderMaxFiles: 600 },
};

// 待发送的附件（已上传到服务端）与文件夹快照
let attachments = []; // { key, id, name, size, kind, mime, thumbUrl, uploading, error }
let folders = [];     // { id, root, name, fileCount, inlineCount, tree, truncated }
let pendingUploads = 0;
let visionWarned = false;

let currentSessionPath = null;

/* ---------------- 工具函数 ---------------- */
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function inlineMd(s) {
  let out = escapeHtml(s);
  out = out.replace(/`([^`]+)`/g, '<code class="md-code">$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  return out;
}

function renderMarkdown(src) {
  const lines = String(src || "").split("\n");
  let html = "";
  let inCode = false;
  let codeBuf = [];
  let para = [];

  const flushPara = () => {
    if (!para.length) return;
    html += '<div class="md-para">' + inlineMd(para.join(" ")) + "</div>";
    para = [];
  };

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      if (inCode) {
        html += '<pre class="code-block"><code>' + escapeHtml(codeBuf.join("\n")) + "</code></pre>";
        codeBuf = [];
        inCode = false;
      } else {
        flushPara();
        inCode = true;
      }
      continue;
    }
    if (inCode) { codeBuf.push(line); continue; }

    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { flushPara(); html += `<div class="md-h md-h${h[1].length}">${inlineMd(h[2])}</div>`; continue; }

    const li = line.match(/^\s*[-*]\s+(.*)$/);
    if (li) { flushPara(); html += `<div class="md-li">• ${inlineMd(li[1])}</div>`; continue; }

    if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) { flushPara(); html += '<hr class="md-hr"/>'; continue; }

    if (line.trim() === "") { flushPara(); continue; }
    para.push(line);
  }
  if (inCode) html += '<pre class="code-block"><code>' + escapeHtml(codeBuf.join("\n")) + "</code></pre>";
  flushPara();
  return html || escapeHtml(src);
}

function toolLabel(name, args) {
  let short = "";
  if (args) {
    if (name === "bash" && args.command) short = args.command;
    else if (args.path) short = args.path;
    else if (args.file_path) short = args.file_path;
    else if (args.pattern) short = args.pattern;
    else {
      try { short = JSON.stringify(args); } catch (_) { short = ""; }
    }
  }
  short = String(short || "");
  if (short.length > 120) short = short.slice(0, 120) + "…";
  return short;
}

/* ---------------- DOM 构建 ---------------- */
function lastAssistant() {
  for (let i = state.messages.length - 1; i >= 0; i--) {
    if (state.messages[i].role === "assistant") return state.messages[i];
  }
  return null;
}

function msgById(id) {
  return state.messages.find((m) => m.id === id) || null;
}

function buildAssistantBubble(m) {
  let html = `<div class="role-label">${escapeHtml((state.agent && state.agent.label) || "pi")}</div>`;
  const bodyText = m.text
    ? renderMarkdown(m.text)
    : (m.toolCalls && m.toolCalls.length)
      ? '<span style="color:var(--text-dim)">🔧 调用工具</span>'
      : (m.done ? '<span style="color:var(--text-dim)">（无内容）</span>' : '');
  html += `<div class="bubble ${m.done ? "" : "streaming-cursor"}" data-text="${m.id}">${bodyText}</div>`;

  if (m.thinking) {
    html += `<details class="thinking" data-thinking="${m.id}"><summary>思考过程</summary><div class="thinking-body">${escapeHtml(m.thinking)}</div></details>`;
  }
  for (const t of m.toolCalls || []) {
    const status = t.status === "running" ? "运行中…" : t.isError ? "出错" : "完成";
    const cls = t.status === "running" ? "running" : t.isError ? "error" : "ok";
    const body = t.result ? `<div class="t-body"><pre>${escapeHtml(t.result)}</pre></div>` : "";
    html += `<details class="tool ${cls}" data-tool="${t.id}" ${t.status === "running" ? "open" : ""}>
      <summary><span class="t-name">${escapeHtml(t.name)}</span><span class="t-args">${escapeHtml(toolLabel(t.name, t.args))}</span><span class="t-status">${status}</span></summary>
      ${body}
    </details>`;
  }
  return html;
}

function renderAll() {
  if (!state.messages.length) {
    emptyState.hidden = false;
    messagesEl.innerHTML = "";
    return;
  }
  emptyState.hidden = true;
  messagesEl.innerHTML = state.messages.map((m) => {
    if (m.role === "user") {
      const tags = [];
      for (const a of m.attachments || []) {
        tags.push(`<span class="ma-tag">${kindIcon(a.kind, a.name)} ${escapeHtml(a.name)}</span>`);
      }
      for (const f of m.folders || []) {
        tags.push(`<span class="ma-tag">📁 ${escapeHtml(f.name)} · ${f.fileCount} 个文件</span>`);
      }
      const extra = tags.length ? `<div class="msg-attachments">${tags.join("")}</div>` : "";
      const body = m.text ? escapeHtml(m.text) : '<span style="color:var(--text-dim)">（仅附件）</span>';
      return `<div class="msg user" data-id="${m.id}"><div class="bubble">${body}${extra}</div></div>`;
    }
    return `<div class="msg assistant" data-id="${m.id}">${buildAssistantBubble(m)}</div>`;
  }).join("");
  scrollToBottom();
}

function scrollToBottom() {
  chatEl.scrollTop = chatEl.scrollHeight;
}

/* 流式时只更新最后一个 assistant 的文本/思考，避免整页重绘 */
function updateAssistantText(m) {
  const bubble = messagesEl.querySelector(`.bubble[data-text="${m.id}"]`);
  if (bubble) bubble.innerHTML = renderMarkdown(m.text) + (m.done ? "" : "");
  scrollToBottom();
}

function updateAssistantThinking(m) {
  const el = messagesEl.querySelector(`.thinking[data-thinking="${m.id}"] .thinking-body`);
  if (el) el.textContent = m.thinking;
}

function upsertToolElement(m, t) {
  const existing = messagesEl.querySelector(`.tool[data-tool="${t.id}"]`);
  if (existing) {
    const statusEl = existing.querySelector(".t-status");
    const status = t.status === "running" ? "运行中…" : t.isError ? "出错" : "完成";
    existing.className = `tool ${t.status === "running" ? "running" : t.isError ? "error" : "ok"}`;
    if (statusEl) statusEl.textContent = status;
    if (t.status !== "running") {
      let body = existing.querySelector(".t-body");
      if (!body) {
        body = document.createElement("div");
        body.className = "t-body";
        existing.appendChild(body);
      }
      body.innerHTML = `<pre>${escapeHtml(t.result || "")}</pre>`;
    }
  } else {
    // 需要重新渲染该 assistant 消息（新工具块）
    const msgEl = messagesEl.querySelector(`.msg.assistant[data-id="${m.id}"]`);
    if (msgEl) msgEl.innerHTML = buildAssistantBubble(m);
  }
}

/* ---------------- 消息操作 ---------------- */
function addUserMessage(text, extras) {
  state.messages.push({
    id: "local-" + Date.now(),
    role: "user",
    text,
    done: true,
    pending: true,
    attachments: (extras && extras.attachments) || [],
    folders: (extras && extras.folders) || [],
  });
  renderAll();
}

function ensureAssistant() {
  if (state.currentAssistantId) {
    const m = msgById(state.currentAssistantId);
    if (m && !m.done) return m;
  }
  const m = { id: "assistant-" + Date.now(), role: "assistant", text: "", thinking: "", toolCalls: [], done: false };
  state.messages.push(m);
  state.currentAssistantId = m.id;
  renderAll();
  return m;
}

/* ---------------- 事件处理 ---------------- */
function onServerEvent(ev) {
  switch (ev.type) {
    case "message_start": {
      const msg = ev.message;
      if (!msg) break;
      if (msg.role === "user") {
        // 乐观添加的用户消息已存在，标记为已确认
        const last = state.messages[state.messages.length - 1];
        if (last && last.role === "user" && last.pending) {
          last.id = msg.id;
          last.pending = false;
        } else {
          state.messages.push({ id: msg.id, role: "user", text: msg.text, done: true });
        }
      } else if (msg.role === "assistant") {
        state.currentAssistantId = msg.id;
        const existing = msgById(msg.id);
        if (!existing) {
          state.messages.push({ id: msg.id, role: "assistant", text: "", thinking: "", toolCalls: [], done: false });
        }
      }
      renderAll();
      break;
    }
    case "text_delta": {
      const m = ensureAssistant();
      m.text += ev.delta || "";
      updateAssistantText(m);
      break;
    }
    case "thinking_delta": {
      const m = ensureAssistant();
      m.thinking += ev.delta || "";
      updateAssistantThinking(m);
      break;
    }
    case "message_end": {
      const msg = ev.message;
      if (!msg || msg.role !== "assistant") break;
      const m = msgById(msg.id);
      if (m) {
        m.text = msg.text || m.text;
        m.done = true;
        // 工具调用信息（如果 message 里带有 toolCalls）
        if (msg.toolCalls && msg.toolCalls.length) {
          m.toolCalls = msg.toolCalls.map((tc) => ({
            id: tc.id, name: tc.name, args: tc.input, status: "ok", isError: false, result: "",
          }));
        }
        const msgEl = messagesEl.querySelector(`.msg.assistant[data-id="${m.id}"]`);
        if (msgEl) msgEl.innerHTML = buildAssistantBubble(m);
      }
      state.currentAssistantId = null;
      scrollToBottom();
      break;
    }
    case "tool_start": {
      const m = ensureAssistant();
      m.toolCalls = m.toolCalls || [];
      m.toolCalls.push({ id: ev.toolCallId, name: ev.toolName, args: ev.args, status: "running", isError: false, result: "" });
      upsertToolElement(m, m.toolCalls[m.toolCalls.length - 1]);
      scrollToBottom();
      break;
    }
    case "tool_update": {
      const m = lastAssistant();
      if (!m) break;
      const t = (m.toolCalls || []).find((x) => x.id === ev.toolCallId);
      if (t) {
        t.result = ev.partial || "";
        upsertToolElement(m, t);
      }
      break;
    }
    case "tool_end": {
      const m = lastAssistant();
      if (!m) break;
      const t = (m.toolCalls || []).find((x) => x.id === ev.toolCallId);
      if (t) {
        t.status = "done";
        t.isError = ev.isError;
        t.result = ev.result || "";
        upsertToolElement(m, t);
      }
      break;
    }
    case "agent_start":
      setStreaming(true);
      statusHint.textContent = "正在思考…";
      break;
    case "agent_end":
    case "agent_settled":
      setStreaming(false);
      statusHint.textContent = "就绪";
      break;
    case "notice":
      addNotice(ev.message, "notice");
      break;
    case "error":
      addNotice("❌ " + ev.message, "error");
      setStreaming(false);
      statusHint.textContent = "出错";
      break;
    case "queue_update":
      if ((ev.steering?.length || ev.followUp?.length)) {
        statusHint.textContent = `已排队 ${(ev.steering?.length || 0) + (ev.followUp?.length || 0)} 条消息`;
      }
      break;
    case "thinking_level_changed":
      state.thinkingLevel = ev.level;
      thinkingSelect.value = ev.level;
      break;
    case "reset":
      applySnapshot(ev.state);
      loadSessions();
      break;
    default:
      break;
  }
}

function addNotice(text, cls) {
  const el = document.createElement("div");
  el.className = "notice " + (cls || "");
  el.textContent = text;
  messagesEl.appendChild(el);
  scrollToBottom();
}

function setStreaming(v) {
  state.streaming = v;
  btnStop.hidden = !v;
  btnSend.disabled = false;
}

function applySnapshot(s) {
  if (!s) return;
  currentSessionPath = s.sessionPath || null;
  state.messages = (s.messages || []).map((m) => ({
    id: m.id, role: m.role, text: m.text || "",
    attachments: m.attachments || [],
    folders: m.folders || [],
    thinking: "", toolCalls: (m.toolCalls || []).map((tc) => ({
      id: tc.id, name: tc.name, args: tc.input, status: "ok", isError: false, result: "",
    })),
    done: true,
  }));
  state.streaming = !!s.streaming;
  state.thinkingLevel = s.thinkingLevel || "medium";
  state.models = s.models || [];
  state.currentModel = s.model;
  if (s.agent) state.agent = s.agent;
  if (Array.isArray(s.agents)) state.agents = s.agents;
  state.readonly = s.readonly;
  state.supportsImages = !!s.supportsImages;
  state.cwd = s.cwd || "";
  if (s.limits) state.limits = s.limits;
  cwdLabel.textContent = s.cwd || "工作目录";
  cwdLabel.title = s.cwd || "";
  populateAgentSelect();
  applyAgentCapabilities();
  populateModelSelect();
  thinkingSelect.value = state.thinkingLevel;
  setStreaming(state.streaming);
  renderAll();
}

/* ---------------- 模型/思考选择 ---------------- */
function populateModelSelect() {
  modelSelect.innerHTML = state.models
    .map((m) => `<option value="${escapeHtml(m.provider)}|${escapeHtml(m.id)}" ${state.currentModel && state.currentModel.id === m.id && state.currentModel.provider === m.provider ? "selected" : ""}>${escapeHtml(m.provider)}/${escapeHtml(m.id)}</option>`)
    .join("");
  if (!state.models.length) {
    const label = state.agent && state.agent.id !== "pi" ? "（由 agent 自身配置决定）" : "（无可用模型）";
    modelSelect.innerHTML = `<option value="">${label}</option>`;
  }
}

/* ---------------- Agent 选择（本机已安装 agent / 可打开的 App） ---------------- */
function populateAgentSelect() {
  if (!agentSelect) return;
  const agents = state.agents || [];
  if (!agents.length) {
    agentSelect.innerHTML = '<option value="">（未检测到）</option>';
    return;
  }
  const chats = agents.filter((a) => (a.kind || "chat") === "chat");
  const launchers = agents.filter((a) => a.kind === "launcher");
  const chatHtml = chats
    .map((a) => {
      const selected = state.agent && state.agent.id === a.id ? "selected" : "";
      return `<option value="${escapeHtml(a.id)}" ${selected} ${a.available === false ? "disabled" : ""}>${escapeHtml(a.label)}</option>`;
    })
    .join("");
  const launcherHtml = launchers.length
    ? `<optgroup label="打开本机应用">${launchers
        .map((a) => `<option value="${escapeHtml(a.id)}" ${a.available === false ? "disabled" : ""}>${escapeHtml(a.label)}</option>`)
        .join("")}</optgroup>`
    : "";
  agentSelect.innerHTML = chatHtml + launcherHtml;
}

function applyAgentCapabilities() {
  const caps = (state.agent && state.agent.capabilities) || {};
  const isPi = !state.agent || state.agent.id === "pi";
  modelSelect.disabled = !isPi || caps.models === false;
  thinkingSelect.disabled = !isPi || caps.thinking === false;
  btnSessions.hidden = caps.sessions === false;
  if (caps.sessions === false) sessionPanel.hidden = true;
  document.title = state.agent ? `${state.agent.label} · pi Web UI` : "pi Web UI";
}

async function getJSON(url) {
  const headers = {};
  if (AUTH_TOKEN) headers.Authorization = "Bearer " + AUTH_TOKEN;
  const res = await fetch(url, { headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

async function postJSON(url, body) {
  const headers = { "Content-Type": "application/json" };
  if (AUTH_TOKEN) headers.Authorization = "Bearer " + AUTH_TOKEN;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

/* ---------------- 附件：上传 / 托盘 / 拖拽 / 粘贴 ---------------- */

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
  return (n / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

function kindIcon(kind, name) {
  if (kind === "image") return "🖼️";
  if (kind === "video") return "🎬";
  if (kind === "audio") return "🎵";
  if (kind === "pdf") return "📕";
  if (kind === "archive") return "🗜️";
  if (kind === "text") return "📄";
  const ext = String(name || "").split(".").pop().toLowerCase();
  if (["js", "ts", "tsx", "jsx", "mjs"].includes(ext)) return "📜";
  return "📦";
}

function renderTray() {
  const total = attachments.length + folders.length;
  attachTray.hidden = total === 0;
  if (!total) { attachTray.innerHTML = ""; return; }

  const chips = [];
  for (const a of attachments) {
    const cls = a.uploading ? "uploading" : a.error ? "error" : "";
    const media = a.thumbUrl
      ? `<img class="chip-thumb" src="${escapeHtml(a.thumbUrl)}" alt="" />`
      : `<span class="chip-icon">${kindIcon(a.kind, a.name)}</span>`;
    const meta = a.uploading ? "上传中…" : a.error ? "失败：" + a.error : formatSize(a.size);
    chips.push(`<div class="chip ${cls}" data-key="${escapeHtml(a.key)}">
      ${media}
      <div class="chip-info"><span class="chip-name" title="${escapeHtml(a.name)}">${escapeHtml(a.name)}</span><span class="chip-meta">${escapeHtml(meta)}</span></div>
      <button class="chip-remove" data-remove="${escapeHtml(a.key)}" title="移除">✕</button>
    </div>`);
  }
  for (const f of folders) {
    chips.push(`<div class="chip" data-key="folder-${escapeHtml(f.id)}">
      <span class="chip-icon">📁</span>
      <div class="chip-info"><span class="chip-name" title="${escapeHtml(f.root)}">${escapeHtml(f.name)}</span><span class="chip-meta">${f.fileCount} 个文件 · 内联 ${f.inlineCount}${f.truncated ? " · 已截断" : ""}</span></div>
      <button class="chip-remove" data-remove-folder="${escapeHtml(f.id)}" title="移除">✕</button>
    </div>`);
  }
  attachTray.innerHTML = chips.join("");

  attachTray.querySelectorAll("[data-remove]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.remove;
      const item = attachments.find((x) => x.key === key);
      if (item && item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
      attachments = attachments.filter((x) => x.key !== key);
      renderTray();
    });
  });
  attachTray.querySelectorAll("[data-remove-folder]").forEach((btn) => {
    btn.addEventListener("click", () => {
      folders = folders.filter((x) => x.id !== btn.dataset.removeFolder);
      renderTray();
    });
  });
}

function clearTray() {
  for (const a of attachments) if (a.thumbUrl) URL.revokeObjectURL(a.thumbUrl);
  attachments = [];
  folders = [];
  renderTray();
}

/** 上传单个文件到服务端临时目录 */
async function uploadOne(file) {
  const isImage = /^image\//.test(file.type || "");
  const fallbackExt = (file.type || "").split("/")[1] || "png";
  const name = file.name && file.name !== "image.png" ? file.name : (isImage ? `粘贴图片-${Date.now()}.${fallbackExt}` : "file");

  const item = {
    key: "up-" + Math.random().toString(36).slice(2),
    name,
    size: file.size,
    kind: isImage ? "image" : "file",
    uploading: true,
    thumbUrl: isImage ? URL.createObjectURL(file) : null,
  };
  attachments.push(item);
  renderTray();
  pendingUploads++;

  try {
    const res = await fetch(`/api/upload?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": file.type || "application/octet-stream" },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
    Object.assign(item, {
      id: data.id, name: data.name, size: data.size, kind: data.kind, mime: data.mime, uploading: false,
    });

    // 当前模型不支持视觉时，图片只能以路径形式提供，提前提醒
    if (data.kind === "image" && !state.supportsImages && !visionWarned) {
      visionWarned = true;
      addNotice("当前模型不支持图片视觉输入，图片将以文件路径形式交给 agent（可先切换到支持视觉的模型）。", "notice");
    }
  } catch (e) {
    item.uploading = false;
    item.error = e.message;
    addNotice(`❌ 上传 ${name} 失败：${e.message}`, "error");
  } finally {
    pendingUploads--;
    renderTray();
  }
}

function addFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const limit = state.limits?.maxUploadBytes || 512 * 1024 * 1024;
  for (const f of files) {
    if (f.size > limit) {
      addNotice(`❌ ${f.name} 超过单文件上限（${formatSize(limit)}）`, "error");
      continue;
    }
    uploadOne(f);
  }
}

/* ---------------- 文件夹选择器 ---------------- */
let browsePath = "";
let browseParent = null;

async function browseTo(path) {
  folderList.innerHTML = '<div class="folder-empty">加载中…</div>';
  try {
    const data = await postJSON("/api/browse", { path: path || "" });
    renderBrowse(data);
  } catch (e) {
    folderList.innerHTML = `<div class="folder-empty">无法打开：${escapeHtml(e.message)}</div>`;
  }
}

const isDriveRoot = (p) => /^[A-Za-z]:[\\/]?$/.test(p || "") || p === "/";
const isShortcutLabel = (label) => /^(当前工作目录|用户主目录|桌面|文档)$/.test(label || "");

/**
 * 把 /api/browse 的结果渲染到指定的选择器里
 * @param data /api/browse 返回数据
 * @param els { path, up, list, pick? } 对应 DOM 元素
 * @param nav 点击目录后的回调
 * @returns {{ path: string, parent: string|null }}
 */
function renderBrowseInto(data, els, nav) {
  const curPath = data.path || "";
  const parent = data.parent || null;
  els.path.textContent = curPath || "请选择一个位置";
  els.up.disabled = !parent;
  if (els.pick) els.pick.disabled = !curPath;

  const items = [];
  for (const d of data.dirs || []) {
    const icon = isDriveRoot(d.path) ? "💽" : isShortcutLabel(d.label) ? "📌" : "📁";
    const tag = d.ignored
      ? '<span class="fi-tag">默认跳过</span>'
      : isDriveRoot(d.path) || isShortcutLabel(d.label)
        ? `<span class="fi-tag">${escapeHtml(d.path)}</span>`
        : "";
    items.push(`<div class="folder-item ${d.ignored ? "dim" : ""}" data-path="${escapeHtml(d.path)}">
      <span class="fi-icon">${icon}</span><span class="fi-name">${escapeHtml(d.label)}</span>${tag}
    </div>`);
  }
  for (const f of (data.files || []).slice(0, 200)) {
    items.push(`<div class="folder-item dim"><span class="fi-icon">📄</span><span class="fi-name">${escapeHtml(f.label)}</span></div>`);
  }

  els.list.innerHTML = items.join("") || '<div class="folder-empty">（没有任何子目录）</div>';
  els.list.querySelectorAll(".folder-item[data-path]").forEach((el) => {
    el.addEventListener("click", () => nav(el.dataset.path));
  });
  return { path: curPath, parent };
}

function renderBrowse(data) {
  const r = renderBrowseInto(data, { path: folderPath, up: folderUp, list: folderList, pick: folderPick }, browseTo);
  browsePath = r.path;
  browseParent = r.parent;
}

async function attachCurrentFolder() {
  if (!browsePath) return;
  folderPick.disabled = true;
  folderPick.textContent = "扫描中…";
  folderHint.textContent = "正在读取目录结构并收集文件内容…";
  try {
    const data = await postJSON("/api/attach-folder", { path: browsePath });
    if (!data.ok) throw new Error(data.error || "扫描失败");
    folders.push({
      id: data.id, root: data.root, name: data.name, fileCount: data.fileCount,
      inlineCount: data.inlineCount, truncated: data.truncated, tree: data.tree,
    });
    renderTray();
    folderModal.hidden = true;
    addNotice(`已附加文件夹 ${data.name}：${data.fileCount} 个文件，内联 ${data.inlineCount} 个（约 ${formatSize(data.inlineBytes)}）`, "notice");
  } catch (e) {
    addNotice("❌ " + e.message, "error");
  } finally {
    folderPick.disabled = false;
    folderPick.textContent = "附加此文件夹";
    folderHint.textContent = "";
  }
}

function openFolderModal() {
  folderModal.hidden = false;
  browseTo(browsePath || "");
}

/* ---------------- 工作目录选择器（仅桌面版） ---------------- */
let workDirPath = "";
let workDirParent = null;

async function browseWorkDir(path) {
  workDirList.innerHTML = '<div class="folder-empty">加载中…</div>';
  workDirPick.disabled = true;
  try {
    const data = await postJSON("/api/browse", { path: path || "" });
    const r = renderBrowseInto(
      data,
      { path: workDirPathEl, up: workDirUp, list: workDirList, pick: workDirPick },
      browseWorkDir,
    );
    workDirPath = r.path;
    workDirParent = r.parent;
  } catch (e) {
    workDirPath = "";
    workDirParent = null;
    workDirList.innerHTML = `<div class="folder-empty">无法打开：${escapeHtml(e.message)}</div>`;
  }
}

function openWorkDirModal(startPath) {
  workDirModal.hidden = false;
  workDirPick.disabled = true;
  workDirPick.textContent = "使用此目录";
  workDirHint.textContent = "agent 的 read/bash/edit/write 将作用于这个目录（最近使用：双击直接使用）";
  renderRecentWorkDirs();
  browseWorkDir(startPath || "");
}

/** 弹框顶部的「最近使用」快捷入口（数据来自主进程 prefs.json 的 recent 列表） */
async function renderRecentWorkDirs() {
  if (!workDirRecent || !window.piDesktop || !window.piDesktop.getRecentWorkDirs) return;
  let dirs = [];
  try {
    dirs = (await window.piDesktop.getRecentWorkDirs()) || [];
  } catch {
    dirs = [];
  }
  workDirRecent.innerHTML = "";
  if (!dirs.length) {
    workDirRecent.hidden = true;
    return;
  }
  workDirRecent.hidden = false;
  dirs.forEach((dir, i) => {
    const norm = String(dir).replace(/[\\/]+$/, "");
    const name = norm.split(/[\\/]/).pop() || norm;
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "recent-chip";
    chip.title = dir + "（点击进入，双击直接使用）";
    chip.innerHTML =
      (i === 0 ? '<span class="recent-badge">上次</span>' : "") +
      `<span class="recent-name">${escapeHtml(name)}</span>`;
    chip.addEventListener("click", () => browseWorkDir(dir));
    chip.addEventListener("dblclick", () => applyWorkDir(dir));
    workDirRecent.appendChild(chip);
  });
}

function closeWorkDirModal() {
  workDirModal.hidden = true;
  if (window.piDesktop && window.piDesktop.dismissWorkDirPrompt) {
    Promise.resolve(window.piDesktop.dismissWorkDirPrompt()).catch(() => {});
  }
}

async function applyWorkDir(target) {
  const dir = target || workDirPath;
  if (!dir || !window.piDesktop) return;
  if (target) workDirPath = target;
  workDirPick.disabled = true;
  workDirPick.textContent = "切换中…";
  workDirHint.textContent = "正在用新目录重启本地服务，请稍候…";
  try {
    const res = await window.piDesktop.setWorkDir(dir);
    if (res && res.ok) {
      workDirHint.textContent = "已切换，正在重新加载…";
      return; // 主进程会重新加载窗口，页面会重置
    }
    throw new Error((res && res.error) || "切换失败");
  } catch (e) {
    workDirHint.textContent = "❌ " + ((e && e.message) || e);
    workDirPick.disabled = false;
    workDirPick.textContent = "使用此目录";
  }
}

/* ---------------- 输入发送 ---------------- */
async function send() {
  const text = inputEl.value.trim();
  const ready = attachments.filter((a) => a.id && !a.uploading);
  if (!text && !ready.length && !folders.length) return;

  if (pendingUploads > 0) {
    addNotice("⏳ 还有文件正在上传，请稍候再发送…", "notice");
    return;
  }
  if (attachments.some((a) => a.error)) {
    addNotice("❗ 有文件上传失败，请先移除失败的项", "error");
    return;
  }

  const images = ready.filter((a) => a.kind === "image").map((a) => ({ id: a.id }));
  const files = ready.filter((a) => a.kind !== "image").map((a) => ({ id: a.id }));
  const folderIds = folders.map((f) => f.id);

  const extras = {
    attachments: ready.map((a) => ({ name: a.name, kind: a.kind })),
    folders: folders.map((f) => ({ name: f.name, fileCount: f.fileCount })),
  };

  inputEl.value = "";
  autoResize();
  clearTray();
  addUserMessage(text, extras);

  try {
    const r = await postJSON("/api/prompt", { text, images, attachments: files, folders: folderIds });
    if (images.length && r && r.supportsImages === false) {
      addNotice("当前模型不支持图片视觉输入，图片已以文件路径形式提供。", "notice");
    }
  } catch (e) {
    addNotice("❌ " + e.message, "error");
  }
}

async function stop() {
  btnStop.disabled = true;
  try { await postJSON("/api/abort", {}); } catch (_) {}
  btnStop.disabled = false;
}

function autoResize() {
  inputEl.style.height = "auto";
  inputEl.style.height = Math.min(inputEl.scrollHeight, 200) + "px";
}

/* ---------------- SSE ---------------- */
let es = null;
let retryDelay = 1000;

function connectSSE() {
  setConn("connecting");
  es = new EventSource("/api/events" + (AUTH_TOKEN ? "?token=" + encodeURIComponent(AUTH_TOKEN) : ""));

  es.onopen = () => {
    setConn("on");
    retryDelay = 1000;
    // 重连后同步一次状态
    getJSON("/api/state").then((s) => {
      if (s && s.ok) applySnapshot(s);
    }).catch(() => {});
  };

  es.onmessage = (e) => {
    try {
      const ev = JSON.parse(e.data);
      onServerEvent(ev);
    } catch (_) {}
  };

  es.onerror = () => {
    setConn("off");
    es.close();
    setTimeout(connectSSE, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 15000);
  };
}

function setConn(status) {
  connStatus.className = "conn " + status;
  const em = connStatus.querySelector("em");
  if (em) em.textContent = status === "on" ? "已连接" : status === "off" ? "已断开，重连中" : "连接中";
}

/* ---------------- 主题切换 ---------------- */
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  btnTheme.textContent = theme === "light" ? "☀️" : "🌙";
  localStorage.setItem("pi-webui-theme", theme);
}
function initTheme() {
  applyTheme(localStorage.getItem("pi-webui-theme") === "light" ? "light" : "dark");
}

/* ---------------- 会话列表与切换 ---------------- */
async function loadSessions() {
  try {
    const data = await getJSON("/api/sessions");
    if (!data.ok) throw new Error(data.error);
    currentSessionPath = data.current;
    renderSessions(data.sessions || []);
  } catch (e) {
    sessionList.innerHTML = `<div class="session-empty">加载失败：${escapeHtml(e.message)}</div>`;
  }
}

function renderSessions(sessions) {
  if (!sessions.length) {
    sessionList.innerHTML = '<div class="session-empty">暂无历史会话</div>';
    return;
  }
  sessionList.innerHTML = sessions.map((s) => {
    const title = s.name || s.firstMessage || "（未命名会话）";
    const date = s.modified ? new Date(s.modified).toLocaleString() : "";
    const active = s.path === currentSessionPath;
    return `<div class="session-item ${active ? "active" : ""}" data-path="${escapeHtml(s.path)}">
      <div class="s-main">
        <div class="s-title">${escapeHtml(title)}</div>
        <div class="s-meta">${s.messageCount} 条消息 · ${date}</div>
      </div>
      <button class="s-rename" title="重命名">✏️</button>
    </div>`;
  }).join("");

  sessionList.querySelectorAll(".session-item").forEach((el) => {
    el.addEventListener("click", async (e) => {
      if (e.target.closest(".s-rename")) return;
      const path = el.dataset.path;
      if (path === currentSessionPath) { sessionPanel.hidden = true; return; }
      await switchTo(path);
    });
  });
  sessionList.querySelectorAll(".s-rename").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const item = btn.closest(".session-item");
      const title = item.querySelector(".s-title").textContent;
      const name = prompt("请输入会话名称：", title);
      if (name == null || !name.trim()) return;
      try {
        await postJSON("/api/session/rename", { name: name.trim() });
        await loadSessions();
      } catch (err) {
        addNotice("❌ " + err.message, "error");
      }
    });
  });
}

async function switchTo(path) {
  try {
    await postJSON("/api/session/switch", { path });
    sessionPanel.hidden = true;
    addNotice("已切换会话", "notice");
    await loadSessions();
  } catch (e) {
    addNotice("❌ " + e.message, "error");
  }
}

/* ---------------- 初始化 ---------------- */
async function init() {
  initTheme();

  // 初始状态
  try {
    const s = await getJSON("/api/state");
    if (s && s.ok) applySnapshot(s);
  } catch (_) {}

  connectSSE();

  btnTheme.addEventListener("click", () => {
    applyTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");
  });

  btnSessions.addEventListener("click", () => {
    if (sessionPanel.hidden) { sessionPanel.hidden = false; loadSessions(); }
    else sessionPanel.hidden = true;
  });
  btnRefreshSessions.addEventListener("click", loadSessions);
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".session-wrap")) sessionPanel.hidden = true;
  });

  btnSend.addEventListener("click", send);
  btnStop.addEventListener("click", stop);

  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  inputEl.addEventListener("input", autoResize);

  btnNewSession.addEventListener("click", async () => {
    if (!confirm("确定要开始新会话吗？历史会保留，可在会话列表切换。")) return;
    btnNewSession.disabled = true;
    try { await postJSON("/api/new-session", {}); await loadSessions(); }
    catch (e) { addNotice("❌ " + e.message, "error"); }
    btnNewSession.disabled = false;
  });

  modelSelect.addEventListener("change", async () => {
    const val = modelSelect.value;
    if (!val) return;
    const [provider, id] = val.split("|");
    try {
      const r = await postJSON("/api/model", { provider, id });
      state.currentModel = r.model;
      populateModelSelect();
      addNotice("已切换模型：" + provider + "/" + id, "notice");
    } catch (e) {
      addNotice("❌ " + e.message, "error");
      populateModelSelect();
    }
  });

  agentSelect.addEventListener("change", async () => {
    const id = agentSelect.value;
    if (!id) return;
    const info = (state.agents || []).find((a) => a.id === id);
    const prevId = (state.agent && state.agent.id) || "pi";

    // 选中 GUI 应用（ima.copilot / Qianwen / Coze / Trae CN 等）：直接打开，不切换对话后端
    if (info && info.kind === "launcher") {
      agentSelect.value = prevId;
      agentSelect.disabled = true;
      statusHint.textContent = "正在打开应用…";
      try {
        await postJSON("/api/agent", { id });
        addNotice(`已打开 ${info.label}`, "notice");
      } catch (e) {
        addNotice("❌ " + e.message, "error");
      } finally {
        agentSelect.disabled = false;
        statusHint.textContent = "就绪";
        populateAgentSelect();
      }
      return;
    }

    agentSelect.disabled = true;
    statusHint.textContent = "正在切换 agent…";
    try {
      const r = await postJSON("/api/agent", { id });
      if (r && r.agent) state.agent = r.agent;
      applyAgentCapabilities();
      addNotice("已切换 agent：" + ((r && r.agent && r.agent.label) || id), "notice");
    } catch (e) {
      addNotice("❌ " + e.message, "error");
      populateAgentSelect();
    } finally {
      agentSelect.disabled = false;
      statusHint.textContent = "就绪";
    }
  });

  thinkingSelect.addEventListener("change", async () => {
    const level = thinkingSelect.value;
    try {
      await postJSON("/api/thinking", { level });
      state.thinkingLevel = level;
    } catch (e) {
      addNotice("❌ " + e.message, "error");
    }
  });

  // 示例提示点击填充
  emptyState.querySelectorAll(".empty-hints span").forEach((el) => {
    el.addEventListener("click", () => {
      inputEl.value = el.textContent;
      autoResize();
      inputEl.focus();
    });
  });

  autoResize();
  inputEl.focus();

  /* ---------- 附件交互 ---------- */
  btnAttach.addEventListener("click", () => filePicker.click());
  filePicker.addEventListener("change", () => {
    if (filePicker.files && filePicker.files.length) addFiles(filePicker.files);
    filePicker.value = "";
  });

  // 粘贴：截图/复制的文件直接作为附件
  document.addEventListener("paste", (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    const files = [];
    for (const it of items) {
      if (it.kind === "file") {
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) {
      e.preventDefault();
      addFiles(files);
    }
  });

  // 拖拽：文件拖到窗口任意位置
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes("Files")) return;
    e.preventDefault();
    dragDepth++;
    dropOverlay.hidden = false;
  });
  window.addEventListener("dragover", (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    }
  });
  window.addEventListener("dragleave", (e) => {
    if (e.relatedTarget) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.hidden = true;
  });
  window.addEventListener("drop", async (e) => {
    if (!e.dataTransfer) return;
    e.preventDefault();
    dragDepth = 0;
    dropOverlay.hidden = true;

    const files = [];
    let sawDir = false;
    const items = e.dataTransfer.items;
    if (items && items.length) {
      for (const it of items) {
        if (it.kind !== "file") continue;
        const entry = it.webkitGetAsEntry ? it.webkitGetAsEntry() : null;
        if (entry && entry.isDirectory) { sawDir = true; continue; }
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    }
    if (!files.length && e.dataTransfer.files && e.dataTransfer.files.length) {
      files.push(...e.dataTransfer.files);
    }
    if (sawDir) {
      addNotice("拖入的是文件夹：浏览器无法获取其绝对路径，请点 📁 按钮选择（这样 agent 才能直接修改真实文件）", "notice");
    }
    if (files.length) addFiles(files);
  });

  /* ---------- 文件夹选择器 ---------- */
  btnFolder.addEventListener("click", openFolderModal);
  folderClose.addEventListener("click", () => (folderModal.hidden = true));
  folderCancel.addEventListener("click", () => (folderModal.hidden = true));
  folderModal.addEventListener("click", (e) => {
    if (e.target === folderModal) folderModal.hidden = true;
  });
  folderUp.addEventListener("click", () => { if (browseParent) browseTo(browseParent); });
  folderCwd.addEventListener("click", () => { if (state.cwd) browseTo(state.cwd); });
  folderPick.addEventListener("click", attachCurrentFolder);

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !folderModal.hidden) folderModal.hidden = true;
  });

  /* ---------- 工作目录选择器（桌面版） ---------- */
  if (window.piDesktop) {
    btnWorkDir.hidden = false;
    btnWorkDir.addEventListener("click", () => openWorkDirModal(state.cwd));
    workDirUp.addEventListener("click", () => { if (workDirParent) browseWorkDir(workDirParent); });
    workDirHome.addEventListener("click", () => browseWorkDir(""));
    workDirCurrent.addEventListener("click", () => { if (state.cwd) browseWorkDir(state.cwd); });
    workDirPick.addEventListener("click", applyWorkDir);
    workDirClose.addEventListener("click", closeWorkDirModal);
    workDirCancel.addEventListener("click", closeWorkDirModal);
    workDirModal.addEventListener("click", (e) => {
      if (e.target === workDirModal) closeWorkDirModal();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !workDirModal.hidden) closeWorkDirModal();
    });

    // 每次启动 app 后自动弹出，先在窗口里选择工作目录
    Promise.resolve(window.piDesktop.shouldPromptWorkDir())
      .then((need) => {
        if (need) openWorkDirModal(state.cwd);
      })
      .catch(() => {});
  }
}

document.addEventListener("DOMContentLoaded", init);
