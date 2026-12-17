import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEMO_ROOT = path.resolve(HERE, "..");
const SKILLS_DIR = path.join(DEMO_ROOT, "skills");
const REGISTRY = path.join(SKILLS_DIR, "registry.json");

const MAX_FILE = 8 * 1024 * 1024;
const MAX_TOTAL = 40 * 1024 * 1024;

const ensureDirs = () => {
  fs.mkdirSync(SKILLS_DIR, { recursive: true });
};

const readRegistry = () => {
  try {
    const doc = JSON.parse(fs.readFileSync(REGISTRY, "utf8"));
    return Array.isArray(doc.skills) ? doc : { skills: [] };
  } catch {
    return { skills: [] };
  }
};

const writeRegistry = (doc) => {
  ensureDirs();
  fs.writeFileSync(REGISTRY, JSON.stringify(doc, null, 2) + "\n", "utf8");
};

export const listImported = ({ includeHidden = false } = {}) => {
  const doc = readRegistry();
  return doc.skills.filter((s) => includeHidden || !s.hidden);
};

const cleanSlug = (raw) => {
  const s = String(raw || "")
    .trim()
    .replace(/[/\\:*?"<>|]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return s || "untitled-skill";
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

const safeJoin = (root, rel) => {
  const target = path.resolve(root, rel);
  const base = path.resolve(root);
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  return target;
};

/**
 * 把一组文件按 SKILL.md 位置拆成若干技能。
 * 拖入单个技能目录 → 1 个；拖入装着多个技能的父目录 → N 个。
 */
const groupBySkill = (files) => {
  const mdPaths = files.filter((f) => /(^|\/)SKILL\.md$/i.test(f.path));
  if (!mdPaths.length) return { skipped: files.length, groups: [] };

  if (mdPaths.length === 1 && !mdPaths[0].path.includes("/")) {
    return { groups: [{ dirName: null, files }] };
  }

  const roots = new Set();
  for (const f of mdPaths) {
    const idx = f.path.lastIndexOf("/");
    roots.add(idx === -1 ? "" : f.path.slice(0, idx));
  }

  // 父目录 + 子目录都含 SKILL.md 时，只认最浅的那层，避免把一个技能拆成两个
  const sorted = [...roots].sort((a, b) => a.split("/").length - b.split("/").length);
  const chosen = [];
  for (const r of sorted) {
    if (!chosen.some((c) => r === c || r.startsWith(c + "/"))) chosen.push(r);
  }

  return {
    groups: chosen.map((root) => ({
      dirName: root ? path.basename(root) : null,
      files: files
        .filter((f) => (root === "" ? true : f.path === root || f.path.startsWith(root + "/")))
        .map((f) => ({ ...f, path: root === "" ? f.path : f.path.slice(root.length + 1) }))
        .filter((f) => f.path && !f.path.startsWith("__MACOSX")),
    })),
  };
};

const checkSkill = ({ files, dirName, skillMd, name }) => {
  const checks = [];
  const paths = new Set(files.map((f) => f.path));
  const bytes = files.reduce((n, f) => n + f.bytes, 0);

  if (!skillMd) {
    checks.push({ level: "error", id: "skill-md", text: "缺少 SKILL.md，这个目录不会被识别为技能" });
  } else {
    checks.push({ level: "ok", id: "skill-md", text: "SKILL.md 已找到" });
  }

  if (skillMd && dirName) {
    if (name && name !== dirName) {
      checks.push({
        level: "warn",
        id: "name-mismatch",
        text: `frontmatter name 是「${name}」，目录名是「${dirName}」，侧栏按 name 显示`,
      });
    } else {
      checks.push({ level: "ok", id: "name-match", text: "name 与目录名一致" });
    }
  }

  const refs = new Set();
  if (skillMd) {
    for (const m of skillMd.match(/references\/[\w.\-]+\.md/g) || []) refs.add(m);
  }
  const missing = [...refs].filter((r) => !paths.has(r));
  if (!refs.size) {
    checks.push({ level: "ok", id: "refs", text: "正文没有引用 references/ 下的文件" });
  } else if (missing.length) {
    checks.push({
      level: "error",
      id: "refs-missing",
      text: `${missing.length} 个引用文件不存在：${missing.slice(0, 3).join("、")}${missing.length > 3 ? " 等" : ""}`,
    });
  } else {
    checks.push({ level: "ok", id: "refs-ok", text: `${refs.size} 个 references 引用全部命中` });
  }

  const nested = [...paths].filter((p) => /\/references\/[\w.\-]+\.md$/.test(p));
  if (nested.length && !refs.size) {
    checks.push({
      level: "warn",
      id: "refs-nested",
      text: `references 存在下一层子目录（${path.dirname(nested[0])}/），正文按 references/ 直接引用会找不到`,
    });
  }

  return { checks, bytes, fileCount: files.length };
};

export const importSkills = ({ files, label }) => {
  if (!Array.isArray(files) || !files.length) {
    return { ok: false, error: "no-files" };
  }
  if (files.length > 800) {
    return { ok: false, error: "too-many-files", detail: files.length };
  }

  const decoded = [];
  let total = 0;
  for (const f of files) {
    if (typeof f.b64 !== "string") return { ok: false, error: "bad-payload" };
    const buf = Buffer.from(f.b64, "base64");
    total += buf.length;
    if (buf.length > MAX_FILE) return { ok: false, error: "file-too-large", detail: f.path };
    if (total > MAX_TOTAL) return { ok: false, error: "total-too-large" };
    const rel = String(f.path || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!rel || rel.includes("..")) return { ok: false, error: "bad-path", detail: f.path };
    decoded.push({ path: rel, buf, bytes: buf.length });
  }

  const { groups, skipped } = groupBySkill(decoded);
  if (!groups.length) {
    return { ok: false, error: "no-skill-md", label: label || "" };
  }

  ensureDirs();
  const doc = readRegistry();
  const results = [];

  // 一批文件里可能有两个目录解析出同一个 slug（两份同名技能、外层目录 + 内层副本等）。
  // 它们会写进同一个 skills/<slug>/，后者把前者整个删掉重写，还会在结果里出现两条
  // 一模一样的记录。这里先按 slug 收口，只留文件最全的那份。
  const picked = new Map();
  for (const g of groups) {
    const mdEntry = g.files.find((f) => /(^|\/)SKILL\.md$/i.test(f.path));
    const fm = parseFrontmatter(mdEntry ? mdEntry.buf.toString("utf8") : "");
    const slug = cleanSlug(fm.name || g.dirName || label || "skill");
    const prev = picked.get(slug);
    if (!prev || g.files.length > prev.g.files.length) picked.set(slug, { g, fm, slug });
  }
  const collapsedSameName = groups.length - picked.size;

  for (const { g, fm, slug } of picked.values()) {
    const skillMdEntry = g.files.find((f) => /(^|\/)SKILL\.md$/i.test(f.path));
    const skillMd = skillMdEntry ? skillMdEntry.buf.toString("utf8") : null;

    const existing = doc.skills.find((s) => s.slug === slug);
    const targetDir = safeJoin(SKILLS_DIR, slug);
    if (!targetDir) return { ok: false, error: "bad-slug", detail: slug };

    if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(targetDir, { recursive: true });

    let written = 0;
    for (const f of g.files) {
      const dest = safeJoin(targetDir, f.path);
      if (!dest) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, f.buf);
      written += 1;
    }

    const { checks, bytes, fileCount } = checkSkill({
      files: g.files,
      dirName: g.dirName || label || slug,
      skillMd,
      name: fm.name || "",
    });

    const record = {
      slug,
      name: fm.name || slug,
      dir: path.relative(DEMO_ROOT, targetDir),
      description: (fm.description || "").slice(0, 240),
      origin: "upload",
      importedAt: new Date().toISOString(),
      firstImportedAt: existing ? existing.firstImportedAt || existing.importedAt : new Date().toISOString(),
      replaces: Boolean(existing),
      fileCount,
      bytes,
      checks,
      hidden: false,
    };

    if (existing) Object.assign(existing, record);
    else doc.skills.push(record);

    results.push(record);
  }

  writeRegistry(doc);
  return { ok: true, skills: results, skippedFiles: skipped || 0, collapsedSameName };
};

export const setHidden = (slug, hidden) => {
  const doc = readRegistry();
  const hit = doc.skills.find((s) => s.slug === slug);
  if (!hit) return { ok: false, error: "not-found" };
  hit.hidden = Boolean(hidden);
  writeRegistry(doc);
  return { ok: true, slug, hidden: hit.hidden };
};

/**
 * 删除「导入副本」：只动 eval_demo/skills/<slug>/ 和 registry.json 里的一条记录。
 * 源目录、改写版、跑批产物都不在 skills/ 下，也不该被这里碰到；
 * 万一 registry 里 dir 被写成别的路径，直接拒绝，不做兜底删除。
 */
export const deleteImported = (slug) => {
  const doc = readRegistry();
  const idx = doc.skills.findIndex((s) => s.slug === slug);
  if (idx < 0) return { ok: false, error: "not-found" };

  const rec = doc.skills[idx];
  const dir = path.resolve(DEMO_ROOT, rec.dir || path.join("skills", slug));
  if (dir === SKILLS_DIR || !dir.startsWith(SKILLS_DIR + path.sep)) {
    return { ok: false, error: "outside-skills-dir", detail: dir };
  }

  let removed = "";
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
    removed = path.relative(DEMO_ROOT, dir);
  }

  doc.skills.splice(idx, 1);
  writeRegistry(doc);
  return { ok: true, slug, name: rec.name || slug, removed };
};

export const readImportedSkillMd = (slug) => {
  const doc = readRegistry();
  const hit = doc.skills.find((s) => s.slug === slug);
  if (!hit) return null;
  const file = path.join(DEMO_ROOT, hit.dir, "SKILL.md");
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

export { SKILLS_DIR, REGISTRY, parseFrontmatter };
