import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  gradeOutputs,
  loadEvalPack,
  loadSkill,
  formatAssertionRef,
  formatAssertionRefs,
  groupAssertionRefs,
} from "../dist/index.js";

// Assertion attribution: `label` / `refs` written in the case file must reach
// `grading.json`, and must stay index-aligned with `assertions`. A shifted
// label is worse than no label — it points a failure at the wrong rule.

function writePack(root, body) {
  const packDir = path.join(root, "pack");
  fs.mkdirSync(packDir, { recursive: true });
  fs.writeFileSync(path.join(packDir, "case.yaml"), body);
  return packDir;
}

function writeSkill(root, evals) {
  const dir = path.join(root, "skill");
  fs.mkdirSync(path.join(dir, "evals"), { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: demo\ndescription: d\n---\nbody\n");
  fs.writeFileSync(path.join(dir, "evals", "evals.json"), JSON.stringify({ evals }));
  return dir;
}

function stubJudge(passedIndexes, output) {
  return {
    model: "stub",
    provider: {
      name: "stub",
      model: "stub",
      capabilities: { systemRole: true },
      async complete() {
        return { provider: "stub", model: "stub", output: "" };
      },
      async completeChat() {
        return {
          provider: "stub",
          model: "stub",
          latencyMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          output:
            output ??
            JSON.stringify({
              assertion_results: [0, 1, 2, 3, 4].map((i) => ({
                text: "ignored",
                passed: passedIndexes.includes(i),
                evidence: `e${i}`,
              })),
            }),
        };
      },
    },
  };
}

test("case file label and refs reach the graded result, index-aligned", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "assertion-meta-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const packDir = writePack(
    root,
    [
      "static_cases:",
      "  - id: c1",
      '    prompt: "p"',
      "    assertions:",
      "      - label: 第一条",
      '        text: "规则一"',
      "        refs:",
      "          - file: SKILL.md",
      "            section: 选择工作方式",
      "            quote: 保留原文",
      "      - label: 第二条",
      '        text: "规则二"',
      "        refs:",
      "          - file: references/goal.md",
      "            section: 表达与证据",
      "",
    ].join("\n")
  );

  const pack = loadEvalPack(packDir);
  const evalCase = pack.case.staticCases[0];
  assert.equal(evalCase.assertions.length, 2);
  assert.equal(evalCase.assertion_meta.length, 2);
  assert.equal(evalCase.assertion_meta[1].label, "第二条");
  assert.equal(evalCase.assertion_meta[1].refs[0].file, "references/goal.md");

  const graded = await gradeOutputs({
    modelOutput: "answer",
    assertions: evalCase.assertions,
    assertionMeta: evalCase.assertion_meta,
    judge: stubJudge([0]),
  });

  const [first, second] = graded.grading.assertion_results;
  assert.equal(first.label, "第一条");
  assert.equal(first.passed, true);
  assert.equal(second.label, "第二条");
  assert.equal(second.passed, false);
  assert.equal(formatAssertionRef(second.refs[0]), "references/goal.md › 表达与证据");
});

test("attribution survives when the judge response is unparseable (fail-closed)", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "assertion-meta-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const graded = await gradeOutputs({
    modelOutput: "answer",
    assertions: ["规则一"],
    assertionMeta: [{ label: "第一条", refs: [{ file: "SKILL.md", section: "选择工作方式" }] }],
    judge: stubJudge([], "not json"),
  });

  assert.equal(graded.grading.assertion_results[0].passed, false);
  assert.equal(graded.grading.assertion_results[0].label, "第一条");
});

test("evals.json round-trip keeps assertion_meta aligned", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "assertion-meta-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const skillDir = writeSkill(root, [
    {
      id: "c1",
      prompt: "p",
      assertions: ["规则一", "规则二"],
      assertion_meta: [{ label: "第一条" }, {}],
    },
  ]);

  const skill = loadSkill(skillDir);
  assert.equal(skill.evals[0].assertion_meta.length, 2);
  assert.equal(skill.evals[0].assertion_meta[0].label, "第一条");
  assert.equal(skill.evals[0].assertion_meta[1].label, undefined);
});

test("a length mismatch throws instead of shifting labels", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "assertion-meta-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const skillDir = writeSkill(root, [
    { id: "c1", prompt: "p", assertions: ["a", "b"], assertion_meta: [{ label: "只有一条" }] },
  ]);

  assert.throws(() => loadSkill(skillDir), /assertion_meta/);
});

test("evals without assertion_meta still load unchanged", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "assertion-meta-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const skillDir = writeSkill(root, [{ id: "c1", prompt: "p", assertions: ["a"] }]);
  const skill = loadSkill(skillDir);
  assert.deepEqual(skill.evals[0].assertions, ["a"]);
  assert.equal(skill.evals[0].assertion_meta, undefined);
});

// Rendering collapses several sentences from one module into `×N`. The case
// file cites runs of adjacent sentences on purpose, so without grouping a FAIL
// prints the same `file › section` four times and reads as four separate
// places — and the whole line overflows the terminal's 200-char clip.

test("refs from one module collapse to ×N, distinct modules stay separate", () => {
  const cbu = "references/observed-patterns.md";
  const refs = [
    { file: cbu, section: "CBU经营课：认知、计算与资源取舍", quote: "选择讨论不自动证明计算能力" },
    { file: cbu, section: "CBU经营课：认知、计算与资源取舍", quote: "须有经确认的口径与足够数据" },
    { file: cbu, section: "CBU经营课：认知、计算与资源取舍", quote: "颗粒度不同" },
    { file: "SKILL.md", section: "目标设计判断", quote: "不规定目标数量" },
  ];

  assert.equal(
    formatAssertionRefs(refs),
    "references/observed-patterns.md › CBU经营课：认知、计算与资源取舍 ×3 · SKILL.md › 目标设计判断"
  );

  const groups = groupAssertionRefs(refs);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].count, 3);
  assert.deepEqual(groups[0].quotes, ["选择讨论不自动证明计算能力", "须有经确认的口径与足够数据", "颗粒度不同"]);
  assert.equal(groups[1].count, 1);
});

test("a single ref renders exactly as before, with no ×1", () => {
  const refs = [{ file: "SKILL.md", section: "成果与分工", quote: "不自行认定业务真因" }];
  assert.equal(formatAssertionRefs(refs), "SKILL.md › 成果与分工");
  assert.ok(!formatAssertionRefs(refs).includes("×"));
});

test("a leftover `line` in old data is ignored, not rejected", (t) => {
  // Anchors stopped at the module. Case files written before that change still
  // carry `line:` — loading them must silently drop it rather than throw,
  // otherwise every older pack stops working.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "assertion-meta-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const packDir = writePack(
    root,
    [
      "static_cases:",
      "  - id: c1",
      '    prompt: "p"',
      "    assertions:",
      "      - label: 旧数据",
      '        text: "规则一"',
      "        refs:",
      "          - file: SKILL.md",
      "            section: 选择工作方式",
      "            line: 23",
      "            quote: 保留原文",
      "",
    ].join("\n")
  );

  const evalCase = loadEvalPack(packDir).case.staticCases[0];
  const [ref] = evalCase.assertion_meta[0].refs;
  assert.equal(ref.file, "SKILL.md");
  assert.equal(ref.section, "选择工作方式");
  assert.equal(ref.line, undefined);
  assert.equal(formatAssertionRef(ref), "SKILL.md › 选择工作方式");
});

test("undefined refs render as an empty string", () => {
  assert.equal(formatAssertionRefs(undefined), "");
  assert.deepEqual(groupAssertionRefs(undefined), []);
});
