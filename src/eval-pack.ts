import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { load } from "js-yaml";
import { normalizeAssertionMeta, parseAssertionMetaList } from "./assertion-meta.js";
import type { AssertionMeta } from "./types.js";

/**
 * An eval pack is a directory that lives outside the skill. It carries exactly
 * one thing:
 *
 *   case.(json|yaml) — the hand-written case for that skill
 *
 * One skill → one case → one answer sheet → several assertions. Nothing is
 * generated: the pack file *is* the question and the grading standard, so what
 * you write here is exactly what the judge grades.
 */

export interface RawCase {
  id?: string;
  name?: string;
  prompt: string;
  expected_output?: string;
  assertions?: string[];
  /** Index-aligned with `assertions`: `{ label, id, refs }` per assertion. */
  assertion_meta?: AssertionMeta[];
  files?: string[];
}

export interface EvalPackCaseSpec {
  /** `skill:` field from the case file, when present. Used to catch mis-wiring. */
  skill?: string;
  /** Hand-written cases. The intended shape is exactly one per skill. */
  staticCases: RawCase[];
  /** Absolute path of the case file. */
  source: string;
}

export interface LoadedEvalPack {
  dir: string;
  case: EvalPackCaseSpec;
}

const CASE_BASES = ["case", "cases"];
const CASE_EXTENSIONS = [".yaml", ".yml", ".json"];
const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function readText(filePath: string): string {
  return readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
}

function parseStructured(filePath: string): unknown {
  const text = readText(filePath);
  if (path.extname(filePath).toLowerCase() === ".json") return JSON.parse(text);
  // YAML is a JSON superset, so this also covers .yaml files holding JSON.
  return load(text);
}

function resolveCaseFile(dir: string, explicit?: string): string {
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!existsSync(resolved)) throw new Error(`eval 包文件不存在：${resolved}`);
    return resolved;
  }

  const hits: string[] = [];
  for (const base of CASE_BASES) {
    for (const ext of CASE_EXTENSIONS) {
      const candidate = path.join(dir, `${base}${ext}`);
      if (existsSync(candidate)) hits.push(candidate);
    }
  }
  if (hits.length === 0) {
    throw new Error(
      `eval 包里找不到 case 文件。期望在 ${dir} 下存在 case.yaml / case.yml / case.json`
    );
  }
  if (hits.length > 1) {
    throw new Error(`eval 包里有多个 case 文件，请只保留一个：\n- ${hits.join("\n- ")}`);
  }
  return hits[0];
}

/**
 * Reads `assertions` in every shape a case file may use, and pulls the
 * attribution off the same entries in the same pass. Doing both here is what
 * keeps `assertion_meta` index-aligned with `assertions` — a second pass that
 * re-filters the list would silently shift labels onto the wrong rules.
 */
function parseAssertions(value: unknown): {
  assertions?: string[];
  assertionMeta?: AssertionMeta[];
} {
  if (!Array.isArray(value)) return {};

  const assertions: string[] = [];
  const meta: AssertionMeta[] = [];

  for (const entry of value) {
    if (typeof entry === "string") {
      const text = entry.trim();
      if (text.length === 0) continue;
      assertions.push(text);
      meta.push({});
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const r = entry as Record<string, unknown>;
    let text = "";
    for (const key of ["text", "value", "criterion"]) {
      if (typeof r[key] === "string") {
        text = (r[key] as string).trim();
        break;
      }
    }
    if (text.length === 0) continue;
    assertions.push(text);
    meta.push(normalizeAssertionMeta(r) ?? {});
  }

  if (assertions.length === 0) return {};
  const anyMeta = meta.some((m) => m.id !== undefined || m.label !== undefined || m.refs !== undefined);
  return { assertions, assertionMeta: anyMeta ? meta : undefined };
}

function normalizeStaticCases(value: unknown, source: string): RawCase[] {
  if (value === undefined || value === null) {
    throw new Error(
      `case 文件缺少 static_cases。这个包的题目是手写的，必须写进去：${source}`
    );
  }
  if (!Array.isArray(value)) throw new Error(`static_cases 必须是数组：${source}`);
  if (value.length === 0) {
    throw new Error(`static_cases 为空，没有可判的题：${source}`);
  }

  const seen = new Set<string>();
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`static_cases[${index}] 必须是对象：${source}`);
    }
    const r = entry as Record<string, unknown>;

    const rawId = typeof r.id === "string" ? r.id.trim() : "";
    if (rawId === "") {
      throw new Error(
        `static_cases[${index}].id 必填。答卷按 <id>.md 配对，没有 id 就对不上：${source}`
      );
    }
    if (seen.has(rawId)) throw new Error(`static_cases 里 id 重复：${rawId}（${source}）`);
    seen.add(rawId);
    if (!ID_RE.test(rawId)) {
      throw new Error(
        `static_cases[${index}].id 只能用英文小写 + 数字 + 单短横线（当前：${rawId}）：${source}`
      );
    }

    if (typeof r.prompt !== "string" || r.prompt.trim() === "") {
      throw new Error(`static_cases[${index}].prompt 必填：${source}`);
    }

    const assertions = parseAssertions(r.assertions);
    // A case may also carry `assertion_meta` as its own list (plain-string
    // assertions + separate attribution). An explicit list wins, and a length
    // mismatch throws instead of shifting labels onto the wrong rules.
    const explicitMeta = assertions.assertions
      ? parseAssertionMetaList(r.assertion_meta, assertions.assertions.length, `static_cases[${index}]`)
      : undefined;
    const expectedOutput = typeof r.expected_output === "string" && r.expected_output.trim()
      ? r.expected_output
      : undefined;
    if (!assertions.assertions && !expectedOutput) {
      throw new Error(
        `static_cases[${index}]（${rawId}）既没有 assertions 也没有 expected_output，` +
          `判分会退化成空标准（pass_rate 恒为 1）：${source}`
      );
    }

    return {
      id: rawId,
      name: typeof r.name === "string" && r.name.trim() ? r.name.trim() : undefined,
      prompt: r.prompt,
      expected_output: expectedOutput,
      assertions: assertions.assertions,
      assertion_meta: explicitMeta ?? assertions.assertionMeta,
      files: Array.isArray(r.files) ? r.files.filter((x): x is string => typeof x === "string") : undefined,
    };
  });
}

export function loadEvalPack(
  dir: string,
  opts: { caseFile?: string; expectedSkill?: string } = {}
): LoadedEvalPack {
  const packDir = path.resolve(dir);
  if (!existsSync(packDir)) throw new Error(`eval 包目录不存在：${packDir}`);

  const casePath = resolveCaseFile(packDir, opts.caseFile);
  const raw = parseStructured(casePath);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`case 文件顶层必须是对象：${casePath}`);
  }
  const record = raw as Record<string, unknown>;

  const declaredSkill = typeof record.skill === "string" ? record.skill.trim() : "";
  if (declaredSkill && opts.expectedSkill && declaredSkill !== opts.expectedSkill) {
    throw new Error(
      `case 文件的 skill 字段是 "${declaredSkill}"，但正在评测的 skill 是 "${opts.expectedSkill}"。` +
        `请确认 --skill / root 指向正确：${casePath}`
    );
  }

  return {
    dir: packDir,
    case: {
      skill: declaredSkill || undefined,
      staticCases: normalizeStaticCases(record.static_cases ?? record.cases, casePath),
      source: casePath,
    },
  };
}
