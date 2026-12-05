export interface ConversationNote {
  id: string;
  scope: string;
  visitor: string;
  room: string;
  text: string;
  at: number;
}
export interface ConversationNotesScope {
  ownerOnly?: boolean;
  observe?(observation: import('./contracts.mjs').AgentObservation): void;
  select?(visitor: string | undefined): void;
  refresh?(options?: {
    signal?: AbortSignal;
    requestContext?: import('./runtime.mjs').AgentRequestContext;
  }): Promise<unknown>;
  authority?(): import('./runtime.mjs').AgentRequestContext | undefined;
  /** Live removal generation, including pending deletion, expiry and eviction. */
  watch(visitor: string): {
    readonly signal: AbortSignal;
    readonly pending: boolean;
    close(): void;
  };
  list(visitor: string): string[];
  remember(
    visitor: string,
    text: string,
    options?: {
      signal?: AbortSignal;
      requestContext?: import('./runtime.mjs').AgentRequestContext;
    },
  ): Promise<void>;
  forget(
    visitor: string,
    options?: {
      signal?: AbortSignal;
      requestContext?: import('./runtime.mjs').AgentRequestContext;
    },
  ): Promise<void>;
}
export function openConversationNotes(options: {
  directory: string;
  readOnly?: boolean;
  now?: () => number;
}): Promise<{
  list(): ConversationNote[];
  forget(id: string): Promise<void>;
  scope(identity: { origin: string; room: string; agent: string }): ConversationNotesScope;
  close(): Promise<void>;
}>;
