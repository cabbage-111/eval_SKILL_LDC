#!/usr/bin/env node
/**
 * bench/run-all.mjs — 一套判分标准，批量评多个 skill 的答卷。
 *
 * 它替你做三件事：
 *   1. 把 N 个 skill 目录「投影」成带 evals.json 的临时 skill（原目录零改动）
 *   2. 只跑 with_skill（baseline 恒为 false，不生成 without_skill）
 *   3. 把每个 skill 的流水汇总成一张跨 skill 对比表
 *
 * 用法：
 *   # 自检：不联网、不花钱，只验证链路通不通
 *   node bench/run-all.mjs --mock --skills-root ~/.workbuddy/skills
 *
 *   # 同一套题套到所有 skill，本地 ollama 判卷
 *   OPENAI_API_KEY=ollama node bench/run-all.mjs \
 *     --mode shared --skills-root ~/.workbuddy/skills \
 *     --judge-model qwen2.5-14b-16k --base-url http://localhost:11434/v1 --api-key-env OPENAI_API_KEY
 *
 *   # 只评已有答卷（不跑 target）
 *   node bench/run-all.mjs --outputs ./outputs.json --judge-model ... --base-url ...
 *
 *   # 只做准备，看看会发什么 prompt，不花钱
 *   node bench/run-all.mjs --mode shared --prepare
 *
 * 产物：<workspace>/iteration-N/<skill>/eval-<n>/with_skill/ 、report/index.html、summary.md
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  OpenAICompatibleProvider,
  consoleReporter,
  createStaticProvider,
  discoverSkills,
  evaluateSkills,
  loadSkill,
} from "../dist/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");

// ─── 参数 ────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = {
    skillsRoot: path.join(os.homedir(), ".workbuddy", "skills"),
    skills: undefined,
    cases: path.join(HERE, "cases.json"),
    rubric: path.join(HERE, "rubric.json"),
    mode: "per-skill", // shared | per-skill
    workspace: path.join(REPO, "bench-runs"),
    targetModel: "qwen2.5-7b-16k",
    judgeModel: "qwen2.5-14b-16k",
    baseUrl: process.env.OPENAI_BASE_URL ?? "http://localhost:11434/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    gradingPrompt: path.join(REPO, "benchmarks", "judge-prompt.md"),
    reportTitle: "Skill benchmark",
    concurrency: 2,
    outputs: undefined,
    mock: false,
    prepare: false,
    quiet: false,
    report: true,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} 缺少参数值`);
      return v;
    };
    switch (a) {
      case "--skills-root": args.skillsRoot = next(); break;
      case "--skills": args.skills = next().split(",").map((s) => s.trim()).filter(Boolean); break;
      case "--cases": args.cases = next(); break;
      case "--rubric": args.rubric = next(); break;
      case "--mode": args.mode = next(); break;
      case "--workspace": args.workspace = next(); break;
      case "--target-model": args.targetModel = next(); break;
      case "--judge-model": args.judgeModel = next(); break;
      case "--base-url": args.baseUrl = next(); break;
      case "--api-key-env": args.apiKeyEnv = next(); break;
      case "--grading-prompt": args.gradingPrompt = next(); break;
      case "--report-title": args.reportTitle = next(); break;
      case "--concurrency": args.concurrency = Number.parseInt(next(), 10); break;
      case "--outputs": args.outputs = next(); break;
      case "--mock": args.mock = true; break;
      case "--prepare": args.prepare = true; break;
      case "--quiet": args.quiet = true; break;
      case "--no-report": args.report = false; break;
      case "-h":
      case "--help":
        process.stdout.write(readFileSync(new URL(import.meta.url), "utf-8").split("*/")[0]);
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数：${a}`);
    }
  }

  if (!["shared", "per-skill"].includes(args.mode)) {
    throw new Error(`--mode 只能是 shared 或 per-skill，收到 ${args.mode}`);
  }
  return args;
}

// ─── 题与标准 ────────────────────────────────────────────────────────────────

function readJson(filePath, label) {
  if (!existsSync(filePath)) throw new Error(`找不到${label}：${filePath}`);
  try {
    return JSON.parse(readFileSync(filePath, "utf-8"));
  } catch (err) {
    throw new Error(`${label} 不是合法 JSON：${filePath}\n${err.message}`);
  }
}

function normalizeCases(list, where) {
  if (!Array.isArray(list)) throw new Error(`${where} 必须是数组`);
  return list.map((entry, i) => {
    if (!entry || typeof entry !== "object") throw new Error(`${where}[${i}] 必须是对象`);
    if (typeof entry.prompt !== "string" || entry.prompt.trim() === "") {
      throw new Error(`${where}[${i}] 缺少 prompt`);
    }
    const id = entry.id !== undefined ? String(entry.id) : `case-${i + 1}`;
    return {
      id,
      name: typeof entry.name === "string" ? entry.name : id,
      prompt: entry.prompt,
      expected_output: typeof entry.expected_output === "string" ? entry.expected_output : undefined,
      assertions: Array.isArray(entry.assertions)
        ? entry.assertions.filter((x) => typeof x === "string" && x.trim())
        : undefined,
      files: Array.isArray(entry.files) ? entry.files.filter((x) => typeof x === "string") : undefined,
    };
  });
}

function casesForSkill(skillName, casesFile, mode) {
  if (mode === "shared") return normalizeCases(casesFile.shared ?? [], "cases.shared");
  const entry = casesFile.skills?.[skillName];
  if (entry === undefined) return undefined;
  return normalizeCases(entry, `cases.skills["${skillName}"]`);
}

function buildEvalsJson(skillName, skillCases, sharedAssertions, judgeTemperature) {
  return {
    skill_name: skillName,
    // 共用标准走 defaults，单例断言跟在自己用例后面——由 run-eval 的 mergeAssertions 合并去重
    defaults: {
      judge: { params: { temperature: judgeTemperature } },
      assertions: sharedAssertions,
    },
    evals: skillCases.map((c) => {
      // 名字会被 slugify 成目录名；中文名 slug 为空会退化成 eval-1、eval-2，所以只在有 ASCII 时才传 name
      const out = { id: c.id, prompt: c.prompt };
      if (c.name && /[a-z0-9]/i.test(c.name)) out.name = c.name;
      if (c.expected_output) out.expected_output = c.expected_output;
      if (c.files) out.files = c.files;
      if (c.assertions) out.assertions = c.assertions;
      return out;
    }),
  };
}

// ─── 投影：把 skill 目录变成带 evals 的临时 skill ────────────────────────────

function stageSkill(skillDir, skillName, stagingRoot, evalsJson) {
  const outDir = path.join(stagingRoot, skillName);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  // 只软链内容文件，不复制——原 skill 目录保持干净，改一处两边同步
  for (const entry of ["SKILL.md", "references", "scripts", "assets"]) {
    const src = path.join(skillDir, entry);
    if (!existsSync(src)) continue;
    symlinkSync(src, path.join(outDir, entry));
  }

  mkdirSync(path.join(outDir, "evals"), { recursive: true });
  writeFileSync(path.join(outDir, "evals", "evals.json"), `${JSON.stringify(evalsJson, null, 2)}\n`, "utf-8");

  // 用例自带的附件仍按原 skill 的 evals/files 解析
  const filesDir = path.join(skillDir, "evals", "files");
  if (existsSync(filesDir)) symlinkSync(filesDir, path.join(outDir, "evals", "files"));

  return outDir;
}

// ─── providers ───────────────────────────────────────────────────────────────

function openAIProvider(name, model, args) {
  const apiKey = process.env[args.apiKeyEnv] || "not-needed";
  return new OpenAICompatibleProvider({ providerName: name, baseUrl: args.baseUrl, apiKey, model });
}

function skillNameFromSystem(system) {
  const m = /<skill name="([^"]+)"/.exec(system ?? "");
  return m ? m[1] : undefined;
}

/**
 * 回放 provider：不发任何 target 请求，按 (skill, evalId) 取已有答卷。
 * outputs.json 支持两种形态：
 *   平铺   { "case-1": "文本" }                      —— 只有一个 skill 时
 *   分组   { "<skill>": { "case-1": "文本|{text}|{file}" } }
 */
function createReplayProvider({ outputs, evalsBySkill, model }) {
  function pick(skillName, prompt) {
    const table = outputs[skillName] ?? (outputs.outputs?.[skillName]) ?? outputs;
    const evals = evalsBySkill[skillName] ?? [];
    const hit = [...evals]
      .sort((a, b) => (b.prompt?.length ?? 0) - (a.prompt?.length ?? 0))
      .find((e) => e.prompt && prompt.includes(e.prompt));
    if (!hit) return { error: `replay：skill ${skillName} 找不到匹配的 prompt` };
    const value = table?.[hit.id];
    if (value === undefined) return { error: `replay：${skillName} 缺少 eval id "${hit.id}" 的输出` };
    if (typeof value === "string") return { output: value };
    if (value && typeof value.text === "string") return { output: value.text };
    if (value && typeof value.file === "string") {
      return { output: readFileSync(path.resolve(outputs.__dir ?? ".", value.file), "utf-8") };
    }
    return { error: `replay：${skillName}.${hit.id} 既不是文本也不是 {text}|{file}` };
  }

  const wrap = (r) => ({
    provider: "replay",
    model,
    output: r.output ?? "",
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
      return wrap({ error: "replay provider 只支持 completeChat" });
    },
    async completeChat({ system, user }) {
      const skillName = skillNameFromSystem(system) ?? Object.keys(evalsBySkill)[0];
      return wrap(pick(skillName, user));
    },
  };
}

/** 自检用 judge：从判卷 prompt 里抓断言列表，全部判 PASS。不产生真实分数。 */
function createMockJudge() {
  function extract(prompt) {
    const i = prompt.indexOf("Assertions:");
    if (i < 0) return [];
    const rest = prompt.slice(i + "Assertions:".length);
    const j = rest.indexOf("\nModel output:");
    const block = j >= 0 ? rest.slice(0, j) : rest;
    try {
      const arr = JSON.parse(block.trim());
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  const respond = (prompt) => ({
    provider: "mock-judge",
    model: "mock-judge",
    output: JSON.stringify({
      assertion_results: extract(prompt).map((text) => ({
        text: String(text),
        passed: true,
        evidence: "MOCK — 自检占位，不构成真实判分",
      })),
      summary: { passed: 0, failed: 0, total: 0, pass_rate: 0 },
    }),
    latencyMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
  });

  return {
    name: "mock-judge",
    model: "mock-judge",
    capabilities: { systemRole: true },
    async complete(prompt) {
      return respond(prompt);
    },
    async completeChat({ user }) {
      return respond(user);
    },
  };
}

// ─── 汇总 ────────────────────────────────────────────────────────────────────

function collectSkillStats(skillDir) {
  const evals = [];
  let passed = 0;
  let total = 0;
  let durationMs = 0;
  let tokens = 0;

  if (!existsSync(skillDir)) return { evals, passed, total, durationMs, tokens };

  for (const entry of readdirSync(skillDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("eval-")) continue;
    const runDir = path.join(skillDir, entry.name, "with_skill");
    const gradingPath = path.join(runDir, "grading.json");
    if (!existsSync(gradingPath)) continue;

    let grading;
    try {
      grading = JSON.parse(readFileSync(gradingPath, "utf-8"));
    } catch {
      continue;
    }
    const timingPath = path.join(runDir, "timing.json");
    const timing = existsSync(timingPath) ? JSON.parse(readFileSync(timingPath, "utf-8")) : {};
    const s = grading.summary ?? { passed: 0, failed: 0, total: 0, pass_rate: 0 };

    passed += s.passed ?? 0;
    total += s.total ?? 0;
    durationMs += timing.duration_ms ?? 0;
    tokens += timing.total_tokens ?? 0;
    evals.push({ slug: entry.name, passed: s.passed ?? 0, total: s.total ?? 0, passRate: s.pass_rate ?? 0 });
  }

  return { evals, passed, total, durationMs, tokens };
}

function buildSummary({ result, args, iterationDir }) {
  const rows = result.skills.map((s) => {
    const stats = collectSkillStats(path.dirname(s.benchmarkPath));
    const assertionRate = stats.total === 0 ? 0 : stats.passed / stats.total;
    const caseMean = stats.evals.length === 0
      ? 0
      : stats.evals.reduce((sum, e) => sum + e.passRate, 0) / stats.evals.length;
    return {
      skill: s.skill,
      slug: s.slug,
      cases: stats.evals.length,
      passed: stats.passed,
      total: stats.total,
      assertionRate,
      caseMean,
      durationMs: stats.durationMs,
      tokens: stats.tokens,
      evals: stats.evals,
    };
  });

  const pct = (v) => `${(v * 100).toFixed(1)}%`;
  const lines = [
    `# ${args.reportTitle} — iteration-${result.iteration ?? "?"}`,
    "",
    `- target：${args.mock ? "mock-target（自检）" : args.targetModel}`,
    `- judge：${args.mock ? "mock-judge（自检，分数无意义）" : args.judgeModel}`,
    `- 模式：${args.mode}`,
    `- baseline：off（只跑 with_skill，没有 without_skill 对照组）`,
    `- 生成时间：${new Date().toISOString()}`,
    "",
    "| skill | 用例 | 断言通过 | 断言通过率 | 用例均分 | 耗时(s) | tokens |",
    "|---|---|---|---|---|---|---|",
    ...rows.map(
      (r) =>
        `| ${r.skill} | ${r.cases} | ${r.passed}/${r.total} | ${pct(r.assertionRate)} | ${pct(r.caseMean)} | ${(r.durationMs / 1000).toFixed(1)} | ${r.tokens} |`
    ),
    "",
    "> 断言通过率 = 通过断言数 / 总断言数（断言加权）；用例均分 = 每个用例 pass_rate 的平均（用例等权）。",
    "> 两者口径不同，差距大说明用例的断言条数不均衡。",
    "",
    `报告：${result.reportPath ?? "（未生成）"}`,
    "",
  ];

  const payload = {
    iteration: result.iteration,
    generatedAt: new Date().toISOString(),
    mode: args.mode,
    baseline: false,
    target: args.mock ? "mock-target" : args.targetModel,
    judge: args.mock ? "mock-judge" : args.judgeModel,
    skills: rows,
  };

  writeFileSync(path.join(iterationDir, "summary.json"), `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
  writeFileSync(path.join(iterationDir, "summary.md"), lines.join("\n"), "utf-8");
  return { rows, markdown: lines.join("\n") };
}

// ─── main ────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const casesFile = readJson(args.cases, "题库");
  const rubric = readJson(args.rubric, "判分标准");
  const sharedAssertions = Array.isArray(rubric.assertions) ? rubric.assertions.filter((x) => typeof x === "string") : [];
  if (sharedAssertions.length === 0) throw new Error("rubric.json 里没有 assertions，判分会退化成空 rubric（pass_rate 恒为 1）");

  const refs = discoverSkills(args.skillsRoot, {}).filter(
    (ref) => !args.skills || args.skills.includes(ref.name)
  );
  if (refs.length === 0) throw new Error(`在 ${args.skillsRoot} 下没找到任何 SKILL.md`);

  const stagingRoot = path.join(args.workspace, ".staging");
  rmSync(stagingRoot, { recursive: true, force: true });
  mkdirSync(stagingRoot, { recursive: true });

  const staged = [];
  const skipped = [];
  const evalsBySkill = {};

  for (const ref of refs) {
    const skill = loadSkill(ref.dir);
    const skillCases = casesForSkill(skill.name, casesFile, args.mode);
    if (!skillCases || skillCases.length === 0) {
      skipped.push({ name: skill.name, reason: args.mode === "per-skill" ? "cases.json 里没给它出题" : "题库为空" });
      continue;
    }
    const evalsJson = buildEvalsJson(skill.name, skillCases, sharedAssertions, 0);
    stageSkill(ref.dir, skill.name, stagingRoot, evalsJson);
    evalsBySkill[skill.name] = skillCases;
    staged.push({ name: skill.name, dir: ref.dir, cases: skillCases });
  }

  process.stderr.write(`准备：${staged.length} 个 skill 参评，${skipped.length} 个跳过\n`);
  for (const s of staged) {
    process.stderr.write(`  ✓ ${s.name} — ${s.cases.length} 个用例：${s.cases.map((c) => c.id).join(", ")}\n`);
  }
  for (const s of skipped) {
    process.stderr.write(`  - 跳过 ${s.name}（${s.reason}）\n`);
  }

  if (staged.length === 0) throw new Error("没有任何 skill 可评。用 --mode shared 可以先用同一套题跑通。");
  if (args.prepare) {
    process.stderr.write(`\n已生成 staging：${stagingRoot}\n（--prepare 模式，未调用任何模型）\n`);
    return;
  }

  const gradingPrompt = existsSync(args.gradingPrompt)
    ? readFileSync(args.gradingPrompt, "utf-8")
    : undefined;
  if (!gradingPrompt) process.stderr.write(`提示：没找到判卷立场文件 ${args.gradingPrompt}，使用内置英文 prompt\n`);

  let target;
  let judge;
  if (args.mock) {
    target = createStaticProvider("（mock 输出，仅用于自检链路）", { provider: "mock-target", model: "mock-target" });
    judge = createMockJudge();
  } else if (args.outputs) {
    const raw = readJson(args.outputs, "答卷");
    const outputs = { ...raw, __dir: path.dirname(path.resolve(args.outputs)) };
    const targetModel = raw.targetModel ?? "external-model";
    target = createReplayProvider({ outputs, evalsBySkill, model: targetModel });
    judge = openAIProvider("judge", args.judgeModel, args);
    args.targetModel = targetModel;
  } else {
    target = openAIProvider("target", args.targetModel, args);
    judge = openAIProvider("judge", args.judgeModel, args);
  }

  const result = await evaluateSkills({
    root: stagingRoot,
    workspace: path.resolve(args.workspace),
    baseline: false, // ← 关键：只跑 with_skill
    target: { model: target.model, provider: target },
    judge: { model: judge.model, provider: judge },
    targetParams: { temperature: 0 },
    judgeParams: { temperature: 0 },
    gradingPrompt,
    concurrency: args.concurrency,
    workspaceLayout: "iteration",
    strict: false,
    report: args.report,
    reportTitle: args.reportTitle,
    onEvent: args.quiet ? () => undefined : consoleReporter(),
  });

  const iterationDir = path.join(result.workspaceRoot);
  const { markdown } = buildSummary({ result, args, iterationDir });

  process.stdout.write(`\n${markdown}\n`);
  process.stdout.write(`summary.md   ${path.join(iterationDir, "summary.md")}\n`);
  process.stdout.write(`summary.json ${path.join(iterationDir, "summary.json")}\n`);
  if (result.reportPath) process.stdout.write(`report       ${result.reportPath}\n`);

  process.exitCode = result.failed > 0 ? 1 : 0;
}

main().catch((err) => {
  process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
