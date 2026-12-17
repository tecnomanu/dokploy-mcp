/** Minimal API surface the safe tools need, so tests can pass a fake. */
export interface DokployApi {
  get<T = unknown>(path: string, params: Record<string, unknown>): Promise<T>;
  post<T = unknown>(path: string, body: Record<string, unknown>): Promise<T>;
}

export const SERVICE_TYPES = [
  "application",
  "compose",
  "postgres",
  "mysql",
  "mariadb",
  "mongo",
  "redis",
  "libsql",
] as const;

export type ServiceType = (typeof SERVICE_TYPES)[number];

export const DEPLOYABLE_TYPES = ["application", "compose"] as const;
export type DeployableType = (typeof DEPLOYABLE_TYPES)[number];

export function idField(type: ServiceType): string {
  return `${type}Id`;
}

export type ServiceRecord = Record<string, unknown> & { env?: string | null };

export async function readService(
  api: DokployApi,
  type: ServiceType,
  id: string,
): Promise<ServiceRecord> {
  const record = await api.get<ServiceRecord>(`/${type}.one`, { [idField(type)]: id });
  if (!record || typeof record !== "object") {
    throw new Error(`Dokploy returned no ${type} for that id`);
  }
  return record;
}

export function envOf(record: ServiceRecord): string {
  return typeof record.env === "string" ? record.env : "";
}

/**
 * Writes the whole env string back. Each router stores more than `env` in the
 * same call, so the other fields are sent back exactly as they were read.
 */
export async function writeEnv(
  api: DokployApi,
  type: ServiceType,
  id: string,
  current: ServiceRecord,
  env: string,
): Promise<void> {
  if (type === "compose") {
    await api.post("/compose.update", { composeId: id, env });
    return;
  }
  if (type === "application") {
    const body: Record<string, unknown> = { applicationId: id, env };
    for (const field of ["buildArgs", "buildSecrets", "createEnvFile"]) {
      if (Object.hasOwn(current, field)) body[field] = current[field];
    }
    await api.post("/application.saveEnvironment", body);
    return;
  }
  await api.post(`/${type}.saveEnvironment`, { [idField(type)]: id, env });
}
