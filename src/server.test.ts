import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";

// Mock apiClient before server.ts is imported — it calls getClientConfig() at
// module level which requires DOKPLOY_URL/DOKPLOY_API_KEY env vars.
vi.mock("./utils/apiClient.js", () => ({
  getApiClient: vi.fn(() => ({ get: vi.fn(), post: vi.fn() })),
  resetApiClients: vi.fn(),
}));

const { createServer } = await import("./server.js");
const { generatedTools } = await import("./generated/tools.js");
const { safeTools } = await import("./env/safeTools.js");
const safeNames = new Set(safeTools.map((tool) => tool.name));

function countByTags(tags: string[]): number {
  const wanted = new Set(tags.map((tag) => tag.toLowerCase()));
  return generatedTools.filter((tool) => wanted.has(tool.tag.toLowerCase())).length;
}

describe("MCP server tools/list", () => {
  const toolsetEnvVars = ["DOKPLOY_ENABLED_TAGS", "DOKPLOY_DISABLED_TAGS", "DOKPLOY_TOOL_PRESET"];

  afterEach(() => {
    for (const envVar of toolsetEnvVars) {
      delete process.env[envVar];
    }
  });

  async function getToolList() {
    return (await getAllTools()).filter((tool) => !safeNames.has(tool.name));
  }

  async function getAllTools() {
    const server = createServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    await client.close();
    return tools;
  }

  it("returns tools", async () => {
    const tools = await getToolList();
    expect(tools.length).toBeGreaterThan(0);
  });

  it("returns the standard preset by default", async () => {
    const tools = await getToolList();
    expect(tools).toHaveLength(
      countByTags([
        "project",
        "environment",
        "application",
        "compose",
        "domain",
        "deployment",
        "postgres",
        "mysql",
      ]),
    );
  });

  it("supports DOKPLOY_TOOL_PRESET=all", async () => {
    process.env.DOKPLOY_TOOL_PRESET = "all";
    const tools = await getToolList();
    expect(tools).toHaveLength(generatedTools.length);
  });

  it("always adds the safe env and deploy tools", async () => {
    process.env.DOKPLOY_TOOL_PRESET = "minimal";
    const names = new Set((await getAllTools()).map((tool) => tool.name));
    for (const name of safeNames) expect(names.has(name)).toBe(true);
  });

  it("drops the safe tools when DOKPLOY_DISABLED_TAGS lists safe", async () => {
    process.env.DOKPLOY_DISABLED_TAGS = "safe";
    const names = (await getAllTools()).map((tool) => tool.name);
    expect(names.some((name) => safeNames.has(name))).toBe(false);
  });

  it("keeps every tool of the previous @ahdev/dokploy-mcp 1.6.0 in the standard preset", async () => {
    const names = new Set((await getAllTools()).map((tool) => tool.name));
    const legacy = [
      "project-all",
      "project-create",
      "project-duplicate",
      "project-one",
      "project-remove",
      "project-update",
      "application-cancelDeployment",
      "application-cleanQueues",
      "application-create",
      "application-delete",
      "application-deploy",
      "application-disconnectGitProvider",
      "application-markRunning",
      "application-move",
      "application-one",
      "application-readAppMonitoring",
      "application-readTraefikConfig",
      "application-redeploy",
      "application-refreshToken",
      "application-reload",
      "application-saveBitbucketProvider",
      "application-saveBuildType",
      "application-saveDockerProvider",
      "application-saveEnvironment",
      "application-saveGitProvider",
      "application-saveGiteaProvider",
      "application-saveGithubProvider",
      "application-saveGitlabProvider",
      "application-start",
      "application-stop",
      "application-update",
      "application-updateTraefikConfig",
      "domain-byApplicationId",
      "domain-byComposeId",
      "domain-canGenerateTraefikMeDomains",
      "domain-create",
      "domain-delete",
      "domain-generateDomain",
      "domain-one",
      "domain-update",
      "domain-validateDomain",
      "mysql-changeStatus",
      "mysql-create",
      "mysql-deploy",
      "mysql-move",
      "mysql-one",
      "mysql-rebuild",
      "mysql-reload",
      "mysql-remove",
      "mysql-saveEnvironment",
      "mysql-saveExternalPort",
      "mysql-start",
      "mysql-stop",
      "mysql-update",
      "postgres-changeStatus",
      "postgres-create",
      "postgres-deploy",
      "postgres-move",
      "postgres-one",
      "postgres-rebuild",
      "postgres-reload",
      "postgres-remove",
      "postgres-saveEnvironment",
      "postgres-saveExternalPort",
      "postgres-start",
      "postgres-stop",
      "postgres-update",
    ];
    expect(legacy).toHaveLength(67);
    const missing = legacy.filter((name) => !names.has(name));
    expect(missing).toEqual([]);
  });

  it("adds an optional instance argument to generated tools", async () => {
    const tool = (await getToolList()).find((entry) => entry.name === "project-all");
    const properties = (tool?.inputSchema as { properties: Record<string, unknown> }).properties;
    expect(properties.instance).toBeDefined();
  });

  it("warns on generated tools that replace the whole env", async () => {
    const tools = await getToolList();
    for (const name of [
      "compose-update",
      "application-saveEnvironment",
      "postgres-saveEnvironment",
    ]) {
      expect(tools.find((tool) => tool.name === name)?.description).toMatch(
        /replaces the WHOLE env/,
      );
    }
  });

  it("supports DOKPLOY_TOOL_PRESET=minimal for clients sensitive to large toolsets", async () => {
    process.env.DOKPLOY_TOOL_PRESET = "minimal";

    const tools = await getToolList();
    const tags = new Set(tools.map((tool) => tool.name.split("-")[0]));

    expect(tools).toHaveLength(countByTags(["project", "application"]));
    expect(tags).toEqual(new Set(["application", "project"]));
  });

  it("supports DOKPLOY_TOOL_PRESET=core for common application workflows", async () => {
    process.env.DOKPLOY_TOOL_PRESET = "core";

    const tools = await getToolList();
    const tags = new Set(tools.map((tool) => tool.name.split("-")[0]));

    expect(tools).toHaveLength(countByTags(["project", "server", "application"]));
    expect(tags).toEqual(new Set(["application", "project", "server"]));
  });

  it("lets DOKPLOY_ENABLED_TAGS override presets", async () => {
    process.env.DOKPLOY_TOOL_PRESET = "core";
    process.env.DOKPLOY_ENABLED_TAGS = "project,application";

    const tools = await getToolList();
    const tags = new Set(tools.map((tool) => tool.name.split("-")[0]));

    expect(tools).toHaveLength(countByTags(["project", "application"]));
    expect(tags).toEqual(new Set(["application", "project"]));
  });

  it("excludes DOKPLOY_DISABLED_TAGS after selecting tools", async () => {
    process.env.DOKPLOY_TOOL_PRESET = "deploy";
    process.env.DOKPLOY_DISABLED_TAGS = "domain,deployment";

    const tools = await getToolList();
    const tags = new Set(tools.map((tool) => tool.name.split("-")[0]));

    expect(tools).toHaveLength(
      countByTags(["project", "environment", "server", "application", "compose"]),
    );
    expect(tags.has("domain")).toBe(false);
    expect(tags.has("deployment")).toBe(false);
  });

  it("falls back to the standard preset for an unknown preset", async () => {
    process.env.DOKPLOY_TOOL_PRESET = "unknown";
    const fallback = await getToolList();
    process.env.DOKPLOY_TOOL_PRESET = "standard";
    expect(fallback).toHaveLength((await getToolList()).length);
  });

  it("every tool inputSchema has $schema set to draft 2020-12", async () => {
    process.env.DOKPLOY_TOOL_PRESET = "all";
    const tools = await getAllTools();
    for (const tool of tools) {
      const schema = tool.inputSchema as Record<string, unknown>;
      expect(schema.$schema, `Tool "${tool.name}" is missing $schema or has wrong draft`).toBe(
        "https://json-schema.org/draft/2020-12/schema",
      );
    }
  });

  it("no tool inputSchema contains any $schema key at nested levels", async () => {
    const tools = await getToolList();

    function findNestedSchemaKeys(obj: unknown, path = ""): string[] {
      if (obj === null || typeof obj !== "object") return [];
      if (Array.isArray(obj)) {
        return obj.flatMap((item, i) => findNestedSchemaKeys(item, `${path}[${i}]`));
      }
      const record = obj as Record<string, unknown>;
      const found: string[] = [];
      for (const [key, value] of Object.entries(record)) {
        const currentPath = path ? `${path}.${key}` : key;
        if (key === "$schema" && path !== "") found.push(currentPath);
        found.push(...findNestedSchemaKeys(value, currentPath));
      }
      return found;
    }

    for (const tool of tools) {
      const found = findNestedSchemaKeys(tool.inputSchema);
      expect(
        found,
        `Tool "${tool.name}" has nested $schema keys at: ${found.join(", ")}`,
      ).toHaveLength(0);
    }
  });

  it("no tool inputSchema exposes regex lookaround patterns", async () => {
    const tools = await getToolList();

    function findLookaroundPatterns(obj: unknown, path = ""): string[] {
      if (obj === null || typeof obj !== "object") return [];
      if (Array.isArray(obj)) {
        return obj.flatMap((item, i) => findLookaroundPatterns(item, `${path}[${i}]`));
      }

      const record = obj as Record<string, unknown>;
      const found: string[] = [];
      for (const [key, value] of Object.entries(record)) {
        const currentPath = path ? `${path}.${key}` : key;
        if (key === "pattern" && typeof value === "string" && /\(\?<?[=!]/.test(value)) {
          found.push(currentPath);
        }
        found.push(...findLookaroundPatterns(value, currentPath));
      }
      return found;
    }

    for (const tool of tools) {
      const found = findLookaroundPatterns(tool.inputSchema);
      expect(
        found,
        `Tool "${tool.name}" exposes provider-incompatible lookaround patterns at: ${found.join(", ")}`,
      ).toHaveLength(0);
    }
  });

  it("no tool inputSchema exposes patterns invalid under strict regex syntax", async () => {
    const tools = await getToolList();

    function findStrictInvalidPatterns(obj: unknown, path = ""): string[] {
      if (obj === null || typeof obj !== "object") return [];
      if (Array.isArray(obj)) {
        return obj.flatMap((item, i) => findStrictInvalidPatterns(item, `${path}[${i}]`));
      }

      const record = obj as Record<string, unknown>;
      const found: string[] = [];
      for (const [key, value] of Object.entries(record)) {
        const currentPath = path ? `${path}.${key}` : key;
        if (key === "pattern" && typeof value === "string") {
          try {
            new RegExp(value, "v");
          } catch {
            found.push(`${currentPath}: ${value}`);
          }
        }
        found.push(...findStrictInvalidPatterns(value, currentPath));
      }
      return found;
    }

    for (const tool of tools) {
      const found = findStrictInvalidPatterns(tool.inputSchema);
      expect(
        found,
        `Tool "${tool.name}" exposes provider-incompatible patterns at: ${found.join(", ")}`,
      ).toHaveLength(0);
    }
  });

  it("all tools have name, inputSchema with type=object", async () => {
    const tools = await getToolList();
    for (const tool of tools) {
      expect(tool.name, "tool is missing name").toBeTruthy();
      expect(tool.inputSchema, `tool "${tool.name}" is missing inputSchema`).toBeDefined();
      expect(
        (tool.inputSchema as Record<string, unknown>).type,
        `tool "${tool.name}" inputSchema is missing type`,
      ).toBe("object");
    }
  });
});
