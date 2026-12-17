import { readFileSync } from "node:fs";
import { DEFAULT_REDACTED_FIELDS } from "./redactSensitive.js";

export interface InstanceConfig {
  name: string;
  /** Base URL of the Dokploy panel, without the trailing `/api`. */
  url: string;
  apiKey: string;
  customHeaders: Record<string, string>;
}

export interface Config {
  instances: Map<string, InstanceConfig>;
  defaultInstance: string;
  timeout: number;
  retryAttempts: number;
  retryDelay: number;
  redactEnv: boolean;
  redactFields: string[];
}

const RESERVED_CUSTOM_HEADER_NAMES = new Set(["x-api-key", "content-type", "accept"]);
const INSTANCE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

export function parseCustomHeaders(
  rawHeaders: string | undefined,
  source = "DOKPLOY_CUSTOM_HEADERS",
): Record<string, string> {
  if (rawHeaders === undefined) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawHeaders);
  } catch (error) {
    throw new Error(
      `Environment variable ${source} must be valid JSON containing an object of string header names to string values`,
      { cause: error },
    );
  }

  return validateHeaders(parsed, source);
}

function validateHeaders(parsed: unknown, source: string): Record<string, string> {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Environment variable ${source} must be a JSON object of string header names to string values`,
    );
  }

  const customHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (name.trim() === "") {
      throw new Error(`Environment variable ${source} contains an empty header name`);
    }

    if (RESERVED_CUSTOM_HEADER_NAMES.has(name.toLowerCase())) {
      throw new Error(
        `Environment variable ${source} cannot override reserved headers x-api-key, content-type, or accept; configure Dokploy authentication with DOKPLOY_API_KEY`,
      );
    }

    if (typeof value !== "string") {
      throw new Error(`Environment variable ${source} must contain only string header values`);
    }

    customHeaders[name] = value;
  }

  return customHeaders;
}

/** Accepts `https://host`, `https://host/` and `https://host/api` alike. */
export function normalizeBaseUrl(url: string): string {
  return url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/api$/, "");
}

interface ConfigFileInstance {
  url?: unknown;
  apiKey?: unknown;
  apiKeyEnv?: unknown;
  headers?: unknown;
}

/**
 * Collects instances from, in order: the single DOKPLOY_URL/DOKPLOY_API_KEY pair
 * (instance "default"), DOKPLOY_<NAME>_URL/DOKPLOY_<NAME>_API_KEY pairs, and the
 * JSON file named by DOKPLOY_CONFIG.
 */
export function loadInstances(env: NodeJS.ProcessEnv = process.env): {
  instances: Map<string, InstanceConfig>;
  defaultInstance: string;
} {
  const instances = new Map<string, InstanceConfig>();
  const sharedHeaders = parseCustomHeaders(env.DOKPLOY_CUSTOM_HEADERS);
  let fileDefault: string | undefined;

  const add = (
    name: string,
    url: string | undefined,
    apiKey: string | undefined,
    headers: Record<string, string> = {},
  ) => {
    const normalized = name.toLowerCase();
    if (!INSTANCE_NAME_PATTERN.test(normalized)) {
      throw new Error(`Invalid Dokploy instance name "${name}"`);
    }
    if (!url) throw new Error(`Dokploy instance "${normalized}" has no URL`);
    if (!apiKey) throw new Error(`Dokploy instance "${normalized}" has no API key`);
    instances.set(normalized, {
      name: normalized,
      url: normalizeBaseUrl(url),
      apiKey,
      customHeaders: { ...sharedHeaders, ...headers },
    });
  };

  if (env.DOKPLOY_URL || env.DOKPLOY_API_KEY) {
    add("default", env.DOKPLOY_URL, env.DOKPLOY_API_KEY);
  }

  for (const [key, value] of Object.entries(env)) {
    const match = /^DOKPLOY_([A-Z0-9_]+?)_URL$/.exec(key);
    if (!match || !value) continue;
    const rawName = match[1] ?? "";
    add(
      rawName.replace(/_/g, "-"),
      value,
      env[`DOKPLOY_${rawName}_API_KEY`],
      parseCustomHeaders(
        env[`DOKPLOY_${rawName}_CUSTOM_HEADERS`],
        `DOKPLOY_${rawName}_CUSTOM_HEADERS`,
      ),
    );
  }

  if (env.DOKPLOY_CONFIG) {
    let parsed: { instances?: Record<string, ConfigFileInstance>; default?: unknown };
    try {
      parsed = JSON.parse(readFileSync(env.DOKPLOY_CONFIG, "utf8"));
    } catch (error) {
      throw new Error("DOKPLOY_CONFIG must point to a readable JSON file", { cause: error });
    }
    for (const [name, entry] of Object.entries(parsed.instances ?? {})) {
      const apiKey =
        typeof entry.apiKey === "string"
          ? entry.apiKey
          : typeof entry.apiKeyEnv === "string"
            ? env[entry.apiKeyEnv]
            : undefined;
      add(
        name,
        typeof entry.url === "string" ? entry.url : undefined,
        apiKey,
        entry.headers === undefined
          ? {}
          : validateHeaders(entry.headers, `DOKPLOY_CONFIG ${name}.headers`),
      );
    }
    if (typeof parsed.default === "string") fileDefault = parsed.default;
  }

  if (instances.size === 0) {
    throw new Error(
      "No Dokploy instance configured: set DOKPLOY_URL and DOKPLOY_API_KEY, DOKPLOY_<NAME>_URL and DOKPLOY_<NAME>_API_KEY, or DOKPLOY_CONFIG",
    );
  }

  const requestedDefault = (env.DOKPLOY_DEFAULT_INSTANCE ?? fileDefault)?.trim().toLowerCase();
  let defaultInstance: string;
  if (requestedDefault) {
    if (!instances.has(requestedDefault)) {
      throw new Error(`Default Dokploy instance "${requestedDefault}" is not configured`);
    }
    defaultInstance = requestedDefault;
  } else {
    defaultInstance = instances.has("default")
      ? "default"
      : ([...instances.keys()][0] ?? "default");
  }

  return { instances, defaultInstance };
}

class ConfigManager {
  private static instance: ConfigManager;
  private config: Config | null = null;

  private constructor() {}

  static getInstance(): ConfigManager {
    if (!ConfigManager.instance) {
      ConfigManager.instance = new ConfigManager();
    }
    return ConfigManager.instance;
  }

  getConfig(): Config {
    if (!this.config) {
      this.config = this.loadConfig();
    }
    return this.config;
  }

  reset(): void {
    this.config = null;
  }

  private loadConfig(): Config {
    const { instances, defaultInstance } = loadInstances();

    const redactEnv = parseBoolean(process.env.DOKPLOY_REDACT_ENV, true);
    const parsedFields =
      process.env.DOKPLOY_REDACT_FIELDS?.split(",")
        .map((f) => f.trim())
        .filter((f) => f.length > 0) ?? [];
    const redactFields = parsedFields.length > 0 ? parsedFields : DEFAULT_REDACTED_FIELDS;

    return {
      instances,
      defaultInstance,
      timeout: parseInt(process.env.DOKPLOY_TIMEOUT || "30000", 10),
      retryAttempts: parseInt(process.env.DOKPLOY_RETRY_ATTEMPTS || "3", 10),
      retryDelay: parseInt(process.env.DOKPLOY_RETRY_DELAY || "1000", 10),
      redactEnv,
      redactFields,
    };
  }
}

export function getClientConfig(): Config {
  return ConfigManager.getInstance().getConfig();
}

/** For tests: forget the cached configuration. */
export function resetClientConfig(): void {
  ConfigManager.getInstance().reset();
}

export function resolveInstance(name: string | undefined): InstanceConfig {
  const config = getClientConfig();
  const key = (name ?? config.defaultInstance).trim().toLowerCase();
  const found = config.instances.get(key);
  if (!found) {
    throw new Error(
      `Unknown Dokploy instance "${key}". Configured: ${[...config.instances.keys()].join(", ")}`,
    );
  }
  return found;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off", ""].includes(normalized)) return false;
  return fallback;
}
