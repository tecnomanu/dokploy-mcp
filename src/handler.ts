import type { AxiosInstance } from "axios";
import type { SafeToolDefinition, SafeToolDeps } from "./env/safeTools.js";
import type { DokployApi } from "./env/services.js";
import type { ToolDefinition } from "./types.js";
import { getApiClient } from "./utils/apiClient.js";
import { getServerErrorMessage } from "./utils/apiError.js";
import { getClientConfig } from "./utils/clientConfig.js";
import { createLogger } from "./utils/logger.js";
import { redactSensitive } from "./utils/redactSensitive.js";
import { ResponseFormatter } from "./utils/responseFormatter.js";

const logger = createLogger("ToolHandler");

function splitInstance(input: Record<string, unknown>): {
  instance: string | undefined;
  rest: Record<string, unknown>;
} {
  const { instance, ...rest } = input;
  return { instance: typeof instance === "string" && instance ? instance : undefined, rest };
}

function errorResponse(toolName: string, error: unknown) {
  logger.error(`Tool execution failed: ${toolName}`, {
    error: error instanceof Error ? error.message : "Unknown error",
  });

  if (error instanceof Error) {
    if (error.message.includes("401") || error.message.includes("Unauthorized")) {
      return ResponseFormatter.error(
        `Authentication failed for ${toolName}`,
        "Please check the API key configured for this Dokploy instance",
      );
    }
    if (error.message.includes("404") || error.message.includes("Not Found")) {
      return ResponseFormatter.error(
        "Resource not found",
        `The requested resource for ${toolName} could not be found (or this Dokploy version lacks the endpoint)`,
      );
    }
  }

  const serverMessage = getServerErrorMessage(error);
  if (serverMessage) {
    return ResponseFormatter.error(serverMessage);
  }

  return ResponseFormatter.error(
    `Failed to execute ${toolName}`,
    `Error: ${error instanceof Error ? error.message : "Unknown error"}`,
  );
}

export function createHandler(tool: ToolDefinition) {
  return async (input: Record<string, unknown>) => {
    const { redactEnv, redactFields } = getClientConfig();
    const redact = <T>(value: T): T => (redactEnv ? redactSensitive(value, redactFields) : value);
    const { instance, rest } = splitInstance(input);

    try {
      logger.info(`Executing tool: ${tool.name}`, { instance, input: redact(rest) });
      const apiClient = getApiClient(instance);

      const response =
        tool.method === "GET"
          ? await apiClient.get(tool.path, { params: rest })
          : await apiClient.post(tool.path, rest);

      return ResponseFormatter.success(
        `${tool.name} completed successfully`,
        redact(response.data),
      );
    } catch (error) {
      return errorResponse(tool.name, error);
    }
  };
}

export function toDokployApi(client: AxiosInstance): DokployApi {
  return {
    async get(path, params) {
      return (await client.get(path, { params })).data;
    },
    async post(path, body) {
      return (await client.post(path, body)).data;
    },
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function listInstances() {
  const config = getClientConfig();
  return [...config.instances.values()].map((entry) => ({
    name: entry.name,
    url: entry.url,
    isDefault: entry.name === config.defaultInstance,
  }));
}

export function createSafeHandler(
  tool: SafeToolDefinition,
  apiFor: (instance: string | undefined) => DokployApi = (instance) =>
    toDokployApi(getApiClient(instance)),
  overrides: Partial<SafeToolDeps> = {},
) {
  return async (input: Record<string, unknown>) => {
    const { instance, rest } = splitInstance(input);
    // Values are never logged: only which keys a call touches.
    logger.info(`Executing tool: ${tool.name}`, {
      instance,
      type: rest.type,
      id: rest.id,
      keys: rest.vars ? Object.keys(rest.vars as object) : rest.keys,
      apply: rest.apply,
    });
    try {
      const result = await tool.run(apiFor(instance), rest, {
        sleep,
        instances: listInstances,
        ...overrides,
      });
      return result.ok
        ? ResponseFormatter.success(result.message, result.data)
        : ResponseFormatter.failure(result.message, result.data);
    } catch (error) {
      return errorResponse(tool.name, error);
    }
  };
}
