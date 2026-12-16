import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WORKSPACE, resolveSkillRoot } from "./catalog.mjs";
import { resolvePython } from "./python.mjs";

/**
 * 可编辑单元：直接问 part4 的 CLI，前端不自己切块。
 *
 * 为什么不在这里实现一份切块逻辑：单元边界是后端契约的一部分
 * （`units.split_sections` 与 `revise.split_file_modules` 必须逐字节一致），
 * 前端再写一遍迟早会漂。这里只负责「找到 skill 目录 → 调 scan --json → 原样返回」。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEMO_ROOT = path.resolve(HERE, "..");
const PART4 = path.join(WORKSPACE, "part4");
const PYTHON = resolvePython().cmd;
const TIMEOUT_MS = Number(process.env.EVAL_SCAN_TIMEOUT || 20000);

const GRANULARITIES = new Set(["section", "para"]);

/**
 * slug → 磁盘上的 skill 目录（由 catalog 统一解析：产物 / staging / 导入 / 变体）。
 */
export const resolveRoot = (slug) => resolveSkillRoot(slug);

const runCli = (args) =>
  new Promise((resolve, reject) => {
    let proc;
    try {
      proc = spawn(PYTHON, args, {
        cwd: PART4,
        env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      });
    } catch (e) {
      reject(e);
      return;
    }

    let out = "";
    let err = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill("SIGKILL");
      reject(new Error(`扫描超时（${TIMEOUT_MS}ms）`));
    }, TIMEOUT_MS);

    proc.stdout.on("data", (c) => (out += c.toString("utf8")));
    proc.stderr.on("data", (c) => (err += c.toString("utf8")));

    proc.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const hint =
        e.code === "ENOENT"
          ? `找不到 ${PYTHON}。用 EVAL_PYTHON 指定解释器，例如 EVAL_PYTHON=/usr/bin/python3`
          : String(e.message || e);
      const err2 = new Error(hint);
      err2.code = e.code;
      reject(err2);
    });

    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    });
  });

/* 3 秒缓存：粒度切换和刷新会连打同一个目录，没必要每次 fork 一个 python */
const cache = new Map();
const TTL = 3000;

const cacheKey = (slug, granularity) => `${slug}|${granularity}`;

/**
 * 返回 { ok, skill, granularity, scan, cached, tookMs }。
 * scan 就是 CLI `scan --json --full` 里那一条 skill 记录，字段与后端一致，不做改名。
 */
export const scanUnits = async (slug, { granularity = "section" } = {}) => {
  const g = GRANULARITIES.has(granularity) ? granularity : "section";
  const resolved = resolveRoot(slug);
  if (!resolved.ok) return resolved;

  const key = cacheKey(slug, g);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) {
    return { ...hit.value, cached: true };
  }

  const started = Date.now();
  const { code, stdout, stderr } = await runCli([
    "-m",
    "gepa_opt.cli",
    "scan",
    "--skill",
    resolved.root,
    "--json",
    "--full",
    "--granularity",
    g,
  ]);

  let doc = null;
  try {
    doc = JSON.parse(stdout);
  } catch {
    doc = null;
  }

  if (!doc || !Array.isArray(doc.skills) || !doc.skills.length) {
    const detail = (stderr || stdout || "").trim().split("\n").slice(-6).join("\n");
    return {
      ok: false,
      status: 502,
      error: "scan-failed",
      slug,
      name: resolved.name,
      granularity: g,
      message: `part4 CLI 没有返回可解析的 JSON（退出码 ${code}）`,
      detail,
      hint: `在 ${PART4} 下手工跑一次：${PYTHON} -m gepa_opt.cli scan --skill ${resolved.root} --json`,
    };
  }

  const row = doc.skills[0];
  if (row.error) {
    return {
      ok: false,
      status: 502,
      error: "scan-error",
      slug,
      name: resolved.name,
      granularity: g,
      message: row.error,
    };
  }

  const value = {
    ok: true,
    skill: { slug: resolved.slug, name: resolved.name, root: resolved.root, source: resolved.source },
    granularity: g,
    scan: row,
    tookMs: Date.now() - started,
  };

  cache.set(key, { at: Date.now(), value });
  return value;
};

export const clearScanCache = () => cache.clear();
export { PART4, PYTHON, DEMO_ROOT };
