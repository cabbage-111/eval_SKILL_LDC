import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { load } from "js-yaml";

export type LogFormat = "pretty" | "jsonl" | "silent";
export type WorkspaceLayout = "flat" | "iteration";

export interface RetryConfig {
  attempts?: number;
  backoffMs?: number;
}

/**
 * A named connection target. The same model can be pointed at a local server
 * (Ollama / LM Studio) or a hosted API purely by swapping the endpoint name,
 * so a config is not bound to one deployment.
 */
export interface EndpointConfig {
  baseUrl?: string;
  /**
   * Env var holding the key. Explicit `null` means "this endpoint needs no
   * auth" (typical for localhost), and must survive normalization — `??`
   * would silently turn it into the global default and demand a key.
   */
  apiKeyEnv?: string | null;
  headers?: Record<string, string>;
  timeoutMs?: number;
  retry?: RetryConfig;
}

/** One way of reaching a model: which model id, and where to call it. */
export interface ModelBackend {
  /** Upstream model id; required when the backend changes the model name. */
  model?: string;
  /** References `endpoints.<name>`; may be overridden per run. */
  endpoint?: string;
  /** Inline connection fields, taking precedence over the endpoint. */
  baseUrl?: string;
  apiKeyEnv?: string | null;
  providerName?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  retry?: RetryConfig;
  maxTokens?: number;
  temperature?: number;
  /** Inference params passed through to the provider. */
  params?: Record<string, unknown>;
}

/**
 * A model entry. Fields directly on it are the fallback; `local` / `cloud`
 * describe the two ways of reaching the same model, because a local Ollama tag
 * and a hosted model id are rarely the same string.
 */
export interface ModelConfig extends ModelBackend {
  local?: ModelBackend;
  cloud?: ModelBackend;
  /** Backend used when the run does not pick one explicitly. */
  default?: "local" | "cloud";
}

export interface AgentSkillsEvalConfig {
  root?: string;
  workspace?: string;
  baseline?: boolean;
  target?: string;
  judge?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  include?: string[];
  exclude?: string[];
  evalIds?: string[];
  concurrency?: number;
  strict?: boolean;
  layout?: WorkspaceLayout;
  report?: boolean | {
    enabled?: boolean;
    title?: string;
    output?: string;
  };
  logging?: {
    format?: LogFormat;
    verbose?: boolean;
    color?: boolean | "auto";
    snippetLength?: number;
    file?: string;
  };
  targetParams?: Record<string, unknown>;
  judgeParams?: Record<string, unknown>;
  /** Inline grading preamble for the judge (replaces the built-in one). */
  gradingPrompt?: string;
  /** Path to a grading preamble file, resolved relative to the config file. */
  gradingPromptFile?: string;
  /** External eval pack (a hand-written case file). Switches a single-skill root into packed mode. */
  evalPack?: string;
  /** Named connections, referenced by `models.<name>.endpoint`. */
  endpoints?: Record<string, EndpointConfig>;
  /** Named models; `target` / `judge` may reference a key here instead of a bare model id. */
  models?: Record<string, ModelConfig>;
}

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${where} must be an object`);
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, where: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${where} must be a string`);
  return value;
}

function asBoolean(value: unknown, where: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new Error(`${where} must be a boolean`);
  return value;
}

function asNumber(value: unknown, where: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${where} must be a finite number`);
  return value;
}

function asStringArray(value: unknown, where: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error(`${where} must be an array of strings`);
  }
  return value;
}

function asParams(value: unknown, where: string): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${where} must be an object`);
  return value as Record<string, unknown>;
}

function parseLayout(value: unknown): WorkspaceLayout | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === "flat" || value === "iteration") return value;
  throw new Error('layout must be "flat" or "iteration"');
}

function parseLogFormat(value: unknown): LogFormat | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === "pretty" || value === "jsonl" || value === "silent") return value;
  throw new Error('logging.format must be "pretty", "jsonl", or "silent"');
}

function parseReport(value: unknown): AgentSkillsEvalConfig["report"] {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return value;
  const record = asRecord(value, "report");
  return {
    enabled: asBoolean(record.enabled, "report.enabled"),
    title: asString(record.title, "report.title"),
    output: asString(record.output, "report.output"),
  };
}

function parseLogging(value: unknown): AgentSkillsEvalConfig["logging"] {
  if (value === undefined || value === null) return undefined;
  const record = asRecord(value, "logging");
  const color = record.color;
  if (color !== undefined && color !== "auto" && typeof color !== "boolean") {
    throw new Error('logging.color must be true, false, or "auto"');
  }
  return {
    format: parseLogFormat(record.format),
    verbose: asBoolean(record.verbose, "logging.verbose"),
    color: color as boolean | "auto" | undefined,
    snippetLength: asNumber(record.snippetLength, "logging.snippetLength"),
    file: asString(record.file, "logging.file"),
  };
}

/**
 * `null` is meaningful here: it declares "no key required". Distinguishing it
 * from "not configured" is what lets a localhost endpoint run without an env
 * var while a hosted one still fails fast.
 */
function asNullableString(value: unknown, where: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw new Error(`${where} must be a string or null`);
  return value;
}

function asStringMap(value: unknown, where: string): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  const record = asRecord(value, where);
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry !== "string") throw new Error(`${where}.${key} must be a string`);
    out[key] = entry;
  }
  return out;
}

function parseRetry(value: unknown, where: string): RetryConfig | undefined {
  if (value === undefined || value === null) return undefined;
  const record = asRecord(value, where);
  return {
    attempts: asNumber(record.attempts, `${where}.attempts`),
    backoffMs: asNumber(record.backoffMs, `${where}.backoffMs`),
  };
}

function parseEndpoints(value: unknown): Record<string, EndpointConfig> | undefined {
  if (value === undefined || value === null) return undefined;
  const record = asRecord(value, "endpoints");
  const out: Record<string, EndpointConfig> = {};
  for (const [name, entry] of Object.entries(record)) {
    const where = `endpoints.${name}`;
    const raw = asRecord(entry, where);
    out[name] = {
      baseUrl: asString(raw.baseUrl, `${where}.baseUrl`),
      apiKeyEnv: asNullableString(raw.apiKeyEnv, `${where}.apiKeyEnv`),
      headers: asStringMap(raw.headers, `${where}.headers`),
      timeoutMs: asNumber(raw.timeoutMs, `${where}.timeoutMs`),
      retry: parseRetry(raw.retry, `${where}.retry`),
    };
  }
  return out;
}

function parseBackend(value: unknown, where: string): ModelBackend {
  const raw = asRecord(value, where);
  return {
    model: asString(raw.model, `${where}.model`),
    endpoint: asString(raw.endpoint, `${where}.endpoint`),
    baseUrl: asString(raw.baseUrl, `${where}.baseUrl`),
    apiKeyEnv: asNullableString(raw.apiKeyEnv, `${where}.apiKeyEnv`),
    providerName: asString(raw.providerName, `${where}.providerName`),
    headers: asStringMap(raw.headers, `${where}.headers`),
    timeoutMs: asNumber(raw.timeoutMs, `${where}.timeoutMs`),
    retry: parseRetry(raw.retry, `${where}.retry`),
    maxTokens: asNumber(raw.maxTokens, `${where}.maxTokens`),
    temperature: asNumber(raw.temperature, `${where}.temperature`),
    params: asParams(raw.params, `${where}.params`),
  };
}

function parseBackendName(value: unknown, where: string): "local" | "cloud" | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === "local" || value === "cloud") return value;
  throw new Error(`${where} must be "local" or "cloud"`);
}

function parseModels(value: unknown): Record<string, ModelConfig> | undefined {
  if (value === undefined || value === null) return undefined;
  const record = asRecord(value, "models");
  const out: Record<string, ModelConfig> = {};
  for (const [name, entry] of Object.entries(record)) {
    const where = `models.${name}`;
    const raw = asRecord(entry, where);
    out[name] = {
      ...parseBackend(raw, where),
      default: parseBackendName(raw.default, `${where}.default`),
      local: raw.local === undefined ? undefined : parseBackend(raw.local, `${where}.local`),
      cloud: raw.cloud === undefined ? undefined : parseBackend(raw.cloud, `${where}.cloud`),
    };
  }
  return out;
}

export function normalizeConfig(raw: unknown): AgentSkillsEvalConfig {
  const record = asRecord(raw ?? {}, "config");
  return {
    root: asString(record.root, "root"),
    workspace: asString(record.workspace, "workspace"),
    baseline: asBoolean(record.baseline, "baseline"),
    target: asString(record.target, "target"),
    judge: asString(record.judge, "judge"),
    baseUrl: asString(record.baseUrl, "baseUrl"),
    apiKeyEnv: asString(record.apiKeyEnv, "apiKeyEnv"),
    include: asStringArray(record.include, "include"),
    exclude: asStringArray(record.exclude, "exclude"),
    evalIds: asStringArray(record.evalIds, "evalIds"),
    concurrency: asNumber(record.concurrency, "concurrency"),
    strict: asBoolean(record.strict, "strict"),
    layout: parseLayout(record.layout),
    report: parseReport(record.report),
    logging: parseLogging(record.logging),
    targetParams: asParams(record.targetParams, "targetParams"),
    judgeParams: asParams(record.judgeParams, "judgeParams"),
    gradingPrompt: asString(record.gradingPrompt, "gradingPrompt"),
    gradingPromptFile: asString(record.gradingPromptFile, "gradingPromptFile"),
    evalPack: asString(record.evalPack, "evalPack"),
    endpoints: parseEndpoints(record.endpoints),
    models: parseModels(record.models),
  };
}

export function loadConfigFile(filePath: string): AgentSkillsEvalConfig {
  const absolutePath = path.resolve(filePath);
  if (!existsSync(absolutePath)) throw new Error(`config file not found: ${absolutePath}`);
  const text = readFileSync(absolutePath, "utf-8");
  const ext = path.extname(absolutePath).toLowerCase();
  const raw = ext === ".json" ? JSON.parse(text) : load(text);
  const config = normalizeConfig(raw);

  // Resolve the prompt file now so downstream callers only deal with text.
  if (config.gradingPromptFile) {
    const promptPath = path.resolve(path.dirname(absolutePath), config.gradingPromptFile);
    if (!existsSync(promptPath)) {
      throw new Error(`gradingPromptFile not found: ${promptPath}`);
    }
    config.gradingPrompt = readFileSync(promptPath, "utf-8");
  }

  return config;
}
