#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { loadConfigFile, type AgentSkillsEvalConfig } from "./config.js";
import { consoleReporter } from "./console-reporter.js";
import { evaluateSkills } from "./evaluate-skills.js";
import { evaluatePackedSkill } from "./packed-eval.js";
import { jsonlReporter, type JsonlReporter } from "./jsonl-reporter.js";
import { BUILTIN_CLOUD_DEFAULT, describeModel, resolveModel } from "./model-config.js";
import { OpenAICompatibleProvider } from "./openai-compatible-provider.js";

interface CliOptions {
  config?: string;
  workspace?: string;
  baseline?: boolean;
  target?: string;
  judge?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  targetEndpoint?: string;
  judgeEndpoint?: string;
  targetBackend?: string;
  judgeBackend?: string;
  include?: string[];
  exclude?: string[];
  evalId?: string[];
  concurrency?: string;
  report?: boolean;
  color?: boolean;
  verbose?: boolean;
  layout?: "iteration" | "flat";
  strict?: boolean;
  logFormat?: "pretty" | "jsonl" | "silent";
  logFile?: string;
  reportTitle?: string;
  reportOutput?: string;
  gradingPrompt?: string;
  evalPack?: string;
}

function list(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function parseBackendFlag(
  value: string | undefined,
  flag: string
): "local" | "cloud" | undefined {
  if (value === undefined) return undefined;
  if (value === "local" || value === "cloud") return value;
  throw new Error(`${flag} must be "local" or "cloud"`);
}

function reportEnabled(report: AgentSkillsEvalConfig["report"]): boolean | undefined {
  if (report === undefined) return undefined;
  if (typeof report === "boolean") return report;
  return report.enabled;
}

function reportTitle(report: AgentSkillsEvalConfig["report"]): string | undefined {
  return typeof report === "object" && report ? report.title : undefined;
}

function reportOutput(report: AgentSkillsEvalConfig["report"]): string | undefined {
  return typeof report === "object" && report ? report.output : undefined;
}

async function main(): Promise<void> {
  const program = new Command();
  program
    .name("agent-skills-eval")
    .description("Evaluate agentskills.io-style skills and write portable benchmark artifacts")
    .argument("[root]", "Directory to scan for SKILL.md files", ".")
    .option("--config <path>", "YAML or JSON config file")
    .option("--workspace <path>", "Workspace directory for artifacts")
    .option("--baseline", "Run both with_skill and without_skill modes")
    .option("--target <model>", "Target model name")
    .option("--judge <model>", "Judge model name; defaults to --target")
    .option("--base-url <url>", "OpenAI-compatible API base URL")
    .option("--api-key-env <name>", "Environment variable containing the API key")
    .option("--target-endpoint <name>", "Endpoint name for the target model (from config endpoints)")
    .option("--judge-endpoint <name>", "Endpoint name for the judge model (from config endpoints)")
    .option("--target-backend <kind>", "Target backend: local or cloud")
    .option("--judge-backend <kind>", "Judge backend: local or cloud")
    .option("--include <glob>", "Include skill relPath glob", list, [])
    .option("--exclude <glob>", "Exclude skill relPath glob", list, [])
    .option("--eval-id <id>", "Run only eval cases with this id", list, [])
    .option("--concurrency <number>", "Eval cases to run in parallel")
    .option("--report", "Generate the static HTML report")
    .option("--no-report", "Skip HTML report generation")
    .option("--no-color", "Disable ANSI color")
    .option("--verbose", "Print full prompts, outputs, and judge prompts")
    .option("--layout <layout>", "Artifact layout: iteration or flat")
    .option("--strict", "Validate SKILL.md against agentskills.io before running")
    .option("--log-format <format>", "Logging format: pretty, jsonl, or silent")
    .option("--log-file <path>", "Write JSONL event logs to a file")
    .option("--report-title <title>", "HTML report title")
    .option("--report-output <path>", "HTML report output directory")
    .option("--grading-prompt <path>", "File with a custom judge grading preamble")
    .option("--eval-pack <dir>", "Directory holding the skill's hand-written case file");

  program.parse(process.argv);
  const opts = program.opts<CliOptions>();
  const config = opts.config ? loadConfigFile(opts.config) : {};
  const root = program.args[0] !== undefined && program.args[0] !== "." ? program.args[0] : config.root ?? ".";
  const workspace = opts.workspace ?? config.workspace ?? "./agent-skills-workspace";
  // Cloud by default. With no config file the run lands on a hosted API, and
  // the startup banner says so — it must never quietly use a local server.
  const targetModel = opts.target ?? config.target ?? BUILTIN_CLOUD_DEFAULT.model;
  const judgeModel = opts.judge ?? config.judge ?? targetModel;
  const include = opts.include && opts.include.length > 0 ? opts.include : config.include;
  const exclude = opts.exclude && opts.exclude.length > 0 ? opts.exclude : config.exclude;
  const evalIds = opts.evalId && opts.evalId.length > 0 ? opts.evalId : config.evalIds;
  const concurrency = opts.concurrency !== undefined
    ? Number.parseInt(opts.concurrency, 10)
    : config.concurrency ?? 4;
  const layout = opts.layout ?? config.layout ?? "iteration";
  const strict = opts.strict ?? config.strict ?? false;
  const enabledReport = opts.report ?? reportEnabled(config.report) ?? true;
  const title = opts.reportTitle ?? reportTitle(config.report);
  const output = opts.reportOutput ?? reportOutput(config.report);
  const logFormat = opts.logFormat ?? config.logging?.format ?? "pretty";
  const logFile = opts.logFile ?? config.logging?.file;
  const verbose = opts.verbose ?? config.logging?.verbose ?? false;
  const color = opts.color ?? config.logging?.color ?? "auto";
  let gradingPrompt = config.gradingPrompt;
  if (opts.gradingPrompt) {
    const promptPath = path.resolve(opts.gradingPrompt);
    if (!existsSync(promptPath)) {
      throw new Error(`--grading-prompt file not found: ${promptPath}`);
    }
    gradingPrompt = readFileSync(promptPath, "utf-8");
  }

  const evalPack = opts.evalPack ?? config.evalPack;

  // A single skill folder is recognised by SKILL.md sitting directly at the
  // root. That mode requires an external eval pack, because the whole point is
  // that the question lives outside the skill.
  const rootPath = path.resolve(root);
  const isSingleSkill = existsSync(path.join(rootPath, "SKILL.md"));
  if (isSingleSkill && !evalPack) {
    throw new Error(
      `检测到单个 skill 目录（${rootPath}/SKILL.md），但没给 --eval-pack。\n` +
        "单个 skill 的题目来自外部 eval 包（含 case.yaml），请补上：--eval-pack <含 case.yaml 的目录>\n" +
        "或者把 root 指向一个包含多个 skill 的目录，走原有的 evals.json 模式。"
    );
  }
  if (!isSingleSkill && evalPack) {
    throw new Error(
      `--eval-pack 只用于单个 skill 目录，但 ${rootPath} 不是 skill 目录（没有 SKILL.md）。\n` +
        "要评多个 skill，请直接用各自的 evals.json。"
    );
  }

  // Each role resolves its own connection. The judge can sit on a hosted API
  // while the target stays on a local server, and either can be repointed for
  // one run without touching the config file.
  const sharedOverrides = { baseUrl: opts.baseUrl, apiKeyEnv: opts.apiKeyEnv };
  const resolvedTarget = resolveModel({
    ref: targetModel,
    config,
    role: "target",
    overrides: {
      ...sharedOverrides,
      endpoint: opts.targetEndpoint,
      backend: parseBackendFlag(opts.targetBackend, "--target-backend"),
    },
  });
  const resolvedJudge = resolveModel({
    ref: judgeModel,
    config,
    role: "judge",
    overrides: {
      ...sharedOverrides,
      endpoint: opts.judgeEndpoint,
      backend: parseBackendFlag(opts.judgeBackend, "--judge-backend"),
    },
  });

  // stderr, not stdout: which endpoint was used is diagnostics, and stdout
  // carries the run's own output in non-pretty modes.
  if (logFormat === "pretty") {
    // Print the config path, not just the resolved model: with several configs
    // in the repo, "which file did this run actually read" must be answerable
    // from the run itself, not from shell history.
    const configLabel = opts.config ? path.resolve(opts.config) : "(no --config, built-in defaults)";
    process.stderr.write(
      `config: ${configLabel}\n` +
        `target: ${describeModel(resolvedTarget)}\n` +
        `judge:  ${describeModel(resolvedJudge)}\n`
    );
  }

  if (layout !== "iteration" && layout !== "flat") {
    throw new Error('--layout must be "iteration" or "flat"');
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("--concurrency must be a positive integer");
  }
  if (logFormat !== "pretty" && logFormat !== "jsonl" && logFormat !== "silent") {
    throw new Error('--log-format must be "pretty", "jsonl", or "silent"');
  }

  const target = new OpenAICompatibleProvider({
    providerName: resolvedTarget.providerName,
    baseUrl: resolvedTarget.baseUrl,
    apiKey: resolvedTarget.apiKey,
    model: resolvedTarget.model,
    maxTokens: resolvedTarget.maxTokens,
    temperature: resolvedTarget.temperature,
    extraHeaders: resolvedTarget.headers,
    timeoutMs: resolvedTarget.timeoutMs,
    retry: resolvedTarget.retry,
  });
  const judge = new OpenAICompatibleProvider({
    providerName: resolvedJudge.providerName,
    baseUrl: resolvedJudge.baseUrl,
    apiKey: resolvedJudge.apiKey,
    model: resolvedJudge.model,
    maxTokens: resolvedJudge.maxTokens,
    temperature: resolvedJudge.temperature,
    extraHeaders: resolvedJudge.headers,
    timeoutMs: resolvedJudge.timeoutMs,
    retry: resolvedJudge.retry,
  });

  let closeReporter: (() => Promise<void>) | undefined;
  let onEvent;
  if (logFormat === "pretty") {
    onEvent = consoleReporter({
      color,
      verbose,
      snippetLength: config.logging?.snippetLength,
    });
  } else if (logFormat === "jsonl") {
    const reporter: JsonlReporter = jsonlReporter({ file: logFile });
    onEvent = reporter.onEvent;
    closeReporter = reporter.close;
  } else {
    onEvent = () => undefined;
  }

  try {
    if (isSingleSkill && evalPack) {
      const result = await evaluatePackedSkill({
        skillDir: rootPath,
        evalPackDir: evalPack,
        workspace,
        target: { model: resolvedTarget.model, provider: target },
        judge: { model: resolvedJudge.model, provider: judge },
        baseline: opts.baseline ?? config.baseline ?? false,
        concurrency,
        workspaceLayout: layout,
        strict,
        report: enabledReport,
        reportTitle: title,
        reportOutput: output,
        gradingPrompt,
        targetParams: config.targetParams,
        judgeParams: config.judgeParams,
        onEvent,
      });

      // Progress goes to stderr so stdout stays a single parseable JSON result.
      process.stderr.write(
        `\n手写 case：${result.cases.count} 道（${result.cases.ids.join(", ")}），来源 ${result.evalPack.case}\n`
      );

      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      process.exitCode = result.evaluation.failed > 0 ? 1 : 0;
      return;
    }

    const result = await evaluateSkills({
      root,
      workspace,
      baseline: opts.baseline ?? config.baseline ?? false,
      target: { model: resolvedTarget.model, provider: target },
      judge: { model: resolvedJudge.model, provider: judge },
      include,
      exclude,
      evalIds,
      concurrency,
      report: enabledReport,
      reportTitle: title,
      reportOutput: output,
      workspaceLayout: layout,
      strict,
      targetParams: config.targetParams,
      judgeParams: config.judgeParams,
      gradingPrompt,
      onEvent,
    });

    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.failed > 0 ? 1 : 0;
  } finally {
    await closeReporter?.();
  }
}

main().catch((err) => {
  process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
