import type {
  AdapterDescriptor,
  AdapterExecutionResult,
  AdapterHealth,
  AdapterVerificationResult,
} from "./adapter.ts";
import type { CapabilityGraph, SessionState } from "../helix/types.ts";
import type { VoiceProviderState } from "../helix/voice.ts";
import type { VoiceTakeResult, VoiceTakeState } from "../helix/voice-take-controller.ts";

export const HELIX_HOST_SERVICE = "helix-local-host";
export const HELIX_HOST_VERSION = "0.1.0";
export const HELIX_HOST_TOKEN_HEADER = "x-helix-token";

export interface HelixHostPorts {
  input: string | null;
  output: string | null;
  availableInputs: string[];
  availableOutputs: string[];
}

export interface HelixHostVoiceTranscript {
  text: string;
  at: number;
}

export interface HelixHostVoiceStatus {
  enabled: boolean;
  wakePrefix: string;
  state: VoiceProviderState | "disabled";
  listening: boolean;
  permission?: string;
  deviceId?: string;
  message?: string;
  lastTranscript?: string;
  lastError?: string;
  recentTranscripts: HelixHostVoiceTranscript[];
}

export interface HelixHostStatus {
  service: typeof HELIX_HOST_SERVICE;
  version: string;
  simulated: boolean;
  adapter: AdapterDescriptor;
  health: AdapterHealth;
  ports: HelixHostPorts;
  capabilities: CapabilityGraph;
  precision: CapabilityGraph["precision"];
  session: SessionState;
  voice: HelixHostVoiceStatus;
  take: VoiceTakeState;
}

export interface HelixHostConnectRequest {
  session?: SessionState;
  inputPort?: string;
  outputPort?: string;
}

export interface HelixHostExecuteResponse {
  result: AdapterExecutionResult;
  session: SessionState;
  health: AdapterHealth;
}

export interface HelixHostVerifyResponse {
  verification: AdapterVerificationResult;
  health: AdapterHealth;
}

export interface HelixHostBankResponse {
  status: HelixHostStatus;
}

export interface HelixHostSnapshotResponse {
  session: SessionState;
  health: AdapterHealth;
}

export type HelixHostEvent =
  | { type: "status"; status: HelixHostStatus }
  | { type: "feedback"; session: SessionState; health: AdapterHealth; at: number }
  | { type: "voice"; transcript: string; result: VoiceTakeResult; at: number };

export function normalizeHostBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

export function hostApiUrl(baseUrl: string, path: string): string {
  const base = normalizeHostBaseUrl(baseUrl);
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
}

export interface HelixHostInjectedConfig {
  service: typeof HELIX_HOST_SERVICE;
  token: string;
  baseUrl: string;
  simulated: boolean;
}
