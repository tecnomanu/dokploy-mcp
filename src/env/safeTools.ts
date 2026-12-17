import { z } from "zod";
import {
  diffEnv,
  type EnvDiff,
  envToMap,
  fingerprint,
  isEmptyDiff,
  maskEnv,
  mergeEnv,
  parseEnv,
  sameDiff,
} from "./envFile.js";
import {
  DEPLOYABLE_TYPES,
  type DeployableType,
  type DokployApi,
  envOf,
  readService,
  SERVICE_TYPES,
  type ServiceType,
  writeEnv,
} from "./services.js";

export interface SafeToolDefinition {
  name: string;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
  annotations: {
    title: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  run(api: DokployApi, input: Record<string, unknown>, deps: SafeToolDeps): Promise<SafeResult>;
}

export interface SafeToolDeps {
  sleep(ms: number): Promise<void>;
  /** Names of the configured instances and the default one. */
  instances(): { name: string; url: string; isDefault: boolean }[];
}

export interface SafeResult {
  ok: boolean;
  message: string;
  data?: unknown;
}

const instanceField = z
  .string()
  .optional()
  .describe(
    "Configured Dokploy instance to use. Omit for the default one (see dokploy-instances).",
  );

const serviceFields = {
  instance: instanceField,
  type: z.enum(SERVICE_TYPES).describe("Kind of service that owns the env."),
  id: z.string().min(1).describe("The service id (applicationId, composeId, postgresId, ...)."),
};

const varsField = z
  .record(z.string())
  .describe("Variables to set, as { NAME: value }. Values are never echoed back.");

function summary(diff: EnvDiff): string {
  const parts = [
    diff.added.length ? `added ${diff.added.join(", ")}` : "",
    diff.changed.length ? `changed ${diff.changed.join(", ")}` : "",
    diff.removed.length ? `removed ${diff.removed.join(", ")}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join("; ") : "no changes";
}

interface ChangeInput {
  type: ServiceType;
  id: string;
  set: Record<string, string>;
  unset: string[];
  apply: boolean;
  expectFingerprint?: string | undefined;
}

async function changeEnv(api: DokployApi, input: ChangeInput): Promise<SafeResult> {
  const record = await readService(api, input.type, input.id);
  const before = envOf(record);
  const beforePrint = fingerprint(before);

  if (input.expectFingerprint && input.expectFingerprint !== beforePrint) {
    return {
      ok: false,
      message:
        "The env changed since it was read (fingerprint mismatch). Read it again with env-read and retry.",
      data: { expectedFingerprint: input.expectFingerprint, currentFingerprint: beforePrint },
    };
  }

  const { text, diff } = mergeEnv(before, input.set, input.unset);
  const notPresent = input.unset.filter((key) => !envToMap(parseEnv(before)).has(key));

  if (!input.apply) {
    return {
      ok: true,
      message: `Dry run, nothing written: ${summary(diff)}. Call again with apply: true to write.`,
      data: {
        dryRun: true,
        diff,
        ...(notPresent.length ? { unsetKeysNotPresent: notPresent } : {}),
        fingerprint: beforePrint,
      },
    };
  }

  if (isEmptyDiff(diff)) {
    return {
      ok: true,
      message: "Nothing to write: the env already has these values.",
      data: { written: false, diff, fingerprint: beforePrint },
    };
  }

  await writeEnv(api, input.type, input.id, record, text);

  const after = envOf(await readService(api, input.type, input.id));
  const actual = diffEnv(before, after);
  const afterMap = envToMap(parseEnv(after));
  const wrongValues = Object.entries(input.set)
    .filter(([key, value]) => afterMap.get(key) !== value)
    .map(([key]) => key);
  const stillPresent = input.unset.filter((key) => afterMap.has(key));
  const verified = sameDiff(actual, diff) && wrongValues.length === 0 && stillPresent.length === 0;

  const data = {
    written: true,
    verified,
    diff: actual,
    ...(verified
      ? {}
      : { expectedDiff: diff, keysWithUnexpectedValue: wrongValues, keysNotRemoved: stillPresent }),
    previousFingerprint: beforePrint,
    fingerprint: fingerprint(after),
    redeployNeeded: true,
  };

  if (!verified) {
    return {
      ok: false,
      message:
        "Written, but the env read back does not match the intended change. Nothing was rolled back: inspect it with env-read before doing anything else.",
      data,
    };
  }
  return {
    ok: true,
    message: `Env saved and verified: ${summary(actual)}. Saving does not redeploy: run service-deploy for the change to take effect.`,
    data,
  };
}

interface DeploymentRow {
  deploymentId?: string | undefined;
  title?: string | null;
  description?: string | null;
  status?: string | null;
  createdAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  errorMessage?: string | null;
}

async function listDeployments(
  api: DokployApi,
  type: DeployableType,
  id: string,
): Promise<DeploymentRow[]> {
  const rows =
    type === "application"
      ? await api.get<DeploymentRow[]>("/deployment.all", { applicationId: id })
      : await api.get<DeploymentRow[]>("/deployment.allByCompose", { composeId: id });
  return (Array.isArray(rows) ? rows : [])
    .map((row) => ({
      deploymentId: row.deploymentId,
      title: row.title ?? null,
      description: row.description ?? null,
      status: row.status ?? null,
      createdAt: row.createdAt ?? null,
      startedAt: row.startedAt ?? null,
      finishedAt: row.finishedAt ?? null,
      errorMessage: row.errorMessage ?? null,
    }))
    .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
}

const FINISHED = new Set(["done", "error", "cancelled"]);

export const safeTools: SafeToolDefinition[] = [
  {
    name: "dokploy-instances",
    description:
      "List the Dokploy instances this server is configured for (name, URL, which one is the default). Pass `instance` to any other tool to target one.",
    schema: z.object({}),
    annotations: { title: "List Dokploy instances", readOnlyHint: true, idempotentHint: true },
    async run(_api, _input, deps) {
      return { ok: true, message: "Configured instances", data: deps.instances() };
    },
  },
  {
    name: "env-read",
    description:
      "Read the env of an application, compose stack or database with every value masked (KEY=***). Returns the keys, whether each is empty, and a fingerprint of the whole env. To see one value, pass its name in `reveal` (only when you really need it; never repeat it in chat).",
    schema: z.object({
      ...serviceFields,
      reveal: z
        .string()
        .optional()
        .describe(
          "Name of ONE variable whose real value should be returned. Omit to keep all masked.",
        ),
    }),
    annotations: {
      title: "Read env (masked)",
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    async run(api, input) {
      const type = input.type as ServiceType;
      const record = await readService(api, type, input.id as string);
      const env = envOf(record);
      const reveal = input.reveal as string | undefined;
      const entries = maskEnv(env, reveal);
      if (reveal && !entries.some((entry) => entry.key === reveal)) {
        return {
          ok: false,
          message: `"${reveal}" is not set in this env`,
          data: { keys: entries.map((e) => e.key) },
        };
      }
      return {
        ok: true,
        message: `${entries.length} variables${reveal ? `, "${reveal}" revealed` : ", all values masked"}`,
        data: {
          type,
          id: input.id,
          name: record.name ?? record.appName ?? null,
          variables: entries,
          fingerprint: fingerprint(env),
        },
      };
    },
  },
  {
    name: "env-set",
    description:
      "Set one or more env variables of an application, compose stack or database, keeping every other line untouched. Dokploy replaces the whole env on save, so this tool reads the current env, merges, writes the full result and reads it back to verify that only the intended keys changed. Dry run by default: it returns the key-level diff (added/changed, no values) and writes only with apply: true. Saving does NOT redeploy.",
    schema: z.object({
      ...serviceFields,
      vars: varsField,
      apply: z
        .boolean()
        .default(false)
        .describe("false (default) = dry run. true = write and verify."),
      expectFingerprint: z
        .string()
        .optional()
        .describe(
          "Fingerprint from env-read or the dry run; the write is refused if the env changed since.",
        ),
    }),
    annotations: {
      title: "Set env variables",
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async run(api, input) {
      const vars = input.vars as Record<string, string>;
      if (Object.keys(vars).length === 0) return { ok: false, message: "vars is empty" };
      return changeEnv(api, {
        type: input.type as ServiceType,
        id: input.id as string,
        set: vars,
        unset: [],
        apply: input.apply === true,
        expectFingerprint: input.expectFingerprint as string | undefined,
      });
    },
  },
  {
    name: "env-unset",
    description:
      "Remove one or more env variables of an application, compose stack or database, keeping every other line untouched. Same read-merge-write-verify cycle as env-set; dry run by default, writes only with apply: true. Saving does NOT redeploy.",
    schema: z.object({
      ...serviceFields,
      keys: z.array(z.string().min(1)).min(1).describe("Variable names to remove."),
      apply: z
        .boolean()
        .default(false)
        .describe("false (default) = dry run. true = write and verify."),
      expectFingerprint: z.string().optional(),
    }),
    annotations: {
      title: "Unset env variables",
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    async run(api, input) {
      return changeEnv(api, {
        type: input.type as ServiceType,
        id: input.id as string,
        set: {},
        unset: input.keys as string[],
        apply: input.apply === true,
        expectFingerprint: input.expectFingerprint as string | undefined,
      });
    },
  },
  {
    name: "service-deploy",
    description:
      "Deploy (build and start) or redeploy an application or compose stack so a saved env or config takes effect. This restarts a running service: on production, ask the owner first. Requires confirm: true. With wait: true it polls the latest deployment until it finishes.",
    schema: z.object({
      instance: instanceField,
      type: z.enum(DEPLOYABLE_TYPES),
      id: z.string().min(1),
      mode: z
        .enum(["deploy", "redeploy"])
        .default("deploy")
        .describe("deploy = pull/build and start; redeploy = rebuild with the current source."),
      title: z.string().optional().describe("Shown in Dokploy's deployment list."),
      confirm: z
        .literal(true)
        .describe("Must be true: you checked this is the service you mean to restart."),
      wait: z.boolean().default(false),
      timeoutSeconds: z.number().int().min(10).max(1800).default(600),
    }),
    annotations: { title: "Deploy a service", destructiveHint: true, openWorldHint: true },
    async run(api, input, deps) {
      const type = input.type as DeployableType;
      const id = input.id as string;
      const previous = (await listDeployments(api, type, id))[0]?.deploymentId;
      const body: Record<string, unknown> = { [`${type}Id`]: id };
      if (input.title) body.title = input.title;
      await api.post(`/${type}.${input.mode ?? "deploy"}`, body);

      if (input.wait !== true) {
        return {
          ok: true,
          message: `${input.mode ?? "deploy"} queued. Check it with service-deployments.`,
          data: { queued: true },
        };
      }

      const deadline = Date.now() + Number(input.timeoutSeconds ?? 600) * 1000;
      let latest: DeploymentRow | undefined;
      while (Date.now() < deadline) {
        await deps.sleep(5000);
        const rows = await listDeployments(api, type, id);
        latest = rows[0];
        if (latest && latest.deploymentId !== previous && FINISHED.has(String(latest.status))) {
          return {
            ok: latest.status === "done",
            message: `Deployment finished with status "${latest.status}"`,
            data: latest,
          };
        }
      }
      return {
        ok: false,
        message: "Timed out waiting for the deployment; it may still be running.",
        data: latest ?? null,
      };
    },
  },
  {
    name: "service-deployments",
    description:
      "List the latest deployments of an application or compose stack, newest first: id, title, status (running/done/error), times and error message. Use deployment-readLogs with a deploymentId for its build log.",
    schema: z.object({
      instance: instanceField,
      type: z.enum(DEPLOYABLE_TYPES),
      id: z.string().min(1),
      limit: z.number().int().min(1).max(50).default(10),
    }),
    annotations: {
      title: "List deployments",
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    async run(api, input) {
      const rows = await listDeployments(api, input.type as DeployableType, input.id as string);
      const limit = Number(input.limit ?? 10);
      return {
        ok: true,
        message: `${Math.min(rows.length, limit)} of ${rows.length} deployments`,
        data: rows.slice(0, limit),
      };
    },
  },
];
