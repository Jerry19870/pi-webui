# 打包成桌面应用（双击即用）

本项目可以打包成 **Windows 桌面应用**，双击图标直接用，不需要再开终端跑 `npm start`、也不需要手动打开浏览器。

技术方案：**Electron 外壳 + 复用现有 `server.mjs`**

- `electron/main.mjs`（主进程）负责：找一个空闲端口 → 启动内置的 `server.mjs` → 等服务就绪 → 用原生窗口加载页面
- 启动后窗口内弹出 **「选择工作目录」**，确认后主进程用该目录重启 `server.mjs`，并把选择记到
  `%APPDATA%/pi-webui/prefs.json`（下次启动默认停在这里，可随时点顶部 📂 重新选）
- 弹框顶部的 **「🕘 最近使用」** 列出 `prefs.json` 里最近用过的目录（最多 8 条，最新在前）：单击进入、双击直接使用，不存在的目录自动过滤
- `server.mjs` 和前端代码仍然可以用 `npm start` 以网页方式运行
- 关闭窗口时自动结束内置服务进程，不会残留后台端口

## 产物

执行构建后，`dist/` 目录下会有：

| 文件 | 说明 |
|------|------|
| `pi-webui-setup-<版本>.exe` | **安装版**（约 140 MB）。安装时可选目录，自动创建桌面快捷方式和开始菜单项 |
| `pi-webui-<版本>-portable.exe` | **免安装版**（约 120 MB）。单个 exe，双击即用，可放 U 盘 |
| `win-unpacked/` | 未压缩的绿色目录版，便于调试 |

## 构建命令

```bash
npm install          # 首次需要，会安装 electron / electron-builder
npm run dist         # 打包：生成安装版 + 免安装版
npm run dist:dir     # 只生成 win-unpacked 目录（快速验证用）
npm run app          # 不打包，直接以桌面窗口方式运行（开发调试）
```

> ⚠️ **必须用 `npm run dist` / `npm run dist:dir`，不要直接跑 `electron-builder --win`**：
> 两个脚本都带了 `--config.electronDist=node_modules/electron/dist`，直接复用 `npm install` 时已下载好的
> Electron 目录。否则 electron-builder 会重新从 GitHub 下载 158 MB 的 Electron zip，国内网络下常常卡到
> `Timeout awaiting 'request' for 600000ms` 超时失败。
>
> 只有当目标 Electron 版本与本机 `node_modules/electron/dist` 不一致，才需要联网下载：
> ```bash
> set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
> set ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
> ```
> 如果 `npm install` 之后 `node_modules/electron/dist` 是空的（npm 阻止了安装脚本），手动补一次：
> ```bash
> node node_modules/electron/install.js
> ```

## 运行时行为说明

- **工作目录**：桌面版启动时会在窗口里弹出「选择工作目录」，起始位置默认为
  `PI_WEBUI_CWD` 环境变量 > 上次确认过的目录（`prefs.json`）> 用户主目录。
  确认后会以该目录重启内置服务并记住选择；后续可随时点顶部 **📂 工作目录** 重新选择。
  想让某次启动固定用某个目录，启动前设置环境变量即可：
  ```bash
  set PI_WEBUI_CWD=D:\my-project
  pi-webui-1.2.0-portable.exe
  ```
- **端口**：每次启动自动挑一个空闲端口，不会和已占用的 3000 冲突；也支持多个实例同时跑（但应用做了单实例限制，重复双击只会聚焦已有窗口）。
- **模型配置**：读取的是你本机 pi 的配置（`~/.pi/agent/auth.json` 或环境变量 API key），
  所以**必须在打包的这台机器上已经配置好 pi 的模型认证**，打包出来的应用才能直接对话。
- **会话记录**：仍然保存在 `~/.pi/agent/sessions/`，和网页版共用同一份历史。

## 依赖要求（目标机器）

打包使用 Electron 自带的 Node 运行时，**目标机器不需要单独安装 Node.js**。

但 agent 的 `bash` 工具需要真实 shell，Windows 上建议安装 **Git for Windows**（提供 bash），否则涉及命令执行的工具会报错。

## 应用图标

图标由 `scripts/make-icon.mjs` 用纯 Node 生成（深色圆角背景 + 暖黄色 π 字形），输出 `build/icon.png`：

```bash
node scripts/make-icon.mjs
```

想换成自己的图标，直接替换 `build/icon.png`（建议 256×256 或更大）后重新打包即可。

## 打包配置在哪

全部在 `package.json` 的 `build` 字段中，几个关键点：

- `asarUnpack` 把 `server.mjs`、`public/`、`node_modules/` 解包到 `resources/app.asar.unpacked/`，
  因为服务端要以**真实文件**的形式被 node 子进程执行（打 inside asar 里无法 spawn）
- `files` 里**不要**再显式写 `"package.json"`：electron-builder 26 的 file matcher 在这种情况下反而会把根 `package.json` 排除掉，
  导致 `Application "package.json" ... is corrupted` 报错。默认自动包含即可
- devDependencies（electron、electron-builder）不会被打进产物

## 附件与文件夹功能的打包注意事项

- 上传目录固定为 `%TEMP%/pi-webui-uploads/`，**不放安装目录**——安装目录通常不可写。
- 文件夹选择器（📁）调用的是本地后端 `/api/browse` 与 `/api/attach-folder`，桌面版天然满足「仅本机访问」的限制，无需额外配置。
- 桌面版工作目录由窗口内弹框确认（见上）；附加文件夹不受此限制，可以选任意磁盘上的真实项目目录。
- 若目标机器把 `TEMP` 指向了容量很小的分区，可用环境变量 `TEMP`/`TMP` 改到别处，或调小 `PI_WEBUI_MAX_UPLOAD`。
