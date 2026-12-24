/**
 * 本机 GUI 应用（agent 客户端）检测与启动
 *
 * 这类应用（ima.copilot / Qianwen / Coze / Trae CN 等）没有可用的 headless CLI，
 * 因此不作为对话后端，而是在 Agent 下拉框里选择时直接启动对应应用。
 */

import { existsSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";

function firstExisting(paths) {
  for (const p of paths) {
    try {
      if (p && existsSync(p) && statSync(p).isFile()) return p;
    } catch (_) {
      /* ignore */
    }
  }
  return null;
}

function driveRoots() {
  if (process.platform !== "win32") return ["/"];
  const out = [];
  for (const letter of "CDEFGHIJKLMNOPQRSTUVWXYZ") {
    const root = `${letter}:/`;
    try {
      if (existsSync(root)) out.push(root);
    } catch (_) {
      /* ignore */
    }
  }
  return out;
}

/** 检测本机已安装的 GUI 应用（返回 id / label / available / binary） */
export function detectLauncherApps() {
  const home = homedir();
  const user = basename(home);
  const local = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const roots = driveRoots();
  const perDrive = (sub) => roots.map((r) => join(r, sub));

  const specs = [
    {
      id: "ima",
      label: "ima.copilot",
      paths: [
        join(local, "ima.copilot", "Application", "ima.copilot.exe"),
        join(local, "Programs", "ima.copilot", "ima.copilot.exe"),
        ...perDrive("Program Files (x86)/ima.copilot/ima.copilot.exe"),
        ...perDrive("Program Files/ima.copilot/ima.copilot.exe"),
      ],
    },
    {
      id: "qwen",
      label: "Qianwen（千问）",
      paths: [
        ...perDrive("Program Files/QianwenApp/qianwen.exe"),
        ...perDrive("Program Files/QianwenApp/new_qianwen.exe"),
        ...perDrive("Program Files (x86)/QianwenApp/qianwen.exe"),
        join(local, "QianwenApp", "qianwen.exe"),
      ],
    },
    {
      id: "coze",
      label: "Coze",
      paths: [
        join(local, "Programs", "Coze", "Coze.exe"),
        join(local, "Coze", "Coze.exe"),
        ...perDrive("Program Files/Coze/Coze.exe"),
        ...perDrive("Program Files (x86)/Coze/Coze.exe"),
        ...perDrive(`Users/${user}/AppData/Local/Programs/Coze/Coze.exe`),
      ],
    },
    {
      id: "trae",
      label: "Trae CN",
      openCwd: true, // CLI 支持直接打开当前工作目录
      paths: [
        join(local, "Programs", "Trae CN", "Trae CN.exe"),
        ...perDrive("Program Files/Trae CN/Trae CN.exe"),
        ...perDrive("Program Files (x86)/Trae CN/Trae CN.exe"),
        ...perDrive(`Users/${user}/AppData/Local/Programs/Trae CN/Trae CN.exe`),
      ],
    },
  ];

  return specs.map((s) => {
    const binary = firstExisting(s.paths);
    return { id: s.id, label: s.label, openCwd: !!s.openCwd, available: !!binary, binary };
  });
}
