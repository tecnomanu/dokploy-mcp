import { describe, expect, it } from "vitest";
import { createSafeHandler } from "../handler.js";
import { fingerprint } from "./envFile.js";
import { safeTools } from "./safeTools.js";
import type { DokployApi } from "./services.js";

type Store = Record<string, Record<string, unknown>>;

/** In-memory stand-in for the Dokploy routers the safe tools use. */
function fakeDokploy(store: Store, options: { mangleOnWrite?: (env: string) => string } = {}) {
  const calls: { method: "GET" | "POST"; path: string; body: Record<string, unknown> }[] = [];
  const deployments: Record<string, Record<string, unknown>[]> = {};
  const api: DokployApi = {
    async get(path, params) {
      calls.push({ method: "GET", path, body: params });
      const [router, procedure] = path.slice(1).split(".");
      if (procedure === "one") {
        const id = params[`${router}Id`] as string;
        const record = store[id];
        if (!record) throw new Error("Request failed with status code 404");
        return structuredClone(record) as never;
      }
      if (path === "/deployment.all")
        return (deployments[params.applicationId as string] ?? []) as never;
      if (path === "/deployment.allByCompose")
        return (deployments[params.composeId as string] ?? []) as never;
      throw new Error(`unexpected GET ${path}`);
    },
    async post(path, body) {
      calls.push({ method: "POST", path, body });
      const id = (body.composeId ?? body.applicationId ?? body.postgresId) as string;
      if (path === "/compose.update" || path.endsWith(".saveEnvironment")) {
        const record = store[id];
        if (!record) throw new Error("Request failed with status code 404");
        const env = String(body.env ?? "");
        record.env = options.mangleOnWrite ? options.mangleOnWrite(env) : env;
        return true as never;
      }
      if (path.endsWith(".deploy") || path.endsWith(".redeploy")) {
        deployments[id] = deployments[id] ?? [];
        const list = deployments[id];
        list.push({
          deploymentId: `dep-${list.length + 1}`,
          title: body.title ?? "Manual deployment",
          status: "done",
          createdAt: `2026-01-01T00:00:0${list.length}Z`,
          logPath: "/should/not/leak",
        });
        return true as never;
      }
      throw new Error(`unexpected POST ${path}`);
    },
  };
  return { api, calls, deployments };
}

const ENV = "# app\nDB_HOST=db.internal\nDB_PASSWORD=s3cr3t\nAPI_URL=https://api.example.com\n";

function tool(name: string) {
  const found = safeTools.find((entry) => entry.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

async function call(name: string, api: DokployApi, input: Record<string, unknown>) {
  const handler = createSafeHandler(tool(name), () => api);
  const parsed = tool(name).schema.parse(input);
  const result = await handler(parsed);
  const text = result.content[0]?.text ?? "";
  return { isError: result.isError === true, text, json: JSON.parse(text) };
}

describe("env-read", () => {
  it("returns keys with every value masked", async () => {
    const { api } = fakeDokploy({ c1: { composeId: "c1", name: "web", env: ENV } });
    const { json, text } = await call("env-read", api, { type: "compose", id: "c1" });
    expect(json.success).toBe(true);
    expect(json.data.variables.map((v: { key: string }) => v.key)).toEqual([
      "DB_HOST",
      "DB_PASSWORD",
      "API_URL",
    ]);
    expect(text).not.toContain("s3cr3t");
    expect(text).not.toContain("db.internal");
    expect(json.data.fingerprint).toBe(fingerprint(ENV));
  });

  it("reveals exactly one value on request", async () => {
    const { api } = fakeDokploy({ c1: { composeId: "c1", env: ENV } });
    const { json, text } = await call("env-read", api, {
      type: "compose",
      id: "c1",
      reveal: "DB_HOST",
    });
    expect(json.data.variables.find((v: { key: string }) => v.key === "DB_HOST").value).toBe(
      "db.internal",
    );
    expect(text).not.toContain("s3cr3t");
  });

  it("fails without leaking when the revealed key is absent", async () => {
    const { api } = fakeDokploy({ c1: { composeId: "c1", env: ENV } });
    const { isError, text } = await call("env-read", api, {
      type: "compose",
      id: "c1",
      reveal: "NOPE",
    });
    expect(isError).toBe(true);
    expect(text).not.toContain("s3cr3t");
  });
});

describe("env-set", () => {
  it("is a dry run by default: returns the key diff and writes nothing", async () => {
    const store = { c1: { composeId: "c1", env: ENV } };
    const { api, calls } = fakeDokploy(store);
    const { json, text } = await call("env-set", api, {
      type: "compose",
      id: "c1",
      vars: { NEW_FLAG: "on", DB_HOST: "db2.internal" },
    });
    expect(json.data).toMatchObject({
      dryRun: true,
      diff: { added: ["NEW_FLAG"], changed: ["DB_HOST"], removed: [] },
    });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(store.c1.env).toBe(ENV);
    expect(text).not.toContain("db2.internal");
  });

  it("writes the FULL merged env for a compose stack and verifies it", async () => {
    const store = { c1: { composeId: "c1", env: ENV } };
    const { api, calls } = fakeDokploy(store);
    const { json, text } = await call("env-set", api, {
      type: "compose",
      id: "c1",
      vars: { NEW_FLAG: "on" },
      apply: true,
    });
    expect(json.success).toBe(true);
    expect(json.data).toMatchObject({ written: true, verified: true, redeployNeeded: true });
    const write = calls.find((c) => c.method === "POST");
    expect(write?.path).toBe("/compose.update");
    expect(write?.body).toEqual({ composeId: "c1", env: `${ENV}NEW_FLAG=on\n` });
    expect(store.c1.env).toBe(`${ENV}NEW_FLAG=on\n`);
    // read, write, read back
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /compose.one",
      "POST /compose.update",
      "GET /compose.one",
    ]);
    expect(text).not.toContain("s3cr3t");
    expect(text).not.toContain("=on");
  });

  it("sends an application's build args and secrets back unchanged", async () => {
    const store = {
      a1: {
        applicationId: "a1",
        env: "A=1",
        buildArgs: "NODE_ENV=production",
        buildSecrets: "NPM_TOKEN=x",
        createEnvFile: false,
      },
    };
    const { api, calls } = fakeDokploy(store);
    await call("env-set", api, { type: "application", id: "a1", vars: { B: "2" }, apply: true });
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({
      applicationId: "a1",
      env: "A=1\nB=2",
      buildArgs: "NODE_ENV=production",
      buildSecrets: "NPM_TOKEN=x",
      createEnvFile: false,
    });
  });

  it("uses saveEnvironment for databases", async () => {
    const { api, calls } = fakeDokploy({ p1: { postgresId: "p1", env: "" } });
    await call("env-set", api, { type: "postgres", id: "p1", vars: { TZ: "UTC" }, apply: true });
    expect(calls.find((c) => c.method === "POST")).toMatchObject({
      path: "/postgres.saveEnvironment",
      body: { postgresId: "p1", env: "TZ=UTC" },
    });
  });

  it("reports a failed verification when the read-back differs", async () => {
    const store = { c1: { composeId: "c1", env: ENV } };
    // Simulates a server that loses the last line on save.
    const { api } = fakeDokploy(store, {
      mangleOnWrite: (env) =>
        env
          .split("\n")
          .filter((l) => !l.startsWith("API_URL"))
          .join("\n"),
    });
    const { isError, json, text } = await call("env-set", api, {
      type: "compose",
      id: "c1",
      vars: { NEW_FLAG: "on" },
      apply: true,
    });
    expect(isError).toBe(true);
    expect(json.data.verified).toBe(false);
    expect(json.data.diff.removed).toEqual(["API_URL"]);
    expect(json.data.expectedDiff).toEqual({ added: ["NEW_FLAG"], changed: [], removed: [] });
    expect(text).not.toContain("s3cr3t");
  });

  it("refuses to write when the env changed since the given fingerprint", async () => {
    const store = { c1: { composeId: "c1", env: ENV } };
    const { api, calls } = fakeDokploy(store);
    const { isError } = await call("env-set", api, {
      type: "compose",
      id: "c1",
      vars: { A: "1" },
      apply: true,
      expectFingerprint: fingerprint("something else"),
    });
    expect(isError).toBe(true);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("does not write when nothing changes", async () => {
    const { api, calls } = fakeDokploy({ c1: { composeId: "c1", env: ENV } });
    const { json } = await call("env-set", api, {
      type: "compose",
      id: "c1",
      vars: { DB_HOST: "db.internal" },
      apply: true,
    });
    expect(json.data.written).toBe(false);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });
});

describe("env-unset", () => {
  it("removes only the named keys", async () => {
    const store = { c1: { composeId: "c1", env: ENV } };
    const { api } = fakeDokploy(store);
    const { json } = await call("env-unset", api, {
      type: "compose",
      id: "c1",
      keys: ["DB_PASSWORD"],
      apply: true,
    });
    expect(json.data).toMatchObject({ verified: true, diff: { removed: ["DB_PASSWORD"] } });
    expect(store.c1.env).toBe("# app\nDB_HOST=db.internal\nAPI_URL=https://api.example.com\n");
  });

  it("says which keys were not there in a dry run", async () => {
    const { api } = fakeDokploy({ c1: { composeId: "c1", env: ENV } });
    const { json } = await call("env-unset", api, { type: "compose", id: "c1", keys: ["NOPE"] });
    expect(json.data.unsetKeysNotPresent).toEqual(["NOPE"]);
  });
});

describe("service-deploy and service-deployments", () => {
  it("requires confirm: true", () => {
    expect(() => tool("service-deploy").schema.parse({ type: "compose", id: "c1" })).toThrow();
    expect(() =>
      tool("service-deploy").schema.parse({ type: "compose", id: "c1", confirm: false }),
    ).toThrow();
  });

  it("queues a redeploy and lists it newest first without log paths", async () => {
    const { api, calls } = fakeDokploy({ c1: { composeId: "c1", env: "" } });
    await call("service-deploy", api, { type: "compose", id: "c1", confirm: true, title: "one" });
    await call("service-deploy", api, {
      type: "compose",
      id: "c1",
      confirm: true,
      mode: "redeploy",
      title: "two",
    });
    expect(calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual([
      "/compose.deploy",
      "/compose.redeploy",
    ]);
    const { json, text } = await call("service-deployments", api, { type: "compose", id: "c1" });
    expect(json.data.map((d: { title: string }) => d.title)).toEqual(["two", "one"]);
    expect(text).not.toContain("logPath");
  });

  it("waits for the new deployment to finish", async () => {
    const { api } = fakeDokploy({ a1: { applicationId: "a1", env: "" } });
    const handler = createSafeHandler(tool("service-deploy"), () => api, {
      sleep: async () => {},
    });
    const result = await handler(
      tool("service-deploy").schema.parse({
        type: "application",
        id: "a1",
        confirm: true,
        wait: true,
      }),
    );
    expect(JSON.parse(result.content[0]?.text ?? "{}")).toMatchObject({
      success: true,
      data: { status: "done", deploymentId: "dep-1" },
    });
  });
});
