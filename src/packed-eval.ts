import { cpSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Provider } from "./provider.js";
import type { AgentSkillsEval, SkillsEvent } from "./types.js";
import { evaluateSkills, type EvaluateSkillsResult } from "./evaluate-skills.js";
import { loadEvalPack } from "./eval-pack.js";
import { loadSkill } from "./skill.js";
import { slugify } from "./fs-utils.js";

/**
 * Single-skill evaluation driven by an external hand-written case.
 *
 * The skill directory is never modified. A throwaway staging directory symlinks
 * the content files (`SKILL.md`, `references/`, `assets/`, `scripts/`) and
 * writes an `evals/evals.json` built from the pack's case next to them. The rest
 * of the pipeline — discovery, with/without_skill runs, judging, artifacts,
 * HTML report — then runs unchanged against a perfectly ordinary skill.
 */

export interface PackedEvalArgs {
  /** Directory containing SKILL.md. */
  skillDir: string;
  /** Directory containing the hand-written case file. */
  evalPackDir: string;
  workspace: string;
  target: { model: string; provider: Provider };
  judge: { model: string; provider: Provider };
  baseline?: boolean;
  concurrency?: number;
  workspaceLayout?: "flat" | "iteration";
  strict?: boolean;
  report?: boolean;
  reportTitle?: string;
  reportOutput?: string;
  gradingPrompt?: string;
  targetParams?: Record<string, unknown>;
  judgeParams?: Record<string, unknown>;
  onEvent?: (event: SkillsEvent) => void;
  onLog?: (line: string) => void;
}

export interface PackedEvalResult {
  skill: string;
  slug: string;
  evalPack: {
    dir: string;
    case: string;
    cases: number;
  };
  cases: {
    count: number;
    ids: string[];
  };
  stagingDir: string;
  evaluation: EvaluateSkillsResult;
}

const CONTENT_ENTRIES = ["SKILL.md", "references", "assets", "scripts"];

function linkOrCopy(source: string, destination: string): void {
  try {
    symlinkSync(source, destination);
  } catch {
    // Windows without developer mode, or an existing path: fall back to a copy.
    // The skill stays untouched either way; a copy just costs disk.
    cpSync(source, destination, { recursive: true });
  }
}

function stageSkill(skillDir: string, stageName: string, stagingRoot: string, evalsJson: unknown): string {
  const outDir = path.join(stagingRoot, stageName);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  for (const entry of CONTENT_ENTRIES) {
    const source = path.join(skillDir, entry);
    if (!existsSync(source)) continue;
    linkOrCopy(source, path.join(outDir, entry));
  }

  mkdirSync(path.join(outDir, "evals"), { recursive: true });
  writeFileSync(path.join(outDir, "evals", "evals.json"), `${JSON.stringify(evalsJson, null, 2)}\n`, "utf-8");

  // A case may reference attachments that live in the skill's own evals/files;
  // link them through so `files: ["x.csv"]` keeps resolving.
  const filesDir = path.join(skillDir, "evals", "files");
  if (existsSync(filesDir)) linkOrCopy(filesDir, path.join(outDir, "evals", "files"));

  return outDir;
}

/**
 * Turns the pack's hand-written case into an `evals.json`. Assertions stay on
 * the case itself — there is no shared layer to merge them with, so what the
 * case file says is exactly what the judge grades.
 */
function buildEvalsJson(cases: AgentSkillsEval[], judgeParams: Record<string, unknown> | undefined): unknown {
  return {
    ...(judgeParams ? { defaults: { judge: { params: judgeParams } } } : {}),
    evals: cases.map((evalCase) => ({
      id: evalCase.id,
      ...(evalCase.name ? { name: evalCase.name } : {}),
      prompt: evalCase.prompt,
      ...(evalCase.expected_output ? { expected_output: evalCase.expected_output } : {}),
      ...(evalCase.assertions && evalCase.assertions.length > 0 ? { assertions: evalCase.assertions } : {}),
      ...(evalCase.assertion_meta && evalCase.assertion_meta.length > 0
        ? { assertion_meta: evalCase.assertion_meta }
        : {}),
      ...(evalCase.files && evalCase.files.length > 0 ? { files: evalCase.files } : {}),
    })),
  };
}

export async function evaluatePackedSkill(args: PackedEvalArgs): Promise<PackedEvalResult> {
  const log = args.onLog ?? (() => undefined);
  const skillDir = path.resolve(args.skillDir);
  const workspace = path.resolve(args.workspace);

  const skill = loadSkill(skillDir, { strict: args.strict });
  const slug = slugify(skill.name);
  const pack = loadEvalPack(args.evalPackDir, { expectedSkill: skill.name });

  const cases: AgentSkillsEval[] = pack.case.staticCases.map((item) => ({
    id: item.id,
    prompt: item.prompt,
    expected_output: item.expected_output,
    assertions: item.assertions,
    assertion_meta: item.assertion_meta,
    files: item.files,
  }));

  log(`skill ${skill.name}: ${skill.references.length} 个 reference / ${skill.assets.length} 个 asset`);
  log(`case：${pack.case.source}`);
  const assertionCount = cases.reduce((sum, c) => sum + (c.assertions?.length ?? 0), 0);
  log(`手写题 ${cases.length} 道，断言 ${assertionCount} 条`);

  const stagingRoot = path.join(workspace, ".staging");
  mkdirSync(stagingRoot, { recursive: true });
  const stageName = path.basename(skill.name) || slug;
  const stagingDir = stageSkill(skillDir, stageName, stagingRoot, buildEvalsJson(cases, args.judgeParams));

  const evaluation = await evaluateSkills({
    // Root is the staged skill itself, not the staging parent: discovery would
    // otherwise pick up every other skill staged earlier in the same workspace.
    root: stagingDir,
    workspace,
    baseline: args.baseline ?? false,
    target: args.target,
    judge: args.judge,
    targetParams: args.targetParams,
    judgeParams: args.judgeParams,
    gradingPrompt: args.gradingPrompt,
    concurrency: args.concurrency,
    report: args.report,
    reportTitle: args.reportTitle ?? `${skill.name} skill 评估`,
    reportOutput: args.reportOutput,
    workspaceLayout: args.workspaceLayout ?? "iteration",
    strict: false,
    onEvent: args.onEvent,
  });

  return {
    skill: skill.name,
    slug,
    evalPack: {
      dir: pack.dir,
      case: pack.case.source,
      cases: cases.length,
    },
    cases: {
      count: cases.length,
      ids: cases.map((c) => String(c.id)),
    },
    stagingDir,
    evaluation,
  };
}
