/**
 * pi-webui 桌面版 preload
 * 只暴露少量与「工作目录」相关的桌面能力给页面（contextIsolation 保持开启）。
 */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("piDesktop", {
  isDesktop: true,
  /** 本次启动是否还需要弹出「选择工作目录」 */
  shouldPromptWorkDir: () => ipcRenderer.invoke("cwd:should-prompt"),
  /** 用户关掉了选择框（沿用当前目录，不再重复弹） */
  dismissWorkDirPrompt: () => ipcRenderer.invoke("cwd:dismiss"),
  /** 最近使用过的工作目录列表（最新在前，已过滤不存在的目录） */
  getRecentWorkDirs: () => ipcRenderer.invoke("cwd:recent"),
  /** 切换工作目录：主进程会用新目录重启本地服务并重新加载窗口 */
  setWorkDir: (dir) => ipcRenderer.invoke("cwd:set", dir),
  /** 用系统文件夹对话框选择（备用） */
  chooseWorkDirNative: () => ipcRenderer.invoke("cwd:choose-native"),
  /** 服务端意外退出时通知页面 */
  onServerExited: (cb) => ipcRenderer.on("server-exited", (_e, code) => cb(code)),
});
