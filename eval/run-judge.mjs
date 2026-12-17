#!/usr/bin/env node
/**
 * run-judge.mjs —— 只评「已有答卷」，不调用 target 模型。
 *
 * 你在 GPT / 网页版 / 其他模型里跑出了方案（md、txt、或直接粘贴的纯文本），
 * 本脚本负责：预检 eval 配置 → 组合成 evals.json → 回放答卷 → 交给 judge 判分
 * → 产出标准 grading.json / benchmark.json / HTML 报告。
 *
 * 全程只有一次 LLM 调用（judge），target 侧是本地回放，零网络。
 *
 * 用法：
 *   # 1) 只检查 case 与答卷配对，不判分
 *   node eval/run-judge.mjs --skill "/path/to/skill" --pack eval/cases/workshop-facilitation \
 *     --outputs eval/answers --check-only
 *
 *   # 2) 真判分（ollama qwen2.5-7b）
 *   OPENAI_API_KEY=ollama node eval/run-judge.mjs \
 *     --skill "/path/to/skill" --pack eval/cases/workshop-facilitation \
 *     --outputs eval/answers \
 *     --judge-model qwen2.5:7b --base-url http://localhost:11434/v1
 *
 * --outputs 可以是目录，也可以是 outputs.json：
 *   目录模式：<case-id>.md / .txt / .json 任选；或 <case-id>/ 子目录（多文件按名排序拼接）
 *   JSON 模式：{ "targetModel": "...", "outputs": { "<case-id>": "路径或文本" } }
 *              值支持：文件路径 / 内联文本 / {text} / {file} / [路径或文本, ...]
 *
 * 判分标准就是包内 case.yaml 里那条 case 的 assertions —— 没有别处可回落。
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  OpenAICompatibleProvider,
  consoleReporter,
  evaluateSkills,
  formatAssertionRefs,
  loadEvalPack,
  loadSkill,
} from "../dist/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ─── 参数 ────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = {
    skill: undefined,
    pack: undefined,
    outputs: undefined,
    workspace: path.join(HERE, "runs"),
    judgeModel: "qwen2.5:7b",
    baseUrl: process.env.OPENAI_BASE_URL ?? "http://localhost:11434/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    apiKey: undefined,
    jsonMode: true,
    gradingPrompt: path.join(HERE, "shared", "judge-prompt.md"),
    concurrency: 1,
    maxOutputChars: 12000,
    tokenBudget: 6000,
    checkOnly: false,
    force: false,
    quiet: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} 缺少参数值`);
      return v;
    };
    switch (a) {
      case "--skill": args.skill = next(); break;
      case "--pack": args.pack = next(); break;
      case "--outputs": args.outputs = next(); break;
      case "--workspace": args.workspace = next(); break;
      case "--judge-model": args.judgeModel = next(); break;
      case "--base-url": args.baseUrl = next(); break;
      case "--api-key": args.apiKey = next(); break;
      case "--api-key-env": args.apiKeyEnv = next(); break;
      case "--no-json-mode": args.jsonMode = false; break;
      case "--grading-prompt": args.gradingPrompt = next(); break;
      case "--concurrency": args.concurrency = Number.parseInt(next(), 10); break;
      case "--max-output-chars": args.maxOutputChars = Number.parseInt(next(), 10); break;
      case "--token-budget": args.tokenBudget = Number.parseInt(next(), 10); break;
      case "--check-only": args.checkOnly = true; break;
      case "--force": args.force = true; break;
      case "--quiet": args.quiet = true; break;
      case "-h":
      case "--help":
        console.log(readFileSync(new URL(import.meta.url), "utf-8").split("*/")[0]);
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数：${a}`);
    }
  }
  return args;
}

// ─── 诊断收集 ────────────────────────────────────────────────────────────────

const diag = [];
const add = (level, where, msg) => diag.push({ level, where, msg });
const err = (where, msg) => add("error", where, msg);
const warn = (where, msg) => add("warn", where, msg);
const note = (where, msg) => add("note", where, msg);

function printDiagnostics() {
  const order = { error: 0, warn: 1, note: 2 };
  const label = { error: "错误", warn: "警告", note: "提示" };
  const sorted = [...diag].sort((a, b) => order[a.level] - order[b.level]);
  for (const d of sorted) {
    process.stdout.write(`  [${label[d.level]}] ${d.where} — ${d.msg}\n`);
  }
  const counts = {
    error: diag.filter((d) => d.level === "error").length,
    warn: diag.filter((d) => d.level === "warn").length,
  };
  return counts;
}

// ─── 断言质量启发式 ──────────────────────────────────────────────────────────

const FUZZY = /质量高|专业|清晰|合理|优秀|恰当|准确|有逻辑|可读性|表达好/;
const ANCHOR =
  /[0-9０-９一二三四五六七八九十两]|[「」“”"']|\/|章节|部分|表格|表头|列|行|环节|标注|时长|分钟|小时|%|百分比|清单|类型|条目|要点|阶段|工具|规则|话术|角色|模板|附录|议程/;
const META = /根据\s*SKILL\.md|按照规则|依据规则|你是一个|作为一个\s*AI/;

/** 两项以上的并列，judge 可以逐项核对，等同于锚点。 */
function hasEnumeration(text) {
  return (text.match(/、/g) ?? []).length >= 2 || text.includes(" / ");
}

function checkAssertion(where, text) {
  const t = String(text ?? "").trim();
  if (t === "") {
    err(where, "断言为空字符串");
    return;
  }
  if (FUZZY.test(t)) {
    warn(where, `含模糊词，judge 判不出真假：「${t.slice(0, 30)}…」`);
  }
  if (!ANCHOR.test(t) && !hasEnumeration(t)) {
    warn(where, `没有可验证锚点（数字/引号/结构名/并列项）：「${t.slice(0, 30)}…」`);
  }
  if (t.length > 300) {
    warn(where, `断言过长（${t.length} 字），小 judge 容易只判前半句`);
  }
}

// ─── 答卷加载 ────────────────────────────────────────────────────────────────

const TEXT_EXT = new Set([".md", ".markdown", ".txt", ".text", ".json", ".html", ".htm", ".csv"]);

function readIfFile(candidate) {
  try {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return readFileSync(candidate, "utf-8");
    }
  } catch {
    /* fallthrough */
  }
  return undefined;
}

function concatParts(parts, label) {
  const chunks = parts
    .map((p, i) => `--- FILE ${i + 1}: ${label} ---\n${p}`)
    .join("\n\n");
  return chunks;
}

function readDirAnswer(dir) {
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name));
  const parts = [];
  for (const e of entries) {
    parts.push(readFileSync(path.join(dir, e.name), "utf-8"));
  }
  return parts.length > 0 ? concatParts(parts, path.basename(dir)) : undefined;
}

/** 从目录里按 case id 找答卷：<id>.<ext> 优先，其次 <id>/ 子目录。 */
function scanOutputDir(dir, ids) {
  const found = new Map();
  for (const id of ids) {
    const sub = path.join(dir, id);
    if (existsSync(sub) && statSync(sub).isDirectory()) {
      const text = readDirAnswer(sub);
      if (text !== undefined) {
        found.set(id, text);
        continue;
      }
    }
    let hit;
    for (const ext of TEXT_EXT) {
      const candidate = path.join(dir, `${id}${ext}`);
      const text = readIfFile(candidate);
      if (text !== undefined) {
        hit = text;
        break;
      }
    }
    if (hit !== undefined) found.set(id, hit);
  }
  return found;
}

function loadOutputs(outputsPath, ids) {
  const abs = path.resolve(outputsPath);
  if (!existsSync(abs)) throw new Error(`--outputs 不存在：${abs}`);

  if (statSync(abs).isDirectory()) {
    return { targetModel: "external-model", outputs: scanOutputDir(abs, ids), mode: "目录" };
  }

  const baseDir = path.dirname(abs);
  const manifest = JSON.parse(readFileSync(abs, "utf-8"));
  const raw = manifest.outputs ?? manifest;
  const outputs = new Map();

  const resolveOne = (value, label) => {
    if (typeof value === "string") {
      const asFile = readIfFile(path.resolve(baseDir, value));
      return asFile !== undefined ? asFile : value;
    }
    if (value && typeof value === "object" && typeof value.text === "string") return value.text;
    if (value && typeof value === "object" && typeof value.file === "string") {
      const text = readIfFile(path.resolve(baseDir, value.file));
      if (text === undefined) throw new Error(`outputs["${label}"].file 不存在：${value.file}`);
      return text;
    }
    throw new Error(`outputs["${label}"] 既不是文本、文件路径，也不是 {text} / {file}`);
  };

  for (const [id, value] of Object.entries(raw)) {
    if (id === "targetModel") continue;
    if (Array.isArray(value)) {
      outputs.set(id, concatParts(value.map((v) => resolveOne(v, id)), id));
    } else {
      outputs.set(id, resolveOne(value, id));
    }
  }

  return { targetModel: manifest.targetModel ?? "external-model", outputs, mode: "清单" };
}

// ─── 组合成 evals.json ───────────────────────────────────────────────────────

function buildEvalsJson(skillName, cases) {
  return {
    skill_name: skillName,
    evals: cases.map((c) => ({
      id: c.id,
      name: c.id,
      prompt: c.prompt,
      ...(c.expected_output ? { expected_output: c.expected_output } : {}),
      ...(c.assertions && c.assertions.length > 0 ? { assertions: c.assertions } : {}),
      // Attribution rides along so grading.json can point a FAIL back at a
      // line of SKILL.md. Dropping it here is what made every result anonymous.
      ...(c.assertion_meta && c.assertion_meta.length > 0 ? { assertion_meta: c.assertion_meta } : {}),
    })),
  };
}

function stageSkill(skillDir, stageName, buildRoot, evalsJson) {
  const outDir = path.join(buildRoot, stageName);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  symlinkSync(path.join(skillDir, "SKILL.md"), path.join(outDir, "SKILL.md"));
  mkdirSync(path.join(outDir, "evals"), { recursive: true });
  writeFileSync(path.join(outDir, "evals", "evals.json"), `${JSON.stringify(evalsJson, null, 2)}\n`, "utf-8");
  return outDir;
}

// ─── 回放 provider（零网络）──────────────────────────────────────────────────

function createReplayProvider({ cases, outputs, model }) {
  const ordered = [...cases].sort((a, b) => b.prompt.length - a.prompt.length);

  function build(user) {
    const hit = ordered.find((c) => user.includes(c.prompt));
    if (!hit) {
      return { output: "", error: "replay provider 找不到与本次 prompt 匹配的用例" };
    }
    const text = outputs.get(hit.id);
    if (text === undefined) {
      return { output: "", error: `缺少 case "${hit.id}" 的答卷` };
    }
    return { output: text };
  }

  const wrap = (r) => ({
    provider: "replay",
    model,
    output: r.output,
    latencyMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    error: r.error,
  });

  return {
    name: "replay",
    model,
    capabilities: { systemRole: true },
    async complete() {
      return wrap({ output: "", error: "replay provider 只支持 completeChat" });
    },
    async completeChat({ user }) {
      return wrap(build(user));
    },
  };
}

// ─── 结果汇总 ────────────────────────────────────────────────────────────────

function walkFor(dir, filename, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFor(full, filename, out);
    else if (entry.name === filename) out.push(full);
  }
  return out;
}

function printRunSummary(workspaceRoot) {
  const files = walkFor(workspaceRoot, "grading.json").sort();
  if (files.length === 0) return;

  process.stdout.write("\n逐例结果\n");
  process.stdout.write("─".repeat(78) + "\n");
  for (const file of files) {
    let grading;
    try {
      grading = JSON.parse(readFileSync(file, "utf-8"));
    } catch {
      continue;
    }
    const parts = file.split(path.sep);
    const caseId = parts[parts.length - 3] ?? "?";
    const s = grading.summary ?? { passed: 0, failed: 0, total: 0, pass_rate: 0 };
    const bar = `${s.passed}/${s.total}`.padEnd(7);
    process.stdout.write(
      `${caseId.padEnd(34)} ${bar} ${(s.pass_rate * 100).toFixed(0).padStart(4)}%\n`
    );
    for (const r of grading.assertion_results ?? []) {
      if (r.passed) continue;
      const text = String(r.text ?? "").replace(/\s+/g, " ").slice(0, 52);
      const evidence = String(r.evidence ?? "").replace(/\s+/g, " ").slice(0, 60);
      process.stdout.write(`    ✗ ${text}\n      ↳ ${evidence}\n`);
      const label = String(r.label ?? "").trim();
      const refs = formatAssertionRefs(r.refs);
      const source = [label, refs].filter(Boolean).join(" · ");
      if (source) process.stdout.write(`      @ ${source}\n`);
    }
  }
  process.stdout.write("─".repeat(78) + "\n");
}

// ─── 主流程 ──────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.skill) throw new Error("必须提供 --skill <skill 目录>");
  if (!args.pack) throw new Error("必须提供 --pack <含 case.yaml 的目录>");

  const skillDir = path.resolve(args.skill);
  const packDir = path.resolve(args.pack);

  const skill = loadSkill(skillDir, { strict: false });
  const pack = loadEvalPack(packDir, { expectedSkill: skill.name });
  const cases = pack.case.staticCases;
  const ids = cases.map((c) => String(c.id));
  const totalAssertions = cases.reduce((n, c) => n + (c.assertions?.length ?? 0), 0);

  process.stdout.write(`\nskill   ${skill.name}  (${skillDir})\n`);
  process.stdout.write(`pack    ${packDir}\n`);
  process.stdout.write(`case    ${path.basename(pack.case.source)}\n`);
  process.stdout.write(`cases   ${cases.length} 道手写题，${totalAssertions} 条断言\n\n`);

  // ── 预检 1：cases ──
  if (cases.length === 0) err("case", "static_cases 为空，没有可判的题");
  if (cases.length > 1) {
    warn("case", `${cases.length} 道题。约定是一 skill 一题，多题会把 pass_rate 摊薄`);
  }

  const seen = new Set();
  cases.forEach((c, i) => {
    const where = `case[${i}] ${c.id ?? "(无 id)"}`;
    if (!c.id) {
      err(where, "缺少 id。目录名与答卷配对都依赖它");
    } else {
      const id = String(c.id);
      if (seen.has(id)) err(where, `id 重复：${id}`);
      seen.add(id);
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
        warn(where, "id 建议用英文小写短横线，否则产物目录名会退化");
      }
    }
    if (!c.prompt || c.prompt.trim() === "") err(where, "prompt 为空");
    else if (META.test(c.prompt)) warn(where, "prompt 含元话语（如「根据 SKILL.md」）");
    else if (c.prompt.length > 400) warn(where, `prompt 偏长（${c.prompt.length} 字）`);

    const own = c.assertions ?? [];
    if (own.length === 0 && !c.expected_output) {
      err(where, "既没有 assertions 也没有 expected_output，pass_rate 会恒为 1");
    } else if (own.length > 6) {
      warn(where, `断言 ${own.length} 条，pass_rate 的分母就是它，别贪多`);
    }
    own.forEach((a, j) => checkAssertion(`${where}.assertions[${j}]`, a));

    if (own.length > 0) {
      const meta = c.assertion_meta ?? [];
      const attributed = meta.filter((m) => m && ((m.refs ?? []).length > 0 || m.label || m.id)).length;
      if (attributed === 0) {
        warn(where, "断言没有 label/refs，失败后只能人工比对，无法回指 SKILL.md");
      } else if (attributed < own.length) {
        warn(where, `${own.length} 条断言里只有 ${attributed} 条带 label/refs，其余失败后无法归因`);
      } else {
        note(where, `${own.length} 条断言全部带归因（label/refs）`);
      }
    }
  });

  // ── 预检 3：答卷 ──
  let outputs = new Map();
  let targetModel = "external-model";
  if (args.outputs) {
    const loaded = loadOutputs(args.outputs, ids);
    outputs = loaded.outputs;
    targetModel = loaded.targetModel;
    note("outputs", `${loaded.mode}模式，读到 ${outputs.size} 份答卷`);

    const missing = ids.filter((id) => !outputs.has(id));
    if (missing.length > 0) err("outputs", `缺少这些 case 的答卷：${missing.join(", ")}`);

    const extra = [...outputs.keys()].filter((id) => !ids.includes(id));
    if (extra.length > 0) warn("outputs", `有未使用的 key：${extra.join(", ")}`);

    for (const id of ids) {
      const text = outputs.get(id);
      if (text === undefined) continue;
      const len = text.trim().length;
      if (len === 0) {
        err(`outputs["${id}"]`, "答卷为空");
      } else if (len < 200) {
        warn(`outputs["${id}"]`, `答卷只有 ${len} 字，可能被截断或只是占位`);
      } else if (len > args.maxOutputChars) {
        err(`outputs["${id}"]`, `答卷 ${len} 字，超过上限 ${args.maxOutputChars}；小 judge 会溢出`);
      }
    }
  } else if (args.checkOnly) {
    warn("outputs", "未提供 --outputs，跳过答卷检查");
  } else {
    err("outputs", "判分必须提供 --outputs");
  }

  // ── 预检 3：judge 上下文预算 ──
  if (args.outputs && outputs.size > 0) {
    for (const c of cases) {
      const text = outputs.get(String(c.id));
      if (text === undefined) continue;
      const chars = (c.assertions ?? []).join("").length + text.length;
      const est = Math.ceil(chars / 1.4) + 900;
      if (est > args.tokenBudget) {
        warn(
          `budget ${c.id}`,
          `估算 ${est} tokens，超过预算 ${args.tokenBudget}（限 8k 上下文）。建议剪短答卷或减少断言`
        );
      }
    }
  }

  // ── 输出诊断 ──
  if (diag.length > 0) {
    process.stdout.write("预检\n");
    const counts = printDiagnostics();
    process.stdout.write(`\n合计：${counts.error} 个错误，${counts.warn} 个警告\n`);
    if (counts.error > 0 && !args.force) {
      process.stdout.write("存在错误，已中止。修好后重跑，或加 --force 强行判分。\n");
      process.exitCode = 1;
      return;
    }
  } else {
    process.stdout.write("预检：无问题\n");
  }

  if (args.checkOnly) {
    process.stdout.write("\n--check-only：未调用 judge。\n");
    return;
  }

  // ── 组装并判分 ──
  const buildRoot = path.join(HERE, ".build");
  mkdirSync(buildRoot, { recursive: true });
  const evalsJson = buildEvalsJson(skill.name, cases);
  const stagedDir = stageSkill(skillDir, skill.name, buildRoot, evalsJson);

  const apiKey = args.apiKey || process.env[args.apiKeyEnv] || "not-needed";
  const judge = new OpenAICompatibleProvider({
    providerName: "judge",
    baseUrl: args.baseUrl,
    apiKey,
    model: args.judgeModel,
  });

  // 判分只要求稳定 JSON：温度归零压随机性，json_object 让模型别把结构化结果
  // 埋在散文里（qwen2.5:7b 就栽在这上面，整轮被 fail-closed 成 0 分）。
  // 有的 OpenAI 兼容端点不认 response_format，用 --no-json-mode 关掉。
  const judgeParams = {
    temperature: 0,
    ...(args.jsonMode ? { response_format: { type: "json_object" } } : {}),
  };
  const replay = createReplayProvider({
    cases: cases.map((c) => ({ id: String(c.id), prompt: c.prompt })),
    outputs,
    model: targetModel,
  });

  const gradingPrompt = existsSync(path.resolve(args.gradingPrompt))
    ? readFileSync(path.resolve(args.gradingPrompt), "utf-8")
    : undefined;
  if (!gradingPrompt) warn("grading-prompt", `未找到 ${args.gradingPrompt}，将使用内置英文判卷开场白`);

  process.stdout.write(
    `\n开始判分：judge=${args.judgeModel} @ ${args.baseUrl}` +
      `${args.jsonMode ? "（json_object）" : ""}\n\n`
  );

  const result = await evaluateSkills({
    // 只扫 stagedDir 这一层：扫 .build 父目录会把上次残留的 skill 一起评了。
    root: stagedDir,
    workspace: path.resolve(args.workspace),
    baseline: false,
    target: { model: targetModel, provider: replay },
    judge: { model: args.judgeModel, provider: judge },
    judgeParams,
    judgeBaseUrl: args.baseUrl,
    concurrency: args.concurrency,
    workspaceLayout: "iteration",
    report: true,
    reportTitle: `${skill.name} · 答卷评测`,
    gradingPrompt,
    onEvent: args.quiet ? () => undefined : consoleReporter({ color: "auto" }),
  });

  printRunSummary(result.workspaceRoot);

  process.stdout.write(`\n迭代目录  ${result.workspaceRoot}\n`);
  if (result.reportPath) process.stdout.write(`HTML 报告 ${result.reportPath}\n`);
  process.stdout.write(
    JSON.stringify(
      { passed: result.passed, failed: result.failed, iteration: result.iteration },
      null,
      2
    ) + "\n"
  );

  process.exitCode = (result.failed ?? 0) > 0 ? 1 : 0;
}

main().catch((e) => {
  process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
});
