const $ = (s, r = document) => r.querySelector(s);

const esc = (s) =>
  String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const fmtInt = (n) => new Intl.NumberFormat("zh-CN").format(Math.round(n || 0));
const fmtPct = (a, b) => (b ? Math.round((a / b) * 100) : 0) + "%";
const fmtRate = (v) => (v == null ? "—" : (v * 100).toFixed(1) + "%");
const fmtChars = (n) => {
  const v = Number(n) || 0;
  return (v >= 1000 ? (v / 1000).toFixed(1).replace(/\.0$/, "") + "k" : String(v)) + " 字";
};
const toneOf = (v) => (v == null ? "var(--text-3)" : v >= 0.8 ? "var(--green)" : v >= 0.6 ? "var(--amber)" : "var(--red)");
const short = (s, n = 48) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

// 断言只来自评测包：每个 case 的 assertionCount 相加
const asrtTotal = (s) => (s.cases || []).reduce((n, c) => n + (c.assertionCount || 0), 0);

const api = async (p) => {
  const r = await fetch(p, { cache: "no-store" });
  const d = await r.json().catch(() => ({ error: "bad-json" }));
  if (!r.ok) {
    const e = new Error(d.message || d.error || `HTTP ${r.status}`);
    e.payload = d;
    throw e;
  }
  return d;
};

const post = async (p, body) => {
  const r = await fetch(p, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({ error: "bad-json" }));
  if (!r.ok) {
    const e = new Error(d.message || d.error || `HTTP ${r.status}`);
    e.payload = d;
    throw e;
  }
  return d;
};

/* ---------------- state ---------------- */

// 判分/改写配置的唯一真值在后端 eval_demo/.env，由「设置」页读写。
// 这里不再用 localStorage 存 model / baseUrl：存过之后浏览器不刷新就一直是
// 旧值（比如 qwen2.5:7b-instruct + localhost:11434），界面看着"有配置"，
// 实际打的是早已停掉的 Ollama，判分必然全灭，而且从界面上看不出来。
const state = {
  home: null,
  skill: null,
  caseDetail: null,
  units: null,
  pack: null,
  tab: "answers",
  activeCase: null,
  draft: "",
  dirty: false,
  busy: null,
  result: null,
  compare: null,
  compareA: "",
  compareB: "",
  model: "",
  baseUrl: "",
  config: null, // GET /api/config 的返回：三行配置的生效值 + 掩码
  configDraft: null, // 设置页里还没保存的输入
  configProbe: null, // 「测试连接」的结果
  configBusy: "", // "save" | "test" | ""
  importBusy: "",
  importResult: null,
  answersSlug: "",
};

/* ---------------- sidebar ---------------- */

const SOURCE_LABEL = { run: "已评测", staging: "源目录", import: "导入", variant: "改写版" };

function sidebarHtml() {
  const h = state.home;
  const cur = state.skill && state.skill.slug;
  const items = (h ? h.skills : [])
    .map((s) => {
      const active = s.slug === cur;
      const badge = SOURCE_LABEL[s.source] || s.source;
      const score = s.latest ? `${s.latest.passed}/${s.latest.total}` : s.cases.length ? "未判分" : "无题";
      const canDelete = s.source === "import" || s.source === "variant";
      const delText = s.source === "variant" ? "删稿" : "移除";
      const delTitle =
        s.source === "variant" ? "删除这份改写稿，源技能不动" : "移除导入副本，源目录不动";
      return `<div class="skill-wrap ${active ? "active" : ""}">
        <a class="skill ${active ? "active" : ""} ${canDelete ? "has-del" : ""}" href="#/s/${encodeURIComponent(s.slug)}">
          <div class="skill-top">
            <span class="skill-name">${esc(s.name)}</span>
            <span class="skill-score">${esc(score)}</span>
          </div>
          <div class="skill-sub">
            <span class="tag ${s.source}">${badge}</span>
            <span>${s.cases.length} 题 · ${asrtTotal(s)} 条断言</span>
          </div>
        </a>
        ${
          canDelete
            ? `<button class="skill-del" data-del-skill="${esc(s.slug)}" data-del-kind="${esc(
                s.source
              )}" title="${esc(delTitle)}">${esc(delText)}</button>`
            : ""
        }
      </div>`;
    })
    .join("");

  const onSettings = parseHash().view === "settings";
  const cfg = state.config;
  const cfgBad = Boolean(cfg && cfg.fields && !cfg.ready);

  return `<div class="brand"><b>Skill 改写工作台</b><span>答卷 → 判分 → 归因 → 改写 → 对比</span></div>
    <a class="nav ${!cur && !onSettings ? "active" : ""}" href="#/">总览</a>
    <a class="nav ${onSettings ? "active" : ""}" href="#/settings">设置${
      cfgBad ? ' <span class="tag" style="color:var(--bad, #e03131)">缺配置</span>' : ""
    }</a>
    <div class="side-label">技能</div>
    ${items || '<div class="side-empty">还没有技能</div>'}
    <a class="side-import" href="#/">＋ 导入 skill / 答卷文件夹</a>
    <div class="side-foot">
      <span class="mono">${esc((h && h.workspace) || "")}</span>
    </div>`;
}

/* ---------------- 文件夹导入 ---------------- */

// 拖入/选择的是一个文件夹，去掉最外层文件夹名，后端只关心相对这个根的路径
const stripRoot = (p) => {
  const parts = String(p || "").replace(/\\/g, "/").split("/").filter(Boolean);
  return (parts.length > 1 ? parts.slice(1) : parts).join("/");
};

const isJunk = (p) =>
  /(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db)(\/|$)/i.test(p) || /(^|\/)\.[^/]+$/.test(p);

const walkEntry = async (entry, rel, out) => {
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    out.push({ path: rel || entry.name, file });
    return;
  }
  if (!entry.isDirectory) return;
  const reader = entry.createReader();
  let batch;
  do {
    batch = await new Promise((res, rej) => reader.readEntries(res, rej));
    for (const child of batch) {
      await walkEntry(child, rel ? `${rel}/${child.name}` : child.name, out);
    }
  } while (batch.length > 0); // readEntries 每次最多 100 条，要读到空为止
};

const filesFromDrop = async (dt) => {
  const out = [];
  const entries = [...(dt.items || [])]
    .map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null))
    .filter(Boolean);
  let label = "";
  if (entries.length) {
    for (const e of entries) {
      if (e.isDirectory) {
        if (!label) label = e.name;
        await walkEntry(e, "", out);
      } else {
        const file = await new Promise((res, rej) => e.file(res, rej));
        out.push({ path: e.name, file });
      }
    }
  } else {
    for (const file of [...(dt.files || [])]) {
      out.push({ path: stripRoot(file.webkitRelativePath || file.name), file });
    }
  }
  return { files: out, label };
};

const filesFromInput = (input) => {
  const list = [...(input.files || [])];
  return {
    files: list.map((file) => ({ path: stripRoot(file.webkitRelativePath || file.name), file })),
    label: list[0] && list[0].webkitRelativePath ? list[0].webkitRelativePath.split("/")[0] : "",
  };
};

const toBase64 = async (file) => {
  const buf = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < buf.length; i += chunk) {
    bin += String.fromCharCode.apply(null, buf.subarray(i, i + chunk));
  }
  return btoa(bin);
};

const answersTarget = () => {
  // 在技能页拖答卷，永远归到当前这条技能；总览页才用下拉里选的
  if (parseHash().view === "skill" && state.skill) return state.skill.slug;
  const candidates = ((state.home && state.home.skills) || []).filter((s) => (s.cases || []).length);
  return state.answersSlug || (candidates[0] && candidates[0].slug) || "";
};

async function importSkillFolder(bundle) {
  state.importBusy = "skill";
  render();
  try {
    const files = [];
    let hasHeadings = null;
    for (const f of bundle.files) {
      if (isJunk(f.path)) continue;
      files.push({ path: f.path, b64: await toBase64(f.file) });
      if (/(^|\/)SKILL\.md$/i.test(f.path)) hasHeadings = /^#{2,}\s+/m.test(await f.file.text());
    }
    if (!files.length) throw new Error("这个文件夹里没有可读文件");
    const d = await post("/api/import", { label: bundle.label, files });
    state.importResult = { kind: "skill", ...d, label: bundle.label, hasHeadings };
    toast(`已导入 ${(d.skills || []).length} 个技能`);
  } catch (e) {
    state.importResult = { kind: "skill", ok: false, error: e.message, payload: e.payload };
    toast(e.message, true);
  } finally {
    state.importBusy = "";
    await loadHome({ force: true });
    await navigate();
  }
}

async function importAnswersFolder(bundle) {
  state.importBusy = "answers";
  render();
  try {
    // 编辑器里有未保存的手改内容时先落盘，别被批量导入冲掉
    if (state.dirty && state.skill && state.activeCase) {
      await post("/api/answer", { slug: state.skill.slug, caseId: state.activeCase, text: state.draft });
      state.dirty = false;
    }
    const files = [];
    const ignored = [];
    for (const f of bundle.files) {
      if (isJunk(f.path)) continue;
      if (/\.json$/i.test(f.path) && !/outputs\.json$/i.test(f.path)) continue;
      // 纯文本原样送；pdf / word / html 这些送二进制，后端抽出正文再当答卷
      if (/\.(md|markdown|txt|csv)$/i.test(f.path)) {
        files.push({ path: f.path, text: await f.file.text() });
      } else if (/\.(pdf|docx?|rtf|odt|html?|xlsx?|xlsm)$/i.test(f.path)) {
        files.push({ path: f.path, b64: await toBase64(f.file) });
      } else if (/outputs\.json$/i.test(f.path)) {
        files.push({ path: f.path, text: await f.file.text() });
      } else {
        ignored.push(f.path);
      }
    }
    if (!files.length) {
      throw new Error(
        `没有可导入的答卷：支持 .md / .txt / .csv / .pdf / .docx / .doc / .rtf / .html / .xlsx${
          ignored.length ? `（忽略了 ${ignored.length} 个：${ignored.slice(0, 3).join("、")}）` : ""
        }`
      );
    }
    const d = await post("/api/answers/import", {
      slug: answersTarget(),
      // 正在看某道题时，文件名对不上的答卷默认归它，不用改名
      caseId: parseHash().view === "skill" && state.activeCase ? state.activeCase : "",
      label: bundle.label,
      files,
    });
    state.importResult = { kind: "answers", ...d, label: bundle.label };
    toast(`已导入 ${(d.saved || []).length} 份答卷`);
  } catch (e) {
    state.importResult = { kind: "answers", ok: false, error: e.message, payload: e.payload };
    toast(e.message, true);
  } finally {
    state.importBusy = "";
    await loadHome({ force: true });
    await navigate();
  }
}

function importResultHtml({ only } = {}) {
  if (state.importBusy) {
    return `<div class="import-result busy">正在读取并导入 ${
      state.importBusy === "skill" ? "skill" : "答卷"
    } 文件夹…</div>`;
  }
  const r = state.importResult;
  if (!r || (only && r.kind !== only)) return "";

  if (!r.ok) {
    const detail = r.message || (r.payload && r.payload.message) || r.error || "";
    return `<div class="import-result bad"><b>导入失败</b> ${esc(detail)}</div>`;
  }

  if (r.kind === "skill") {
    // 同一条结果只要画一次：后端已经按 slug 收口，这里再兜一层，避免出现两行一模一样的
    const uniq = (arr, keyOf) => {
      const seen = new Set();
      return (arr || []).filter((x) => {
        const k = keyOf(x);
        if (k == null || seen.has(k)) return k == null;
        seen.add(k);
        return true;
      });
    };
    const skills = uniq(r.skills, (s) => s.slug);
    const cases = uniq(r.cases, (c) => c.case || c.slug);

    const skillVal = skills
      .map((s) => {
        const bad = (s.checks || []).filter((c) => c.level !== "ok");
        return `<span class="skill-hit"><a href="#/s/${encodeURIComponent(s.slug)}">${esc(
          s.name || s.slug
        )}</a> <span class="muted">${esc(s.fileCount)} 个文件</span></span>${
          bad.length ? `<span class="warn">${esc(bad.map((c) => c.text).join("；"))}</span>` : ""
        }`;
      })
      .join(`<span class="muted">·</span>`);

    const made = cases.filter((c) => c.case);
    const caseVal = made.length
      ? made.map((c) => `<span class="mono">${esc(c.case)}</span>`).join("")
      : `<span class="warn">未能生成，可在仓库根跑 <span class="mono">python3 eval/new_pack.py &lt;skill 目录&gt; --apply</span></span>`;

    return `<div class="import-result ok">
      <div class="import-kv"><span class="k">已导入技能</span><span class="v">${skillVal}</span></div>
      <div class="import-kv stack"><span class="k">已生成 case</span><span class="v">${caseVal}</span></div>
      ${
        r.hasHeadings === false
          ? `<div class="import-tip bad">SKILL.md 没有 <code>##</code> 标题小节：判分/改写会卡在 no-sections。</div>`
          : ""
      }
    </div>`;
  }

  const saved = (r.saved || [])
    .map(
      (x) => `<div class="import-line"><span class="mono">${esc(x.caseId)}</span><span>${fmtChars(
        x.chars
      )}</span><span class="muted">${esc(short(x.from || "", 42))}</span>${
        x.by === "auto" ? `<span class="tag" title="文件名对不上题号，已按规则归入">自动归题</span>` : ""
      }</div>`
    )
    .join("");
  const notes = (r.notes || []).map((n) => `<div class="import-tip">${esc(n)}</div>`).join("");
  const skipped = (r.skipped || [])
    .map(
      (x) => `<div class="import-line"><span class="mono">${esc(x.caseId)}</span><span class="warn">${
        x.reason === "no-such-case" ? "没有这道题" : "内容为空"
      }</span><span class="muted">${esc(short(x.from || "", 42))}</span></div>`
    )
    .join("");
  const failed = (r.failed || [])
    .map(
      (x) =>
        `<div class="import-line"><span class="mono">${esc(short(x.path, 42))}</span><span class="warn">${esc(
          x.reason
        )}</span></div>`
    )
    .join("");
  return `<div class="import-result ok">
    <b>已导入 ${(r.saved || []).length} 份答卷 → ${esc(r.slug)}</b>${saved}
    ${notes}
    ${skipped ? `<div class="import-sub">跳过 ${(r.skipped || []).length} 个：${skipped}</div>` : ""}
    ${failed ? `<div class="import-sub">解析失败 ${(r.failed || []).length} 个：${failed}</div>` : ""}
    ${
      !(r.saved || []).length && (r.caseIds || []).length
        ? `<div class="import-tip">当前技能的题：<code>${esc((r.caseIds || []).join(" / "))}</code></div>`
        : ""
    }
    <div class="import-tip">到 <a href="#/s/${encodeURIComponent(
      r.slug
    )}?tab=answers">答卷页</a> 查看，保存后即可判分。</div>
  </div>`;
}

function importPanelHtml() {
  const skills = (state.home && state.home.skills) || [];
  // 全量列出：新导入的技能往往还没有 case，也应当能选到，否则会误以为「丢了」
  const candidates = skills;
  const slug = answersTarget();
  const target = skills.find((s) => s.slug === slug) || state.skill;
  const caseIds = target && target.cases ? target.cases.map((c) => c.id) : [];
  const opts = candidates
    .map(
      (s) =>
        `<option value="${esc(s.slug)}" ${s.slug === slug ? "selected" : ""}>${esc(
          s.name || s.slug
        )}${(s.cases || []).length ? "" : "（无题）"}</option>`
    )
    .join("");

  return `<div class="group import-group">
    <div class="group-head"><b>从文件夹导入</b><span>skill 和答卷都从这里进页面，不用命令行</span></div>
    <div class="import-grid">
      <div class="drop" data-drop="skill">
        <div class="drop-title">① Skill 文件夹</div>
        <div class="drop-hint">拖进来，或选一个文件夹。里面要有 <code>SKILL.md</code>，且正文含 <code>##</code> 标题小节。同名会替换导入副本，原目录不动。</div>
        <label class="btn sm file">选择 skill 文件夹
          <input type="file" data-import="skill" webkitdirectory directory multiple>
        </label>
      </div>
      <div class="drop" data-drop="answers">
        <div class="drop-title">② 答卷</div>
        <div class="drop-hint">拖进来，或选文件夹 / 单个文件，<b>文件名随便起</b>：对不上题号会自动归到当前这道题（只有一道题就直接归它）。支持 <code>.md/.txt/.csv/.pdf/.docx/.doc/.rtf/.html</code>；也支持 <code>&lt;case-id&gt;/</code> 子目录多文件合并、或 <code>outputs.json</code> 清单。</div>
        <div class="import-row">
          <label>归入技能 <select data-answers-slug>${opts || '<option value="">（先导入技能）</option>'}</select></label>
          <label class="btn sm file">选择答卷文件夹
            <input type="file" data-import="answers" webkitdirectory directory multiple accept=".md,.markdown,.txt,.csv,.pdf,.doc,.docx,.rtf,.html,.xlsx,.xlsm,.json">
          </label>
          <label class="btn sm file">选择答卷文件
            <input type="file" data-import="answers" multiple accept=".md,.markdown,.txt,.csv,.pdf,.doc,.docx,.rtf,.html,.xlsx,.xlsm,.json">
          </label>
        </div>
        <div class="case-ids">题目 id：${
          caseIds.length
            ? caseIds.map((id) => `<code>${esc(id)}</code>`).join(" ")
            : '<span class="muted">这个技能还没有评测包</span>'
        }</div>
      </div>
    </div>
    ${importResultHtml()}
  </div>`;
}

function answerDropHtml() {
  return `<div class="drop compact" data-drop="answers">
      <span>把答卷文件 / 文件夹拖到这里，文件名不用改，会归到当前这道题（md / txt / csv / pdf / docx / doc / rtf / html）</span>
      <label class="btn sm file">选择文件夹
        <input type="file" data-import="answers" webkitdirectory directory multiple accept=".md,.markdown,.txt,.csv,.pdf,.doc,.docx,.rtf,.html,.xlsx,.xlsm,.json">
      </label>
      <label class="btn sm file">选择文件
        <input type="file" data-import="answers" multiple accept=".md,.markdown,.txt,.csv,.pdf,.doc,.docx,.rtf,.html,.xlsx,.xlsm,.json">
      </label>
    </div>
    ${importResultHtml({ only: "answers" })}`;
}

/* ---------------- home ---------------- */

function caseMatrix() {
  const skills = state.home.skills.filter((s) => s.cases.length);
  if (!skills.length) {
    return `<div class="empty">还没有任何评测包里的 case。先导入一个带 SKILL.md 的技能。</div>`;
  }
  const graded = skills.filter((s) => s.progress && s.progress.length);
  if (!graded.length) {
    return `<div class="empty">还没有任何一轮判分。先在一份答卷上点「判分」，这页就会亮起来。</div>`;
  }

  const rows = skills
    .map((s) => {
      const pills = (s.progress || [])
        .map((p) => {
          const rate = p.total ? p.passed / p.total : null;
          return `<span class="pcase" title="${esc(p.caseId)} ${p.passed}/${p.total}">
            <i style="background:${toneOf(rate)}"></i>${esc(short(p.caseId, 30))} <b>${p.passed}/${p.total}</b>
          </span>`;
        })
        .join("") || '<span class="muted">未判分</span>';
      const rate = s.latest ? s.latest.assertionRate : null;
      return `<tr>
        <td><a href="#/s/${encodeURIComponent(s.slug)}">${esc(s.name)}</a></td>
        <td class="num">${s.cases.length}</td>
        <td class="num">${asrtTotal(s)}</td>
        <td class="num" style="color:${toneOf(rate)}">${s.latest ? `${s.latest.passed}/${s.latest.total}` : "—"}</td>
        <td class="pcases">${pills}</td>
      </tr>`;
    })
    .join("");

  return `<div class="group">
      <div class="group-head"><b>断言通过情况</b><span>最近一轮判分，按题拆开；断言全部来自评测包</span></div>
      <table class="matrix">
        <thead><tr>
          <th style="width:26%">技能</th><th class="num">题</th><th class="num">断言</th><th class="num">最近一轮</th><th>逐题</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function stageOf(s) {
  const answered = s.cases.filter((c) => c.answered).length;
  const steps = [
    { k: "答卷", v: `${answered}/${s.cases.length || 0}`, on: s.cases.length > 0 && answered === s.cases.length },
    { k: "判分", v: s.iterations.length ? `${s.iterations.length} 轮` : "—", on: s.iterations.length > 0 },
    { k: "改写", v: "—", on: false },
    { k: "对比", v: "—", on: false },
  ];
  return steps
    .map((x) => `<span class="step ${x.on ? "on" : ""}">${x.k} <b>${esc(x.v)}</b></span>`)
    .join('<span class="arrow">→</span>');
}

function homeHtml() {
  const h = state.home;
  if (!h) return '<div class="empty">加载中…</div>';

  const cards = h.skills
    .map((s) => {
      const rate = s.latest ? s.latest.assertionRate : null;
      return `<div class="skillcard">
        <div class="skillcard-head">
          <div>
            <div class="skillcard-name">${esc(s.name)}</div>
            <div class="skillcard-path mono">${esc(s.root)}</div>
          </div>
          <div class="skillcard-score" style="color:${toneOf(rate)}">${rate == null ? "未判分" : fmtPct(s.latest.passed, s.latest.total)}</div>
        </div>
        <div class="skillcard-steps">${stageOf(s)}</div>
        <div class="skillcard-foot">
          <span>${asrtTotal(s)} 条断言</span>
          <span>${s.cases.length} 个 case</span>
          <span>${s.packs.length} 个包</span>
          <a class="btn sm" href="#/s/${encodeURIComponent(s.slug)}?tab=answers">进入工作台</a>
        </div>
      </div>`;
    })
    .join("");

  return `<div class="page-head">
      <div>
        <h1 class="page-title">总览</h1>
        <div class="page-sub">这一页只做一件事：把「一份答卷 → 一轮判分 → 一次改写 → 一次对比」串成一条能重跑的链。</div>
      </div>
    </div>
    ${importPanelHtml()}
    ${caseMatrix()}
    <div class="group">
      <div class="group-head"><b>技能</b><span>${h.skills.length} 个 · ${h.packs.length} 个评测包 · ${h.iterations.length} 轮迭代</span></div>
      <div class="cards">${cards || '<div class="empty">还没有技能。拖一个带 SKILL.md 的文件夹进来。</div>'}</div>
    </div>`;
}

/* ---------------- skill header ---------------- */

function tabsHtml(s) {
  const tabs = [
    ["answers", "答卷", s.cases.filter((c) => c.answered).length + "/" + s.cases.length],
    ["revise", "归因与改写", s.iterations.length ? "可跑" : "待判分"],
    ["compare", "对比", ""],
    ["units", "可编辑单元", ""],
  ];
  return `<div class="tabs">${tabs
    .map(
      ([k, label, badge]) =>
        `<a class="tab ${state.tab === k ? "on" : ""}" href="#/s/${encodeURIComponent(s.slug)}?tab=${k}">${label}${
          badge ? `<span>${esc(badge)}</span>` : ""
        }</a>`
    )
    .join("")}</div>`;
}

function skillHeader(s) {
  const rate = s.latest ? s.latest.assertionRate : null;
  return `<div class="crumb"><a href="#/">总览</a><span>/</span><span>${esc(s.name)}</span></div>
    <div class="page-head">
      <div>
        <h1 class="page-title">${esc(s.name)}</h1>
        <div class="page-sub mono">${esc(s.root)}</div>
      </div>
      <div class="head-right">
        <span class="tag ${s.source}">${SOURCE_LABEL[s.source] || s.source}</span>
        <span class="pill" style="color:${toneOf(rate)}">${
          rate == null ? "未判分" : `${s.latest.passed}/${s.latest.total} · ${fmtPct(s.latest.passed, s.latest.total)}`
        }</span>
      </div>
    </div>
    ${s.packError ? `<div class="note bad">评测包读不出来：${esc(s.packError.message || s.packError.error)}</div>` : ""}
    ${tabsHtml(s)}`;
}

/* ---------------- answers tab ---------------- */

function caseListHtml(s) {
  const rows = s.cases
    .map((c) => {
      const active = state.activeCase === c.id;
      const rate = c.latest ? c.latest.rate : null;
      return `<a class="caseitem ${active ? "on" : ""}" href="#/s/${encodeURIComponent(s.slug)}?tab=answers&case=${encodeURIComponent(c.id)}">
        <div class="caseitem-top">
          <span class="caseitem-id">${esc(c.id)}</span>
          <span class="dot ${c.answered ? "ok" : ""}" title="${c.answered ? "已有答卷" : "还没有答卷"}"></span>
        </div>
        <div class="caseitem-prompt">${esc(short(c.prompt || "（无题面）", 56))}</div>
        <div class="caseitem-meta">
          <span>${c.assertions.length} 条断言</span>
          <span style="color:${toneOf(rate)}">${rate == null ? "未判分" : `${c.latest.passed}/${c.latest.total}`}</span>
        </div>
      </a>`;
    })
    .join("");
  return `<div class="caselist"><div class="caselist-head">用例 <span>${s.cases.length}</span></div>${rows}</div>`;
}

function assertionRows(assertions, grading) {
  const results = new Map();
  for (const a of (grading && grading.assertion_results) || []) {
    results.set(String(a.text || "").replace(/\s+/g, ""), a);
  }
  return assertions
    .map((a, i) => {
      const r = results.get(String(a.text || "").replace(/\s+/g, ""));
      const state_ = !r ? "todo" : r.passed ? "pass" : "fail";
      return `<div class="arow ${state_}">
        <span class="abadge n">${i + 1}</span>
        <div class="atext">
          <div>${esc(a.text)}</div>
          <div class="ameta">
            <span class="mono">${esc((a.ref && a.ref.section) || "未绑定小节")}</span>
            ${r && !r.passed && r.evidence ? `<span class="ev">${esc(short(r.evidence, 70))}</span>` : ""}
          </div>
        </div>
        <span class="astate ${state_}">${state_ === "todo" ? "—" : state_ === "pass" ? "PASS" : "FAIL"}</span>
      </div>`;
    })
    .join("");
}

function answerPanel(s) {
  const d = state.caseDetail;
  if (!d) return '<div class="empty pad">正在读取这份答卷…</div>';

  const c = d.case;
  const prompt = (s.cases.find((x) => x.id === c.id) || {}).prompt || "";
  const g = d.grading;
  const passed = g ? (g.assertion_results || []).filter((a) => a.passed).length : 0;
  const total = g ? (g.assertion_results || []).length : 0;

  return `<div class="answer">
    <div class="prompt">
      <div class="prompt-head"><span>题面</span><span>${fmtChars(prompt.length)}</span></div>
      <div class="prompt-body">${esc(prompt || "（这个 case 没有题面）")}</div>
    </div>
    ${
      s.source === "variant" && d.case.answerInherited
        ? `<div class="note bad">这份答卷是从父技能继承来的（同一份答案，同一批断言）。改写版要证明自己更好，必须按新技能重写一份——judge 只看答卷，不会因为你换了 SKILL.md 就改分。</div>`
        : ""
    }

    <div class="group">
      <div class="group-head"><b>判分标准</b><span>${c.assertions.length} 条断言 · 全部来自评测包</span></div>
      <div class="rows">${assertionRows(c.assertions, g)}</div>
    </div>

    <div class="group">
      <div class="group-head">
        <b>答卷</b>
        <span>${g ? `上一轮 ${esc(g.iteration)} · ${passed}/${total}` : "还没有判分"}</span>
      </div>
      ${answerDropHtml()}
      <div class="editorbar">
        <label class="btn sm file">上传 .md / .txt<input type="file" id="answerFile" accept=".md,.markdown,.txt,.json"></label>
        <button class="btn sm" id="saveAnswer">保存答卷</button>
        <span class="muted" id="draftState">${state.dirty ? "有未保存修改" : "已保存"}</span>
        <span class="muted" style="margin-left:auto">${fmtChars(state.draft.length)}</span>
      </div>
      <textarea id="answerText" class="editor" spellcheck="false" placeholder="把模型生成的答卷粘贴到这里，或上传一个文件。保存后点下面的「判分」。">${esc(
        state.draft
      )}</textarea>
      <div class="editorfoot">
        <div class="judgeopts">
          <label>judge <input id="modelInput" value="${esc(state.model)}" spellcheck="false"></label>
          <label>endpoint <input id="baseInput" value="${esc(state.baseUrl)}" spellcheck="false"></label>
        </div>
        <button class="btn primary" id="runGrade">判分这份答卷</button>
      </div>
      ${judgeHintHtml()}
    </div>
    ${state.result && state.result.kind === "grade" ? resultPanel() : ""}
  </div>`;
}

// 这两个输入框是「这一轮临时覆盖」，默认值来自设置页。真正的持久配置在
// .env 里；这里只提示偏差和明显的坑（本机 ollama 没开就别指望有分）。
function judgeHintHtml() {
  const cfgModel = (cfgField("EVAL_JUDGE_MODEL") || {}).value || "";
  const cfgBase = (cfgField("OPENAI_BASE_URL") || {}).value || "";
  const drift = (cfgModel && state.model !== cfgModel) || (cfgBase && state.baseUrl !== cfgBase);
  const local = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(state.baseUrl || "");
  if (!drift && !local) return "";
  const bits = [];
  if (drift) bits.push("这一轮用的是临时覆盖值，不是设置页里保存的那份");
  if (local) bits.push("endpoint 指向本机（Ollama / LM Studio），本机没起服务就会整轮判分失败");
  return `<div class="note ${local ? "bad" : ""}">${esc(bits.join("；"))}。<a href="#/settings">去设置页</a>改持久配置。</div>`;
}

function resultPanel() {
  const r = state.result;
  if (!r) return "";
  const ok = r.data && r.data.ok;
  const head = r.kind === "grade" ? (ok ? "判分完成" : "判分没有产出") : r.kind === "revise" ? (ok ? "改写完成" : "改写没有产出") : "结果";
  return `<div class="group result ${ok ? "" : "bad"}">
    <div class="group-head"><b>${head}</b><span>${r.ms ? (r.ms / 1000).toFixed(1) + "s" : ""}</span></div>
    ${
      r.kind === "grade" && ok
        ? `<div class="result-meta"><span>迭代 <b class="mono">${esc(r.data.iteration)}</b></span><span>${r.data.passed}/${r.data.total} 通过</span><span>${esc(
            r.data.judgeModel
          )}</span></div>`
        : ""
    }
    ${r.note ? `<div class="note">${esc(r.note)}</div>` : ""}
    <pre class="log">${esc(r.log || "")}</pre>
  </div>`;
}

/* ---------------- revise tab ---------------- */

function pipelineHtml(s) {
  const answered = s.cases.filter((c) => c.answered).length;
  const steps = [
    ["1", "答卷", `${answered}/${s.cases.length}`],
    ["2", "判分", s.iterations.length ? `${s.iterations.length} 轮` : "待跑"],
    ["3", "归因", state.pack ? `${state.pack.assertionCount} 条断言` : "待生成"],
    ["4", "改写", state.result && state.result.kind === "revise" && state.result.data.ok ? "已产出" : "待跑"],
    ["5", "对比", "另起一轮"],
  ];
  return `<div class="pipeline">${steps
    .map(
      ([n, k, v]) =>
        `<div class="pstep"><span class="n">${n}</span><span class="k">${k}</span><span class="v">${esc(v)}</span></div>`
    )
    .join("")}</div>`;
}

function bindTable(s) {
  const p = state.pack;
  if (!p) return '<div class="empty pad">还没有生成有效包。</div>';
  const opts = (sec) =>
    (p.sections || [])
      .map((x) => `<option value="${esc(x.name)}" ${x.name === sec ? "selected" : ""}>${esc(x.name)}</option>`)
      .join("");

  const blocks = p.cases
    .map(
      (c) => `<div class="bindcase">
      <div class="bindcase-head"><b class="mono">${esc(c.id)}</b><span>${c.assertions.length} 条断言</span></div>
      ${c.assertions
        .map(
          (a, i) => `<div class="bindrow">
            <span class="abadge n">${i + 1}</span>
            <span class="bindtext" title="${esc(a.text)}">${esc(a.text)}</span>
            <select class="bindselect" data-key="${esc(a.key)}">
              <option value="">（不绑定）</option>
              ${opts(a.ref && a.ref.section)}
            </select>
            <span class="bindtag ${a.manual ? "manual" : ""}">${a.manual ? "人工" : "自动"}</span>
          </div>`
        )
        .join("")}
    </div>`
    )
    .join("");

  return `<div class="group">
    <div class="group-head"><b>断言 → 小节</b><span>改这一节，才可能改到这几条断言</span></div>
    <div class="note">${(p.warnings || []).map(esc).join("<br>")}</div>
    <div class="bindlist">${blocks}</div>
    <div class="cmd mono">${esc(p.file)}</div>
  </div>`;
}

function variantsHtml(s) {
  const list = (state.home ? state.home.skills : []).filter(
    (x) => x.source === "variant" && (x.slug === s.slug || x.slug.startsWith((s.base || s.slug) + "-"))
  );
  if (!list.length) return '<div class="empty">还没有改写版本。跑一次「开始改写」就会出现在这里，并自动成为一个可判分的新技能。</div>';
  return `<div class="variants">${list
    .map(
      (v) => `<a class="variant" href="#/s/${encodeURIComponent(v.slug)}?tab=answers">
        <div class="variant-top"><b>${esc(v.slug)}</b><span>${v.latest ? `${v.latest.passed}/${v.latest.total}` : "未判分"}</span></div>
        <div class="variant-path mono">${esc(v.root)}</div>
      </a>`
    )
    .join("")}</div>`;
}

// 只显示 "iteration-6（0/9）" 时，同分同模型的两轮根本分不出来，
// 所以这里必须带上生成时间、判分模型，以及「这轮分数可不可用」。
function fmtIterAt(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 同一个模型名可以挂在多个接入点上（api.qnaigc.com / xapi.qnaigc.com /
// api.modelink.ai），限流与结构化输出表现未必一致，所以只写模型名不够。
function hostOf(url) {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return String(url).replace(/^https?:\/\//, "").split("/")[0];
  }
}

function iterLabel(i, isLatest) {
  const bits = [`${i.id}（${i.passed}/${i.total}）`];
  const at = fmtIterAt(i.at);
  if (at) bits.push(at);
  if (i.judge) bits.push(i.judge);
  const host = hostOf(i.judgeEndpoint);
  if (host) bits.push("@" + host);
  if (i.inconclusive) bits.push(`⚠ 判分器报错 ${i.errored}/${i.total}`);
  if (isLatest) bits.push("最新");
  return bits.join(" · ");
}

function iterIndexOf(key) {
  const list = state.skill ? state.skill.iterations : [];
  return list.findIndex((i) => i.key === key);
}

function iterNoteHtml(i) {
  if (!i) return "";
  if (i.inconclusive) {
    return `<div class="note bad" id="iterNote">这一轮 ${i.total} 条断言全是判分器返回无法解析（${
      i.judge || "judge"
    } 给的不是 JSON），系统按 fail-closed 把它们全记成 FAIL。所以 ${i.passed}/${i.total} 不是技能水平，别拿它当改写依据：先换 judge 模型或修解析重跑判分，或直接选另一轮。</div>`;
  }
  return `<div class="note" id="iterNote">改写只读这一轮的失败断言（${
    i.total - i.passed
  } 条失败 / 共 ${i.total} 条${i.at ? "，" + fmtIterAt(i.at) + " 判的" : ""}）。</div>`;
}

function reviseTab(s) {
  const iters = s.iterations;
  const usable = iters.filter((i) => !i.inconclusive);
  // 默认落在「最新且分数可用」的一轮，而不是浏览器挑的第一个 option
  const remembered = iters.find((i) => i.key === state.iterKey);
  const picked = remembered || usable[usable.length - 1] || iters[iters.length - 1] || null;
  const lastKey = iters.length ? iters[iters.length - 1].key : "";
  const itersHtml = iters
    .map(
      (i) =>
        `<option value="${esc(i.key)}" ${picked && i.key === picked.key ? "selected" : ""}>${esc(
          iterLabel(i, i.key === lastKey)
        )}</option>`
    )
    .join("");
  const packs = s.packs.map(
    (p) => `<option value="${esc(p.path)}" ${s.pack && p.path === s.pack.path ? "selected" : ""}>${esc(
      p.path.split("/").slice(-1)[0]
    )} · ${p.assertions} 条断言${p.hasRefs ? " · 带 refs" : ""}</option>`
  );
  return `${pipelineHtml(s)}
    <div class="group">
      <div class="group-head"><b>本轮设置</b><span>先把要改的那一轮判分选对</span></div>
      <div class="formgrid">
        <label>评测包<select id="packSelect">${packs.join("")}</select></label>
        <label>上一轮判分<select id="iterSelect">${itersHtml || '<option value="">还没有判分产物</option>'}</select></label>
        <label>改写模型<input id="modelInput" value="${esc(state.model)}" spellcheck="false"></label>
        <label>endpoint<input id="baseInput" value="${esc(state.baseUrl)}" spellcheck="false"></label>
      </div>
      ${iterNoteHtml(picked)}
      <div class="editorbar">
        <button class="btn" id="runDry">预览改写提示词（不调模型）</button>
        <button class="btn primary" id="runRevise" ${iters.length ? "" : "disabled"}>开始改写</button>
        <span class="muted">一次只改一个标题小节，改完写成一个新副本，不动原技能</span>
      </div>
    </div>

    ${bindTable(s)}

    ${state.result && (state.result.kind === "revise" || state.result.kind === "dry") ? reviseResult() : ""}

    <div class="group">
      <div class="group-head"><b>改写版本</b><span>每个版本都能单独判分</span></div>
      ${variantsHtml(s)}
    </div>`;
}

function reviseResult() {
  const r = state.result;
  const d = r.data || {};
  const v = d.variant;
  const change = v && v.changed;
  return `<div class="group result ${d.ok ? "" : "bad"}">
    <div class="group-head"><b>${r.kind === "dry" ? "改写提示词" : d.status === "ok" ? "改完了" : "没有改动"}</b><span>${r.ms ? (r.ms / 1000).toFixed(1) + "s" : ""}</span></div>
    ${
      change
        ? `<div class="diffhead">改动小节：<b>${esc(change.name)}</b></div>
           <div class="diff">
             <div class="diffcol"><div class="diffk">改前</div><pre>${esc(change.before)}</pre></div>
             <div class="diffcol"><div class="diffk">改后</div><pre>${esc(change.after)}</pre></div>
           </div>
           <div class="editorbar">
             <a class="btn primary sm" href="#/s/${encodeURIComponent(v.slug)}?tab=answers">打开新版本写答卷 →</a>
             <span class="muted mono">${esc(v.root)}</span>
           </div>`
        : ""
    }
    <pre class="log">${esc(r.log || "")}</pre>
  </div>`;
}

/* ---------------- compare tab ---------------- */

// 迭代 key 只在同一个 runs 根里唯一，跨技能看必须带上是谁的
const iterChoices = () => {
  const out = [];
  for (const sk of (state.home ? state.home.skills : [])) {
    for (const it of sk.iterations || []) {
      out.push({ ...it, name: sk.name, slug: sk.slug });
    }
  }
  return out;
};

const iterOptions = (sel) =>
  iterChoices()
    .map(
      (i) =>
        `<option value="${esc(i.key)}" ${i.key === sel ? "selected" : ""}>${esc(i.name)} · ${
          i.builtin ? "内置" : "本地"
        } · ${esc(i.id)}（${i.passed}/${i.total}）</option>`
    )
    .join("");

function compareTab(s) {
  const c = state.compare;
  const home = state.home ? state.home.skills : [];
  const meta = home.find((x) => x.slug === s.slug) || s;
  const baseSlug = meta.base || null;
  const baseSkill = baseSlug ? home.find((x) => x.slug === baseSlug) : null;

  // 变体只有一轮，跟自己比没意义：A 默认取父技能最新一轮，B 取自己
  const fallbackA =
    s.source === "variant"
      ? (baseSkill && baseSkill.latest && baseSkill.latest.key) || ""
      : (s.iterations[0] && s.iterations[0].key) || "";
  const fallbackB =
    s.source === "variant"
      ? (s.latest && s.latest.key) || ""
      : (s.iterations[s.iterations.length - 1] && s.iterations[s.iterations.length - 1].key) || "";

  const a = state.compareA || fallbackA;
  const b = state.compareB || fallbackB;
  const ready = Boolean(a && b && a !== b);

  let hint;
  if (ready) hint = "A 是基线那一轮，B 是新版本那一轮。两边断言集合必须一致，否则只比交集。";
  else if (s.source === "variant" && !s.iterations.length)
    hint = "这个改写版还没有判分。先在「答卷」页按新技能重写一份答卷，点判分；有了它自己的那一轮，这里才有东西可放。";
  else if (s.source === "variant" && !baseSkill)
    hint = "找不到父技能的判分产物，A 手动选一轮。";
  else hint = "这里需要两轮不同的判分产物。先跑一轮，再改一版、再跑一轮。";

  return `<div class="group">
    <div class="group-head"><b>两轮对比</b><span>口径：benchmark 优先，否则断言加权</span></div>
    <div class="formgrid two">
      <label>基线 A<select id="cmpA">${iterOptions(a)}</select></label>
      <label>新版本 B<select id="cmpB">${iterOptions(b)}</select></label>
    </div>
    <div class="editorbar"><button class="btn primary" id="runCompare" ${ready ? "" : "disabled"}>比较</button>
      <span class="muted">${esc(hint)}</span></div>
    ${c && c.ok ? compareResult(c) : c && !c.ok ? `<div class="note bad">${esc(c.message || c.error)}</div>` : ""}
  </div>`;
}

function compareResult(c) {
  if (!c.ok) {
    return `<div class="note bad">对比失败：${esc(c.message || c.error)}</div>`;
  }
  const verdict = { accept: "可以接受", reject: "不如基线", flat: "打平", undecided: "数据不足" }[c.verdict] || c.verdict;
  const tone = c.verdict === "accept" ? "var(--green)" : c.verdict === "reject" ? "var(--red)" : "var(--text-2)";
  return `<div class="cmp">
    <div class="cmp-score">
      <div><span class="k">A</span><b>${fmtRate(c.a.rate)}</b><span class="mono">${esc(c.a.id)}</span></div>
      <div class="delta" style="color:${c.delta > 0 ? "var(--green)" : c.delta < 0 ? "var(--red)" : "var(--text-3)"}">
        ${c.delta == null ? "—" : (c.delta > 0 ? "+" : "") + (c.delta * 100).toFixed(1) + " pt"}
      </div>
      <div><span class="k">B</span><b>${fmtRate(c.b.rate)}</b><span class="mono">${esc(c.b.id)}</span></div>
    </div>
    <div class="cmp-verdict" style="color:${tone}">${verdict} · 涨 ${c.gained} 条 / 掉 ${c.lost} 条${
      c.onlyA || c.onlyB ? ` · ${c.onlyA + c.onlyB} 条断言两轮口径不同` : ""
    }</div>
    <div class="rows">${(c.flips || [])
      .map(
        (f, i) => `<div class="arow ${f.to ? "pass" : "fail"}">
          <span class="abadge n">${i + 1}</span>
          <div class="atext"><div>${esc(f.text)}</div><div class="ameta">${f.from ? "PASS → FAIL" : "FAIL → PASS"} · ${esc(
            f.caseId
          )}${f.evidence ? " · " + esc(short(f.evidence, 48)) : ""}</div></div>
          <span class="astate ${f.to ? "pass" : "fail"}">${f.to ? "PASS" : "FAIL"}</span>
        </div>`
      )
      .join("") || '<div class="empty pad">两轮每一条断言的结果都一样。</div>'}</div>
    <div class="cmd mono">A ${esc(c.a.dir)}<br>B ${esc(c.b.dir)}</div>
  </div>`;
}

/* ---------------- render ---------------- */

function render() {
  const side = $("#sidebar");
  if (side) side.innerHTML = sidebarHtml();

  const main = $("#main");
  const r = parseHash();

  if (r.view === "home") main.innerHTML = homeHtml();
  else if (r.view === "settings") main.innerHTML = settingsHtml();
  else if (r.view === "units") main.innerHTML = state.units ? unitsHtml() : '<div class="empty">扫描中…</div>';
  else if (r.view === "skill") {
    const s = state.skill;
    if (!s) {
      main.innerHTML = '<div class="empty">加载中…</div>';
      return;
    }
    const body =
      state.tab === "revise"
        ? reviseTab(s)
        : state.tab === "compare"
          ? compareTab(s)
          : state.tab === "units"
            ? state.units
              ? unitsHtml()
              : '<div class="empty">扫描中…</div>'
            : `<div class="answers-layout">${caseListHtml(s)}${answerPanel(s)}</div>`;
    main.innerHTML = skillHeader(s) + body;
  }
}

/* ---------------- units ---------------- */

function unitsHtml() {
  const d = state.units;
  const s = state.skill;
  if (!d) return '<div class="empty">扫描中…</div>';
  if (!d.ok) return `<div class="note bad">${esc(d.message || d.error)}${d.hint ? "<br>" + esc(d.hint) : ""}</div>`;
  const sc = d.scan;
  const groups = (sc.sections || [])
    .map(
      (sec) => `<div class="unitsec">
      <div class="unitsec-head"><b>${esc(sec.name)}</b><span>${sec.unit_count} 块 · ${fmtInt(sec.chars)} 字</span></div>
      ${(sec.units || [])
        .map(
          (u) => `<div class="unitrow"><code>${esc(u.id)}</code><span>${fmtInt(u.chars)} 字</span><span>${esc(
            u.preview || ""
          )}</span></div>`
        )
        .join("")}
    </div>`
    )
    .join("");
  return `<div class="note">一个标题小节 = 一个单元。区间与 revise 的模块逐字节一致，所以改写结果能按小节拼回去。</div>
    <div class="meta"><span class="mono">${esc(sc.root)}</span><span>${sc.unit_count} 个单元</span><span>${fmtInt(
      sc.chars
    )} 字</span><span>${sc.has_assertions ? sc.assertion_count + " 条断言" : "无断言归因"}</span></div>
    ${groups}`;
}

/* ---------------- routes ---------------- */

function parseHash() {
  const h = location.hash.replace(/^#/, "") || "/";
  const [pathPart, queryPart] = h.split("?");
  const q = new URLSearchParams(queryPart || "");
  const seg = pathPart.split("/").filter(Boolean);

  if (seg[0] === "settings") return { view: "settings", query: q };
  if (seg[0] === "s" && seg[1]) {
    const slug = decodeURIComponent(seg[1]);
    if (seg[2] === "units") return { view: "units", slug, query: q };
    return { view: "skill", slug, query: q };
  }
  return { view: "home", query: q };
}

async function loadHome({ force = false } = {}) {
  if (state.home && !force) return state.home;
  state.home = await api("/api/state");
  return state.home;
}

/* ---------------- config（设置页） ---------------- */

const cfgField = (k) => {
  const cfg = state.config;
  return cfg && cfg.fields ? cfg.fields.find((f) => f.key === k) : null;
};

function applyConfig(cfg) {
  state.config = cfg;
  if (state.configDraft) return; // 用户正在改，别覆盖输入框
  state.model = (cfgField("EVAL_JUDGE_MODEL") || {}).value || "";
  state.baseUrl = (cfgField("OPENAI_BASE_URL") || {}).value || "";
}

async function loadConfig({ force = false } = {}) {
  if (state.config && state.config.fields && !force) return state.config;
  try {
    applyConfig(await api("/api/config"));
  } catch (e) {
    state.config = { error: e.message, fields: [], ready: false, missing: [] };
  }
  return state.config;
}

const cfgVal = (key) => {
  const d = state.configDraft || {};
  if (key in d) return d[key];
  if (key === "OPENAI_API_KEY") return "";
  return (cfgField(key) || {}).value || "";
};

function settingsHtml() {
  const cfg = state.config;
  if (!cfg) return '<div class="empty">加载中…</div>';
  if (cfg.error) {
    return `<div class="crumb"><a href="#/">总览</a><span>/</span><span>设置</span></div>
      <div class="page-head"><div><h1 class="page-title">设置</h1></div></div>
      <div class="note bad">读不到配置：${esc(cfg.error)}。多半是后端还在跑旧代码，重启 <code>node server.mjs</code> 再刷新。</div>`;
  }

  const field = (key) => cfg.fields.find((f) => f.key === key) || { key, label: key, hint: "" };
  const keyF = field("OPENAI_API_KEY");
  const baseF = field("OPENAI_BASE_URL");
  const modelF = field("EVAL_JUDGE_MODEL");
  const draftKey = state.configDraft ? state.configDraft.OPENAI_API_KEY || "" : "";

  const keyInput = `<input id="cfgKey" type="password" autocomplete="off" spellcheck="false"
      placeholder="${keyF.set ? `已设置 ${esc(keyF.masked)}，留空 = 不改` : "还没有配置 key"}"
      value="${esc(draftKey)}">`;

  const probe = state.configProbe;
  const probeHtml = probe
    ? `<div class="group">
        <div class="group-head"><b>连通性测试</b><span>${probe.ok ? "可用" : "有问题"} · ${esc(probe.model || "")}</span></div>
        <div class="note ${probe.ok ? "" : "bad"}">${esc(probe.message || "")}</div>
        ${(probe.steps || [])
          .map(
            (s) => `<div class="unitrow"><b style="color:${s.ok ? "var(--ok, #2f9e44)" : "var(--bad, #e03131)"}">${
              s.ok ? "✓" : "✗"
            }</b><span>${esc(s.name)}</span><span>${s.ms ? s.ms + "ms" : ""}</span><span class="mono">${esc(
              s.detail || ""
            )}</span></div>`
          )
          .join("")}
      </div>`
    : "";

  const rows = cfg.fields
    .map(
      (f) => `<tr>
        <td><code>${esc(f.key)}</code></td>
        <td>${f.set ? esc(f.secret ? f.masked : f.value) : '<span class="muted">未设置</span>'}</td>
        <td>${f.inFile ? "写自 .env" : f.onlyInEnv ? "仅进程环境变量（重启会丢）" : "—"}</td>
      </tr>`
    )
    .join("");

  return `<div class="crumb"><a href="#/">总览</a><span>/</span><span>设置</span></div>
    <div class="page-head">
      <div>
        <h1 class="page-title">判分配置</h1>
        <div class="page-sub mono">${esc(cfg.envFile || "")}</div>
      </div>
      <div class="head-right">
        <span class="pill" style="color:${cfg.ready ? "var(--ok, #2f9e44)" : "var(--bad, #e03131)"}">${
          cfg.ready ? "三项已齐" : "缺 " + (cfg.missing || []).join("、")
        }</span>
      </div>
    </div>

    <div class="note">这一页直接读写后端 <code>.env</code>：保存后立刻更新进程内的环境变量，下一次判分就用新值，不用重启、也不依赖浏览器缓存。<br>
      判分和「开始改写」都读这三行，所以改这里等于同时改了两条路。</div>

    <div class="group">
      <div class="group-head"><b>三行配置</b><span>key 只显示掩码，明文不会回到浏览器</span></div>
      <div class="formgrid">
        <label>OPENAI_API_KEY ${keyInput}${esc(keyF.hint || "")}</label>
        <label>OPENAI_BASE_URL <input id="cfgBase" value="${esc(cfgVal("OPENAI_BASE_URL"))}" spellcheck="false" placeholder="https://api.qnaigc.com/v1">${esc(
          baseF.hint || ""
        )}</label>
        <label>EVAL_JUDGE_MODEL <input id="cfgModel" value="${esc(cfgVal("EVAL_JUDGE_MODEL"))}" spellcheck="false" placeholder="deepseek/deepseek-v4-flash">${esc(
          modelF.hint || ""
        )}</label>
      </div>
      <div class="editorbar">
        <button class="btn primary" id="cfgSaveTest" ${state.configBusy ? "disabled" : ""}>保存并测试</button>
        <button class="btn" id="cfgSave" ${state.configBusy ? "disabled" : ""}>仅保存</button>
        <button class="btn" id="cfgTest" ${state.configBusy ? "disabled" : ""}>用当前输入测试</button>
        <button class="btn" id="cfgReload" ${state.configBusy ? "disabled" : ""}>重新读取</button>
        <span class="muted">${state.configBusy === "save" ? "保存中…" : state.configBusy === "test" ? "测试中…" : "测试会真的发一次判分请求（2-6 秒）"}</span>
      </div>
    </div>

    ${probeHtml}

    <div class="group">
      <div class="group-head"><b>当前生效值</b><span>判分实际用的就是这三项</span></div>
      <table class="matrix">
        <thead><tr><th style="width:32%">变量</th><th>生效值</th><th style="width:26%">来源</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

async function navigate() {
  const r = parseHash();
  state.tab = r.query.get("tab") || "answers";
  // 动作跑完会自己调 navigate 刷新页面，这时不能把刚拿到的结果清掉
  const keep = state.keepResult;
  state.keepResult = false;
  if (!keep) state.result = null;

  try {
    if (r.view === "settings") {
      state.skill = null;
      state.caseDetail = null;
      await loadConfig();
      render();
      return;
    }

    if (r.view === "home") {
      state.skill = null;
      state.caseDetail = null;
      await loadHome({ force: true });
      render();
      return;
    }

    await loadHome();
    state.skill = await api(`/api/skill/${encodeURIComponent(r.slug)}`);

    if (r.view === "units" || state.tab === "units") {
      state.units = await api(`/api/units/${encodeURIComponent(r.slug)}`);
    }

    if (r.view === "skill" && state.tab === "answers") {
      const caseId =
        r.query.get("case") ||
        (state.skill.cases[0] && state.skill.cases[0].id) ||
        (await api(`/api/skill/${encodeURIComponent(r.slug)}`)).cases[0]?.id;
      state.activeCase = caseId;
      if (caseId) {
        state.caseDetail = await api(`/api/case/${encodeURIComponent(r.slug)}/${encodeURIComponent(caseId)}`);
        state.draft = state.caseDetail.case.answer || "";
        state.dirty = false;
      }
    }

    if (r.view === "skill" && state.tab === "revise") {
      const packParam = r.query.get("pack");
      state.pack = await api(
        `/api/pack?slug=${encodeURIComponent(r.slug)}${packParam ? "&pack=" + encodeURIComponent(packParam) : ""}`
      );
      state.bindPack = state.pack.source;
    }

    if (r.view === "skill" && state.tab === "compare") {
      state.compare = null;
      const baseSkill = state.home.skills.find((x) => x.slug === (state.skill.base || state.skill.slug));
      const baseIters = (baseSkill && baseSkill.iterations) || [];
      const ownIters = state.skill.iterations || [];
      state.compareA = r.query.get("a") || (baseIters[0] && baseIters[0].key) || "";
      state.compareB =
        r.query.get("b") || (ownIters[ownIters.length - 1] && ownIters[ownIters.length - 1].key) || "";
    }

    render();
  } catch (e) {
    $("#main").innerHTML = `<div class="empty">读取失败：${esc(e.message)}</div>`;
  }
}

/* ---------------- actions ---------------- */

function toast(msg, bad) {
  const d = document.createElement("div");
  d.className = "toast" + (bad ? " bad" : "");
  d.textContent = msg;
  document.body.appendChild(d);
  setTimeout(() => d.remove(), 3200);
}

async function refreshSkill() {
  if (!state.skill) return;
  state.skill = await api(`/api/skill/${encodeURIComponent(state.skill.slug)}`);
  state.home = await api("/api/state");
}

async function saveAnswer() {
  const slug = state.skill.slug;
  const caseId = state.activeCase;
  const d = await post("/api/answer", { slug, caseId, text: state.draft });
  state.dirty = false;
  state.caseDetail.case.answer = state.draft;
  const el = $("#draftState");
  if (el) el.textContent = "已保存";
  await refreshSkill();
  toast(`已保存 ${caseId} · ${d.chars} 字`);
}

async function runGrade() {
  const btn = $("#runGrade");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "判分中…";
  }
  if (state.dirty) await saveAnswer();
  const started = Date.now();
  try {
    const d = await post("/api/grade", {
      slug: state.skill.slug,
      model: state.model,
      baseUrl: state.baseUrl,
    });
    state.result = {
      kind: "grade",
      data: d,
      log: d.log,
      ms: d.ms,
      note: d.ok ? "" : d.message || "",
    };
    await refreshSkill();
    if (d.ok) toast(`判分完成 · ${d.iteration} · ${d.passed}/${d.total}`);
    else toast(d.message || "判分失败", true);
  } catch (e) {
    state.result = { kind: "grade", data: { ok: false }, log: e.message + "\n" + JSON.stringify(e.payload || {}), ms: Date.now() - started };
    toast(e.message, true);
  }
  state.keepResult = true;
  await navigate();
}

async function runRevise(dry) {
  const selKey = $("#iterSelect") ? $("#iterSelect").value : "";
  const picked = state.skill ? (state.skill.iterations || []).find((i) => i.key === selKey) : null;
  if (picked && picked.inconclusive) {
    const ok = confirm(
      `所选的 ${picked.id} 这一轮，${picked.total} 条断言全是判分器输出无法解析（${picked.judge || "judge"}），` +
        `系统按 fail-closed 全部记成 FAIL。\n\n` +
        `这不是技能得 0 分。按它改写，等于拿「假失败」去动小节。\n\n` +
        `建议先重跑判分，或换一轮。仍要继续吗？`
    );
    if (!ok) return;
  }
  const btn = dry ? $("#runDry") : $("#runRevise");
  if (btn) {
    btn.disabled = true;
    btn.textContent = dry ? "生成中…" : "改写中…";
  }
  const started = Date.now();
  try {
    const d = await post("/api/revise", {
      slug: state.skill.slug,
      packPath: state.pack && state.pack.source,
      iteration: $("#iterSelect") ? $("#iterSelect").value : "",
      dryRun: dry,
      model: state.model,
      baseUrl: state.baseUrl,
    });
    state.result = {
      kind: dry ? "dry" : "revise",
      data: d,
      log: d.log,
      ms: d.ms,
      note: d.status === "noop" ? "这一轮没有失败断言落到任何小节，revise 不会动任何东西。" : "",
    };
    await refreshSkill();
    if (d.ok) toast(dry ? "提示词已生成" : d.variant ? "改完了，已生成新版本" : "改写没有产出");
    else toast("改写失败，看日志", true);
  } catch (e) {
    state.result = { kind: "revise", data: { ok: false }, log: e.message, ms: Date.now() - started };
    toast(e.message, true);
  }
  state.keepResult = true;
  await navigate();
}

async function runCompare() {
  const c = await api(
    `/api/compare?slug=${encodeURIComponent(state.skill.slug)}&base=${encodeURIComponent(
      state.skill.base || state.skill.slug
    )}&a=${encodeURIComponent(state.compareA)}&b=${encodeURIComponent(state.compareB)}`
  );
  state.compare = c;
  render();
}

/* ---------------- config actions ---------------- */

// 只收集「用户真的填了东西」的字段：密钥留空表示沿用已存的那把。
function readConfigInputs() {
  const out = {};
  const k = $("#cfgKey");
  const b = $("#cfgBase");
  const m = $("#cfgModel");
  if (k && k.value.trim()) out.OPENAI_API_KEY = k.value.trim();
  if (b) out.OPENAI_BASE_URL = b.value.trim();
  if (m) out.EVAL_JUDGE_MODEL = m.value.trim();
  return out;
}

async function saveConfig({ test = false } = {}) {
  const values = readConfigInputs();
  state.configBusy = "save";
  state.configProbe = null;
  render();
  try {
    const d = await post("/api/config", { values });
    state.configDraft = null;
    applyConfig(d.settings);
    toast(`已写入 ${(d.saved || []).join("、") || "配置"}，下一轮判分即生效`);
    state.configBusy = "";
    if (test) {
      await testConfig();
      return;
    }
  } catch (e) {
    state.configBusy = "";
    render();
    toast(e.message, true);
    return;
  }
  render();
}

async function testConfig() {
  const values = readConfigInputs();
  state.configBusy = "test";
  state.configProbe = null;
  render();
  try {
    const d = await post("/api/config/test", { values });
    state.configProbe = d;
    toast(d.ok ? "配置可用，判分能拿到 JSON" : d.message || "测试未通过", !d.ok);
  } catch (e) {
    state.configProbe = { ok: false, message: e.message, steps: [] };
    toast(e.message, true);
  }
  state.configBusy = "";
  render();
}

async function reloadConfig() {
  state.configDraft = null;
  state.configProbe = null;
  await loadConfig({ force: true });
  render();
}

/* ---------------- events ---------------- */

document.addEventListener("input", (ev) => {
  const t = ev.target;
  if (t.id === "answerText") {
    state.draft = t.value;
    state.dirty = true;
    const s = $("#draftState");
    if (s) s.textContent = "有未保存修改";
    const n = t.closest(".group")?.querySelector(".editorbar .muted:last-child");
    if (n) n.textContent = fmtChars(t.value.length);
  }
  if (t.id === "modelInput") state.model = t.value.trim();
  if (t.id === "baseInput") state.baseUrl = t.value.trim();
  // 设置页：只记草稿，不重绘——重绘会把光标顶掉
  if (t.id === "cfgKey") state.configDraft = { ...(state.configDraft || {}), OPENAI_API_KEY: t.value };
  if (t.id === "cfgBase") state.configDraft = { ...(state.configDraft || {}), OPENAI_BASE_URL: t.value };
  if (t.id === "cfgModel") state.configDraft = { ...(state.configDraft || {}), EVAL_JUDGE_MODEL: t.value };
});

document.addEventListener("change", async (ev) => {
  const t = ev.target;

  if (t.dataset && t.dataset.import === "skill") {
    const bundle = filesFromInput(t);
    if (bundle.files.length) await importSkillFolder(bundle);
    t.value = "";
    return;
  }
  if (t.dataset && t.dataset.import === "answers") {
    const bundle = filesFromInput(t);
    if (bundle.files.length) await importAnswersFolder(bundle);
    t.value = "";
    return;
  }
  if (t.hasAttribute && t.hasAttribute("data-answers-slug")) {
    state.answersSlug = t.value;
    render();
    return;
  }

  if (t.id === "answerFile" && t.files && t.files[0]) {
    const f = t.files[0];
    const text = await f.text();
    state.draft = text;
    state.dirty = true;
    const ta = $("#answerText");
    if (ta) ta.value = text;
    const s = $("#draftState");
    if (s) s.textContent = `已读入 ${f.name}（未保存）`;
    return;
  }

  if (t.id === "iterSelect") {
    state.iterKey = t.value;
    const i = state.skill && state.skill.iterations[iterIndexOf(t.value)];
    const note = $("#iterNote");
    if (note && i) note.outerHTML = iterNoteHtml(i);
    return;
  }

  if (t.id === "packSelect") {
    location.hash = `#/s/${encodeURIComponent(state.skill.slug)}?tab=revise&pack=${encodeURIComponent(t.value)}`;
    return;
  }

  if (t.id === "cmpA") {
    state.compareA = t.value;
    return;
  }
  if (t.id === "cmpB") {
    state.compareB = t.value;
    return;
  }

  if (t.classList.contains("bindselect")) {
    const key = t.dataset.key;
    await post("/api/bind", { slug: state.skill.slug, key, section: t.value });
    state.pack = await api(`/api/pack?slug=${encodeURIComponent(state.skill.slug)}&pack=${encodeURIComponent(state.pack.source)}`);
    toast(t.value ? `已绑定到「${t.value}」` : "已取消绑定");
    render();
    return;
  }
});

document.addEventListener("click", async (ev) => {
  const delBtn = ev.target.closest("[data-del-skill]");
  if (delBtn) {
    ev.preventDefault();
    const slug = delBtn.dataset.delSkill;
    const wrap = delBtn.closest(".skill-wrap");
    const name = (wrap && wrap.querySelector(".skill-name")?.textContent) || slug;
    const isVariant = delBtn.dataset.delKind === "variant";
    const ok = confirm(
      isVariant
        ? `删除改写稿「${name}」？\n\n` +
            `会删掉 .state/variants/ 下这一版目录，源技能不动。\n` +
            `已经跑过的判分记录会留在 .state/runs 里，但对应的技能入口没了。`
        : `从工作台移除「${name}」？\n\n` +
            `只删导入副本 eval_demo/skills/${slug}/ 和注册表里的这一条。\n` +
            `源目录不动；答卷、判分记录、case 都保留，重新导入同名技能即可接上。`
    );
    if (!ok) return;
    try {
      await post(`/api/skills/${encodeURIComponent(slug)}/delete`, {});
      state.home = null;
      await loadHome({ force: true });
      if (state.skill && state.skill.slug === slug) {
        state.skill = null;
        location.hash = "#/";
      } else {
        render();
      }
      toast(isVariant ? `已删除改写稿「${name}」` : `已移除「${name}」`);
    } catch (e) {
      // 旧进程没有改写稿删除分支，只会回 not-found，看着像"删不掉"
      const stale = isVariant && e.payload && e.payload.error === "not-found";
      toast(
        stale ? "删不掉是因为后端还在跑旧代码：重启工作台（node server.mjs）后再点一次" : e.message,
        true
      );
    }
    return;
  }
  if (ev.target.closest("#saveAnswer")) {
    await saveAnswer();
    return;
  }
  if (ev.target.closest("#runGrade")) {
    await runGrade();
    return;
  }
  if (ev.target.closest("#runDry")) {
    await runRevise(true);
    return;
  }
  if (ev.target.closest("#runRevise")) {
    await runRevise(false);
    return;
  }
  if (ev.target.closest("#runCompare")) {
    await runCompare();
    return;
  }
  if (ev.target.closest("#cfgSave")) {
    await saveConfig({ test: false });
    return;
  }
  if (ev.target.closest("#cfgSaveTest")) {
    await saveConfig({ test: true });
    return;
  }
  if (ev.target.closest("#cfgTest")) {
    await testConfig();
    return;
  }
  if (ev.target.closest("#cfgReload")) {
    await reloadConfig();
  }
});

/* 拖放文件夹：整页禁止浏览器默认打开，只认带 data-drop 的虚线框 */
document.addEventListener("dragover", (ev) => {
  const zone = ev.target.closest && ev.target.closest("[data-drop]");
  if (!zone) return;
  ev.preventDefault();
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
  zone.classList.add("over");
});

document.addEventListener("dragleave", (ev) => {
  const zone = ev.target.closest && ev.target.closest("[data-drop]");
  if (zone && !zone.contains(ev.relatedTarget)) zone.classList.remove("over");
});

document.addEventListener("drop", async (ev) => {
  ev.preventDefault();
  document.querySelectorAll(".drop.over").forEach((z) => z.classList.remove("over"));
  const zone = ev.target.closest && ev.target.closest("[data-drop]");
  if (!zone) {
    toast("请拖到「从文件夹导入」的虚线框里", true);
    return;
  }
  let bundle;
  try {
    bundle = await filesFromDrop(ev.dataTransfer);
  } catch (e) {
    toast("读取文件夹失败：" + e.message, true);
    return;
  }
  if (!bundle.files.length) {
    toast("没读到文件，换一个文件夹试试", true);
    return;
  }
  if (zone.dataset.drop === "skill") await importSkillFolder(bundle);
  else await importAnswersFolder(bundle);
});

window.addEventListener("beforeunload", (ev) => {
  if (state.dirty) {
    ev.preventDefault();
    ev.returnValue = "";
  }
});

window.addEventListener("hashchange", navigate);

/* ---------------- boot ---------------- */

(async () => {
  try {
    // 配置先于首屏：否则判分输入框会先渲染成空值 / 旧值再跳变
    await loadConfig();
    await loadHome({ force: true });
    await navigate();
  } catch (e) {
    $("#main").innerHTML = `<div class="empty">连不上后端：${esc(e.message)}<br>确认 <code>node server.mjs</code> 在跑</div>`;
  }
})();
