import type {
  AgentSkillsEvalConfig,
  EndpointConfig,
  ModelBackend,
  ModelConfig,
  RetryConfig,
} from "./config.js";

/**
 * Resolution order (highest first):
 *
 *   CLI override  →  env `<ENDPOINT>_BASE_URL` / `<ENDPOINT>_API_KEY`
 *   →  `models.<name>` inline fields  →  `endpoints.<name>`
 *   →  top-level `baseUrl` / `apiKeyEnv`  →  `OPENAI_BASE_URL` / `OPENAI_API_KEY`
 *
 * The env layer sits above the file so the same config can run against a local
 * server tonight and a hosted API tomorrow without editing YAML — which is the
 * whole point of having endpoints at all.
 */
/**
 * Last-resort connection, used only when neither the config file nor the
 * environment names one.
 *
 * It points at a hosted API on purpose. A run with no config must not silently
 * reach a server on this machine: picking up a leftover `OPENAI_BASE_URL` that
 * happens to point at localhost would produce a full, plausible-looking score
 * from a 7B model, and nothing in the output would say so.
 */
export const BUILTIN_CLOUD_DEFAULT = {
  baseUrl: "https://api.deepseek.com/v1",
  apiKeyEnv: "DEEPSEEK_API_KEY",
  model: "deepseek-chat",
} as const;

export interface ResolvedModel {
  /** The name the caller asked for (a `models` key, or a bare model id). */
  ref: string;
  /** Upstream model id actually sent to the API. */
  model: string;
  providerName: string;
  baseUrl: string;
  apiKey: string;
  /** Env var the key came from, when it came from one. */
  apiKeyEnv?: string;
  /** Which endpoint was used, if any. */
  endpoint?: string;
  /** Which named backend (`local` / `cloud`) supplied the model id, if any. */
  backend?: "local" | "cloud";
  params?: Record<string, unknown>;
  maxTokens?: number;
  temperature?: number;
  headers?: Record<string, string>;
  timeoutMs?: number;
  retry?: RetryConfig;
  /** `named-model` when `ref` matched a `models` key, else `bare-id`. */
  source: "named-model" | "bare-id";
  /** True when the connection came from `BUILTIN_CLOUD_DEFAULT`, not from config or env. */
  builtin?: boolean;
}

export interface ResolveModelArgs {
  /** `target` / `judge` as written in config or on the command line. */
  ref: string;
  config: AgentSkillsEvalConfig;
  role: "target" | "judge";
  env?: NodeJS.ProcessEnv;
  overrides?: {
    endpoint?: string;
    baseUrl?: string;
    apiKeyEnv?: string | null;
    /** Selects `models.<ref>.local` or `.cloud`. */
    backend?: "local" | "cloud";
  };
}

function envName(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

/**
 * A key is not required for a server on this machine. Checking the host rather
 * than the endpoint name means `http://localhost:1234/v1` stays usable even if
 * someone named the endpoint `lmstudio` and forgot `apiKeyEnv: null`.
 */
function isLocalHost(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    return false;
  }
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".local")
  );
}

function mergeRetry(...layers: (RetryConfig | undefined)[]): RetryConfig | undefined {
  const out: RetryConfig = {};
  let any = false;
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.attempts !== undefined) {
      out.attempts = layer.attempts;
      any = true;
    }
    if (layer.backoffMs !== undefined) {
      out.backoffMs = layer.backoffMs;
      any = true;
    }
  }
  return any ? out : undefined;
}

function mergeHeaders(
  ...layers: (Record<string, string> | undefined)[]
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  let any = false;
  for (const layer of layers) {
    if (!layer) continue;
    Object.assign(out, layer);
    any = true;
  }
  return any ? out : undefined;
}

export function resolveModel(args: ResolveModelArgs): ResolvedModel {
  const { ref, config, role } = args;
  const env = args.env ?? process.env;
  const overrides = args.overrides ?? {};

  const named: ModelConfig | undefined = config.models?.[ref];

  // A model can carry two ways of being reached. Picking a backend that was
  // never configured is an error, not a silent fallback to the other one —
  // falling back would run the eval against the wrong model and still look fine.
  const backendName = overrides.backend ?? named?.default;
  let backend: ModelBackend | undefined;
  if (backendName !== undefined) {
    if (!named) {
      throw new Error(
        `${role}: 指定了 ${backendName} 后端，但 ${ref} 不是 models 里的条目，没有可切换的后端`
      );
    }
    backend = named[backendName];
    if (!backend) {
      const available = (["local", "cloud"] as const).filter((key) => named?.[key]);
      throw new Error(
        `${role}: models.${ref} 没有 ${backendName} 后端配置` +
          (available.length > 0 ? `（已配置：${available.join(", ")}）` : "")
      );
    }
  }

  const model = backend?.model ?? named?.model ?? ref;
  if (!model) {
    throw new Error(`${role}: ${ref} 没有可用的模型 id`);
  }

  const endpointName = overrides.endpoint ?? backend?.endpoint ?? named?.endpoint;
  let endpoint: EndpointConfig | undefined;
  if (endpointName !== undefined) {
    endpoint = config.endpoints?.[endpointName];
    if (!endpoint) {
      const known = Object.keys(config.endpoints ?? {});
      throw new Error(
        `${role}: endpoint "${endpointName}" 未定义` +
          (known.length > 0
            ? `（已定义：${known.join(", ")}）`
            : "（config 里没有 endpoints 段）")
      );
    }
  }

  const prefix = endpointName !== undefined ? envName(endpointName) : undefined;
  const envBaseUrl = prefix ? env[`${prefix}_BASE_URL`] : undefined;

  const configuredBaseUrl =
    overrides.baseUrl ??
    envBaseUrl ??
    backend?.baseUrl ??
    named?.baseUrl ??
    endpoint?.baseUrl ??
    config.baseUrl ??
    env.OPENAI_BASE_URL;

  // Cloud is the default, not an opt-in: an unconfigured run goes to a hosted
  // API rather than guessing that something is listening on localhost.
  const usedBuiltin = configuredBaseUrl === undefined;
  const baseUrl = configuredBaseUrl ?? BUILTIN_CLOUD_DEFAULT.baseUrl;

  // `null` means "this endpoint needs no auth" and must not fall through to the
  // global default; `undefined` means "not declared", which does fall through.
  const declaredKeyEnv =
    overrides.apiKeyEnv !== undefined
      ? overrides.apiKeyEnv
      : backend?.apiKeyEnv !== undefined
        ? backend.apiKeyEnv
        : named?.apiKeyEnv !== undefined
          ? named.apiKeyEnv
          : endpoint?.apiKeyEnv !== undefined
            ? endpoint.apiKeyEnv
            : undefined;

  const apiKeyEnv =
    declaredKeyEnv === null
      ? undefined
      : declaredKeyEnv ??
        config.apiKeyEnv ??
        (usedBuiltin ? BUILTIN_CLOUD_DEFAULT.apiKeyEnv : "OPENAI_API_KEY");

  const directKey = prefix ? env[`${prefix}_API_KEY`] : undefined;
  const apiKey = directKey ?? (apiKeyEnv ? env[apiKeyEnv] : undefined) ?? "";

  if (!apiKey && declaredKeyEnv !== null) {
    if (declaredKeyEnv !== undefined) {
      throw new Error(
        `${role}: 环境变量 ${declaredKeyEnv} 未设置` +
          (endpointName ? `（endpoint "${endpointName}"）` : "")
      );
    }
    if (!isLocalHost(baseUrl)) {
      throw new Error(
        `${role}: ${baseUrl} 是远端端点，但没有找到 API key。` +
          `设置 ${apiKeyEnv ?? (prefix ? `${prefix}_API_KEY` : "OPENAI_API_KEY")}，或在 endpoint 里写 apiKeyEnv。` +
          (usedBuiltin ? "（当前用的是内置云端默认端点，要换就加 --config）" : "")
      );
    }
  }

  return {
    ref,
    model,
    providerName: backend?.providerName ?? named?.providerName ?? "openai-compatible",
    baseUrl,
    apiKey,
    apiKeyEnv,
    endpoint: endpointName,
    backend: backendName,
    params: backend?.params ?? named?.params,
    maxTokens: backend?.maxTokens ?? named?.maxTokens,
    temperature: backend?.temperature ?? named?.temperature,
    headers: mergeHeaders(endpoint?.headers, named?.headers, backend?.headers),
    timeoutMs: backend?.timeoutMs ?? named?.timeoutMs ?? endpoint?.timeoutMs,
    retry: mergeRetry(endpoint?.retry, named?.retry, backend?.retry),
    source: named ? "named-model" : "bare-id",
    builtin: usedBuiltin || undefined,
  };
}

/** One-line summary for startup logs: which model is actually being called, and where. */
export function describeModel(resolved: ResolvedModel): string {
  const where = resolved.endpoint
    ? `${resolved.endpoint} @ ${resolved.baseUrl}`
    : resolved.baseUrl;
  const auth = resolved.apiKey ? "key" : "no-key";
  const notes = [
    resolved.backend,
    resolved.builtin ? "built-in cloud" : undefined,
  ].filter(Boolean);
  const prefix = notes.length > 0 ? `${notes.join(", ")}, ` : "";
  return `${resolved.model} → ${where} (${prefix}${auth})`;
}
