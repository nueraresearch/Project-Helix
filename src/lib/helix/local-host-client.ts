import type { Operation, SessionState } from "./types";
import {
  HELIX_HOST_SERVICE,
  HELIX_HOST_TOKEN_HEADER,
  hostApiUrl,
  type HelixHostBankResponse,
  type HelixHostExecuteResponse,
  type HelixHostStatus,
  type HelixHostVerifyResponse,
} from "@/lib/udawca/local-host-protocol";
import type { HelixHostInjectedConfig } from "@/lib/udawca/local-host-protocol";

export interface LocalHostConfig {
  baseUrl: string;
  token: string;
  injected: boolean;
}

declare global {
  interface Window {
    __HELIX_HOST__?: HelixHostInjectedConfig | string;
  }
}

const TOKEN_STORAGE_KEY = "helix.localHostToken";
const URL_STORAGE_KEY = "helix.localHostUrl";

/**
 * The host serves the Agent app and injects a per-process token into the page
 * as `window.__HELIX_HOST__`. For development against `npm run dev`, a token
 * saved in localStorage under `helix.localHostToken` is also accepted.
 */
export function readLocalHostConfig(): LocalHostConfig | null {
  if (typeof window === "undefined") return null;
  const injected = window.__HELIX_HOST__;
  if (injected) {
    if (typeof injected === "string" && injected.length > 0) {
      return { baseUrl: "", token: injected, injected: true };
    }
    if (typeof injected === "object" && injected.token) {
      return {
        baseUrl: typeof injected.baseUrl === "string" ? injected.baseUrl : "",
        token: injected.token,
        injected: true,
      };
    }
  }
  try {
    const token = window.localStorage.getItem(TOKEN_STORAGE_KEY);
    if (!token) return null;
    const baseUrl = window.localStorage.getItem(URL_STORAGE_KEY) ?? "http://127.0.0.1:47800";
    return { baseUrl, token, injected: false };
  } catch {
    return null;
  }
}

export function hostEventsUrl(config: LocalHostConfig): string {
  return `${hostApiUrl(config.baseUrl, "/api/host/events")}?token=${encodeURIComponent(config.token)}`;
}

export function hostServiceMatches(status: HelixHostStatus): boolean {
  return status?.service === HELIX_HOST_SERVICE;
}

async function hostFetch<T>(config: LocalHostConfig, path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    [HELIX_HOST_TOKEN_HEADER]: config.token,
  };
  if (init?.body) headers["content-type"] = "application/json";
  const response = await fetch(hostApiUrl(config.baseUrl, path), {
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
  });
  if (!response.ok) {
    let message = `Local host request failed (${response.status}).`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      /* keep default message */
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

export function getHostStatus(config: LocalHostConfig): Promise<HelixHostStatus> {
  return hostFetch<HelixHostStatus>(config, "/api/host/status", { method: "GET" });
}

export function connectHost(
  config: LocalHostConfig,
  session?: SessionState,
): Promise<HelixHostStatus> {
  return hostFetch<HelixHostStatus>(config, "/api/host/connect", {
    method: "POST",
    body: JSON.stringify(session ? { session } : {}),
  });
}

export function disconnectHost(config: LocalHostConfig): Promise<HelixHostStatus> {
  return hostFetch<HelixHostStatus>(config, "/api/host/disconnect", {
    method: "POST",
    body: "{}",
  });
}

export function executeHostOperation(
  config: LocalHostConfig,
  operation: Operation,
): Promise<HelixHostExecuteResponse> {
  return hostFetch<HelixHostExecuteResponse>(config, "/api/host/execute", {
    method: "POST",
    body: JSON.stringify({ operation }),
  });
}

export function verifyHostOperation(
  config: LocalHostConfig,
  operation: Operation,
): Promise<HelixHostVerifyResponse> {
  return hostFetch<HelixHostVerifyResponse>(config, "/api/host/verify", {
    method: "POST",
    body: JSON.stringify({ operation }),
  });
}

export function bankHost(config: LocalHostConfig, delta: -1 | 1): Promise<HelixHostBankResponse> {
  return hostFetch<HelixHostBankResponse>(config, "/api/host/bank", {
    method: "POST",
    body: JSON.stringify({ delta }),
  });
}
