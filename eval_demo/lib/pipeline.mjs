import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import yaml from "js-yaml";

import {
  DEMO_ROOT,
  WORKSPACE,
  ANSWERS_DIR,
  PACKS_DIR,
  RUNS_DIR,
  VARIANTS_DIR,
  BINDINGS_DIR,
  catalog,
  findSkill,
  readJson,
  readText,
  writeJson,
  listDirs,
  splitSections,
  suggestRef,
  saveAnswer,
  readAnswer,
  hasOwnAnswer,
} from "./catalog.mjs";
import { resolvePython } from "./python.mjs";

/**
 * 执行层：把「答卷 → 判分 → 归因 → 改写 → 对比」这条链真正跑起来。
 *
 * 两个关键决定：
 *  1. 判分前先合成一份「有效包」：只把 case.yaml 里已有的断言原样搬过来，
 *     再给每条断言挂上 refs。断言集合完全由包决定，不从技能目录里额外拿规则 ——
 *     没有 refs 的断言 revise 归不了因，所以 refs 这一步是必须的。
 *  2. 所有子进程都捕获 stdout/stderr 原样回传给前端，不在这里二次解释，
 *     出错时用户看到的是真正的报错，而不是一句「失败了」。
 */

export const PART4 = path.join(WORKSPACE, "part4");
// 解释器不在代码里写死：启动时探测一个装了 pyyaml / openpyxl 的（见 lib/python.mjs）
export const PYTHON = resolvePython().cmd;
export const NODE = process.env.EVAL_NODE || "node";
const JUDGE_TIMEOUT = Number(process.env.EVAL_JUDGE_TIMEOUT || 10 * 60 * 1000);
const REVISE_TIMEOUT = Number(process.env.EVAL_REVISE_TIMEOUT || 5 * 60 * 1000);

/* ---------------- 子进程 ---------------- */

const run = (cmd, args, { cwd, env, timeout }) =>
  new Promise((resolve) => {
    const started = Date.now();
    let out = "";
    let err = "";
    let done = false;
    let proc;

    try {
      proc = spawn(cmd, args, {
        cwd,
        env: { ...process.env, PYTHONIOENCODING: "utf-8", ...(env || {}) },
      });
    } catch (e) {
      resolve({ code: -1, stdout: "", stderr: String(e.message || e), ms: 0, cmd: [cmd, ...args] });
      return;
    }

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        /* 已经退出 */
      }
      resolve({
        code: -1,
        stdout: out,
        stderr: err + `\n[超时] 超过 ${Math.round(timeout / 1000)}s，已终止`,
        ms: Date.now() - started,
        cmd: [cmd, ...args],
      });
    }, timeout);

    proc.stdout.on("data", (c) => (out += c.toString("utf8")));
    proc.stderr.on("data", (c) => (err += c.toString("utf8")));
    proc.on("error", (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({
        code: -1,
        stdout: out,
        stderr: err + "\n" + String(e.message || e),
        ms: Date.now() - started,
        cmd: [cmd, ...args],
      });
    });
    proc.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err, ms: Date.now() - started, cmd: [cmd, ...args] });
    });
  });

// 导入 skill 后要跑 eval/new_pack.py 建 case，用同一个子进程封装，别在 server 里再写一遍。
export const runCommand = run;

/* ---------------- 删除改写稿 ---------------- */

/**
 * 删掉 revise 产出的某一版：只动 .state/variants/<skill>/<vN>/。
 * 源技能、答卷、判分产物都不在 variants 下，也不会被这里碰到；
 * 版本目录清空后顺手收掉父目录，免得侧栏留一个空技能。
 */
export const deleteVariant = (slug) => {
  const s = findSkill(slug);
  if (!s || s.source !== "variant") return { ok: false, error: "not-variant" };

  const dir = path.resolve(s.root);
  if (!dir.startsWith(VARIANTS_DIR + path.sep)) {
    return { ok: false, error: "outside-variants-dir", detail: dir };
  }
  if (!fs.existsSync(dir)) return { ok: false, error: "not-found", detail: dir };

  fs.rmSync(dir, { recursive: true, force: true });

  const parent = path.dirname(dir);
  // 父目录只剩 meta.json（描述"最近一次改写"）时也一起收掉：
  // 版本目录都没了，这份元信息没有指向，留着只会让下次改写读到过期记录。
  const leftovers = fs.existsSync(parent) ? fs.readdirSync(parent) : [];
  const onlyMeta = leftovers.every((f) => f === "meta.json");
  if (parent.startsWith(VARIANTS_DIR + path.sep) && onlyMeta) {
    fs.rmSync(parent, { recursive: true, force: true });
  }

  return { ok: true, slug, name: s.name || slug, removed: path.relative(WORKSPACE, dir) };
};

/* ---------------- 有效包：断言 + refs ---------------- */

const bindingPath = (slug) => path.join(BINDINGS_DIR, `${slug}.json`);

export const readBindings = (slug) => readJson(bindingPath(slug), {}) || {};

export const writeBinding = (slug, key, ref) => {
  const doc = readBindings(slug);
  if (ref) doc[key] = ref;
  else delete doc[key];
  writeJson(bindingPath(slug), doc);
  return doc;
};

const refFor = (sectionName, sections) => {
  const sec = sections.find((s) => s.name === sectionName);
  if (!sec) return null;
  const line =
    sec.text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length >= 8 && !l.startsWith("|") && !l.startsWith("```")) || sec.text.trim().slice(0, 40);
  return { file: "SKILL.md", section: sec.name, quote: line.slice(0, 80) };
};

/**
 * 合成一份 run-judge / revise 都能直接用的包。
 * 断言只取 case.yaml 里本来就有的那几条，一条不加、一条不减。
 * 输出固定写到 .state/packs/<slug>/case.yaml，源包一个字节都不改。
 */
export const buildEffectivePack = (slug, { packPath, write = true } = {}) => {
  const skill = findSkill(slug);
  if (!skill) return { ok: false, error: "skill-not-found", slug };

  const chosen = packPath
    ? skill.packs.find((p) => p.path === packPath)
    : skill.packs.find((p) => p.cases) || skill.packs[0];
  if (!chosen) return { ok: false, error: "no-pack", slug, message: "这条技能没有可用的评测包（case.yaml）" };

  let doc;
  try {
    doc = yaml.load(readText(chosen.file)) || {};
  } catch (e) {
    return { ok: false, error: "bad-pack", slug, message: "case.yaml 解析失败：" + e.message };
  }

  const cases = doc.static_cases || doc.cases || [];
  if (!cases.length) return { ok: false, error: "empty-pack", slug, message: "包里没有 static_cases" };

  const sections = splitSections(readText(path.join(skill.root, "SKILL.md")));
  if (!sections.length) return { ok: false, error: "no-sections", slug, message: "SKILL.md 里没有可识别的小节" };

  const bindings = readBindings(slug);
  const warnings = [];
  let bound = 0;
  let autoBound = 0;
  let declaredKept = 0;
  let declaredDropped = 0;

  // case.yaml 里手写的 refs 必须原样保留：那是作者对「这条断言在考哪一节」的判断，
  // 比字符重合度准。只有指向本技能不存在的小节时才退回自动匹配。
  // references/*.md 这里不校验（splitSections 只切 SKILL.md），交给 revise 兜底。
  const keepDeclared = (refs) =>
    (Array.isArray(refs) ? refs : [])
      .filter((r) => r && typeof r === "object" && r.section)
      .map((r) => ({
        file: String(r.file || "SKILL.md").replace(/\\/g, "/").replace(/^\.\//, ""),
        section: String(r.section),
        ...(r.quote ? { quote: r.quote } : {}),
      }))
      .filter((r) => {
        if (!fs.existsSync(path.join(skill.root, r.file))) return false;
        return r.file !== "SKILL.md" || sections.some((s) => s.name === r.section);
      });

  const outCases = cases.map((c, ci) => {
    const caseId = String(c.id || `case-${ci + 1}`);
    const own = Array.isArray(c.assertions) ? c.assertions : [];
    const entries = own
      .map((a, i) => ({
        i,
        text: typeof a === "string" ? a : a && a.text,
        declared: a && typeof a === "object" ? keepDeclared(a.refs) : [],
        declaredRaw: a && typeof a === "object" ? (a.refs || []).length : 0,
      }))
      .filter((e) => e.text);

    const assertions = entries.map(({ i, text, declared, declaredRaw }) => {
      const key = `${caseId}::${i}`;
      let refs = null;

      if (bindings[key]) {
        let ref = bindings[key];
        if (!ref.quote) ref = refFor(ref.section, sections) || null;
        if (ref) {
          refs = [ref];
          bound += 1;
        }
      }

      if (!refs && declared.length) {
        refs = declared;
        declaredKept += declared.length;
        declaredDropped += Math.max(0, declaredRaw - declared.length);
      }

      if (!refs) {
        const ref = suggestRef(text, sections);
        if (ref) {
          refs = [ref];
          autoBound += 1;
        }
      }

      if (refs) for (const r of refs) delete r.score;
      return {
        text,
        label: `${caseId}#${i + 1}`,
        ...(refs ? { refs } : {}),
      };
    });

    const { assertions: _drop, assertion_meta: _meta, ...rest } = c;
    return { ...rest, id: caseId, assertions };
  });

  if (declaredDropped) {
    warnings.push(
      `${declaredDropped} 条 refs 指向本技能不存在的小节，已丢掉；这些断言退回自动匹配。`
    );
  }
  if (!bound && autoBound) {
    warnings.push(
      `${autoBound} 条断言的 refs 是自动匹配的（按字符重合度），没有人工确认。改写结果不对时先改这里的绑定。`
    );
  }

  const out = { ...doc, static_cases: outCases, generated_from: chosen.path, generated_at: new Date().toISOString() };
  delete out.cases;
  const outDir = path.join(PACKS_DIR, slug);
  const outFile = path.join(outDir, "case.yaml");
  if (write) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outFile, yaml.dump(out, { lineWidth: 120, noRefs: true }), "utf8");
  }

  const rows = outCases.map((c) => ({
    id: c.id,
    prompt: c.prompt || "",
    assertions: c.assertions.map((a, i) => ({
      key: `${c.id}::${i}`,
      text: a.text,
      ref: a.refs ? a.refs[0] : null,
      manual: Boolean(bindings[`${c.id}::${i}`]),
    })),
  }));

  return {
    ok: true,
    path: outDir,
    file: outFile,
    source: chosen.path,
    skill: slug,
    assertionCount: rows.reduce((n, c) => n + c.assertions.length, 0),
    sections: sections.map((s) => ({ name: s.name, level: s.level, chars: s.text.length })),
    cases: rows,
    warnings,
  };
};

/* ---------------- 判分 ---------------- */

const judgeArgs = ({ skill, pack, answers, model, baseUrl }) => [
  path.join(WORKSPACE, "eval", "run-judge.mjs"),
  "--skill",
  skill.root,
  "--pack",
  pack,
  "--outputs",
  answers,
  "--workspace",
  RUNS_DIR,
  "--judge-model",
  model,
  "--base-url",
  baseUrl,
  "--concurrency",
  "1",
];

export const grade = async ({ slug, packPath, model, baseUrl, apiKeyEnv }) => {
  const skill = findSkill(slug);
  if (!skill) return { ok: false, error: "skill-not-found", slug };

  const eff = buildEffectivePack(slug, { packPath });
  if (!eff.ok) return eff;

  // 新导入生成的 case 是把断言留空的：没有判据就没有分数，
  // 不能让 0 条断言的答卷跑出一片 100%。
  if (!eff.assertionCount) {
    return {
      ok: false,
      error: "no-assertions",
      slug,
      pack: eff.file,
      message: `这份 case 还没有断言：${eff.file} 里 assertions 是空的。先把题面和断言写上，再判分。`,
    };
  }

  const missing = eff.cases.map((c) => c.id).filter((id) => !readAnswer(slug, id).trim());
  if (missing.length) {
    return {
      ok: false,
      error: "answers-missing",
      slug,
      missing,
      message: `还有 ${missing.length} 个 case 没有答卷：${missing.join("、")}`,
    };
  }

  const answersDir = path.join(ANSWERS_DIR, slug);
  fs.mkdirSync(answersDir, { recursive: true });
  // 内置答卷只是读时的兜底；run-judge 只认这个目录，判分前统一落一份
  for (const c of eff.cases) {
    const file = path.join(answersDir, `${c.id}.md`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, readAnswer(slug, c.id), "utf8");
  }
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  const judgeModel = model || process.env.EVAL_JUDGE_MODEL || "deepseek/deepseek-v4-flash";
  const base = baseUrl || process.env.OPENAI_BASE_URL || "https://api.qnaigc.com/v1";
  const keyEnv = apiKeyEnv || "OPENAI_API_KEY";
  const env = { [keyEnv]: process.env[keyEnv] || "ollama" };

  const res = await run(NODE, judgeArgs({ skill, pack: eff.path, answers: answersDir, model: judgeModel, baseUrl: base }), {
    cwd: WORKSPACE,
    env,
    timeout: JUDGE_TIMEOUT,
  });

  const m = res.stdout.match(/迭代目录\s+(\S+)/);
  const iterationDir = m ? m[1] : "";
  const iterationId = iterationDir ? path.basename(iterationDir) : "";

  // run-judge 在有断言失败时也会 exit 1（这是它的「有失败」语义，不是运行失败）。
  // 真正的成功判据是：产物目录里确实落了 grading.json。
  // 布局有两种：多技能是 iteration-N/<skill>/<case>，单技能是 iteration-N/<case>。
  const artifact = skill.artifactSlug || slug;
  const nested = iterationDir ? path.join(iterationDir, artifact) : "";
  const gradeRoot = nested && fs.existsSync(nested) ? nested : iterationDir;
  const produced = gradeRoot
    ? listDirs(gradeRoot).filter((d) => fs.existsSync(path.join(gradeRoot, d, "with_skill", "grading.json"))).length
    : 0;

  // 变体的 SKILL.md name 和父技能相同，产物目录会撞名；记一下这轮是谁跑的。
  if (produced) {
    try {
      fs.writeFileSync(path.join(gradeRoot, ".skill-slug"), slug, "utf8");
    } catch {
      /* 只影响归属标记，不拦判分 */
    }
  }

  let passed = 0;
  let total = 0;
  if (produced) {
    for (const d of listDirs(gradeRoot)) {
      const g = readJson(path.join(gradeRoot, d, "with_skill", "grading.json"), null);
      if (g && g.summary) {
        passed += Number(g.summary.passed || 0);
        total += Number(g.summary.total || 0);
      }
    }
  }

  return {
    ok: produced > 0,
    error: produced > 0 ? null : "judge-failed",
    message: produced > 0 ? "" : "run-judge 没有产出 grading.json，看下面的日志",
    slug,
    pack: eff.path,
    judgeModel,
    baseUrl: base,
    iteration: iterationId,
    iterationDir,
    produced,
    passed,
    total,
    exitCode: res.code,
    cmd: `node eval/run-judge.mjs --skill ${skill.root} --pack ${eff.path} --outputs ${answersDir} --workspace ${RUNS_DIR} --judge-model ${judgeModel} --base-url ${base}`,
    log: (res.stdout + res.stderr).trim(),
    ms: res.ms,
    packWarnings: eff.warnings,
  };
};

/* ---------------- 改写 ---------------- */

const nextVersion = (base) => {
  const used = listDirs(path.join(VARIANTS_DIR, base))
    .map((v) => Number((v.match(/^v(\d+)$/) || [])[1]))
    .filter(Boolean);
  return `v${used.length ? Math.max(...used) + 1 : 1}`;
};

const changedSection = (before, after) => {
  const a = splitSections(before);
  const b = splitSections(after);
  const bm = new Map(b.map((s) => [s.name, s.text]));
  for (const sec of a) {
    if (bm.has(sec.name) && bm.get(sec.name) !== sec.text) {
      return { name: sec.name, before: sec.text, after: bm.get(sec.name) };
    }
  }
  if (before !== after) return { name: "（整篇）", before, after };
  return null;
};

export const revise = async ({
  slug,
  packPath,
  iteration,
  dryRun = false,
  model,
  baseUrl,
  unit,
  scope = "all",
  budgetChars = 300,
}) => {
  const skill = findSkill(slug);
  if (!skill) return { ok: false, error: "skill-not-found", slug };

  const it = iteration || (skill.latest && skill.latest.key) || "";
  if (!it) return { ok: false, error: "no-iteration", slug, message: "先跑一轮判分，revise 才有上一轮产物可读" };

  const from = iterationDirOf(it);
  if (!from) return { ok: false, error: "iteration-not-found", slug, message: `找不到迭代 ${it}` };

  const eff = buildEffectivePack(slug, { packPath });
  if (!eff.ok) return eff;

  const base = skill.base || skill.slug;
  const version = nextVersion(base);
  const out = path.join(VARIANTS_DIR, base, version);

  const reflection = model || process.env.REFLECTION_MODEL || process.env.EVAL_JUDGE_MODEL || "deepseek/deepseek-v4-flash";
  const rbase = baseUrl || process.env.OPENAI_BASE_URL || "https://api.qnaigc.com/v1";

  const args = [
    "-m",
    "gepa_opt.cli",
    "revise",
    "--skill",
    skill.root,
    "--pack",
    eff.path,
    "--from",
    from,
    "--out",
    out,
    "--reflection",
    reflection,
    "--reflection-base-url",
    rbase,
    "--budget-chars",
    String(budgetChars),
    "--scope",
    scope,
  ];
  if (dryRun) args.push("--dry-run");
  if (unit) args.push("--unit", unit);

  const res = await run(PYTHON, args, {
    cwd: PART4,
    env: { OPENAI_API_KEY: process.env.OPENAI_API_KEY || "ollama" },
    timeout: REVISE_TIMEOUT,
  });

  const log = (res.stdout + res.stderr).trim();
  const noop = /没有可改的小节/.test(log);
  const rejected = /候选被拒|problems|SELF-CHECK/i.test(log) && res.code !== 0;

  let variant = null;
  if (!dryRun && res.code === 0 && fs.existsSync(path.join(out, "SKILL.md"))) {
    const before = readText(path.join(skill.root, "SKILL.md"));
    const after = readText(path.join(out, "SKILL.md"));
    const change = changedSection(before, after);
    const metaPath = path.join(VARIANTS_DIR, base, "meta.json");
    const meta = readJson(metaPath, {}) || {};
    writeJson(metaPath, {
      ...meta,
      base,
      name: skill.name,
      createdAt: new Date().toISOString(),
      fromIteration: it,
      module: change ? change.name : "",
      pack: eff.path,
      source: skill.root,
    });
    variant = {
      slug: `${base}-${version}`,
      root: out,
      version,
      changed: change,
      note: (log.match(/记录\s+(\S+\.md)/) || [])[1] || "",
    };
  }

  return {
    ok: res.code === 0,
    status: noop ? "noop" : dryRun ? "dry-run" : res.code === 0 ? "ok" : rejected ? "rejected" : "failed",
    slug,
    iteration: it,
    iterationDir: from,
    dryRun,
    out,
    reflection,
    baseUrl: rbase,
    variant,
    cmd: `${PYTHON} -m gepa_opt.cli revise --skill ${skill.root} --pack ${eff.path} --from ${from} --out ${out} --reflection ${reflection} --reflection-base-url ${rbase}${dryRun ? " --dry-run" : ""}`,
    log,
    ms: res.ms,
  };
};

/* ---------------- 对比 ---------------- */

const BUILTIN_RUNS = path.join(WORKSPACE, "eval", ".build", "e2e", "runs");

const iterationDirOf = (key) => {
  const [scope, name] = String(key || "").includes(":")
    ? String(key).split(":")
    : ["", String(key || "")];
  if (!name) return "";
  const local = path.join(RUNS_DIR, name);
  const builtin = path.join(BUILTIN_RUNS, name);
  if (scope === "local") return fs.existsSync(local) ? local : "";
  if (scope === "builtin") return fs.existsSync(builtin) ? builtin : "";
  if (fs.existsSync(local)) return local;
  return fs.existsSync(builtin) ? builtin : "";
};

const readGrades = (dir, slug) => {
  const base = fs.existsSync(path.join(dir, slug)) ? path.join(dir, slug) : dir;
  const out = [];
  for (const dirName of listDirs(base)) {
    const g = readJson(path.join(base, dirName, "with_skill", "grading.json"), null);
    if (!g) continue;
    out.push({ caseId: dirName.replace(/^eval-/, ""), dirName, grading: g });
  }
  return out;
};

const rateOf = (dir, slug, rows) => {
  const bench =
    readJson(path.join(dir, slug, "benchmark.json"), null) || readJson(path.join(dir, "benchmark.json"), null);
  if (bench && bench.pass_rate && typeof bench.pass_rate.mean === "number") {
    return { rate: bench.pass_rate.mean, source: "benchmark.json" };
  }
  let p = 0;
  let t = 0;
  for (const r of rows) {
    p += Number((r.grading.summary || {}).passed || 0);
    t += Number((r.grading.summary || {}).total || 0);
  }
  return { rate: t ? p / t : null, source: "grading.summary（断言加权）" };
};

export const compare = ({ slug, base, a, b }) => {
  const skill = findSkill(slug);
  if (!skill) return { ok: false, error: "skill-not-found", slug };

  // 变体在基线轮里并不存在：基线那一轮属于它的父技能（base），新轮属于变体自己
  const baseSlug = base || skill.base || slug;
  const rootA = iterationDirOf(a);
  const rootB = iterationDirOf(b);
  if (!rootA || !rootB) return { ok: false, error: "iteration-not-found", a, b, rootA, rootB };

  const dirOf = (root, name) => {
    const hit = path.join(root, name);
    return fs.existsSync(hit) ? hit : root;
  };
  const dirA = dirOf(rootA, skill.artifactSlug || baseSlug);
  const dirB = dirOf(rootB, skill.artifactSlug || slug);

  const rowsA = readGrades(dirA, skill.artifactSlug || baseSlug);
  const rowsB = readGrades(dirB, skill.artifactSlug || slug);
  if (!rowsA.length || !rowsB.length) {
    return {
      ok: false,
      error: "no-gradings",
      message: `${slug} 在这两轮里至少有一轮没有 with_skill 判分`,
      a: { key: a, dir: dirA, slug: baseSlug },
      b: { key: b, dir: dirB, slug },
    };
  }

  const rateA = rateOf(dirA, baseSlug, rowsA);
  const rateB = rateOf(dirB, slug, rowsB);

  const index = (rows) => {
    const m = new Map();
    for (const r of rows) {
      for (const x of r.grading.assertion_results || []) {
        const key = `${r.caseId}::${String(x.text || "").replace(/\s+/g, "")}`;
        m.set(key, { caseId: r.caseId, text: x.text, passed: Boolean(x.passed), evidence: x.evidence || "" });
      }
    }
    return m;
  };
  const ia = index(rowsA);
  const ib = index(rowsB);

  const flips = [];
  for (const [key, va] of ia) {
    const vb = ib.get(key);
    if (!vb) continue;
    if (va.passed !== vb.passed) {
      flips.push({
        caseId: va.caseId,
        text: va.text,
        from: va.passed,
        to: vb.passed,
        evidence: vb.evidence,
      });
    }
  }

  const onlyA = [...ia.keys()].filter((k) => !ib.has(k)).length;
  const onlyB = [...ib.keys()].filter((k) => !ia.has(k)).length;

  return {
    ok: true,
    slug,
    a: { id: a, dir: dirA, rate: rateA.rate, source: rateA.source, cases: rowsA.length },
    b: { id: b, dir: dirB, rate: rateB.rate, source: rateB.source, cases: rowsB.length },
    delta: rateA.rate != null && rateB.rate != null ? rateB.rate - rateA.rate : null,
    flips,
    gained: flips.filter((f) => !f.from && f.to).length,
    lost: flips.filter((f) => f.from && !f.to).length,
    onlyA,
    onlyB,
    verdict:
      rateA.rate == null || rateB.rate == null
        ? "undecided"
        : rateB.rate > rateA.rate
          ? "accept"
          : rateB.rate < rateA.rate
            ? "reject"
            : "flat",
  };
};

/* ---------------- 其它 ---------------- */

export const stateSummary = () => {
  const cat = catalog();
  const answers = {};
  for (const s of cat.skills) {
    answers[s.slug] = s.cases.map((c) => ({ caseId: c.id, answered: c.answered, chars: c.answerChars }));
  }
  return { ...cat, answers, dirs: { answers: ANSWERS_DIR, variants: VARIANTS_DIR, runs: RUNS_DIR, packs: PACKS_DIR } };
};

export const revisionsOf = (slug) => {
  const base = slug.replace(/-v\d+$/, "");
  const dir = path.join(PART4, "config", base, "revisions");
  return listDirs(dir)
    .slice(-20)
    .reverse()
    .map((f) => ({ file: f, text: readText(path.join(dir, f)) }));
};

export { saveAnswer, readAnswer, hasOwnAnswer, DEMO_ROOT, WORKSPACE, RUNS_DIR, ANSWERS_DIR, PACKS_DIR, VARIANTS_DIR };
