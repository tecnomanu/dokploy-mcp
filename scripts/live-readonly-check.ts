/**
 * Read-only check against real Dokploy servers, through the built MCP server over stdio.
 * It lists projects on every configured instance and reads one env masked. It never writes.
 *
 *   pnpm build && DOKPLOY_URL=... DOKPLOY_API_KEY=... pnpm live:check
 *
 * Output is counts only: no project names, ids or values.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const secrets = Object.entries(process.env)
  .filter(([key, value]) => /^DOKPLOY_.*API_KEY$/.test(key) && value)
  .map(([, value]) => value as string);

function payload(result: unknown): { success: boolean; data?: unknown; error?: string } {
  const text = (result as { content: { text: string }[] }).content[0]?.text ?? "{}";
  for (const secret of secrets) {
    if (text.includes(secret)) throw new Error("An API key appeared in a tool result");
  }
  return JSON.parse(text);
}

function findIds(value: unknown, field: string, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) findIds(item, field, out);
  else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (key === field && typeof child === "string") out.push(child);
      else findIds(child, field, out);
    }
  }
  return out;
}

async function main() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [new URL("../build/index.js", import.meta.url).pathname],
    env: { ...(process.env as Record<string, string>), DOKPLOY_TOOL_PRESET: "standard" },
    stderr: "ignore",
  });
  const client = new Client({ name: "live-readonly-check", version: "1.0.0" });
  await client.connect(transport);

  const { tools } = await client.listTools();
  console.log(`tools listed: ${tools.length}`);

  const instances = payload(await client.callTool({ name: "dokploy-instances", arguments: {} }))
    .data as { name: string }[];
  console.log(`instances: ${instances.length}`);

  let failures = 0;
  for (const { name } of instances) {
    const projects = payload(
      await client.callTool({ name: "project-all", arguments: { instance: name } }),
    );
    if (!projects.success) {
      failures++;
      console.log(`[${name}] project-all FAILED: ${projects.error}`);
      continue;
    }
    const composeIds = findIds(projects.data, "composeId");
    const applicationIds = findIds(projects.data, "applicationId");
    console.log(
      `[${name}] projects: ${(projects.data as unknown[]).length}, compose: ${composeIds.length}, applications: ${applicationIds.length}`,
    );

    const target = composeIds[0]
      ? { type: "compose", id: composeIds[0] }
      : applicationIds[0]
        ? { type: "application", id: applicationIds[0] }
        : undefined;
    if (!target) continue;

    const env = payload(
      await client.callTool({ name: "env-read", arguments: { instance: name, ...target } }),
    );
    if (!env.success) {
      failures++;
      console.log(`[${name}] env-read FAILED: ${env.error}`);
      continue;
    }
    const variables = (env.data as { variables: { value: string }[] }).variables;
    const allMasked = variables.every((variable) => variable.value === "***");
    if (!allMasked) failures++;
    console.log(
      `[${name}] env-read ${target.type}: ${variables.length} keys, all masked: ${allMasked}`,
    );

    const deployments = payload(
      await client.callTool({
        name: "service-deployments",
        arguments: { instance: name, ...target, limit: 3 },
      }),
    );
    console.log(
      `[${name}] service-deployments: ${deployments.success ? (deployments.data as unknown[]).length : `FAILED ${deployments.error}`}`,
    );
  }

  await client.close();
  if (failures > 0) {
    console.log(`${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("live read-only check passed");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
