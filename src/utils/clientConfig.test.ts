import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadInstances, normalizeBaseUrl, parseCustomHeaders } from "./clientConfig.js";

describe("parseCustomHeaders", () => {
  it("returns no custom headers when unset", () => {
    expect(parseCustomHeaders(undefined)).toEqual({});
  });

  it("accepts Cloudflare Access-style headers", () => {
    const headers = parseCustomHeaders(
      JSON.stringify({
        "CF-Access-Client-Id": "client-id-placeholder",
        "CF-Access-Client-Secret": "client-secret-placeholder",
      }),
    );

    expect(headers).toEqual({
      "CF-Access-Client-Id": "client-id-placeholder",
      "CF-Access-Client-Secret": "client-secret-placeholder",
    });
  });

  it("rejects malformed JSON", () => {
    expect(() => parseCustomHeaders("not-json")).toThrow(/must be valid JSON/);
  });

  it("rejects an empty string when configured", () => {
    expect(() => parseCustomHeaders("")).toThrow(/must be valid JSON/);
  });

  it("rejects arrays", () => {
    expect(() => parseCustomHeaders("[]")).toThrow(/must be a JSON object/);
  });

  it("rejects non-object JSON", () => {
    expect(() => parseCustomHeaders('"header-value"')).toThrow(/must be a JSON object/);
  });

  it("rejects non-string values", () => {
    expect(() => parseCustomHeaders(JSON.stringify({ "X-Custom-Header": 123 }))).toThrow(
      /only string header values/,
    );
  });

  it("rejects empty header names", () => {
    expect(() => parseCustomHeaders(JSON.stringify({ "": "value" }))).toThrow(/empty header name/);
  });

  it("rejects reserved header names case-insensitively", () => {
    expect(() => parseCustomHeaders(JSON.stringify({ "X-API-Key": "override" }))).toThrow(
      /cannot override reserved header/,
    );
    expect(() => parseCustomHeaders(JSON.stringify({ "Content-Type": "text/plain" }))).toThrow(
      /cannot override reserved header/,
    );
    expect(() => parseCustomHeaders(JSON.stringify({ ACCEPT: "text/plain" }))).toThrow(
      /cannot override reserved header/,
    );
  });
});

describe("getClientConfig", () => {
  it("enables response redaction by default", async () => {
    process.env.DOKPLOY_URL = "https://example.com";
    process.env.DOKPLOY_API_KEY = "test-key";
    delete process.env.DOKPLOY_REDACT_ENV;

    const { getClientConfig } = await import("./clientConfig.js");
    const config = getClientConfig();

    expect(config.redactEnv).toBe(true);
    expect(config.redactFields.length).toBeGreaterThan(0);
  });
});

describe("normalizeBaseUrl", () => {
  it("accepts the panel URL with or without /api", () => {
    expect(normalizeBaseUrl("https://dokploy.example.com")).toBe("https://dokploy.example.com");
    expect(normalizeBaseUrl("https://dokploy.example.com/")).toBe("https://dokploy.example.com");
    expect(normalizeBaseUrl("https://dokploy.example.com/api")).toBe("https://dokploy.example.com");
    expect(normalizeBaseUrl("https://dokploy.example.com/api/")).toBe(
      "https://dokploy.example.com",
    );
  });
});

describe("loadInstances", () => {
  it("keeps the single DOKPLOY_URL / DOKPLOY_API_KEY pair as the default instance", () => {
    const { instances, defaultInstance } = loadInstances({
      DOKPLOY_URL: "https://dokploy.example.com/api",
      DOKPLOY_API_KEY: "key-a",
    });
    expect(defaultInstance).toBe("default");
    expect(instances.get("default")).toMatchObject({
      url: "https://dokploy.example.com",
      apiKey: "key-a",
    });
  });

  it("reads named instances from DOKPLOY_<NAME>_URL / _API_KEY", () => {
    const { instances, defaultInstance } = loadInstances({
      DOKPLOY_STAGING_URL: "https://staging.example.com",
      DOKPLOY_STAGING_API_KEY: "key-s",
      DOKPLOY_EDGE_EU_URL: "https://eu.example.com",
      DOKPLOY_EDGE_EU_API_KEY: "key-e",
      DOKPLOY_DEFAULT_INSTANCE: "edge-eu",
    });
    expect([...instances.keys()].sort()).toEqual(["edge-eu", "staging"]);
    expect(defaultInstance).toBe("edge-eu");
  });

  it("reads a config file, resolving keys from other env vars", () => {
    const dir = mkdtempSync(join(tmpdir(), "dokploy-mcp-"));
    const file = join(dir, "instances.json");
    writeFileSync(
      file,
      JSON.stringify({
        default: "prod",
        instances: {
          prod: { url: "https://dokploy.example.com", apiKeyEnv: "PROD_KEY" },
          lab: { url: "http://192.0.2.10:3000", apiKey: "key-l", headers: { "X-Extra": "1" } },
        },
      }),
    );
    const { instances, defaultInstance } = loadInstances({
      DOKPLOY_CONFIG: file,
      PROD_KEY: "key-p",
    });
    expect(defaultInstance).toBe("prod");
    expect(instances.get("prod")?.apiKey).toBe("key-p");
    expect(instances.get("lab")?.customHeaders).toEqual({ "X-Extra": "1" });
  });

  it("fails clearly on missing keys, unknown defaults and no configuration", () => {
    expect(() => loadInstances({})).toThrow(/No Dokploy instance configured/);
    expect(() => loadInstances({ DOKPLOY_LAB_URL: "https://lab.example.com" })).toThrow(
      /has no API key/,
    );
    expect(() =>
      loadInstances({
        DOKPLOY_URL: "https://dokploy.example.com",
        DOKPLOY_API_KEY: "k",
        DOKPLOY_DEFAULT_INSTANCE: "nope",
      }),
    ).toThrow(/not configured/);
  });

  it("never puts the API key in an error message", () => {
    try {
      loadInstances({ DOKPLOY_URL: "", DOKPLOY_API_KEY: "super-secret-key" });
    } catch (error) {
      expect(String(error)).not.toContain("super-secret-key");
    }
  });
});
