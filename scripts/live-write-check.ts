/**
 * Write check against a real Dokploy server, through the built MCP server over stdio.
 * It creates its own throwaway project with a compose and an application, exercises
 * env-set / env-unset on both, and removes the project at the end. It never deploys
 * and never touches anything it did not create.
 *
 *   pnpm build && DOKPLOY_URL=... DOKPLOY_API_KEY=... pnpm live:write-check
 *
 * Run it only on a server where a throwaway project is acceptable.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const secrets = Object.entries(process.env)
  .filter(([key, value]) => /^DOKPLOY_.*API_KEY$/.test(key) && value)
  .map(([, value]) => value as string);

type Payload = { success: boolean; data?: any; error?: string };

let client: Client;
const instance = process.env.DOKPLOY_DEFAULT_INSTANCE;

async function call(name: string, args: Record<string, unknown>): Promise<Payload> {
  const result = await client.callTool({
    name,
    arguments: instance ? { ...args, instance } : args,
  });
  const text = (result as { content: { text: string }[] }).content[0]?.text ?? "{}";
  for (const secret of secrets) {
    if (text.includes(secret)) throw new Error("An API key appeared in a tool result");
  }
  try {
    return JSON.parse(text);
  } catch {
    return { success: !(result as { isError?: boolean }).isError, data: text };
  }
}

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (!ok) failures++;
  console.log(
    `${ok ? "PASS" : "FAIL"} ${label}${ok || detail === undefined ? "" : ` -> ${JSON.stringify(detail)}`}`,
  );
}

const keysOf = (read: Payload) =>
  ((read.data?.variables ?? []) as { key: string }[]).map((v) => v.key).sort();

async function exercise(serviceType: "compose" | "application", serviceId: string) {
  const tag = `[${serviceType}]`;
  const target = { type: serviceType, id: serviceId };

  const empty = await call("env-read", target);
  check(`${tag} env-read on a new service`, empty.success, empty);

  const dry = await call("env-set", {
    ...target,
    vars: { MCP_TEST_A: "alpha", MCP_TEST_B: "bravo" },
  });
  check(
    `${tag} dry run lists the two new keys`,
    dry.success &&
      dry.data?.dryRun === true &&
      JSON.stringify(dry.data?.diff?.added) === JSON.stringify(["MCP_TEST_A", "MCP_TEST_B"]),
    dry.data,
  );
  check(`${tag} dry run carries no values`, !JSON.stringify(dry).includes("alpha"));
  const afterDry = await call("env-read", target);
  check(`${tag} dry run wrote nothing`, keysOf(afterDry).length === 0, keysOf(afterDry));

  const set = await call("env-set", {
    ...target,
    vars: { MCP_TEST_A: "alpha", MCP_TEST_B: "bravo" },
    apply: true,
    expectFingerprint: afterDry.data?.fingerprint,
  });
  check(`${tag} apply is verified`, set.success && set.data?.verified === true, set.data);
  check(`${tag} apply says a redeploy is needed`, set.data?.redeployNeeded === true, set.data);

  const stale = await call("env-set", {
    ...target,
    vars: { MCP_TEST_A: "other" },
    apply: true,
    expectFingerprint: afterDry.data?.fingerprint,
  });
  check(`${tag} stale fingerprint is refused`, !stale.success, stale);

  const change = await call("env-set", {
    ...target,
    vars: { MCP_TEST_A: "alpha-2", MCP_TEST_C: "charlie" },
    apply: true,
  });
  check(
    `${tag} change + add is verified`,
    change.success &&
      change.data?.verified === true &&
      JSON.stringify(change.data?.diff?.changed) === JSON.stringify(["MCP_TEST_A"]) &&
      JSON.stringify(change.data?.diff?.added) === JSON.stringify(["MCP_TEST_C"]),
    change.data,
  );

  const unset = await call("env-unset", { ...target, keys: ["MCP_TEST_B"], apply: true });
  check(
    `${tag} unset is verified`,
    unset.success &&
      unset.data?.verified === true &&
      JSON.stringify(unset.data?.diff?.removed) === JSON.stringify(["MCP_TEST_B"]),
    unset.data,
  );

  const final = await call("env-read", target);
  check(
    `${tag} final keys are A and C`,
    JSON.stringify(keysOf(final)) === JSON.stringify(["MCP_TEST_A", "MCP_TEST_C"]),
    keysOf(final),
  );
  check(`${tag} final read is masked`, !JSON.stringify(final).includes("alpha-2"));

  const reveal = await call("env-read", { ...target, reveal: "MCP_TEST_A" });
  const revealed = (reveal.data?.variables ?? []).find(
    (v: { key: string }) => v.key === "MCP_TEST_A",
  );
  check(
    `${tag} reveal returns one value`,
    revealed?.value === "alpha-2" && !JSON.stringify(reveal).includes("charlie"),
    reveal.data,
  );

  const noop = await call("env-set", { ...target, vars: { MCP_TEST_A: "alpha-2" }, apply: true });
  check(`${tag} same value is a no-op`, noop.success && noop.data?.written === false, noop.data);
}

async function main() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [new URL("../build/index.js", import.meta.url).pathname],
    env: { ...(process.env as Record<string, string>), DOKPLOY_TOOL_PRESET: "standard" },
    stderr: "ignore",
  });
  client = new Client({ name: "live-write-check", version: "1.0.0" });
  await client.connect(transport);

  // Leftovers of an earlier run that stopped before its cleanup: only projects this script names.
  const all = await call("project-all", {});
  for (const project of (all.data ?? []) as { projectId: string; name: string }[]) {
    if (project.name.startsWith("mcp-env-check-")) {
      const removed = await call("project-remove", { projectId: project.projectId });
      check("remove leftover project of an earlier run", removed.success, removed);
    }
  }

  const name = `mcp-env-check-${Date.now()}`;
  const created = await call("project-create", {
    name,
    description: "Throwaway project of the dokploy-mcp write check",
  });
  check("project-create", created.success, created);
  const projectId: string | undefined = created.data?.project?.projectId ?? created.data?.projectId;
  const environmentId: string | undefined =
    created.data?.environment?.environmentId ?? created.data?.environments?.[0]?.environmentId;
  if (!projectId || !environmentId) {
    console.log(
      "No project or environment id in the create result; stopping.",
      JSON.stringify(created.data, (k, v) => (typeof v === "string" && !/Id$/.test(k) ? "-" : v)),
    );
    process.exit(1);
  }

  try {
    const compose = await call("compose-create", {
      name: "env-check-compose",
      environmentId,
      composeType: "docker-compose",
    });
    check("compose-create", compose.success && !!compose.data?.composeId, compose);
    if (compose.data?.composeId) await exercise("compose", compose.data.composeId);

    const app = await call("application-create", { name: "env-check-app", environmentId });
    check("application-create", app.success && !!app.data?.applicationId, app);
    if (app.data?.applicationId) await exercise("application", app.data.applicationId);
  } finally {
    const removed = await call("project-remove", { projectId });
    check("project-remove (cleanup)", removed.success, removed);
    await client.close();
  }

  console.log(failures === 0 ? "ALL PASSED" : `${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
