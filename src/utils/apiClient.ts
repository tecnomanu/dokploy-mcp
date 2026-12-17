import axios, {
  type AxiosError,
  type AxiosInstance,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios";
import { getClientConfig, resolveInstance } from "./clientConfig.js";
import { createLogger } from "./logger.js";

// Extend the config interface to include metadata
interface ExtendedAxiosRequestConfig extends InternalAxiosRequestConfig {
  metadata?: {
    startTime: number;
  };
}

// Create logger instance for axios client
const logger = createLogger("AxiosClient");

const clients = new Map<string, AxiosInstance>();

/** Returns the axios client for a configured instance (the default one when omitted). */
export function getApiClient(instanceName?: string): AxiosInstance {
  const instance = resolveInstance(instanceName);
  const cached = clients.get(instance.name);
  if (cached) return cached;

  const { timeout } = getClientConfig();
  const client = axios.create({
    baseURL: `${instance.url}/api`,
    timeout,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...instance.customHeaders,
      "x-api-key": instance.apiKey,
    },
  });
  attachInterceptors(client);
  clients.set(instance.name, client);
  return client;
}

/** For tests: drop cached clients. */
export function resetApiClients(): void {
  clients.clear();
}

function attachInterceptors(apiClient: AxiosInstance): void {
  // Request interceptor - Add request timing and logging
  apiClient.interceptors.request.use(
    (config: InternalAxiosRequestConfig) => {
      // Add request timestamp for performance monitoring
      (config as ExtendedAxiosRequestConfig).metadata = { startTime: Date.now() };

      logger.debug("Making API request", {
        method: config.method?.toUpperCase(),
        url: config.url,
        baseURL: config.baseURL,
        hasData: !!config.data,
      });

      return config;
    },
    (error: AxiosError) => {
      logger.error("Request interceptor error", { error: error.message });
      return Promise.reject(error);
    },
  );

  // Response interceptor - Handle responses and errors with proper logging
  apiClient.interceptors.response.use(
    (response: AxiosResponse) => {
      // Log response time for performance monitoring
      const metadata = (response.config as ExtendedAxiosRequestConfig).metadata;
      const startTime = metadata?.startTime;

      if (startTime) {
        const duration = Date.now() - startTime;
        logger.info("API request completed", {
          method: response.config.method?.toUpperCase(),
          url: response.config.url,
          status: response.status,
          duration: `${duration}ms`,
        });
      }

      return response;
    },
    (error: AxiosError) => {
      const { response, request, config } = error;

      // Handle different error scenarios with proper logging
      if (response) {
        // Server responded with error status
        handleServerError(response);
      } else if (request) {
        // Request was made but no response received
        handleNetworkError(request, config);
      } else {
        // Something else happened
        handleUnknownError(error);
      }

      return Promise.reject(error);
    },
  );
}

// Helper Functions

function handleServerError(response: AxiosResponse): void {
  const { status, data, config } = response;

  const errorContext = {
    status,
    method: config?.method?.toUpperCase(),
    url: config?.url,
    message: data?.message || data?.error || "Unknown server error",
  };

  switch (status) {
    case 401:
      logger.error("Authentication failed - Invalid or expired API key", errorContext);
      break;
    case 403:
      logger.error("Access forbidden - Insufficient permissions", errorContext);
      break;
    case 404:
      logger.error("Resource not found", errorContext);
      break;
    case 422:
      logger.error("Validation error", {
        ...errorContext,
        errors: data?.errors,
      });
      break;
    case 500:
      logger.error("Internal server error", errorContext);
      break;
    default:
      logger.error(`Server error (${status})`, errorContext);
  }
}

function handleNetworkError(
  _request: XMLHttpRequest,
  config: InternalAxiosRequestConfig | undefined,
): void {
  logger.error("Network error - Request failed", {
    method: config?.method?.toUpperCase(),
    url: config?.url || "Unknown URL",
    timeout: config?.timeout || "No timeout set",
    error: "No response received from server",
  });
}

function handleUnknownError(error: AxiosError): void {
  logger.error("Unknown error occurred", {
    error: error.message,
    stack: error.stack,
  });
}
