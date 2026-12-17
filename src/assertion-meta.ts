import type { AssertionMeta, AssertionRef } from "./types.js";

/**
 * Attribution for an assertion: where in the skill's own text the rule comes
 * from. It never reaches the judge — it exists so a FAIL in `grading.json` can
 * be traced back to `SKILL.md › 选择工作方式` without a human diffing files.
 *
 * Anchors stop at the module, never at a line. Line numbers move the moment a
 * skill is reworded, and a self-iterating loop rewrites it constantly; a heading
 * title does not. The `quote` is the finer-grained anchor, because it is tied to
 * meaning instead of position.
 *
 * Parsing lives here (not in `eval-pack.ts`) because the same YAML block can
 * arrive by two routes: straight from the pack's `case.yaml`, or round-tripped
 * through the staged `evals.json` that `runEval` reads.
 */

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeAssertionRefs(value: unknown): AssertionRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: AssertionRef[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const r = entry as Record<string, unknown>;
    const file = asTrimmedString(r.file);
    if (file === undefined) continue;
    const ref: AssertionRef = { file };
    const section = asTrimmedString(r.section);
    if (section !== undefined) ref.section = section;
    const quote = asTrimmedString(r.quote);
    if (quote !== undefined) ref.quote = quote;
    out.push(ref);
  }
  return out.length > 0 ? out : undefined;
}

export function normalizeAssertionMeta(value: unknown): AssertionMeta | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  const meta: AssertionMeta = {};
  const id = asTrimmedString(r.id);
  if (id !== undefined) meta.id = id;
  const label = asTrimmedString(r.label);
  if (label !== undefined) meta.label = label;
  const refs = normalizeAssertionRefs(r.refs);
  if (refs !== undefined) meta.refs = refs;
  return meta.id || meta.label || meta.refs ? meta : undefined;
}

export function hasAssertionMeta(meta: AssertionMeta | undefined): meta is AssertionMeta {
  return meta !== undefined && Boolean(meta.id || meta.label || meta.refs);
}

/**
 * `assertion_meta` is index-aligned with `assertions`, so a length mismatch
 * silently shifts every label onto the wrong rule. Fail loudly instead: a
 * mis-attributed FAIL is worse than no attribution at all.
 */
export function parseAssertionMetaList(
  value: unknown,
  assertionCount: number,
  where: string
): AssertionMeta[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error(`${where}.assertion_meta 必须是数组`);
  if (value.length !== assertionCount) {
    throw new Error(
      `${where}.assertion_meta 有 ${value.length} 项，断言有 ${assertionCount} 条。` +
        `两者按下标对齐，数量必须一致（缺信息的位置留 {}）`
    );
  }
  return value.map((entry, index) => normalizeAssertionMeta(entry) ?? ({} as AssertionMeta));
}

/** `SKILL.md › 选择工作方式` — the shape printed in reports and terminals. */
export function formatAssertionRef(ref: AssertionRef): string {
  return [ref.file, ref.section]
    .filter((part): part is string => Boolean(part))
    .join(" › ");
}

/**
 * One `file › section` bucket. Assertions routinely cite several sentences from
 * the same module, and a bare list repeats that module once per sentence —
 * `…CBU经营课… · …CBU经营课… · …CBU经营课…` — which reads as three different
 * places and blows past the terminal's 200-char clip.
 *
 * Grouping happens only here, at render time. `grading.json` keeps every ref
 * verbatim: ASI generation and flip tables need the per-quote records, humans
 * need the collapsed module name. Same data, two views.
 */
export interface AssertionRefGroup {
  /** `file › section` — no `×N` suffix. */
  where: string;
  /** How many refs landed in this bucket. */
  count: number;
  /** Their quotes, in source order. Refs without a quote contribute none. */
  quotes: string[];
}

/** Groups refs by rendered `file › section`, preserving first-seen order. */
export function groupAssertionRefs(refs: AssertionRef[] | undefined): AssertionRefGroup[] {
  const groups = new Map<string, AssertionRefGroup>();
  for (const ref of refs ?? []) {
    const where = formatAssertionRef(ref);
    const hit = groups.get(where);
    if (hit) {
      hit.count += 1;
      if (ref.quote) hit.quotes.push(ref.quote);
    } else {
      groups.set(where, { where, count: 1, quotes: ref.quote ? [ref.quote] : [] });
    }
  }
  return [...groups.values()];
}

/**
 * `SKILL.md › 选择工作方式 · references/goal-judgments.md › 表达与证据 ×3`
 *
 * Kept deliberately compact: `console-reporter` clips this to 200 chars, and a
 * per-quote listing would be truncated mid-sentence. Quotes belong in the HTML
 * report, which can wrap — use `groupAssertionRefs` there.
 */
export function formatAssertionRefs(refs: AssertionRef[] | undefined): string {
  return groupAssertionRefs(refs)
    .map((group) => (group.count === 1 ? group.where : `${group.where} ×${group.count}`))
    .join(" · ");
}
