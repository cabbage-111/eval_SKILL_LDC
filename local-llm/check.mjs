#!/usr/bin/env node
/**
 * 本地模型连通性与能力自检。
 * 在跑一整轮评估之前先跑它，能省下大量时间：
 * 最容易出问题的两件事是「上下文被静默截断」和「judge 不吐合法 JSON」。
 *
 * 用法：
 *   node local-llm/check.mjs
 *   LOCAL_JUDGE=qwen2.5-14b-16k node local-llm/check.mjs
 */

const BASE = (process.env.LOCAL_BASE_URL ?? "http://127.0.0.1:11434/v1").replace(/\/$/, "");
const KEY = process.env.LOCAL_API_KEY ?? "ollama";
const TARGET = process.env.LOCAL_TARGET ?? "qwen2.5-7b-16k";
const JUDGE = process.env.LOCAL_JUDGE ?? "qwen2.5-14b-16k";

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  const mark = ok ? "PASS" : "FAIL";
  console.log(`  [${mark}] ${name}${detail ? ` — ${detail}` : ""}`);
}

async function chat(model, messages, extra = {}) {
  const started = Date.now();
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(KEY ? { Authorization: `Bearer ${KEY}` } : {}),
    },
    body: JSON.stringify({ model, messages, temperature: 0, ...extra }),
  });
  if (!res.ok) {
    throw new Error(`${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const data = await res.json();
  return {
    text: data.choices?.[0]?.message?.content ?? "",
    ms: Date.now() - started,
    usage: data.usage,
  };
}

function section(title) {
  console.log(`\n${title}`);
}

function hintModelId(err) {
  if (!/\b(400|404|500)\b/.test(err.message)) return;
  console.log("  提示：这类错误多半是模型 ID 不匹配。LM Studio 要求带上量化后缀，");
  console.log("        例如 qwen2.5-14b-instruct@q4_k_m，不能只写 qwen2.5-14b-instruct。");
  console.log("        也可能模型没在 LM Studio 里加载，或上下文长度设得太小。");
}

async function main() {
  console.log(`目标服务: ${BASE}`);
  console.log(`target: ${TARGET}`);
  console.log(`judge : ${JUDGE}`);

  section("1. 服务与模型");
  let modelIds = [];
  try {
    const res = await fetch(`${BASE}/models`, {
      headers: KEY ? { Authorization: `Bearer ${KEY}` } : {},
    });
    if (res.ok) {
      const data = await res.json();
      modelIds = (data.data ?? []).map((m) => m.id);
      record("服务可达", true, `发现 ${modelIds.length} 个模型`);
    } else {
      record("服务可达", false, `GET /models 返回 ${res.status}`);
    }
  } catch (err) {
    record("服务可达", false, `连不上：${err.message}`);
    console.log("\n先确认本地服务已启动（Ollama: `ollama serve`）。");
    return finish();
  }

  // 兼容三种 ID 形态：
  //   Ollama          qwen2.5-7b-16k / qwen2.5:7b-instruct
  //   LM Studio       qwen2.5-14b-instruct@q4_k_m
  const hasModel = (name) =>
    modelIds.some(
      (id) =>
        id === name ||
        id === `${name}:latest` ||
        id.startsWith(`${name}:`) ||
        id.startsWith(`${name}@`)
    );

  if (modelIds.length > 0 && modelIds.length <= 12) {
    console.log(`  可用模型：${modelIds.join(", ")}`);
  }

  if (modelIds.length > 0) {
    record(`target 模型已安装`, hasModel(TARGET), TARGET);
    record(`judge 模型已安装`, hasModel(JUDGE), JUDGE);
    if (!hasModel(TARGET) || !hasModel(JUDGE)) {
      console.log(`\n上面列出的 ID 必须原样填进配置，量化后缀不能省（LM Studio 尤其注意）。`);
    }
  }

  section("2. target 冒烟生成");
  try {
    const r = await chat(TARGET, [
      { role: "user", content: "用一句话说明什么是 CSV 文件。" },
    ]);
    record("target 能正常返回", r.text.trim().length > 0, `${r.ms}ms · ${r.text.trim().slice(0, 40)}…`);
  } catch (err) {
    record("target 能正常返回", false, err.message);
    hintModelId(err);
  }

  section("3. judge 严格 JSON 合规（最关键）");
  const assertions = [
    "The output identifies the highest revenue month.",
    "The output includes a numeric value.",
  ];
  const judgePrompt = [
    "You are grading an agentskills.io evaluation run.",
    "",
    "Return STRICT JSON only. No markdown. Shape:",
    '{"assertion_results":[{"text":"...","passed":true,"evidence":"..."}],"summary":{"passed":0,"failed":0,"total":0,"pass_rate":0}}',
    "",
    "Rules:",
    "- Include every assertion exactly once and copy the full assertion text verbatim into text.",
    "",
    "Assertions:",
    JSON.stringify(assertions, null, 2),
    "",
    "Model output:",
    "2024-06 的营收最高，为 18 万元。",
  ].join("\n");

  try {
    const r = await chat(JUDGE, [
      { role: "system", content: "You are a strict JSON-only evaluator." },
      { role: "user", content: judgePrompt },
    ]);
    const first = r.text.indexOf("{");
    const last = r.text.lastIndexOf("}");
    const sliced = first >= 0 && last > first ? r.text.slice(first, last + 1) : r.text;
    let parsed;
    try {
      parsed = JSON.parse(sliced);
    } catch {
      record("judge 输出可解析", false, `非 JSON：${r.text.slice(0, 120).replace(/\n/g, " ")}`);
      finish();
      return;
    }
    const okShape = Array.isArray(parsed.assertion_results) && parsed.assertion_results.length === assertions.length;
    const okFields = (parsed.assertion_results ?? []).every(
      (x) => typeof x.passed === "boolean" && typeof x.evidence === "string"
    );
    record("judge 输出可解析", true, `${r.ms}ms`);
    record("断言条数匹配", okShape, `${parsed.assertion_results?.length ?? 0}/${assertions.length}`);
    record("passed/evidence 字段完整", okFields, "");
    if (!okShape || !okFields) {
      console.log("\njudge 结构不合规时，评测会 fail-closed 把全部断言判 FAIL。");
    }
  } catch (err) {
    record("judge 输出可解析", false, err.message);
  }

  section("4. 上下文窗口（截断检测）");
  // marker 随机生成：模型无法靠猜，召回成功即可证明它真的看到了消息开头。
  // 注意：不要把 "system" 这个词写进指令 —— 小模型会把角色名当成答案吐出来，
  // 造成「看起来像截断」的假 FAIL。
  const marker = `ZX-${Math.floor(1000 + Math.random() * 9000)}`;
  const filler = "The quick brown fox jumps over the lazy dog. ".repeat(440);
  try {
    const r = await chat(TARGET, [
      { role: "system", content: `${marker}\n${filler}\n开头那串编号很重要，请记住它。` },
      { role: "user", content: "开头给你的那串编号是什么？只输出编号本身，不要解释。" },
    ]);
    const passed = r.text.includes(marker);
    record("长上下文未截断", passed, passed ? `${r.ms}ms` : `未召回 ${marker}，回答为「${r.text.trim().slice(0, 40)}」，疑似 num_ctx 太小`);
    if (!passed) {
      console.log("\nOllama 超长时会从前面截断，SKILL.md 开头被吃掉。用 Modelfile 的 PARAMETER num_ctx 放大。");
    }
  } catch (err) {
    record("长上下文未截断", false, err.message);
  }

  finish();
}

function finish() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${"-".repeat(48)}`);
  if (failed.length === 0) {
    const cfg = /:1234\b/.test(BASE) ? "agent-skills-eval.lmstudio.yaml" : "agent-skills-eval.local.yaml";
    console.log(`全部 ${results.length} 项通过。可以跑评估了：`);
    console.log(`  node dist/cli.js --config ${cfg}`);
    if (/:1234\b/.test(BASE)) {
      console.log(`\n提醒：把 ${cfg} 里的 target/judge 换成上面「可用模型」的完整 ID（含量化后缀）。`);
    }
  } else {
    console.log(`${results.length} 项中 ${failed.length} 项未通过：`);
    for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
  }
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(`自检异常: ${err.message}`);
  process.exitCode = 1;
});
