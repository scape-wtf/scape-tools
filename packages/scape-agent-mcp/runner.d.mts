import type { DecisionConfig } from './decision.mjs';
export interface AgentBehaviorSettings {
  enabled: boolean;
  explore: boolean;
  expressions: boolean;
  checkReplies: boolean;
  spaceDistance: number;
  idleMs: number;
  quietMs: number;
  greetingCooldownMs: number;
  sleepAfterMs: number;
  wakeIntervalMs: number;
}
export interface AgentConfig {
  name: string;
  instructions: string;
  avatar: {
    kind: 'emoji' | 'image' | 'glb' | 'catalog';
    emoji: string;
    asset?: string;
    preset?: string;
  };
  provider?: { type: string; model: string; baseUrl: string; apiKeyEnv: string | null };
  /** Optional model IDs on the existing provider; omitted roles inherit provider.model. */
  models?: { planning?: string; review?: string };
  policy?: string;
  decision?: DecisionConfig;
  /** Debug adds content-free runtime diagnostics to the existing log callback. */
  logging: { level: 'standard' | 'debug'; traceReplies: boolean };
  memory: { enabled: boolean; conversationNotes: boolean };
  behavior: AgentBehaviorSettings;
  limits: {
    turnTimeoutMs: number;
    maxToolRounds: number;
    maxOutputTokens: number;
    /** Explicit review-role output cap; omitted inherits maxOutputTokens. */
    maxReviewOutputTokens?: number;
    historyTurns: number;
    /** Optional per-process request ceiling. Defaults to 0 (unlimited). */
    maxModelCalls: number;
    minTurnIntervalMs: number;
  };
}
export function parseAgentConfig(value: unknown): AgentConfig;
export function validateEndpoint(value: string, originOnly?: boolean): string;
export const providerPresets: Record<
  string,
  { baseUrl: string; apiKeyEnv: string | null; local?: boolean }
>;
export const decisionPresets: Record<
  string,
  { baseUrl?: string; model?: string; apiKeyEnv: string | null }
>;
export function runAgent(options: {
  directory?: string;
  origin: string;
  signal?: AbortSignal;
  log?: (message: string) => void;
  embeddedMcp?: boolean;
  config?: unknown;
  apiKey?: string;
  decisionApiKey?: string;
  token?: string;
  useVerifiedSkills?: boolean;
  assetDirectory?: string;
  memoryDirectory?: string;
  /** Require negotiated backend owner notes; never fall back to local file notes. */
  requireRemoteNotes?: boolean;
  /** Ephemeral last published exchange for the current speaker in this granted world. */
  conversationHandoff?: {
    read(
      speaker: string,
      signal: AbortSignal,
    ): Promise<{ question: string; answer: string } | null>;
    write(
      speaker: string,
      exchange: { question: string; answer: string },
      signal: AbortSignal,
    ): Promise<void>;
  };
  onState?: (state: string) => void;
  /** Local dashboard events; never includes credentials or private model drafts. */
  onEvent?: (event: { type: string; [key: string]: unknown }) => void;
  onControls?: (
    controls:
      | {
          cancelTask(): void | Promise<void>;
          refreshMemory(): void | Promise<void>;
          forgetMemory(id: string): Promise<void>;
        }
      | undefined,
  ) => void;
}): Promise<void>;
export function checkAgentAccess(options: { origin: string; token: string }): Promise<{
  approved: boolean;
  expired?: boolean;
  room?: string;
  availability?: { phase: string; lastSeen: number | null };
}>;
export function pairAgent(options: {
  origin: string;
  name: string;
  signal?: AbortSignal;
  onCode?: (pair: { code: string; expiresAt: number }) => void;
}): Promise<{ token: string; approved: boolean; room?: string }>;
