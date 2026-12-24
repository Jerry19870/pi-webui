# pi Web UI

一个调用 **pi SDK**（`@earendil-works/pi-coding-agent`）的浏览器聊天界面。

- 后端：Node.js（ESM），用 SDK 创建 `AgentSession`，通过 **SSE** 实时推送 agent 事件
- 前端：原生 HTML/CSS/JS，支持流式输出、思考过程折叠、工具调用（read/bash/edit/write…）展示
- 模型切换、思考等级调节、中断、新建会话
- **pi 模型列表与 pi CLI 同步**：依赖固定为 `@earendil-works/pi-coding-agent` 1.10.0（与本机 `pi` CLI 一致），所以 `pi --list-models` 里出现的 provider（如 `qwen-token-plan-individual-cn` 通义千问系列、deepseek）在 Web UI 模型下拉框里同样可选；模型请求失败（如 API key 无效）会在聊天区提示错误
  - 若要接入阿里百炼（DashScope）的 key，在 `~/.pi/agent/models.json` 里把 `qwen-token-plan-individual-cn` 的 `baseUrl` 覆写为 `https://dashscope.aliyuncs.com/compatible-mode/v1` 即可（模型目录与 auth.json 里的 key 保持不变，pi CLI 与 Web UI 同时生效）
- **多 agent 选择**：顶部 **Agent** 下拉框可切换本机已安装的 agent 后端
  - `pi (内置 SDK)`：默认，通过 pi SDK 运行（支持模型/思考等级/会话列表）
  - `Claude Code`：检测到本机 PATH 中的 `claude` 命令时可用，以 `claude -p --output-format stream-json` 子进程方式运行，支持流式输出、思考过程、工具调用、`--resume` 续接会话、中断与新建会话
  - `DeepSeek Harness`：检测到本机 DeepSeek Harness 自带的 `dsh` CLI（`%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd` 或 PATH 中的 `dsh`）时可用，以 `dsh headless --json -` 子进程方式运行（prompt 走 stdin），支持流式输出、思考过程、工具调用、`--session-id` 续接会话、中断与新建会话
    - 凭据：优先使用环境变量 `DEEPSEEK_API_KEY`，其次自动读取 `~/.pi/agent/auth.json` 中已配置的 deepseek key
    - 权限模式：默认 `danger-full-access`，`PI_WEBUI_READONLY=1` 时为 `read-only`（均配 `--approval-policy never`）
  - 外部 agent 会话历史与 session id 保存在 `~/.pi/agent/pi-webui-claude.json` / `~/.pi/agent/pi-webui-dsh.json`（按工作目录区分）
  - 切换到外部 agent 时，思考等级/会话列表由该 agent 自身配置决定（界面上置灰/隐藏）；**模型下拉框会显示该 agent 已配置的模型（只读，不可切换）**：
    - `Claude Code`：优先取实际运行 init 事件中的 model，其次读 `~/.claude/settings.json` 的 `env.ANTHROPIC_MODEL` / `model`
    - `DeepSeek Harness`：读取 `dsh --profile headless --dump-config` 中 `agent-default-model` 的 `provider/model`
    - `pi`：显示 SDK 当前已连接✓的模型，可自由切换模型目录中的其他模型
  - **打开本机应用**（下拉框的「打开本机应用」分组）：这些是 GUI 应用，没有 headless agent CLI，选中时直接启动对应 App 并保持当前对话 agent 不变：
    - `ima.copilot`（`%LOCALAPPDATA%\ima.copilot\Application\ima.copilot.exe` 等）
    - `Qianwen（千问）`（`<盘>:/Program Files/QianwenApp/qianwen.exe`）
    - `Trae CN`（`<盘>:/Users/<用户>/AppData/Local/Programs/Trae CN/Trae CN.exe`，启动时会把当前工作目录作为参数打开；其自带 CLI 仅能打开文件/文件夹，不是 headless agent）
    - `Coze`（未安装时显示为置灰的「Coze（未安装）」）
    - 检测逻辑在 `app-launchers.mjs`，新装应用后重启服务即可自动识别；如需加新应用，在 `LAUNCHER` 候选路径里补一行即可
- **会话持久化**：会话自动保存到 `~/.pi/agent/sessions/`，重启后自动恢复最近会话
- **多会话切换**：会话列表、切换、重命名
- **暗/亮主题切换**：顶部 🌙/☀️ 按钮，偏好保存在浏览器 localStorage

## 环境要求

- **Node.js >= 22.19.0**（pi SDK 要求）
- 已配置好 pi 的模型认证（`~/.pi/agent/auth.json` 或环境变量 API key）

## 安装与运行

```bash
cd pi-webui
npm install
npm start
```

启动后浏览器打开：

```
http://127.0.0.1:3000
```

## 桌面版（Electron）

```bash
npm run app
```

- 每次启动应用后，窗口里会自动弹出 **「选择工作目录」**（可浏览盘符 / 常用位置 / 上级目录），确认后即用该目录重启本地服务。
- 起始位置默认为：环境变量 `PI_WEBUI_CWD` > 上次选择过的目录 > 用户主目录；选择结果会记住到用户数据目录的 `prefs.json`。
- 弹框顶部有 **「🕘 最近使用」** 快捷入口（最多 8 条，最新的在最前并标有「上次」）：**单击**进入该目录、**双击**直接使用；已不存在的目录会自动过滤。
- 后续可随时点顶部 **📂 工作目录** 按钮重新选择（同样会重启本地服务并刷新窗口）。
- 浏览器版（`npm start`）没有桌面桥接，仍通过 `PI_WEBUI_CWD` 环境变量指定工作目录。

## 配置（环境变量）

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `3000` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址（默认只允许本机访问） |
| `PI_WEBUI_CWD` | 当前目录 | agent 的工作目录（read/bash 等工具的作用目录） |
| `PI_WEBUI_READONLY` | 未设置 | 设为 `1` 时只暴露只读工具（read/grep/find/ls），禁用 bash/edit/write；对 Claude 后端则映射为 `--permission-mode dontAsk --allowedTools Read,Glob,Grep,ListAgents` |
| `PI_WEBUI_AGENT` | `pi` | 启动时默认使用的 agent 后端：`pi`、`claude` 或 `dsh`（需本机已安装对应命令） |
| `PI_WEBUI_TOKEN` | 空 | 设置后需通过 `?token=xxx` 或 `Authorization: Bearer xxx` 访问 |
| `PI_WEBUI_MAX_UPLOAD` | `536870912`（512 MB） | 单个上传文件大小上限（字节） |
| `PI_WEBUI_MAX_IMAGES` | `8` | 一次消息最多附送几张图片 |
| `PI_WEBUI_MAX_IMAGE_BYTES` | `6291456`（6 MB） | 单张图片内嵌上限，超过则只给路径 |
| `PI_WEBUI_MAX_INLINE_ATTACH` | `49152`（48 KB） | 文本附件内联进 prompt 的上限 |
| `PI_WEBUI_FOLDER_MAX_FILES` | `600` | 文件夹扫描最多收录多少个文件 |
| `PI_WEBUI_FOLDER_MAX_DEPTH` | `12` | 目录递归深度上限 |
| `PI_WEBUI_FOLDER_MAX_INLINE` | `120` | 最多内联多少个文件内容 |
| `PI_WEBUI_FOLDER_MAX_FILE_BYTES` | `49152`（48 KB） | 单个文件内联上限 |
| `PI_WEBUI_FOLDER_MAX_INLINE_BYTES` | `409600`（400 KB） | 文件夹内联内容总量上限 |

示例：

```bash
# 完整工具、指定工作目录
PI_WEBUI_CWD=~/my-project npm start

# 只读模式、加访问令牌
PI_WEBUI_READONLY=1 PI_WEBUI_TOKEN=secret123 npm start
```

## ⚠️ 安全提醒

本服务默认绑定 `127.0.0.1`，仅本机可访问。若你需要暴露到局域网/公网，请务必设置 `PI_WEBUI_TOKEN` 并自行评估风险——它会让访问者拥有在你机器上**执行命令、读写文件**的能力（等效于 pi 的 bash/edit/write 工具）。

`/api/browse`（目录浏览）与 `/api/attach-folder`（文件夹扫描）额外做了**仅限本机回环地址**的限制：即使设置了 TOKEN，来自非本机 IP 的请求也会被拒绝。

另外，文件夹快照会内联文本文件内容（包括 `.env` 一类文件），如果你不想让某些文件进入上下文，请在扫描前把它们放进被忽略的目录或自行裁剪。

## 目录结构

```
pi-webui/
├── server.mjs       # 后端：SDK 会话 + HTTP + SSE + 会话持久化
├── package.json
└── public/
    ├── index.html   # 页面结构
    ├── style.css    # 样式（含暗/亮主题变量）
    └── app.js       # 前端逻辑（SSE 消费、Markdown 渲染、工具调用、会话切换）
```

## 功能说明

### 粘贴 / 拖拽 / 上传附件

- **直接粘贴截图**：在输入框按 `Ctrl+V`，剪贴板里的图片会作为附件出现在输入框上方。
- **拖拽文件**：把任意文件拖到窗口空白处，出现虚线遮罩后松手即可。
- **📎 按钮**：打开系统文件选择器，支持多选。
- 图片走**模型原生视觉输入**（当前模型 `model.input` 包含 `image` 时）；模型不支持视觉或图片过大时，自动降级为「把文件路径告诉 agent」。
- 视频 / PDF / 压缩包 / 任意二进制文件会上传到临时目录（`%TEMP%/pi-webui-uploads/`），并把**绝对路径**交给 agent，由它自行用 bash（如 ffmpeg）或 read 工具处理。
- 文本类附件（代码、md、json…）在 48 KB 以内会**直接内联**进 prompt，模型无需再读文件。

### 📁 附加整个文件夹（代码检查 / 修改）

点输入框左侧的 📁，在弹窗里浏览并选中目标目录，服务端会：

1. 递归扫描目录，**自动跳过** `node_modules`、`.git`、`dist`、`build`、`.venv` 等噪音目录；
2. 生成**目录树**，并把中小体积文本文件的内容内联成上下文；
3. 把完整快照另存为 `FOLDER_SNAPSHOT.md`，agent 需要更多内容时可以继续读；
4. 在上下文里明确告知 agent：**真实根目录路径**，改动请直接作用于真实文件。

所以你可以直接说「检查这个项目的代码质量」或「把 src 下的回调改成 async/await」，agent 会在真实目录上读写。

> 上下文是通过 pi SDK 的 `nextTurn` 附带消息注入的：模型能看到，但聊天记录里只保留你真正输入的文字，不会刷屏。

### 其他

- **会话持久化**：会话以 JSONL 形式保存在 `~/.pi/agent/sessions/`，服务重启后自动继续最近一次会话。
- **多会话**：顶部「💬 会话」按钮打开会话列表，点击切换；每项右侧 ✏️ 可重命名；「＋ 新会话」新建。
- **主题切换**：顶部 🌙 按钮在暗色/浅色主题间切换，选择会记住。
