import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { listImported } from "./skills-store.mjs";

/**
 * 目录层：把「技能 / 评测包 / 迭代 / 答卷」扫成一份可直接渲染的清单。
 * 这一层不做任何模型调用，也不 spawn 进程，纯读盘。
 *
 * 断言只有一个来源：评测包 case.yaml 里的 static_cases[].assertions。
 * 技能自带的 evals/evals.json 这里不读 —— 判分口径完全由包决定。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEMO_ROOT = path.resolve(HERE, "..");

export const WORKSPACE = (() => {
  if (process.env.EVAL_WORKSPACE) return path.resolve(process.env.EVAL_WORKSPACE);
  const parent = path.resolve(DEMO_ROOT, "..");
  if (fs.existsSync(path.join(parent, "eval"))) return parent;
  return path.resolve(DEMO_ROOT, "..", "agent-skills-eval-main");
})();

export const BUILD = path.join(WORKSPACE, "eval", ".build");
export const RUNS_ROOT = process.env.EVAL_RUNS_ROOT
  ? path.resolve(process.env.EVAL_RUNS_ROOT)
  : path.join(BUILD, "e2e", "runs");
export const STAGING_ROOT = path.join(BUILD, "e2e", "ws", ".staging");
export const STATE_ROOT = process.env.EVAL_STATE_DIR
  ? path.resolve(process.env.EVAL_STATE_DIR)
  : path.join(DEMO_ROOT, ".state");

export const ANSWERS_DIR = path.join(STATE_ROOT, "answers");
export const VARIANTS_DIR = path.join(STATE_ROOT, "variants");
export const PACKS_DIR = path.join(STATE_ROOT, "packs");
export const RUNS_DIR = path.join(STATE_ROOT, "runs");
export const BINDINGS_DIR = path.join(STATE_ROOT, "bindings");

/* ---------------- 基础工具 ---------------- */

export const readJson = (p, fallback = null) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
};

export const readText = (p) => {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
};

export const writeJson = (p, doc) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(doc, null, 2) + "\n", "utf8");
};

export const listDirs = (p) => {
  try {
    return fs
      .readdirSync(p, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
};

const hasSkillMd = (root) => {
  try {
    return fs.statSync(path.join(root, "SKILL.md")).isFile();
  } catch {
    return false;
  }
};

const parseFrontmatter = (text) => {
  const m = String(text || "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  return out;
};

const slugify = (s) =>
  String(s || "")
    .trim()
    .replace(/[/\\:*?"<>|]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "") || "skill";

/* ---------------- 小节解析（与 part4 units.split_sections 同构） ---------------- */

const HEADING = /^(#{1,6})\s+(.*)$/;
const FENCE = /^\s*(```|~~~)/;

const scanHeadings = (text) => {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let fence = null;
  let offset = 0;
  for (const line of lines) {
    const len = line.length + 1;
    const f = line.match(FENCE);
    if (f) {
      if (!fence) fence = f[1];
      else if (f[1] === fence) fence = null;
      offset += len;
      continue;
    }
    if (!fence) {
      const h = line.match(HEADING);
      if (h) {
        out.push({
          level: h[1].length,
          text: h[2].trim(),
          start: offset,
          lineEnd: offset + line.length,
        });
      }
    }
    offset += len;
  }
  return out;
};

/** 返回 [{name, level, text}]。首段 = H1 之后到下一个标题之前。 */
export const splitSections = (md) => {
  const text = String(md || "").replace(/\r\n/g, "\n");
  const heads = scanHeadings(text);
  const total = text.length;
  const out = [];

  if (heads.length && heads[0].level === 1) {
    const end = heads.length > 1 ? heads[1].start : total;
    const body = text.slice(heads[0].lineEnd, end);
    if (body.trim()) out.push({ name: "首段", level: 0, text: body.trim() });
  } else if (heads.length && heads[0].start > 0) {
    const body = text.slice(0, heads[0].start);
    if (body.trim()) out.push({ name: "首段", level: 0, text: body.trim() });
  }

  heads.forEach((h, i) => {
    // H1 的正文算「首段」，不再单独成块；否则它会一路包到下一个一级标题，
    // 把整篇文档吞成一个小节（part4 的 split_sections 也是这么处理的）。
    if (h.level === 1) return;
    let end = total;
    for (let j = i + 1; j < heads.length; j += 1) {
      if (heads[j].level <= h.level) {
        end = heads[j].start;
        break;
      }
    }
    const body = text.slice(h.lineEnd, end);
    out.push({ name: h.text, level: h.level, text: body.trim() });
  });

  return out;
};

const bigrams = (s) => {
  const clean = String(s || "").replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, "");
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i += 1) set.add(clean.slice(i, i + 2));
  return set;
};

const quoteOf = (body) => {
  const lines = String(body || "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("|") && !l.startsWith("```"));
  const pick = lines.find((l) => l.length >= 8) || lines[0] || String(body || "").trim();
  return pick.slice(0, 80);
};

/**
 * 自动把一条断言绑到最相关的小节。纯字符二元组重合度，不调模型。
 * 结果只是「建议」，前端可以按条改。
 */
export const suggestRef = (text, sections) => {
  const g = bigrams(text);
  let best = null;
  let bestScore = -1;
  for (const sec of sections) {
    if (sec.level > 3) continue;
    const sg = bigrams(sec.text);
    let hit = 0;
    for (const t of g) if (sg.has(t)) hit += 1;
    const score = hit / Math.sqrt(Math.max(1, g.size));
    if (score > bestScore) {
      bestScore = score;
      best = sec;
    }
  }
  if (!best) return null;
  return {
    file: "SKILL.md",
    section: best.name,
    quote: quoteOf(best.text),
    score: Number(bestScore.toFixed(2)),
  };
};

/* ---------------- packs ---------------- */

// 手写包优先于构建产物。同一个 skill 同时有 eval/cases/case.yaml 和
// eval/.build/e2e/pack/case.yaml 时，前者是人工维护的判据来源，不能被后者盖掉 ——
// 之前 .build 排在第一，所以 case 换成手写那份后，界面上仍然是生成的 4 条断言。
const PACK_SEARCH = [
  path.join(WORKSPACE, "eval", "cases"),
  path.join(BUILD, "e2e", "pack"),
  path.join(WORKSPACE, "examples", "eval-pack"),
  path.join(DEMO_ROOT, "packs"),
];

const readPackDir = (dir) => {
  const file = ["case.yaml", "case.yml"].map((f) => path.join(dir, f)).find((p) => fs.existsSync(p));
  if (!file) return null;
  let doc;
  try {
    doc = yaml.load(fs.readFileSync(file, "utf8")) || {};
  } catch (e) {
    return { id: dir, path: dir, file, error: String(e.message), cases: [], assertionCount: 0 };
  }
  const cases = (doc.static_cases || doc.cases || []).map((c, i) => {
    const list = Array.isArray(c.assertions) ? c.assertions : [];
    const texts = list
      .map((a) => (typeof a === "string" ? a : a && a.text))
      .filter(Boolean);
    const refs = list.filter((a) => a && typeof a === "object" && Array.isArray(a.refs) && a.refs.length);
    return {
      id: String(c.id || `case-${i + 1}`),
      prompt: String(c.prompt || ""),
      assertionCount: texts.length,
      refsCount: refs.length,
      hasRefs: refs.length > 0,
    };
  });
  return {
    id: dir,
    path: dir,
    file,
    skill: String(doc.skill || ""),
    cases,
    assertionCount: cases.reduce((n, c) => n + c.assertionCount, 0),
    hasRefs: cases.some((c) => c.hasRefs),
  };
};

export const listPacks = () => {
  const seen = new Set();
  const out = [];
  for (const base of PACK_SEARCH) {
    const candidates = [base, ...listDirs(base).map((d) => path.join(base, d))];
    for (const dir of candidates) {
      const pack = readPackDir(dir);
      if (!pack || seen.has(pack.file)) continue;
      seen.add(pack.file);
      out.push(pack);
    }
  }
  return out;
};

/* ---------------- 迭代 ---------------- */

const iterationsOf = () => {
  const out = [];
  for (const base of [RUNS_ROOT, RUNS_DIR]) {
    for (const name of listDirs(base)) {
      if (!/^iteration-\d+$/.test(name) && base === RUNS_ROOT) continue;
      const dir = path.join(base, name);
      if (fs.existsSync(path.join(dir, "benchmark.json")) || listDirs(dir).some((d) => d !== "report")) {
        const builtin = base === RUNS_ROOT;
        out.push({
          id: name,
          // 内置产物和本地新跑的迭代会重名（都是 iteration-1），必须带作用域
          key: `${builtin ? "builtin" : "local"}:${name}`,
          path: dir,
          root: base,
          builtin,
        });
      }
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id, "zh-CN", { numeric: true }));
};

const benchRate = (iterDir, slug) => {
  const doc =
    readJson(path.join(iterDir, slug, "benchmark.json"), null) ||
    readJson(path.join(iterDir, "benchmark.json"), null);
  if (!doc) return null;
  const v = doc.pass_rate && typeof doc.pass_rate.mean === "number" ? doc.pass_rate.mean : null;
  return v;
};

const MARKER = ".skill-slug";

/**
 * 一轮迭代里属于哪个技能：目录名是 SKILL.md 的 name（变体也沿用父技能名），
 * 所以还得看判分时写下的 `.skill-slug`，否则基线和变体会抢同一份产物。
 */
const skillBaseOf = (iterDir, slug, artifactSlug, strict = false) => {
  const direct = path.join(iterDir, artifactSlug || slug);
  let base = null;
  if (fs.existsSync(direct)) {
    base = direct;
  } else {
    // 单技能一轮时没有 <skill> 子目录，产物直接铺在 iteration 根上
    const meta = readJson(path.join(iterDir, "meta.json"), null);
    if (meta && (meta.slug === slug || meta.slug === artifactSlug)) base = iterDir;
  }
  if (!base) return null;
  const marker = readText(path.join(base, MARKER)).trim();
  if (marker && marker !== slug) return null;
  // 变体不能认领没有标记的旧产物，那些属于父技能
  if (strict && marker !== slug) return null;
  return base;
};

/**
 * 最近一轮里逐题的断言通过情况。首页拿它铺表，不再有「通用规则」这一层。
 */
const caseProgress = (slug, artifactSlug, iter, strict) => {
  if (!iter) return [];
  const base = skillBaseOf(iter.path, slug, artifactSlug, strict);
  if (!base) return [];
  return listDirs(base)
    .filter((d) => fs.existsSync(path.join(base, d, "with_skill", "grading.json")))
    .map((d) => {
      const g = readJson(path.join(base, d, "with_skill", "grading.json"), {});
      const s = (g && g.summary) || {};
      return {
        caseId: d.replace(/^eval-/, ""),
        passed: Number(s.passed || 0),
        total: Number(s.total || 0),
      };
    });
};

const skillIterations = (slug, artifactSlug, iterations, strict = false) => {
  const rows = [];
  for (const it of iterations) {
    const base = skillBaseOf(it.path, slug, artifactSlug, strict);
    if (!base) continue;
    const cases = listDirs(base).filter((d) => fs.existsSync(path.join(base, d, "with_skill", "grading.json")));
    if (!cases.length) continue;
    let passed = 0;
    let total = 0;
    let errored = 0;
    for (const c of cases) {
      const g = readJson(path.join(base, c, "with_skill", "grading.json"), null);
      const s = (g && g.summary) || {};
      passed += Number(s.passed || 0);
      total += Number(s.total || 0);
      // 判分器输出解析不出来时是 fail-closed：整题所有断言都记 FAIL。
      // 这种「0 分」不是技能水平，得单独标出来，否则会被当成上一轮的失败依据。
      for (const r of (g && g.assertion_results) || []) {
        if (!r.passed && /judge returned unparseable/.test(String(r.evidence || ""))) errored += 1;
      }
    }
    const meta = readJson(path.join(it.path, "meta.json"), null) || {};
    rows.push({
      id: it.id,
      key: it.key,
      path: it.path,
      cases: cases.length,
      passed,
      total,
      errored,
      // 全部断言都是判分器报错 → 这轮分数不可用
      inconclusive: total > 0 && errored >= total,
      at: meta.generated_at || "",
      judge: meta.judge || "",
      // 同一个模型名在不同接入点上行为可能不同（例如同一 key 在
      // api.qnaigc.com / xapi.qnaigc.com / api.modelink.ai 上的限流与
      // 结构化输出表现），因此把端点一起带出来，避免"同名不同源"。
      judgeEndpoint: meta.judge_endpoint || "",
      target: meta.target || "",
      assertionRate: total ? passed / total : 0,
      passRate: benchRate(it.path, slug),
    });
  }
  // 目录名顺序不等于时间顺序（iteration-10 会排在 iteration-2 前面），latest 按生成时间取
  return rows.sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.id.localeCompare(b.id));
};

/* ---------------- 技能 ---------------- */

const skillFromRoot = ({ root, slug, name, source, base, extra = {} }) => {
  const md = readText(path.join(root, "SKILL.md"));
  const fm = parseFrontmatter(md);
  return {
    slug: slug || slugify(fm.name || path.basename(root)),
    name: name || fm.name || path.basename(root),
    // SKILL.md 里的 name 才是判分产物目录名；变体的显示名和它不一样
    artifactSlug: fm.name || path.basename(root),
    root,
    source,
    base: base || null,
    description: (fm.description || "").slice(0, 240),
    extra,
  };
};

const collectSkills = () => {
  const byRoot = new Map();
  const add = (s) => {
    if (!s.root || !hasSkillMd(s.root)) return;
    if (!byRoot.has(s.root)) byRoot.set(s.root, s);
  };

  // 1) 评测产物里的技能（meta.json 记了源目录）
  for (const name of listDirs(RUNS_ROOT)) {
    for (const skillDir of listDirs(path.join(RUNS_ROOT, name))) {
      if (skillDir === "report") continue;
      const meta = readJson(path.join(RUNS_ROOT, name, skillDir, "meta.json"), {});
      const root = meta.relPath ? path.join(BUILD, meta.relPath) : "";
      add(
        skillFromRoot({
          root,
          slug: meta.slug || skillDir,
          name: meta.name || meta.slug || skillDir,
          source: "run",
          extra: { target: meta.target || "", judge: meta.judge || "" },
        })
      );
    }
  }

  // 2) 构建目录里现成的 skill 源（还没评过也能用）
  for (const name of listDirs(STAGING_ROOT)) {
    add(skillFromRoot({ root: path.join(STAGING_ROOT, name), source: "staging" }));
  }

  // 3) 拖进来的副本
  for (const imp of listImported({ includeHidden: true })) {
    add(
      skillFromRoot({
        root: path.join(DEMO_ROOT, imp.dir),
        slug: imp.slug,
        name: imp.name,
        source: "import",
        extra: { hidden: Boolean(imp.hidden), checks: imp.checks || [], import: imp },
      })
    );
  }

  // 4) revise 产出的变体
  for (const name of listDirs(VARIANTS_DIR)) {
    const meta = readJson(path.join(VARIANTS_DIR, name, "meta.json"), {});
    for (const version of listDirs(path.join(VARIANTS_DIR, name))) {
      const root = path.join(VARIANTS_DIR, name, version);
      add(
        skillFromRoot({
          root,
          slug: `${name}-${version}`,
          name: `${name} · ${version}`,
          source: "variant",
          base: name,
          extra: { createdAt: meta.createdAt || "", module: meta.module || "", fromIteration: meta.fromIteration || "" },
        })
      );
    }
  }

  return [...byRoot.values()];
};

/* ---------------- 答卷 ---------------- */

export const answerPath = (slug, caseId) => path.join(ANSWERS_DIR, slug, `${caseId}.md`);

const BUILTIN_ANSWERS = path.join(BUILD, "e2e", "answers");

// 自带产物里已经有答卷时先拿它当初始值，用户改完会写到 .state（不动原文件）
export const readAnswer = (slug, caseId) =>
  readText(answerPath(slug, caseId)) || readText(path.join(BUILTIN_ANSWERS, `${caseId}.md`));

export const hasOwnAnswer = (slug, caseId) => fs.existsSync(answerPath(slug, caseId));

/**
 * 覆盖已有答卷前，先把旧稿按时间戳留一份。
 *
 * 导入是批量动作：文件名对不上题号时会被归到「第一道未填的题」，
 * 很容易把手上正在改的那一版盖掉，而页面上只看到「导入成功」。
 * 与其让人事后找，不如每次覆盖都落一份旧稿到 .state/backups/answers/。
 */
const BACKUP_ANSWERS = path.join(STATE_ROOT, "backups", "answers");

const keepOldAnswer = (file, slug, caseId, next) => {
  let prev;
  try {
    prev = fs.readFileSync(file, "utf8");
  } catch {
    return; // 没有旧稿，不用备份
  }
  if (prev === next) return; // 内容一样，不算覆盖
  try {
    const dir = path.join(BACKUP_ANSWERS, slug);
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    fs.writeFileSync(path.join(dir, `${caseId}.${stamp}.md`), prev, "utf8");
  } catch {
    /* 备份失败不该挡住保存本身 */
  }
};

export const saveAnswer = (slug, caseId, text) => {
  const p = answerPath(slug, caseId);
  const next = String(text ?? "");
  keepOldAnswer(p, slug, caseId, next);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, next, "utf8");
  return p;
};

/* ---------------- 汇总 ---------------- */

export const catalog = () => {
  const skillRows = collectSkills();
  const packs = listPacks();
  const iterations = iterationsOf();

  const skills = skillRows.map((s) => {
    const myPacks = packs.filter(
      (p) => p.skill === s.slug || (s.base && p.skill === s.base) || (!p.skill && packs.length === 1)
    );
    // 优先用有断言的那份：新导入时自动生成的空壳 case 会排在 eval/cases 前面，
    // 不能让它顶掉 examples/、.build/ 里已经写好断言的包。
    const pack =
      myPacks.find((p) => p.assertionCount > 0) ||
      myPacks.find((p) => p.cases.length) ||
      myPacks[0] ||
      null;
    const cases = pack ? pack.cases : [];
    const answers = cases.map((c) => {
      const text = readAnswer(s.slug, c.id);
      return { caseId: c.id, chars: text.length, savedAt: null };
    });
    const iters = skillIterations(s.slug, s.artifactSlug, iterations, s.source === "variant");
    const latest = iters.slice(-1)[0] || null;
    return {
      ...s,
      pack: pack ? { path: pack.path, skill: pack.skill, hasRefs: pack.hasRefs, assertionCount: pack.assertionCount } : null,
      packs: myPacks.map((p) => ({
        path: p.path,
        skill: p.skill,
        cases: p.cases.length,
        assertions: p.assertionCount,
        hasRefs: p.hasRefs,
        file: p.file,
      })),
      cases: cases.map((c) => ({
        ...c,
        answered: answers.find((a) => a.caseId === c.id).chars > 0,
        answerChars: answers.find((a) => a.caseId === c.id).chars,
      })),
      iterations: iters,
      latest,
      progress: caseProgress(s.slug, s.artifactSlug, latest, s.source === "variant"),
    };
  });

  return { workspace: WORKSPACE, runsRoot: RUNS_ROOT, skills, packs, iterations };
};

export const findSkill = (slug) => catalog().skills.find((s) => s.slug === slug) || null;

export const resolveSkillRoot = (slug) => {
  const skill = findSkill(slug);
  if (!skill) return { ok: false, status: 404, error: "skill-not-found", slug };
  if (!hasSkillMd(skill.root)) {
    return {
      ok: false,
      status: 409,
      error: "no-skill-md",
      slug,
      name: skill.name,
      root: skill.root,
      message: "目录里没有 SKILL.md，没有可编辑单元",
    };
  }
  return { ok: true, slug, name: skill.name, root: skill.root, source: skill.source };
};

export { hasSkillMd, slugify, parseFrontmatter, scanHeadings };
