#!/usr/bin/env node
/**
 * grade-existing.mjs — 只评测「已经生成好的输出」，不调用 target 模型。
 *
 * 用途：你已经在别的 LLM（网页版、Claude、GPT、公司内部模型……）上跑出了答案，
 * 只想让 agent-skills-eval 用断言去评析这些答案，产出标准的 grading.json /
 * benchmark.json / HTML 报告。
 *
 * 数据流：
 *   outputs.json 里的文本  ──(static provider，零网络)──▶  with_skill 侧的 output
 *                                                              │
 *                                                     judge 模型（唯一一次 LLM 调用）
 *                                                              ▼
 *                                                    grading.json + report
 *
 * 用法：
 *   node grade-existing.mjs \
 *     --skill ./my-skill \
 *     --outputs ./outputs.json \
 *     --judge-model qwen2.5:7b-instruct \
 *     --base-url http://localhost:11434/v1
 *
 * outputs.json 格式（key = evals.json 里的 id）：
 *   {
 *     "targetModel": "claude-sonnet-4.5 (web)",
 *     "outputs": {
 *       "top-revenue-month": "outs/answer.md",
 *       "second-case": { "text": "直接内联的答案文本" }
 *     }
 *   }
 *
 * 路径相对 outputs.json 所在目录解析。
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  OpenAICompatibleProvider,
  consoleReporter,
  evaluateSkills,
  loadSkill,
} from "./dist/index.js";

function parseArgs(argv) {
  const args = {
    skill: undefined,
    outputs: undefined,
    workspace: "./agent-skills-workspace",
    judgeModel: undefined,
    baseUrl: process.env.OPENAI_BASE_URL,
    apiKeyEnv: "OPENAI_API_KEY",
    reportTitle: undefined,
    reportOutput: undefined,
    gradingPrompt: undefined,
    concurrency: 4,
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
      case "--outputs": args.outputs = next(); break;
      case "--workspace": args.workspace = next(); break;
      case "--judge-model": args.judgeModel = next(); break;
      case "--base-url": args.baseUrl = next(); break;
      case "--api-key-env": args.apiKeyEnv = next(); break;
      case "--report-title": args.reportTitle = next(); break;
      case "--report-output": args.reportOutput = next(); break;
      case "--grading-prompt": args.gradingPrompt = next(); break;
      case "--concurrency": args.concurrency = Number.parseInt(next(), 10); break;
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

/**
 * 把 outputs.json 读成 { evalId: 文本 }，并把相对路径解析成绝对路径。
 */
function loadOutputs(outputsPath) {
  const abs = path.resolve(outputsPath);
  const dir = path.dirname(abs);
  const manifest = JSON.parse(readFileSync(abs, "utf-8"));

  const raw = manifest.outputs ?? manifest;
  const resolved = new Map();

  for (const [id, value] of Object.entries(raw)) {
    if (id === "targetModel") continue;
    if (typeof value === "string") {
      // 字符串：先当文件路径试，不存在就当内联文本
      const candidate = path.resolve(dir, value);
      let text;
      try {
        text = readFileSync(candidate, "utf-8");
      } catch {
        text = value;
      }
      resolved.set(String(id), text);
    } else if (value && typeof value === "object" && typeof value.text === "string") {
      resolved.set(String(id), value.text);
    } else if (value && typeof value === "object" && typeof value.file === "string") {
      resolved.set(String(id), readFileSync(path.resolve(dir, value.file), "utf-8"));
    } else {
      throw new Error(`outputs["${id}"] 既不是文本、文件路径，也不是 {text} / {file}`);
    }
  }

  return {
    targetModel: manifest.targetModel ?? "external-model",
    outputs: resolved,
  };
}

/**
 * 静态 provider：不做任何网络请求，只按 prompt 回放已有输出。
 *
 * 用 completeChat 而不是 complete，是因为它在 capabilities.systemRole 为真时
 * 能拿到「未拼装」的 user 文本（不含 SKILL.md 的 system 部分），匹配更稳。
 * 附件仍会被 inlineFiles 拼进 user，所以用 includes 匹配而不是全等。
 */
function createReplayProvider({ evals, outputs, model }) {
  const ordered = [...evals].sort((a, b) => (b.prompt?.length ?? 0) - (a.prompt?.length ?? 0));

  function matchEval(user) {
    return ordered.find((e) => e.prompt && user.includes(e.prompt));
  }

  function build(user) {
    const evalCase = matchEval(user);
    if (!evalCase) {
      return {
        output: "",
        error: "replay provider 找不到与本次 prompt 匹配的 eval，请检查 outputs.json 的 key",
      };
    }
    const key = String(evalCase.id);
    const text = outputs.get(key);
    if (text === undefined) {
      return { output: "", error: `outputs.json 缺少 eval id "${key}" 的输出` };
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

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!args.skill) throw new Error("必须提供 --skill <skill 目录>");
  if (!args.outputs) throw new Error("必须提供 --outputs <outputs.json>");

  const skillDir = path.resolve(args.skill);
  const skill = loadSkill(skillDir);

  if (skill.evals.length === 0) {
    throw new Error(`${skillDir} 下没有 evals/evals.json 用例，无法评测`);
  }

  const { targetModel, outputs } = loadOutputs(args.outputs);

  // 提前做完整性检查，避免跑一半才发现缺输出
  const missing = skill.evals
    .filter((e) => !outputs.has(String(e.id)))
    .map((e) => String(e.id));
  if (missing.length > 0) {
    throw new Error(
      `outputs.json 缺少这些 eval 的输出：${missing.join(", ")}\n` +
        `evals.json 里的 id 有：${skill.evals.map((e) => String(e.id)).join(", ")}`
    );
  }

  const extra = [...outputs.keys()].filter(
    (id) => !skill.evals.some((e) => String(e.id) === id)
  );
  if (extra.length > 0) {
    process.stderr.write(`提示：outputs.json 里有未使用的 key：${extra.join(", ")}\n`);
  }

  // judge 是唯一真正联网的一环
  if (!args.judgeModel) throw new Error("必须提供 --judge-model（评卷模型）");
  if (!args.baseUrl) throw new Error("必须提供 --base-url 或设置 OPENAI_BASE_URL");

  const apiKey = process.env[args.apiKeyEnv] || "not-needed";
  const judge = new OpenAICompatibleProvider({
    providerName: "judge",
    baseUrl: args.baseUrl,
    apiKey,
    model: args.judgeModel,
  });

  const target = createReplayProvider({
    evals: skill.evals,
    outputs,
    model: targetModel,
  });

  let gradingPrompt;
  if (args.gradingPrompt) {
    gradingPrompt = readFileSync(path.resolve(args.gradingPrompt), "utf-8");
  }

  const result = await evaluateSkills({
    root: skillDir,
    workspace: path.resolve(args.workspace),
    baseline: false, // 只有一个「已被评测」的答案，没有对照组
    target: { model: targetModel, provider: target },
    judge: { model: args.judgeModel, provider: judge },
    concurrency: args.concurrency,
    workspaceLayout: "iteration",
    report: true,
    reportTitle: args.reportTitle,
    reportOutput: args.reportOutput,
    gradingPrompt,
    onEvent: args.quiet ? () => undefined : consoleReporter(),
  });

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.failed > 0 ? 1 : 0;
}

main().catch((err) => {
  process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
