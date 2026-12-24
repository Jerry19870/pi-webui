/**
 * pi-webui 桌面版 —— Electron 主进程
 *
 * 职责：
 *  1. 找一个空闲端口，把打包进来的 server.mjs 作为子进程启动（server 本身不改动）
 *  2. 等 server 就绪后，用原生窗口加载 http://127.0.0.1:<port>
 *  3. 窗口关闭 / 应用退出时，干净地结束 server 子进程
 *
 * 关键点：server.mjs 依赖 pi SDK（原生/动态资源），所以必须以「真实文件 + 真实 node 运行时」
 * 的形式在其所在目录运行，而不是打包进 asar 里 require。因此这里用 electron 的 asar 外部目录
 * （extraResources）存放 server 及其 node_modules。
 */

import { app, BrowserWindow, shell, dialog, Menu, ipcMain } from "electron";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const isDev = !app.isPackaged;

/** 服务端代码根目录（开发态 = 项目根；打包后 = asar 解包目录） */
const SERVER_ROOT = isDev
  ? join(__dirname, "..")
  : join(process.resourcesPath, "app.asar.unpacked");

let serverProc = null;
let mainWindow = null;
let serverPort = 0;
let serverCwd = "";
/** 正在切换工作目录（重启服务）时，屏蔽 server-exited 通知 */
let restarting = false;
/** 本次启动是否已经确认过工作目录（确认后重新加载页面不再弹选择框） */
let workDirConfirmed = false;

/* ---------------- 偏好设置（记忆上次选择的工作目录） ---------------- */
function prefsPath() {
  return join(app.getPath("userData"), "prefs.json");
}
function loadPrefs() {
  try {
    return JSON.parse(readFileSync(prefsPath(), "utf8")) || {};
  } catch {
    return {};
  }
}
function savePrefs(prefs) {
  try {
    writeFileSync(prefsPath(), JSON.stringify(prefs, null, 2), "utf8");
  } catch (e) {
    console.error("[main] 保存偏好失败：", e && e.message);
  }
}
/** 最近使用过的工作目录（最多保留 MAX_RECENT 条，最新的在最前） */
const MAX_RECENT_DIRS = 8;
function normalizeDir(p) {
  const s = String(p || "").trim();
  if (!s) return "";
  const n = s.replace(/[\\/]+$/, "");
  // 盘符根目录（D:\）去尾部分隔符后会变成 D:，需要保留
  return /^[A-Za-z]:$/.test(n) ? n + "\\" : n;
}
/** 目录比较 key（Windows Path 不区分大小写与斜杠方向） */
function dirKey(p) {
  return normalizeDir(p).replace(/[\\/]/g, "/").toLowerCase();
}
/** 把目录记入最近使用列表（同时更新 prefs.cwd） */
function rememberWorkDir(dir) {
  const d = normalizeDir(dir);
  if (!d) return;
  const prefs = loadPrefs();
  const list = Array.isArray(prefs.recent) ? prefs.recent : [];
  const key = dirKey(d);
  prefs.cwd = d;
  prefs.recent = [d, ...list.filter((x) => dirKey(x) !== key)].slice(0, MAX_RECENT_DIRS);
  savePrefs(prefs);
}
/** 读取最近使用且当前仍然存在的目录列表 */
function getRecentWorkDirs() {
  const prefs = loadPrefs();
  const list = [];
  const seen = new Set();
  const push = (d) => {
    const n = normalizeDir(d);
    const key = dirKey(n);
    if (!n || seen.has(key) || !isDir(n)) return;
    seen.add(key);
    list.push(n);
  };
  if (Array.isArray(prefs.recent)) prefs.recent.forEach(push);
  push(prefs.cwd);
  return list;
}
function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 取一个空闲端口，避免和已占用的 3000 冲突 */
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** 轮询 /api/state 直到服务可访问 */
async function waitForServer(port, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/state`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) return true;
    } catch {
      /* 还没起来，继续等 */
    }
    if (serverProc && serverProc.exitCode !== null) {
      throw new Error(`server 已退出（code=${serverProc.exitCode}）`);
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error("等待本地服务启动超时");
}

/** 启动 server 子进程，捕获输出便于排错 */
function startServer(port, cwd) {
  const serverEntry = join(SERVER_ROOT, "server.mjs");
  if (!existsSync(serverEntry)) {
    throw new Error(`找不到服务端文件：${serverEntry}`);
  }

  // 打包态下 electron 自带的 node 运行时即 process.execPath，
  // 设置 ELECTRON_RUN_AS_NODE=1 让它以纯 node 模式执行 server.mjs
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    PI_WEBUI_CWD: cwd,
    ELECTRON_RUN_AS_NODE: "1",
  };

  const proc = spawn(process.execPath, [serverEntry], {
    cwd: SERVER_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  proc.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
  proc.stderr.on("data", (d) => process.stderr.write(`[server:err] ${d}`));
  proc.on("exit", (code) => {
    console.log(`[server] 退出，code=${code}`);
    if (!restarting && mainWindow && !mainWindow.isDestroyed() && code !== 0) {
      mainWindow.webContents.send("server-exited", code);
    }
  });

  return proc;
}

function createWindow(port) {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 800,
    minHeight: 600,
    title: "pi-webui",
    backgroundColor: "#1e1e20",
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: join(__dirname, "preload.cjs"),
    },
  });

  mainWindow.once("ready-to-show", () => mainWindow.show());

  // 外部链接用系统浏览器打开，不在应用内跳走
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/.test(url)) {
      shell.openExternal(url);
      return { action: "deny" };
    }
    return { action: "allow" };
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(`http://127.0.0.1:${port}`)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.loadURL(`http://127.0.0.1:${port}`);
}

/** 系统文件夹对话框（备用入口） */
async function pickWorkDirNative(defaultPath) {
  const opts = {
    title: "选择工作目录",
    buttonLabel: "使用此目录",
    defaultPath: defaultPath || app.getPath("home"),
    properties: ["openDirectory", "createDirectory", "promptToCreate"],
  };
  const res = mainWindow
    ? await dialog.showOpenDialog(mainWindow, opts)
    : await dialog.showOpenDialog(opts);
  if (res.canceled || !res.filePaths || !res.filePaths.length) return null;
  return res.filePaths[0];
}

/** 用新的工作目录重启本地服务，然后重新加载窗口 */
async function restartServerWithCwd(newCwd) {
  const target = String(newCwd || "").trim();
  if (!target) throw new Error("缺少目录路径");
  if (!isDir(target)) throw new Error("目录不存在：" + target);
  const newCwd2 = target;

  restarting = true;
  const oldPort = serverPort;
  try {
    // 先停掉旧服务，等它真正退出，避免端口冲突
    if (serverProc && serverProc.exitCode === null) {
      const exited = new Promise((r) => serverProc.once("exit", r));
      try {
        serverProc.kill();
      } catch {
        /* ignore */
      }
      await Promise.race([exited, new Promise((r) => setTimeout(r, 8000))]);
    }

    serverCwd = newCwd2;
    rememberWorkDir(newCwd2);
    workDirConfirmed = true;

    // 优先复用原端口（保持 localStorage/主题等浏览器状态），失败则换新端口
    let port = oldPort;
    try {
      console.log(`[main] 切换工作目录：${newCwd2}（端口 ${port}）`);
      serverProc = startServer(port, newCwd2);
      await waitForServer(port, 30000);
    } catch (e) {
      console.warn("[main] 原端口启动失败，改用新端口：", e && e.message);
      try {
        if (serverProc && serverProc.exitCode === null) serverProc.kill();
      } catch {
        /* ignore */
      }
      port = await getFreePort();
      serverProc = startServer(port, newCwd2);
      await waitForServer(port, 90000);
    }
    serverPort = port;
    console.log(`[main] 服务已就绪，端口 ${port}，工作目录 ${newCwd2}`);
    return { ok: true, cwd: newCwd2, port };
  } finally {
    restarting = false;
  }
}

function registerIpc() {
  ipcMain.handle("cwd:should-prompt", () => !workDirConfirmed);
  // 最近使用过的工作目录（供弹框里的快捷入口展示）
  ipcMain.handle("cwd:recent", () => getRecentWorkDirs());
  ipcMain.handle("cwd:dismiss", () => {
    workDirConfirmed = true;
    // 取消弹框 = 沿用当前目录，同样把它记为上次使用的目录
    if (serverCwd) rememberWorkDir(serverCwd);
    return true;
  });
  ipcMain.handle("cwd:set", async (_evt, dir) => {
    const res = await restartServerWithCwd(String(dir || ""));
    // 先把结果回给页面，再重新加载窗口（避免 reply 随页面销毁丢失）
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.loadURL(`http://127.0.0.1:${serverPort}`);
      }
    }, 150);
    return res;
  });
  ipcMain.handle("cwd:choose-native", async () => {
    const picked = await pickWorkDirNative(serverCwd || app.getPath("home"));
    if (!picked || picked === serverCwd) return { ok: false, canceled: !picked };
    const res = await restartServerWithCwd(picked);
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.loadURL(`http://127.0.0.1:${serverPort}`);
      }
    }, 150);
    return res;
  });
}

async function boot() {
  // 桌面版里，工作目录默认：环境变量 > 上次选择的目录 > 用户主目录
  // 启动后窗口里会弹出「选择工作目录」，用户可确认或换成别的目录
  const prefs = loadPrefs();
  const workDir =
    process.env.PI_WEBUI_CWD || (prefs.cwd && isDir(prefs.cwd) ? prefs.cwd : "") || app.getPath("home");
  serverCwd = workDir;
  // 本次启动实际使用的工作目录也记为「上次使用」
  rememberWorkDir(workDir);
  // 每次启动桌面版都在窗口里弹出「选择工作目录」
  workDirConfirmed = false;

  serverPort = await getFreePort();
  console.log(`[main] 启动本地服务，端口 ${serverPort}，工作目录 ${workDir}`);
  serverProc = startServer(serverPort, workDir);

  await waitForServer(serverPort);
  console.log("[main] 服务就绪，打开窗口");

  createWindow(serverPort);
}

// 单实例：重复双击时聚焦已有窗口，而不是再开一个服务
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  Menu.setApplicationMenu(null);

  app.whenReady().then(async () => {
    try {
      registerIpc();
      await boot();
    } catch (e) {
      dialog.showErrorBox(
        "pi-webui 启动失败",
        String((e && e.stack) || e) +
          "\n\n排查建议：\n" +
          "1) 确认已安装 pi 并完成模型登录/配置\n" +
          "2) 确认已安装 Git for Windows（提供 bash）\n" +
          "3) 查看终端输出的 [server] 日志",
      );
      app.quit();
    }
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0 && serverPort) {
      createWindow(serverPort);
    }
  });

  app.on("window-all-closed", () => {
    app.quit();
  });

  app.on("before-quit", () => {
    if (serverProc && serverProc.exitCode === null) {
      try {
        serverProc.kill();
      } catch {
        /* ignore */
      }
    }
  });
}
