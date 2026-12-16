import test from "node:test";
import assert from "node:assert/strict";
import { loadConfigFile } from "../dist/config.js";
import { BUILTIN_CLOUD_DEFAULT, describeModel, resolveModel } from "../dist/model-config.js";

function config(overrides = {}) {
  return {
    endpoints: {
      local: { baseUrl: "http://localhost:11434/v1", apiKeyEnv: null },
      cloud: { baseUrl: "https://api.example.com/v1", apiKeyEnv: "EXAMPLE_API_KEY" },
    },
    models: {
      "judge-local": { model: "qwen2.5-7b-16k", endpoint: "local" },
      "judge-cloud": { model: "deepseek-chat", endpoint: "cloud" },
    },
    ...overrides,
  };
}

const noEnv = {};

test("named model resolves through its endpoint", () => {
  const r = resolveModel({ ref: "judge-cloud", config: config(), role: "judge", env: { EXAMPLE_API_KEY: "k" } });
  assert.equal(r.model, "deepseek-chat");
  assert.equal(r.endpoint, "cloud");
  assert.equal(r.baseUrl, "https://api.example.com/v1");
  assert.equal(r.apiKey, "k");
  assert.equal(r.source, "named-model");
});

test("bare model id still works via top-level baseUrl (backward compatible)", () => {
  const r = resolveModel({
    ref: "gpt-4o-mini",
    config: config({ baseUrl: "https://legacy.example.com/v1" }),
    role: "target",
    env: { OPENAI_API_KEY: "k" },
  });
  assert.equal(r.model, "gpt-4o-mini");
  assert.equal(r.endpoint, undefined);
  assert.equal(r.baseUrl, "https://legacy.example.com/v1");
  assert.equal(r.source, "bare-id");
});

test("unknown endpoint fails loudly instead of silently falling back", () => {
  assert.throws(
    () => resolveModel({ ref: "judge-local", config: config(), role: "target", env: noEnv, overrides: { endpoint: "nope" } }),
    /endpoint "nope" 未定义/
  );
});

test("explicit apiKeyEnv that is unset is an error", () => {
  assert.throws(
    () => resolveModel({ ref: "judge-cloud", config: config(), role: "judge", env: noEnv }),
    /环境变量 EXAMPLE_API_KEY 未设置/
  );
});

test("apiKeyEnv: null means no auth and survives a global apiKeyEnv", () => {
  const r = resolveModel({
    ref: "judge-local",
    config: config({ apiKeyEnv: "GLOBAL_KEY" }),
    role: "target",
    env: noEnv,
  });
  assert.equal(r.apiKey, "");
  assert.equal(r.baseUrl, "http://localhost:11434/v1");
});

test("a remote endpoint without any key fails before the request", () => {
  assert.throws(
    () =>
      resolveModel({
        ref: "proxied",
        config: config({
          baseUrl: "https://remote.example.com/v1",
          models: { proxied: { model: "some-model" } },
        }),
        role: "target",
        env: noEnv,
      }),
    /远端端点，但没有找到 API key/
  );
});

test("<ENDPOINT>_BASE_URL overrides the file so a run can be repointed", () => {
  const r = resolveModel({
    ref: "judge-local",
    config: config(),
    role: "target",
    env: { LOCAL_BASE_URL: "http://127.0.0.1:9999/v1" },
  });
  assert.equal(r.baseUrl, "http://127.0.0.1:9999/v1");
});

test("CLI overrides beat both env and file", () => {
  const r = resolveModel({
    ref: "judge-cloud",
    config: config(),
    role: "judge",
    env: { CLOUD_BASE_URL: "https://env.example.com/v1", EXAMPLE_API_KEY: "k" },
    overrides: { baseUrl: "https://cli.example.com/v1" },
  });
  assert.equal(r.baseUrl, "https://cli.example.com/v1");
});

test("model-inline fields beat the endpoint block", () => {
  const r = resolveModel({
    ref: "inline",
    config: config({
      models: {
        inline: {
          model: "m",
          endpoint: "cloud",
          baseUrl: "https://inline.example.com/v1",
          apiKeyEnv: null,
        },
      },
    }),
    role: "target",
    env: noEnv,
  });
  assert.equal(r.baseUrl, "https://inline.example.com/v1");
  assert.equal(r.apiKey, "");
});

test("endpoint headers and model params are carried through", () => {
  const r = resolveModel({
    ref: "judge-cloud",
    config: config({
      endpoints: {
        cloud: {
          baseUrl: "https://api.example.com/v1",
          apiKeyEnv: "EXAMPLE_API_KEY",
          headers: { "HTTP-Referer": "https://example.com" },
          timeoutMs: 5000,
        },
      },
      models: {
        "judge-cloud": { model: "deepseek-chat", endpoint: "cloud", params: { temperature: 0 } },
      },
    }),
    role: "judge",
    env: { EXAMPLE_API_KEY: "k" },
  });
  assert.deepEqual(r.headers, { "HTTP-Referer": "https://example.com" });
  assert.deepEqual(r.params, { temperature: 0 });
  assert.equal(r.timeoutMs, 5000);
  assert.equal(describeModel(r), "deepseek-chat → cloud @ https://api.example.com/v1 (key)");
});

// ─── local / cloud 双后端 ────────────────────────────────────────────────────

const dual = {
  endpoints: {
    local: { baseUrl: "http://localhost:11434/v1", apiKeyEnv: null },
    cloud: { baseUrl: "https://api.example.com/v1", apiKeyEnv: "CLOUD_KEY" },
  },
  models: {
    qwen: {
      default: "local",
      local: { model: "qwen2.5-7b-16k", endpoint: "local" },
      cloud: { model: "qwen-plus", endpoint: "cloud" },
    },
  },
};

test("the default backend is used when nothing is specified", () => {
  const r = resolveModel({ ref: "qwen", config: dual, role: "target", env: noEnv });
  assert.equal(r.backend, "local");
  assert.equal(r.model, "qwen2.5-7b-16k");
  assert.equal(r.endpoint, "local");
  assert.equal(r.apiKey, "");
});

test("switching to cloud swaps both the model id and the endpoint", () => {
  const r = resolveModel({
    ref: "qwen",
    config: dual,
    role: "target",
    env: { CLOUD_KEY: "k" },
    overrides: { backend: "cloud" },
  });
  assert.equal(r.backend, "cloud");
  assert.equal(r.model, "qwen-plus");
  assert.equal(r.endpoint, "cloud");
  assert.equal(r.apiKey, "k");
});

test("an unconfigured backend is an error, never a silent fallback", () => {
  const localOnly = {
    endpoints: { local: { baseUrl: "http://localhost:11434/v1", apiKeyEnv: null } },
    models: { x: { default: "local", local: { model: "m", endpoint: "local" } } },
  };
  assert.throws(
    () => resolveModel({ ref: "x", config: localOnly, role: "target", env: noEnv, overrides: { backend: "cloud" } }),
    /没有 cloud 后端配置/
  );
});

test("a backend cannot be selected for a bare model id", () => {
  assert.throws(
    () => resolveModel({ ref: "gpt-4o-mini", config: dual, role: "target", env: noEnv, overrides: { backend: "cloud" } }),
    /不是 models 里的条目/
  );
});

test("backend fields win over the entry's fallback fields", () => {
  const r = resolveModel({
    ref: "m",
    config: {
      endpoints: { cloud: { baseUrl: "https://api.example.com/v1", apiKeyEnv: "CLOUD_KEY" } },
      models: {
        m: {
          model: "fallback-id",
          params: { temperature: 1 },
          cloud: { model: "cloud-id", endpoint: "cloud", params: { temperature: 0 } },
        },
      },
    },
    role: "judge",
    env: { CLOUD_KEY: "k" },
    overrides: { backend: "cloud" },
  });
  assert.equal(r.model, "cloud-id");
  assert.deepEqual(r.params, { temperature: 0 });
});

// ─── 默认走云端 ──────────────────────────────────────────────────────────────

test("an unconfigured run lands on the built-in cloud endpoint, not localhost", () => {
  const r = resolveModel({
    ref: BUILTIN_CLOUD_DEFAULT.model,
    config: {},
    role: "target",
    env: { DEEPSEEK_API_KEY: "k" },
  });
  assert.equal(r.baseUrl, BUILTIN_CLOUD_DEFAULT.baseUrl);
  assert.equal(r.builtin, true);
  assert.ok(!r.baseUrl.includes("localhost"));
  assert.equal(describeModel(r), `deepseek-chat → ${BUILTIN_CLOUD_DEFAULT.baseUrl} (built-in cloud, key)`);
});

test("the built-in default still demands a key instead of running keyless", () => {
  assert.throws(
    () => resolveModel({ ref: BUILTIN_CLOUD_DEFAULT.model, config: {}, role: "judge", env: noEnv }),
    /远端端点，但没有找到 API key。设置 DEEPSEEK_API_KEY/
  );
});

test("a config entry that forgets its baseUrl falls back to cloud, not to nothing", () => {
  const r = resolveModel({
    ref: "m",
    config: { models: { m: { model: "some-model" } } },
    role: "target",
    env: { DEEPSEEK_API_KEY: "k" },
  });
  assert.equal(r.baseUrl, BUILTIN_CLOUD_DEFAULT.baseUrl);
  assert.equal(r.builtin, true);
});

test("an explicit baseUrl is never replaced by the built-in default", () => {
  const r = resolveModel({
    ref: "m",
    config: { baseUrl: "https://remote.example.com/v1" },
    role: "target",
    env: { OPENAI_API_KEY: "k" },
  });
  assert.equal(r.baseUrl, "https://remote.example.com/v1");
  assert.equal(r.builtin, undefined);
});

test("every model in the shipped multi-endpoint config defaults to cloud", () => {
  const cfg = loadConfigFile(new URL("../agent-skills-eval.multi.yaml", import.meta.url).pathname);
  const models = cfg.models ?? {};
  assert.ok(Object.keys(models).length > 0);
  for (const [name, entry] of Object.entries(models)) {
    assert.equal(entry.default, "cloud", `models.${name} 的 default 应该走云端`);
    assert.ok(entry.cloud, `models.${name} 缺少 cloud 块`);
  }
});
