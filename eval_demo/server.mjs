import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { importSkills, setHidden, listImported, deleteImported } from "./lib/skills-store.mjs";
import { scanUnits, clearScanCache } from "./lib/units.mjs";
import {
  stateSummary,
  buildEffectivePack,
  writeBinding,
  readBindings,
  grade,
  revise,
  compare,
  revisionsOf,
  deleteVariant,
  saveAnswer,
  readAnswer,
  hasOwnAnswer,
  runCommand,
  PYTHON,
  RUNS_DIR,
  WORKSPACE,
} from "./lib/pipeline.mjs";
import { readJson, readText, listDirs, findSkill, DEMO_ROOT } from "./lib/catalog.mjs";
import { resolvePython } from "./lib/python.mjs";
import { readSettings, writeSettings, probeSettings } from "./lib/settings.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, "public");
const ENV_FILE = path.join(__dirname, ".env");

// 本地凭证放 eval_demo/.env（已在 .gitignore 里），不写进命令行——
// 否则 key 会留在 shell history 和 ps 输出里。
const loadEnvFile = (file) => {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const value = m[2].replace(/^["']|["']$/g, "");
    if (value && process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
};
loadEnvFile(ENV_FILE);

const PORT = Number(process.env.PORT || 4321);
const HOST = process.env.HOST || "127.0.0.1";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const json = (res, code, body) => {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "content-length": buf.length,
    "cache-control": "no-store",
  });
  res.end(buf);
};

const readBody = (req, limit = 8 * 1024 * 1024) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body-too-large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

/* ---------------- SSE ---------------- */

const clients = new Set();

const sseWrite = (res, event, data) => {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};

const broadcast = (event, data) => {
  for (const res of clients) {
    try {
      sseWrite(res, event, data);
    } catch {
      clients.delete(res);
    }
  }
};

const sseHandler = (req, res) => {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write("retry: 3000\n\n");
  clients.add(res);
  sseWrite(res, "ready", { at: new Date().toISOString() });
  const ping = setInterval(() => {
    try {
      res.write(`: ping ${Date.now()}\n\n`);
    } catch {
      clearInterval(ping);
    }
  }, 15000);
  req.on("close", () => {
    clearInterval(ping);
    clients.delete(res);
  });
};

/* ---------------- 详情 ---------------- */

const latestGrading = (slug, caseId) => {
  const skill = findSkill(slug);
  if (!skill || !skill.iterations.length) return null;
  const dirs = [caseId, `eval-${caseId}`];
  for (const it of [...skill.iterations].reverse()) {
    const base = path.join(it.path, skill.artifactSlug || slug);
    const root = fs.existsSync(base) ? base : it.path;
    for (const dirName of dirs) {
      const g = readJson(path.join(root, dirName, "with_skill", "grading.json"), null);
      if (!g) continue;
      const out =
        readText(path.join(root, dirName, "with_skill", "outputs", "output.txt")) ||
        readText(path.join(root, dirName, "with_skill", "outputs", "response.txt"));
      return { iteration: it.id, grading: g, output: out };
    }
  }
  return null;
};

const skillDetail = (slug) => {
  const skill = findSkill(slug);
  if (!skill) return null;
  const eff = buildEffectivePack(slug, { write: false });
  const packs = skill.packs;

  const cases = (eff.ok ? eff.cases : []).map((c) => {
    const g = latestGrading(slug, c.id);
    const answer = readAnswer(slug, c.id);
    const assertions = g ? g.grading.assertion_results || [] : [];
    const passed = assertions.filter((a) => a.passed).length;
    return {
      id: c.id,
      prompt: c.prompt || "",
      assertions: c.assertions,
      answered: answer.trim().length > 0,
      answerChars: answer.length,
      latest: g
        ? {
            iteration: g.iteration,
            passed,
            total: assertions.length,
            rate: assertions.length ? passed / assertions.length : null,
          }
        : null,
    };
  });

  return {
    slug: skill.slug,
    name: skill.name,
    root: skill.root,
    source: skill.source,
    base: skill.base || null,
    description: skill.description,
    packs,
    pack: skill.pack,
    cases,
    iterations: skill.iterations,
    latest: skill.latest,
    blank: !cases.length,
    packError: eff.ok ? null : { error: eff.error, message: eff.message },
    boundFrom: Object.keys(readBindings(slug)).length,
  };
};

const caseDetail = (slug, caseId) => {
  const skill = findSkill(slug);
  if (!skill) return null;
  const eff = buildEffectivePack(slug, { write: false });
  if (!eff.ok) return { error: eff };
  const c = eff.cases.find((x) => x.id === caseId) || eff.cases[0];
  if (!c) return { error: { error: "case-not-found" } };
  const g = latestGrading(slug, c.id);
  return {
    slug,
    skill: { name: skill.name, root: skill.root },
    case: {
      id: c.id,
      assertions: c.assertions,
      answer: readAnswer(slug, c.id),
      // 变体第一次打开时读到的还是父技能的答卷，判分前必须自己重写
      answerInherited: !hasOwnAnswer(slug, c.id) && Boolean(readAnswer(slug, c.id).trim()),
    },
    sections: eff.sections,
    sibling: eff.cases.map((x) => x.id),
    grading: g ? { iteration: g.iteration, ...g.grading, output: g.output } : null,
    pack: { path: eff.path, source: eff.source, assertionCount: eff.assertionCount, warnings: eff.warnings },
  };
};

/* ---------------- 路由 ---------------- */

// 导入后为每个 skill 建 / 复用 eval/cases/<name>_case/case.yaml。
// 生成器只有一份实现（eval/new_pack.py），命令行和工作台走同一条路。
const ensureCases = async (skills) => {
  const rows = [];
  const seenSlug = new Set();
  const seenCase = new Set();
  for (const s of skills || []) {
    // 同一个 slug 只生成一次；同一个 case 路径只报一条，免得界面出现两行一样的
    if (!s || !s.slug || seenSlug.has(s.slug)) continue;
    seenSlug.add(s.slug);
    const root = path.resolve(DEMO_ROOT, s.dir || "");
    const r = await runCommand(PYTHON, ["eval/new_pack.py", root, "--apply", "--json"], {
      cwd: WORKSPACE,
      timeout: 20000,
      env: { ...process.env },
    });
    let doc = null;
    try {
      doc = JSON.parse(String(r.stdout || "").trim().split("\n").filter(Boolean).pop() || "null");
    } catch {
      doc = null;
    }
    const row = (doc && doc.rows && doc.rows[0]) || null;
    const abs = row && row.case ? row.case : "";
    const rel = abs && abs.startsWith(WORKSPACE) ? path.relative(WORKSPACE, abs) : abs;
    if (rel && seenCase.has(rel)) continue;
    if (rel) seenCase.add(rel);
    rows.push({
      slug: s.slug,
      status: row ? row.status : "失败",
      case: rel,
      detail: row ? row.detail : String(r.stderr || "").trim().slice(0, 300),
    });
  }
  return rows;
};

const handleApi = async (req, res, url) => {
  const p = url.pathname;

  if (p === "/api/events") return sseHandler(req, res);

  if (p === "/api/health") {
    return json(res, 200, { ok: true, clients: clients.size, workspace: WORKSPACE, runs: RUNS_DIR });
  }

  if (p === "/api/state") {
    return json(res, 200, stateSummary());
  }

  // 判分/改写配置：唯一真值在 .env。key 只回掩码，明文不出后端。
  if (p === "/api/config" && req.method === "GET") {
    return json(res, 200, readSettings(ENV_FILE));
  }

  if (p === "/api/config" && req.method === "POST") {
    let body;
    try {
      body = JSON.parse(await readBody(req, 64 * 1024));
    } catch (e) {
      return json(res, 400, { ok: false, error: "bad-body", message: e.message });
    }
    let r;
    try {
      r = writeSettings(ENV_FILE, body.values || body);
    } catch (e) {
      return json(res, 400, { ok: false, error: "invalid", message: e.message });
    }
    if (r.ok) broadcast("config-changed", { saved: r.saved });
    return json(res, r.ok ? 200 : 400, r);
  }

  // 用界面上的草稿值试跑一遍，不必先保存——保存前就能知道能不能用。
  if (p === "/api/config/test" && req.method === "POST") {
    let body = {};
    try {
      body = JSON.parse(await readBody(req, 64 * 1024));
    } catch {
      body = {};
    }
    const cur = readSettings(ENV_FILE);
    const fromDraft = (k) => {
      const v = body.values && body.values[k];
      return typeof v === "string" ? v.trim() : "";
    };
    const curVal = (k) => {
      const f = cur.fields.find((x) => x.key === k);
      return (f && f.value) || "";
    };
    const apiKey = fromDraft("OPENAI_API_KEY") || process.env.OPENAI_API_KEY || "";
    const baseUrl = fromDraft("OPENAI_BASE_URL") || curVal("OPENAI_BASE_URL");
    const model = fromDraft("EVAL_JUDGE_MODEL") || curVal("EVAL_JUDGE_MODEL");
    const result = await probeSettings({ baseUrl, model, apiKey });
    return json(res, 200, result);
  }

  const skillMatch = p.match(/^\/api\/skill\/([^/]+)$/);
  if (skillMatch) {
    const detail = skillDetail(decodeURIComponent(skillMatch[1]));
    if (!detail) return json(res, 404, { error: "skill-not-found" });
    return json(res, 200, detail);
  }

  const caseMatch = p.match(/^\/api\/case\/([^/]+)\/([^/]+)$/);
  if (caseMatch) {
    const detail = caseDetail(decodeURIComponent(caseMatch[1]), decodeURIComponent(caseMatch[2]));
    if (!detail) return json(res, 404, { error: "skill-not-found" });
    if (detail.error) return json(res, 409, detail.error);
    return json(res, 200, detail);
  }

  const unitsMatch = p.match(/^\/api\/units\/([^/]+)$/);
  if (unitsMatch) {
    const slug = decodeURIComponent(unitsMatch[1]);
    const granularity = url.searchParams.get("granularity") === "para" ? "para" : "section";
    if (url.searchParams.get("refresh") === "1") clearScanCache();
    try {
      const result = await scanUnits(slug, { granularity });
      if (!result.ok) {
        return json(res, result.status || 400, {
          ok: false,
          error: result.error,
          message: result.message,
          detail: result.detail,
          hint: result.hint,
          slug: result.slug,
          root: result.root || "",
        });
      }
      return json(res, 200, result);
    } catch (e) {
      return json(res, 502, {
        ok: false,
        error: "scan-failed",
        message: String(e && e.message),
        hint: "确认 python3 可用（或用 EVAL_PYTHON 指定），且仓库里 part4/gepa_opt 完整",
      });
    }
  }

  if (p === "/api/answer" && req.method === "POST") {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (e) {
      return json(res, e.message === "body-too-large" ? 413 : 400, { ok: false, error: e.message });
    }
    const { slug, caseId, text } = body;
    if (!slug || !caseId) return json(res, 400, { ok: false, error: "slug-and-case-required" });
    if (!findSkill(slug)) return json(res, 404, { ok: false, error: "skill-not-found" });
    const file = saveAnswer(slug, caseId, text || "");
    return json(res, 200, { ok: true, file, chars: String(text || "").length });
  }

  if (p === "/api/answer" && req.method === "GET") {
    const slug = url.searchParams.get("slug");
    const caseId = url.searchParams.get("caseId");
    if (!slug || !caseId) return json(res, 400, { ok: false, error: "slug-and-case-required" });
    return json(res, 200, { ok: true, text: readAnswer(slug, caseId) });
  }

  /**
   * 批量导入「答卷文件夹」。
   * 三种组织方式都吃：
   *   <case-id>.md / .txt          一个文件 = 一道题的答卷
   *   <case-id>/part-a.md, ...      子目录里的多个文件按文件名排序拼接
   *   outputs.json                  { targetModel, outputs: { caseId: 路径 | 文本 | {text} | {file} | [...] } }
   * 前端传进来的 path 已经去掉了被拖入的那一层文件夹名，label 是它的名字。
   */
  if (p === "/api/answers/import" && req.method === "POST") {
    let body;
    try {
      body = JSON.parse(await readBody(req, 16 * 1024 * 1024));
    } catch (e) {
      return json(res, e.message === "body-too-large" ? 413 : 400, { ok: false, error: e.message });
    }

    const norm = (s) => String(s || "").replace(/\\/g, "/").replace(/^\/+/, "");
    const byPath = new Map();
    const failed = [];
    for (const f of Array.isArray(body.files) ? body.files : []) {
      const rel = norm(f.path);
      if (!rel || rel.includes("..")) continue;

      // 文本类走 text；pdf/doc/docx 这类二进制走 b64，落到临时文件再抽正文
      if (!f.b64) {
        byPath.set(rel, String(f.text ?? ""));
        continue;
      }
      const ext = path.extname(rel).toLowerCase() || ".bin";
      const tmp = path.join(
        os.tmpdir(),
        `answer-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`
      );
      try {
        fs.writeFileSync(tmp, Buffer.from(String(f.b64), "base64"));
        const r = await runCommand(PYTHON, ["eval/extract_text.py", tmp], {
          cwd: WORKSPACE,
          timeout: 60000,
        });
        if (r.code !== 0) {
          failed.push({ path: rel, reason: String(r.stderr || "").trim().slice(0, 200) || "解析失败" });
          continue;
        }
        byPath.set(rel, String(r.stdout || ""));
      } finally {
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* 临时文件删不掉不影响结果 */
        }
      }
    }
    if (!byPath.size) {
      const why = failed.length
        ? failed.map((x) => `${x.path}：${x.reason}`).join("；")
        : "没有读到任何答卷文件";
      return json(res, 400, { ok: false, error: "no-files", message: why, failed });
    }

    const known = stateSummary().skills || [];
    const label = String(body.label || "").replace(/[/\\]/g, "");
    const slug =
      body.slug ||
      (known.some((s) => s.slug === label) ? label : "") ||
      (known.find((s) => s.cases && s.cases.length) || {}).slug ||
      "";
    if (!slug || !findSkill(slug)) {
      return json(res, 404, {
        ok: false,
        error: "skill-not-found",
        message: "先选一个要导入到哪个技能；如果还没有技能，先拖入带 SKILL.md 的文件夹",
      });
    }

    const eff = buildEffectivePack(slug, { write: false });
    if (!eff.ok) {
      return json(res, 409, { ...eff, message: eff.message || "这条技能没有可用的评测包（case.yaml）" });
    }
    // 题号只认评测包里的 case id，防止把随手拖进来的说明文件当成答卷
    const valid = new Map((eff.cases || []).map((c) => [String(c.id), c]));

    const resolveValue = (v, base) => {
      if (typeof v === "string") {
        const q = norm(path.posix.join(base, v));
        return byPath.has(q) ? byPath.get(q) : v; // 不是路径就当内联文本
      }
      if (Array.isArray(v)) return v.map((x) => resolveValue(x, base)).filter(Boolean).join("\n\n");
      if (v && typeof v === "object") {
        if (v.text != null) return String(v.text);
        if (v.file) return byPath.get(norm(path.posix.join(base, String(v.file)))) || "";
      }
      return "";
    };

    const entries = [];
    const manifestKey = [...byPath.keys()].find((k) => /(^|\/)outputs\.json$/i.test(k));
    if (manifestKey) {
      let doc;
      try {
        doc = JSON.parse(byPath.get(manifestKey));
      } catch (e) {
        return json(res, 400, { ok: false, error: "bad-outputs-json", message: "outputs.json 解析失败：" + e.message });
      }
      const dir = path.posix.dirname(manifestKey);
      const base = dir === "." ? "" : dir;
      const outputs = (doc && (doc.outputs || doc)) || {};
      for (const [caseId, v] of Object.entries(outputs)) {
        if (caseId === "targetModel") continue;
        entries.push({ caseId: String(caseId), text: resolveValue(v, base), from: manifestKey });
      }
    } else {
      // 文件名只是线索，不是硬性要求：对不上题号的文件不会丢，按下面的规则归题。
      const groups = new Map();
      const loose = [];
      const push = (caseId, item) => {
        if (!groups.has(caseId)) groups.set(caseId, []);
        groups.get(caseId).push(item);
      };

      for (const [rel, text] of byPath) {
        if (/(^|\/)\./.test(rel) || /\.json$/i.test(rel)) continue;
        const parts = rel.split("/");
        const fileName = parts[parts.length - 1].replace(
          /\.(md|markdown|txt|csv|pdf|docx?|rtf|html?|odt|xlsx?|xlsm)$/i,
          ""
        );
        const candidates = parts.length > 1 ? [parts[0], parts[parts.length - 2], fileName] : [fileName];
        const hit = candidates.find((c) => valid.has(String(c)));
        if (hit) push(String(hit), { path: rel, text, by: "name" });
        else loose.push({ path: rel, text });
      }

      const notes = [];
      if (loose.length) {
        loose.sort((a, b) => a.path.localeCompare(b.path, "zh-CN", { numeric: true }));
        // 优先级：页面上正在编辑的那道题 → 只有一道题 → 未填的题数与文件数相等时按序对应
        // → 其余仍归入第一道未填的题，宁可多一份也要留下正文
        const hinted = body.caseId && valid.has(String(body.caseId)) ? String(body.caseId) : "";
        const empty = [...valid.keys()].filter((id) => !groups.has(id));
        let assign = null;
        if (hinted) {
          assign = () => hinted;
          notes.push(`文件名对不上题号，${loose.length} 个文件归到当前题「${hinted}」`);
        } else if (valid.size === 1) {
          const only = [...valid.keys()][0];
          assign = () => only;
          notes.push(`文件名对不上题号，${loose.length} 个文件都归到唯一的题「${only}」`);
        } else if (empty.length && loose.length === empty.length) {
          let i = 0;
          assign = () => empty[i++];
          notes.push(`文件名对不上题号，按文件名顺序对应到 ${empty.length} 道未填的题`);
        } else if (empty.length) {
          const first = empty[0];
          assign = () => first;
          notes.push(
            `文件名对不上题号，${loose.length} 个文件合并归到「${first}」；其余 ${empty.length - 1} 道题仍需各自导入`
          );
        }
        for (const item of loose) {
          if (!assign) break;
          push(assign(), { ...item, by: "auto" });
        }
      }

      for (const [caseId, items] of groups) {
        items.sort((a, b) => a.path.localeCompare(b.path, "zh-CN", { numeric: true }));
        entries.push({
          caseId,
          text: items.map((x) => x.text).join("\n\n"),
          from: items.map((x) => x.path).join(", "),
          by: items.every((x) => x.by === "auto") ? "auto" : "name",
        });
      }
      var fileNotes = notes;
    }

    const saved = [];
    const skipped = [];
    for (const e of entries) {
      if (!valid.has(e.caseId)) {
        skipped.push({ caseId: e.caseId, reason: "no-such-case", from: e.from });
        continue;
      }
      if (!e.text.trim()) {
        skipped.push({ caseId: e.caseId, reason: "empty", from: e.from });
        continue;
      }
      saveAnswer(slug, e.caseId, e.text);
      saved.push({ caseId: e.caseId, chars: e.text.length, from: e.from, by: e.by || "name" });
    }

    broadcast("answers-changed", { slug, saved: saved.length });
    return json(res, 200, {
      ok: true,
      slug,
      label,
      mode: manifestKey ? "outputs.json" : "files",
      saved,
      skipped,
      failed,
      notes: fileNotes || [],
      total: entries.length,
      caseIds: [...valid.keys()],
    });
  }

  if (p === "/api/pack" && req.method === "GET") {
    const slug = url.searchParams.get("slug");
    const packPath = url.searchParams.get("pack") || undefined;
    const eff = buildEffectivePack(slug, { packPath, write: true });
    if (!eff.ok) return json(res, 409, eff);
    return json(res, 200, eff);
  }

  if (p === "/api/bind" && req.method === "POST") {
    let body;
    try {
      body = JSON.parse(await readBody(req, 1024 * 1024));
    } catch (e) {
      return json(res, 400, { ok: false, error: e.message });
    }
    const { slug, key, section } = body;
    if (!slug || !key) return json(res, 400, { ok: false, error: "slug-and-key-required" });
    const doc = writeBinding(slug, key, section ? { file: "SKILL.md", section } : null);
    return json(res, 200, { ok: true, bindings: doc });
  }

  if (p === "/api/grade" && req.method === "POST") {
    let body;
    try {
      body = JSON.parse(await readBody(req, 1024 * 1024));
    } catch (e) {
      return json(res, 400, { ok: false, error: e.message });
    }
    const r = await grade({
      slug: body.slug,
      packPath: body.packPath,
      model: body.model,
      baseUrl: body.baseUrl,
      apiKeyEnv: body.apiKeyEnv,
    });
    return json(res, r.ok ? 200 : 409, r);
  }

  if (p === "/api/revise" && req.method === "POST") {
    let body;
    try {
      body = JSON.parse(await readBody(req, 1024 * 1024));
    } catch (e) {
      return json(res, 400, { ok: false, error: e.message });
    }
    const r = await revise({
      slug: body.slug,
      packPath: body.packPath,
      iteration: body.iteration,
      dryRun: Boolean(body.dryRun),
      model: body.model,
      baseUrl: body.baseUrl,
      unit: body.unit,
      scope: body.scope,
      budgetChars: body.budgetChars,
    });
    return json(res, r.ok ? 200 : 409, r);
  }

  if (p === "/api/compare") {
    const r = compare({
      slug: url.searchParams.get("slug"),
      base: url.searchParams.get("base") || "",
      a: url.searchParams.get("a"),
      b: url.searchParams.get("b"),
    });
    return json(res, r.ok ? 200 : 409, r);
  }

  if (p.startsWith("/api/revisions/")) {
    return json(res, 200, { ok: true, items: revisionsOf(decodeURIComponent(p.split("/").pop())) });
  }

  if (p === "/api/import" && req.method === "POST") {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (e) {
      return json(res, e.message === "body-too-large" ? 413 : 400, { ok: false, error: e.message });
    }
    const result = importSkills({ files: body.files, label: body.label });
    if (!result.ok) {
      const map = {
        "no-skill-md": [422, "这个文件夹里没有 SKILL.md，没有可导入的技能"],
        "no-files": [400, "没有读到任何文件"],
        "too-many-files": [413, "文件数超过 800，请一次只拖一个技能目录"],
        "file-too-large": [413, "单个文件超过 8MB"],
        "total-too-large": [413, "总大小超过 40MB"],
        "bad-path": [400, "路径不合法"],
        "bad-slug": [400, "无法生成合法目录名"],
      };
      const [code, msg] = map[result.error] || [400, "导入失败：" + result.error];
      return json(res, code, { ok: false, error: result.error, message: msg, detail: result.detail });
    }
    // 每个导入的 skill 都落一份可在 eval/cases/<name>_case/ 里编辑的 case。
    // 生成失败不影响导入本身：技能已经进来了，case 可以稍后补。
    result.cases = await ensureCases(result.skills);
    broadcast("skills-changed", { skills: result.skills.map((s) => ({ slug: s.slug, name: s.name })) });
    return json(res, 200, result);
  }

  const delMatch = p.match(/^\/api\/skills\/([^/]+)\/delete$/);
  if (delMatch && req.method === "POST") {
    const slug = decodeURIComponent(delMatch[1]);

    // 先当导入副本删；找不到再看是不是改写稿。两者都不命中才拒绝。
    const imp = deleteImported(slug);
    if (imp.ok) {
      broadcast("skills-changed", { deleted: slug });
      return json(res, 200, imp);
    }
    if (imp.error === "outside-skills-dir") {
      return json(res, 400, {
        ok: false,
        error: imp.error,
        message: "这个技能的目录不在 eval_demo/skills 下，为安全起见不在界面删除",
        detail: imp.detail,
      });
    }

    const variant = deleteVariant(slug);
    if (variant.ok) {
      broadcast("skills-changed", { deleted: slug });
      return json(res, 200, variant);
    }
    if (variant.error === "outside-variants-dir") {
      return json(res, 400, {
        ok: false,
        error: variant.error,
        message: "这个改写版的目录不在 .state/variants 下，为安全起见不在界面删除",
        detail: variant.detail,
      });
    }

    return json(res, 404, {
      ok: false,
      error: "not-found",
      message: "没有这个技能：导入副本已不存在，也不是改写版；源目录不能在界面删除",
    });
  }

  const hideMatch = p.match(/^\/api\/skills\/([^/]+)\/(hide|unhide)$/);
  if (hideMatch && req.method === "POST") {
    const r = setHidden(decodeURIComponent(hideMatch[1]), hideMatch[2] === "hide");
    if (!r.ok) return json(res, 404, r);
    broadcast("skills-changed", { hidden: r.slug });
    return json(res, 200, r);
  }

  if (p === "/api/iterations") {
    const slug = url.searchParams.get("slug") || "";
    const base = slug ? path.join(RUNS_DIR, slug) : RUNS_DIR;
    return json(res, 200, { dir: base, items: listDirs(base) });
  }

  return json(res, 404, { error: "no-route", path: p });
};

const serveStatic = (req, res, url) => {
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/" || rel === "") rel = "/index.html";
  const target = path.normalize(path.join(PUBLIC, rel));
  if (!target.startsWith(PUBLIC)) {
    res.writeHead(403).end("forbidden");
    return;
  }
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("not found");
      return;
    }
    const type = MIME[path.extname(target).toLowerCase()] || "application/octet-stream";
    // 前端脚本必须每次回源：改了 app.js 却看到旧界面（旧默认值、旧标签）
    // 是排查判分走哪时最容易被误导的坑。
    const cacheable = !/\.(html|js|mjs|css)$/i.test(target);
    res.writeHead(200, {
      "content-type": type,
      "content-length": st.size,
      "cache-control": cacheable ? "no-cache" : "no-store, must-revalidate",
    });
    fs.createReadStream(target).pipe(res);
  });
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || HOST + ":" + PORT}`);
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type",
    });
    return res.end();
  }
  if (url.pathname.startsWith("/api/")) {
    res.setHeader("access-control-allow-origin", "*");
    try {
      return await handleApi(req, res, url);
    } catch (e) {
      return json(res, 500, { error: "internal", message: String(e && e.message) });
    }
  }
  return serveStatic(req, res, url);
});

server.listen(PORT, HOST, () => {
  const st = stateSummary();
  console.log("");
  console.log("  Skill 改写工作台  http://" + HOST + ":" + PORT);
  console.log("  技能   " + st.skills.map((s) => s.slug).join(", "));
  console.log("  迭代   " + st.iterations.map((i) => i.id).join(", "));
  console.log("  答卷   " + path.join(__dirname, ".state", "answers"));
  const py = resolvePython();
  console.log("  Python " + py.cmd + (py.note ? " " + py.note : ""));
  console.log("");
});
