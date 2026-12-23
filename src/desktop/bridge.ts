import type { AgentMode, SkyfallConfig } from "../config/schema.ts";
import type { SessionEvent, SessionStatus } from "../core/session.ts";
import type { Action } from "../protocol/actions.ts";
import type { ProviderCapabilityResult } from "../providers/capabilities.ts";

export interface ProviderSummary {
  id: string;
  preset: string;
  model: string;
  baseUrl: string;
  local: boolean;
  vision: boolean;
  apiKeyConfigured: boolean;
  consentRequired: boolean;
  consentGiven: boolean;
  framesAllowed: boolean;
  blockers: { code: string; message: string }[];
  active: boolean;
  capability?: ProviderCapabilityResult;
}

export interface HelperSummary {
  running: boolean;
  dryRun?: boolean;
  hookActive?: boolean;
  armed?: boolean;
  pid?: number;
  version?: string;
  lastError?: string;
}

export interface PerceptionSummary {
  active: boolean;
  frames: number;
  targetFps: number;
  achievedFps: number;
  avgFrameMs: number;
  p95FrameMs: number;
  overBudgetFrames: number;
  ringSize: number;
  ringCapacity: number;
  targets: number;
  scans: number;
  lastScanMs?: number;
  scanError?: string;
  ocrActive: boolean;
  ocrRuns: number;
  ocrLines: number;
  ocrMs?: number;
  ocrBackend?: string;
  ocrError?: string;
  captureError?: string;
}

export interface IntegrationsSummary {
  enabled: boolean;
  running: boolean;
  host: "127.0.0.1";
  port: number;
  configuredPort: number;
  mcpEnabled: boolean;
  cliEnabled: boolean;
  mcpUrl: string;
  cliBaseUrl: string;
  tokenAvailable: boolean;
  tokenStored: "vault" | "session" | "none";
  error?: string;
}

export interface HostState {
  appVersion: string;
  configPath: string;
  config: SkyfallConfig;
  providers: ProviderSummary[];
  helper: HelperSummary;
  modes: readonly AgentMode[];
  agent: { running: boolean; currentTask?: string };
  killSwitch: { lastTriggeredAt?: number; armed: boolean };
  vault: { persistent: boolean; error?: string };
  perception: PerceptionSummary;
  integrations: IntegrationsSummary;
  configLoadError?: string;
}

export type HostChannel = "skyfall:state" | "skyfall:agent-event" | "skyfall:kill-switch";

export type ConfigUpdateResult =
  | { ok: true; state: HostState }
  | { ok: false; errors: string[] };

export type RunAccepted =
  | { accepted: true }
  | { accepted: false; code: string; message: string };

export type TestProviderResult =
  | { ok: true; capability: ProviderCapabilityResult; state: HostState }
  | { ok: false; errors: string[]; capability?: ProviderCapabilityResult; state?: HostState };

// The bearer token is returned only by explicit IPC calls and is never part of
// HostState, events, config, logs or error messages.
export type IntegrationTokenResult =
  | { ok: true; token: string; state: HostState }
  | { ok: false; errors: string[] };

export type AgentEventView =
  | { type: "run_started"; task: string; mode: AgentMode; providerId: string; model: string; at: number }
  | {
      type: "provider_fallback";
      from: string;
      to: string;
      model: string;
      reason: string;
      at: number;
    }
  | { type: "session"; event: SessionEvent; at: number }
  | { type: "approval_request"; requestId: string; action: Action; expiresAt: number; at: number }
  | {
      type: "approval_resolved";
      requestId: string;
      approved: boolean;
      reason: "user" | "timeout" | "cancelled";
      at: number;
    }
  | {
      type: "finished";
      status: SessionStatus | "failed";
      message?: string;
      error?: string;
      executed: number;
      turns: number;
      at: number;
    };

export interface SkyfallBridge {
  getState(): Promise<HostState>;
  updateConfig(patch: unknown): Promise<ConfigUpdateResult>;
  setApiKey(providerId: string, key: string): Promise<ConfigUpdateResult>;
  clearApiKey(providerId: string): Promise<ConfigUpdateResult>;
  testProvider(providerId: string): Promise<TestProviderResult>;
  getIntegrationToken(): Promise<IntegrationTokenResult>;
  rotateIntegrationToken(): Promise<IntegrationTokenResult>;
  copyText(text: string): Promise<boolean>;
  run(task: string): Promise<RunAccepted>;
  cancel(): Promise<void>;
  approve(requestId: string, approved: boolean): Promise<void>;
  armHelper(): Promise<ConfigUpdateResult>;
  minimize(): Promise<void>;
  close(): Promise<void>;
  setAlwaysOnTop(on: boolean): Promise<void>;
  onState(cb: (state: HostState) => void): void;
  onAgentEvent(cb: (event: AgentEventView) => void): void;
  onKillSwitch(cb: (event: { ts: number }) => void): void;
  uiReady(): Promise<void>;
}
