// 判分/改写用的三行配置，统一由后端 .env 管理。
//
// 为什么要后端管：前端原来把 model / baseUrl 存在 localStorage 里，
// 浏览器不刷新就一直用旧值（比如 qwen2.5:7b-instruct + localhost:11434），
// 界面看着「有配置」，实际打的是一个早已停掉的 Ollama，判分必然失败。
// 现在界面只是 .env 的读写面板：打开页面就读一次，保存就写回 .env 并立刻
// 更新 process.env，下一次判分立即生效，不用重启、也不会被浏览器缓存骗。
import fs from "node:fs";
import path from "node:path";

export const FIELDS = [
  {
    key: "OPENAI_API_KEY",
    label: "API Key",
    hint: "保存在本机 .env，界面只显示掩码，不回传明文",
    secret: true,
  },
  {
    key: "OPENAI_BASE_URL",
    label: "Base URL",
    hint: "OpenAI 兼容端点，要带 /v1",
    secret: false,
  },
  {
    key: "EVAL_JUDGE_MODEL",
    label: "Judge 模型",
    hint: "模型 id，必须是该端点上真实存在的名字",
    secret: false,
  },
];

const ENV_LINE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;

const unquote = (v) => v.replace(/^["']|["']$/g, "");

export const maskKey = (v) => {
  if (!v) return "";
  if (v.length <= 12) return `${v.slice(0, 3)}…`;
  return `${v.slice(0, 6)}…${v.slice(-4)}`;
};

const parseEnvText = (text) => {
  const out = {};
  for (const line of text.split("\n")) {
    if (/^\s*#/.test(line)) continue;
    const m = line.match(ENV_LINE);
    if (!m) continue;
    out[m[1]] = unquote(m[2]);
  }
  return out;
};

/**
 * 当前生效的配置。
 *
 * runtime（process.env）优先于文件：server.mjs 启动时把 .env 灌进环境变量，
 * 保存时又同步更新环境变量，所以两者一般一致；不一致说明有人手动改了 .env
 * 但进程没重启，这时以进程里真正在用的那份为准，并标出来提醒重启。
 */
export function readSettings(envFile) {
  const fileExists = fs.existsSync(envFile);
  const text = fileExists ? fs.readFileSync(envFile, "utf8") : "";
  const fromFile = parseEnvText(text);

  const fields = FIELDS.map((f) => {
    const runtime = process.env[f.key] || "";
    const fileValue = fromFile[f.key] || "";
    const effective = runtime || fileValue;
    return {
      key: f.key,
      label: f.label,
      hint: f.hint,
      secret: Boolean(f.secret),
      set: Boolean(effective),
      // 明文只在非密钥字段上回传
      value: f.secret ? "" : effective,
      masked: f.secret ? maskKey(effective) : "",
      inFile: Object.prototype.hasOwnProperty.call(fromFile, f.key),
      // .env 里有值但进程里没读到 → 改了文件还没重启
      pendingRestart: Boolean(fileValue) && fileValue !== runtime && Boolean(runtime),
      onlyInEnv: Boolean(runtime) && !Object.prototype.hasOwnProperty.call(fromFile, f.key),
    };
  });

  return {
    envFile,
    envFileExists: fileExists,
    fields,
    ready: fields.every((f) => f.set),
    missing: fields.filter((f) => !f.set).map((f) => f.key),
  };
}

const validate = (key, value) => {
  if (key === "OPENAI_BASE_URL") {
    let u;
    try {
      u = new URL(value);
    } catch {
      throw new Error("Base URL 不是合法地址，要写成 https://host/v1 这种形式");
    }
    if (!/^https?:$/.test(u.protocol)) throw new Error("Base URL 只支持 http / https");
    if (!/\/v1\/?$/.test(u.pathname)) {
      throw new Error("Base URL 少了 /v1：路径要指向 .../v1，否则请求会打到 404");
    }
    return value.replace(/\/+$/, "");
  }
  if (key === "EVAL_JUDGE_MODEL") {
    if (!value) throw new Error("Judge 模型不能为空");
    if (/\s/.test(value)) throw new Error("模型 id 里不能有空格");
    return value;
  }
  return value;
};

/**
 * 把改动写回 .env：只动这三行，注释和别的行原样保留。
 * 写盘用 tmp + rename，避免写一半崩了把配置清空。
 */
export function writeSettings(envFile, patch = {}) {
  const next = {};
  for (const f of FIELDS) {
    if (patch[f.key] === undefined) continue;
    let v = String(patch[f.key]).trim();
    // 密钥留空 = 不改，而不是清空：界面上它本来就是掩码
    if (f.key === "OPENAI_API_KEY" && !v) continue;
    if (f.key === "OPENAI_API_KEY") v = v.replace(/\s+/g, "");
    next[f.key] = validate(f.key, v);
  }

  if (!Object.keys(next).length) {
    return { ok: false, error: "nothing-to-save", message: "没有可保存的改动" };
  }

  const old = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : "";
  const lines = old ? old.split("\n") : [];
  const done = new Set();
  const out = lines.map((line) => {
    if (/^\s*#/.test(line)) return line;
    const m = line.match(ENV_LINE);
    if (!m || !(m[1] in next)) return line;
    done.add(m[1]);
    return `${m[1]}=${next[m[1]]}`;
  });

  const appended = Object.keys(next).filter((k) => !done.has(k));
  if (appended.length) {
    if (out.length && out[out.length - 1].trim() !== "") out.push("");
    if (!old.trim()) out.push("# 判分/改写配置（本文件已在 .gitignore 里）");
    for (const k of appended) out.push(`${k}=${next[k]}`);
  }

  const text = out.join("\n").replace(/\n*$/, "\n");
  const tmp = `${envFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, envFile);
  try {
    fs.chmodSync(envFile, 0o600);
  } catch {
    /* 非 POSIX 文件系统忽略 */
  }

  // 立刻生效：判分/改写读的是 process.env
  for (const [k, v] of Object.entries(next)) process.env[k] = v;

  return { ok: true, saved: Object.keys(next), settings: readSettings(envFile) };
}

const pickError = (d) => {
  const e = (d && (d.error || d)) || {};
  if (typeof e === "string") return e;
  const bits = [e.code, e.type, e.message].filter(Boolean);
  return bits.length ? bits.join(" · ") : JSON.stringify(d).slice(0, 200);
};

const withTimeout = (ms) => AbortSignal.timeout(ms);

/**
 * 真发一次请求验证三行配置是否自洽：
 *   1) GET  /models           —— key 和 baseUrl 能不能对上
 *   2) 模型 id 在不在列表里    —— 名字写错是最常见的失败
 *   3) POST /chat/completions —— 带 response_format:json_object，验证判分要的结构化输出
 */
export async function probeSettings({ baseUrl, model, apiKey, timeoutMs = 30000 }) {
  const steps = [];
  const base = String(baseUrl || "").replace(/\/+$/, "");
  const t0 = Date.now();

  if (!base || !model || !apiKey) {
    return {
      ok: false,
      baseUrl: base,
      model,
      steps,
      message: "三项配置不齐，先补齐再测",
    };
  }

  const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };

  // 1) 列模型
  let models = null;
  let s1 = Date.now();
  try {
    const r = await fetch(`${base}/models`, { headers, signal: withTimeout(timeoutMs) });
    const d = await r.json().catch(() => null);
    if (!r.ok) {
      steps.push({ name: "列出模型", ok: false, ms: Date.now() - s1, detail: `HTTP ${r.status} · ${pickError(d)}` });
      return { ok: false, baseUrl: base, model, steps, message: "key 或 Base URL 不对，先修这一项" };
    }
    models = (d && d.data) || [];
    const ids = models.map((m) => m.id || m.name || "").filter(Boolean);
    const hit = ids.includes(model);
    steps.push({
      name: "列出模型",
      ok: true,
      ms: Date.now() - s1,
      detail: `HTTP ${r.status} · ${ids.length} 个模型`,
    });
    // 模型名写错是最常见的失败，报错里要给出能直接抄的候选
    const near = ids.filter((i) => i.toLowerCase().includes(model.split("/").pop().toLowerCase())).slice(0, 5);
    // 没有近似项时，优先给通用对话模型，而不是随手取列表前六个
    const generic = ids
      .filter((i) => /deepseek|qwen|glm|kimi|doubao/i.test(i) && !/vl|vision|embed|rerank|tts|asr/i.test(i))
      .slice(0, 6);
    const sample = (near.length ? near : generic.length ? generic : ids.slice(0, 6)).join("、");
    steps.push({
      name: "模型是否存在",
      ok: hit,
      ms: 0,
      detail: hit ? model : `端点没有 ${model}；${near.length ? "相近的有" : "可选示例"}：${sample}`,
    });
    if (!hit) {
      return {
        ok: false,
        baseUrl: base,
        model,
        steps,
        models: ids.slice(0, 40),
        message: "模型 id 不在这个端点的列表里，换成列表里的名字",
      };
    }
  } catch (e) {
    steps.push({
      name: "列出模型",
      ok: false,
      ms: Date.now() - s1,
      detail: e.name === "TimeoutError" ? `超时（${timeoutMs}ms）` : String(e.message || e),
    });
    return { ok: false, baseUrl: base, model, steps, message: "连不上这个地址，检查网络 / Base URL" };
  }

  // 2) 真跑一次结构化输出
  s1 = Date.now();
  try {
    const r = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers,
      signal: withTimeout(timeoutMs),
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 200,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: "只输出一个 JSON 对象，不要任何解释文字。" },
          {
            role: "user",
            content:
              '输出里出现「培训目标」这四个字吗？\n输出：培训目标：学员能独立完成盘点。\n只输出 {"assertion_results":[{"text":"...","passed":true,"evidence":"..."}]}',
          },
        ],
      }),
    });
    const d = await r.json().catch(() => null);
    const ms = Date.now() - s1;
    if (!r.ok) {
      steps.push({ name: "试跑判分请求", ok: false, ms, detail: `HTTP ${r.status} · ${pickError(d)}` });
      return {
        ok: false,
        baseUrl: base,
        model,
        steps,
        message: "模型存在但这条请求被拒了，看下面的错误码（限流 / 实名 / 额度）",
      };
    }
    const msg = (d && d.choices && d.choices[0] && d.choices[0].message) || {};
    const content = msg.content || "";
    let parsed = null;
    try {
      parsed = JSON.parse(content);
    } catch {
      /* 下面统一报 */
    }
    const rows = parsed && Array.isArray(parsed.assertion_results) ? parsed.assertion_results : null;
    steps.push({
      name: "试跑判分请求",
      ok: Boolean(rows && rows.length),
      ms,
      detail: rows
        ? `${rows.length} 条断言，通过=${rows.map((x) => x.passed).join(",")}`
        : content
          ? `返回了内容但不是约定的 JSON：${content.slice(0, 120)}`
          : `content 为空${msg.reasoning_content ? "（只有 reasoning_content，说明没锁 json_object）" : ""}`,
    });
    return {
      ok: Boolean(rows && rows.length),
      baseUrl: base,
      model,
      steps,
      sample: content.slice(0, 300),
      message: rows && rows.length ? "三项配置可用，判分能稳定拿到 JSON" : "能连通，但结构化输出不稳，判分会退化成 0 分",
    };
  } catch (e) {
    steps.push({
      name: "试跑判分请求",
      ok: false,
      ms: Date.now() - s1,
      detail: e.name === "TimeoutError" ? `超时（${timeoutMs}ms）` : String(e.message || e),
    });
    return { ok: false, baseUrl: base, model, steps, message: "请求失败，看下面的细节" };
  }
}
