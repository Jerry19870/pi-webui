/**
 * 本机 agent 适配器的公共工具：PATH 查找、Windows 命令包装、会话状态持久化
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";

/** 在 PATH 里查找可执行文件，返回绝对路径或 null */
export function findExecutable(name) {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const sep = process.platform === "win32" ? ";" : ":";
  const dirs = pathEnv
    .split(sep)
    .map((s) => s.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
      : [""];

  const probes = [];
  for (const dir of dirs) {
    for (const ext of exts) probes.push(join(dir, name + ext.toLowerCase()));
    if (process.platform !== "win32") probes.push(join(dir, name));
  }
  for (const candidate of probes) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch (_) {
      /* ignore */
    }
  }
  return null;
}

/**
 * 构造子进程启动参数。
 * Windows 下的 CLI 多是 .cmd 批处理，用 cmd.exe /d /s /c 启动（避免 shell:true 的转义警告）。
 * @returns {{ cmd: string, args: string[], verbatim: boolean }}
 */
export function buildSpawnSpec(binary, args) {
  if (process.platform !== "win32") {
    return { cmd: binary, args, verbatim: false };
  }
  const quote = (s) => {
    const str = String(s);
    return /[\s"()&|<>^]/.test(str) ? `"${str.replace(/"/g, '\\"')}"` : str;
  };
  const line = [binary, ...args].map(quote).join(" ");
  return {
    cmd: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    verbatim: true,
  };
}

/** 读取某个状态文件里 key（一般是 cwd）对应的记录 */
export function loadAgentState(file, key) {
  try {
    const all = JSON.parse(readFileSync(file, "utf8")) || {};
    return all[key] || null;
  } catch (_) {
    return null;
  }
}

/** 把某个 key 的记录写入状态文件（保留其他 key） */
export function saveAgentState(file, key, value) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    let all = {};
    try {
      all = JSON.parse(readFileSync(file, "utf8")) || {};
    } catch (_) {
      all = {};
    }
    all[key] = value;
    writeFileSync(file, JSON.stringify(all), "utf8");
  } catch (e) {
    console.warn(`[agent] 保存状态失败（${file}）：`, e.message);
  }
}
