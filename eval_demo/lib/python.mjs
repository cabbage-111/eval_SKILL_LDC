import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 挑一个「真能干活」的 python3。
 *
 * 为什么不写死解释器路径：这个服务可能从终端、IDE 面板、Finder 双击启动，
 * 三种情况下 PATH 完全不同 —— 同一行 `node server.mjs`，终端里解析到的是装了
 * pyyaml / openpyxl 的 3.13，换个地方启动就变成 macOS 自带的 3.9（两个包都没有）。
 * 表现就是「导入 xlsx 失败」这类莫名其妙的问题，而且换台机器还会变。
 *
 * 所以启动时按能力探测一次，谁满足条件用谁；EVAL_PYTHON 仍然最高优先级，
 * 想让某个解释器跑得通，显式指定它就行。
 */

const NEEDED = "import yaml, openpyxl"; // part4 读 yaml，extract_text 读 xlsx
const PART4_ONLY = "import yaml"; // 至少要有 yaml，xlsx 还有标准库兜底

const probe = (cmd, code) => {
  if (!cmd) return false;
  try {
    const r = spawnSync(cmd, ["-c", code], { stdio: "ignore", timeout: 5000 });
    return r.status === 0;
  } catch {
    return false;
  }
};

/** WorkBuddy 自带的 python 版本目录会随升级变化，按版本号倒序找，最新优先。 */
const workbuddyPythons = () => {
  const root = path.join(os.homedir(), ".workbuddy", "binaries", "python", "versions");
  try {
    return fs
      .readdirSync(root)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((v) => path.join(root, v, "bin", "python3"))
      .filter((p) => fs.existsSync(p));
  } catch {
    return [];
  }
};

const candidates = () => {
  const list = [
    process.env.EVAL_PYTHON, // 用户显式指定，永远排第一
    "python3",
    "python",
    ...workbuddyPythons(),
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
    "/usr/bin/python3",
  ];
  return [...new Set(list.filter(Boolean))];
};

let cached = null;

/** @returns {{ cmd: string, note: string, ok: boolean }} */
export const resolvePython = () => {
  if (cached) return cached;

  // EVAL_PYTHON 显式指定就照用，不再往下探 —— 用户说用哪个就用哪个，
  // 只把「这个解释器缺什么」写进提示，免得他以为是别的原因。
  const explicit = process.env.EVAL_PYTHON;
  if (explicit) {
    if (probe(explicit, NEEDED)) return (cached = { cmd: explicit, note: "", ok: true });
    const hasYaml = probe(explicit, PART4_ONLY);
    return (cached = {
      cmd: explicit,
      note: hasYaml
        ? "（EVAL_PYTHON 指定；缺 openpyxl，xlsx 走标准库兜底）"
        : "（EVAL_PYTHON 指定；缺 pyyaml / openpyxl，part4 与 xlsx 都可能出问题）",
      ok: false,
    });
  }

  // 第一轮：yaml + openpyxl 都齐；第二轮：至少能跑 part4
  for (const code of [NEEDED, PART4_ONLY]) {
    for (const cmd of candidates()) {
      if (!probe(cmd, code)) continue;
      const note =
        code === NEEDED
          ? ""
          : "（缺 openpyxl，xlsx 走标准库兜底；建议 pip install openpyxl）";
      cached = { cmd, note, ok: code === NEEDED };
      return cached;
    }
  }

  // 一个都探不通：退回默认值，让子进程把真实报错带回来（那比在这里编一句原因有用）
  cached = { cmd: "python3", note: "（没探测到可用的 python3）", ok: false };
  return cached;
};
