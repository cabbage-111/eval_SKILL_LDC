import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function tempRoot() {
  return mkdtempSync(path.join(tmpdir(), "agent-skills-eval-packed-"));
}

function writeSkill(root) {
  const dir = path.join(root, "invoice-skill");
  mkdirSync(path.join(dir, "references"), { recursive: true });
  mkdirSync(path.join(dir, "assets"), { recursive: true });
  writeFileSync(
    path.join(dir, "SKILL.md"),
    [
      "---",
      "name: invoice-skill",
      "description: Turn a receipt into a structured invoice line.",
      "---",
      "",
      "必须输出 JSON，字段为 vendor、amount、currency。",
      "amount 一律保留两位小数。",
      "禁止编造币种；未提供时 currency 必须是 null。",
    ].join("\n")
  );
  writeFileSync(path.join(dir, "references", "schema.md"), "# Schema\nvendor: string\namount: number\n");
  writeFileSync(path.join(dir, "assets", "template.txt"), "vendor | amount | currency\n");
  return dir;
}

/** A hand-written pack: one case, its own assertions, nothing else. */
function writePack(root, overrides = {}) {
  const dir = path.join(root, "pack");
  mkdirSync(dir, { recursive: true });
  const cases = overrides.cases ?? [
    "skill: invoice-skill",
    "static_cases:",
    "  - id: json-only",
    "    name: 一行账单",
    "    prompt: |",
    "      把这张收据说成一行账单：星巴克 32.5 元。",
    "    assertions:",
    '      - "The answer contains a JSON object."',
    '      - "The JSON object has keys vendor, amount, currency."',
  ];
  writeFileSync(path.join(dir, "case.yaml"), [...cases, ""].join("\n"));
  return dir;
}

function extractAssertions(prompt) {
  const marker = prompt.indexOf("Assertions:");
  if (marker < 0) return [];
  const rest = prompt.slice(marker + "Assertions:".length);
  const stop = rest.indexOf("\nModel output:");
  const block = (stop >= 0 ? rest.slice(0, stop) : rest).trim();
  return JSON.parse(block);
}

async function startMock() {
  const stats = { judge: 0, target: 0 };
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      const user = parsed.messages?.at(-1)?.content ?? "";

      let content;
      if (user.includes("You are grading an agentskills.io evaluation run")) {
        stats.judge += 1;
        content = JSON.stringify({
          assertion_results: extractAssertions(user).map((text) => ({
            text: String(text),
            passed: true,
            evidence: "mock evidence",
          })),
        });
      } else {
        stats.target += 1;
        content = '{"vendor":"星巴克","amount":32.50,"currency":"CNY"}';
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
          model: parsed.model,
        })
      );
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
        stats,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function runCli({ skillDir, packDir, workspace, url, logFile }) {
  return execFileAsync(
    process.execPath,
    [
      "dist/cli.js",
      skillDir,
      "--eval-pack",
      packDir,
      "--workspace",
      workspace,
      "--target",
      "mock-target",
      "--judge",
      "mock-judge",
      "--base-url",
      url,
      "--api-key-env",
      "MOCK_OPENAI_KEY",
      "--layout",
      "iteration",
      "--log-format",
      "jsonl",
      "--log-file",
      logFile,
      "--concurrency",
      "1",
      "--no-report",
    ],
    { cwd: path.resolve("."), env: { ...process.env, MOCK_OPENAI_KEY: "test-key" } }
  );
}

test("single skill + hand-written case: grades its assertions, injects assets", async (t) => {
  const root = tempRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const skillDir = writeSkill(root);
  const packDir = writePack(root);
  const workspace = path.join(root, "workspace");
  const logFile = path.join(root, "events.jsonl");
  const mock = await startMock();

  try {
    const { stdout } = await runCli({ skillDir, packDir, workspace, url: mock.url, logFile });
    const result = JSON.parse(stdout);

    assert.equal(result.skill, "invoice-skill");
    assert.equal(result.cases.count, 1);
    assert.deepEqual(result.cases.ids, ["json-only"]);
    assert.equal(result.evalPack.cases, 1);
    assert.equal(result.evaluation.skills.length, 1);
    assert.equal(result.evaluation.skills[0].evals, 1);

    const runDir = path.join(workspace, "iteration-1", "eval-json-only", "with_skill");
    const grading = JSON.parse(readFileSync(path.join(runDir, "grading.json"), "utf8"));
    assert.equal(grading.summary.total, 2, "the case carries exactly its own 2 assertions");
    assert.equal(grading.summary.passed, 2);
    assert.equal(grading.dimension_results, undefined, "dimensions are gone");

    const prompts = JSON.parse(readFileSync(path.join(runDir, "prompts.json"), "utf8"));
    assert.match(prompts.system, /<assets>/);
    assert.match(prompts.system, /assets\/template\.txt/);
    assert.match(prompts.system, /<reference path="references\/schema\.md"/);

    const evalsJson = JSON.parse(
      readFileSync(path.join(workspace, ".staging", "invoice-skill", "evals", "evals.json"), "utf8")
    );
    assert.equal(evalsJson.evals.length, 1);
    assert.equal(evalsJson.evals[0].assertions.length, 2);
    assert.equal(evalsJson.defaults, undefined, "no shared assertion layer is written");
    assert.equal(mock.stats.judge, 1);
    assert.ok(!existsSync(path.join(workspace, "iteration-1", "cases.generated.json")));
  } finally {
    await mock.close();
  }
});

test("case file naming a different skill is rejected", async (t) => {
  const root = tempRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const skillDir = writeSkill(root);
  const packDir = writePack(root, {
    cases: [
      "skill: some-other-skill",
      "static_cases:",
      "  - id: json-only",
      "    prompt: 把这张收据说成一行账单：星巴克 32.5 元。",
      "    assertions:",
      '      - "The answer contains a JSON object."',
    ],
  });
  const mock = await startMock();

  try {
    await assert.rejects(
      () =>
        runCli({
          skillDir,
          packDir,
          workspace: path.join(root, "workspace"),
          url: mock.url,
          logFile: path.join(root, "events.jsonl"),
        }),
      (err) => {
        assert.match(String(err.stderr), /some-other-skill/);
        return true;
      }
    );
  } finally {
    await mock.close();
  }
});

test("a case without assertions is rejected instead of scoring 1.0", async (t) => {
  const root = tempRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const skillDir = writeSkill(root);
  const packDir = writePack(root, {
    cases: [
      "skill: invoice-skill",
      "static_cases:",
      "  - id: json-only",
      "    prompt: 把这张收据说成一行账单：星巴克 32.5 元。",
    ],
  });
  const mock = await startMock();

  try {
    await assert.rejects(
      () =>
        runCli({
          skillDir,
          packDir,
          workspace: path.join(root, "workspace"),
          url: mock.url,
          logFile: path.join(root, "events.jsonl"),
        }),
      (err) => {
        assert.match(String(err.stderr), /assertions/);
        return true;
      }
    );
  } finally {
    await mock.close();
  }
});

test("single skill without --eval-pack fails with an actionable message", async () => {
  const root = tempRoot();
  const skillDir = writeSkill(root);
  const mock = await startMock();

  try {
    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          ["dist/cli.js", skillDir, "--base-url", mock.url, "--api-key-env", "MOCK_OPENAI_KEY"],
          { cwd: path.resolve("."), env: { ...process.env, MOCK_OPENAI_KEY: "test-key" } }
        ),
      (err) => {
        assert.match(String(err.stderr), /--eval-pack/);
        return true;
      }
    );
  } finally {
    await mock.close();
  }
});
