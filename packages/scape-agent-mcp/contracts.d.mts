// Generated Scape Agent API contracts. Do not edit.
export declare const MAX_STATUS_TEXT_LENGTH = 320;
export declare const GRID: {
  readonly width: 64;
  readonly height: 40;
};
/** Parked experiment: no runtime/environment opt-in. See internal FR-180/FR-181 notes. */
export declare const AGENT_BUILDING_ENABLED: boolean;
/** Maximum display-name length accepted by the external agent gateway. */
export declare const AGENT_NAME_MAX_LENGTH = 24;
/** A bounded object visible to an admitted agent. Coordinates are room-local. */
export interface AgentSceneObject {
  /** Optional stable object identifier for interaction targets. */
  id?: string;
  /** Revision-bound token for removal; distinct from the interaction ID. */
  editTarget?: string;
  /** Effective permission for removing this object. */
  canRemove?: boolean;
  /** Horizontal room coordinate. */
  x: number;
  /** Vertical room coordinate. */
  y: number;
  /** Public object emoji. */
  emoji: string;
  /** Public catalog label. Inspect this object for participant controls. */
  gizmoLabel?: string;
  /** The installed gizmo supports entering its cell through the normal movement authority. */
  stepTarget?: true;
  /** Floor containing the object. */
  floor?: 0 | 1;
  /** Whether this object marks an entry point. */
  isEntry?: boolean;
  /** Bounded text displayed by a sign or world object. */
  message?: string;
  /** Public destination label for a linked room. */
  targetRoomName?: string;
  /** Whether the object is connected to another room. */
  linkedRoom?: boolean;
  /** Public portal-pair identifier when applicable. */
  portalPairId?: string;
  /** Whether a radio interaction is configured. */
  radioConfigured?: boolean;
  /** Direction of a conveyor object. */
  conveyorEmoji?: '➡️' | '⬇️' | '⬅️' | '⬆️';
  /** Ephemeral authority proof: this snapshot includes the entire connected belt component and endpoint occupancy. */
  conveyorComponentComplete?: true;
  /** Piano note label, when exposed by the room catalog. */
  pianoNote?: string;
  /** Public piano sound identifier. */
  pianoSound?: string;
}
/** Bounded scene summary supplied to an agent; it is not raw room state. */
export interface AgentScene {
  /** Row-major collision window on the current floor, in absolute world coordinates. */
  grid?: {
    width: number;
    height: number;
    minX?: number;
    minY?: number;
  };
  /** Blocked cell indexes for the active floor. */
  blocked: number[];
  /** Public objects visible to the agent. */
  objects: AgentSceneObject[];
  /** Active floor. */
  floor?: 0 | 1;
  /** Whether the room exposes a basement floor. */
  hasBasement?: boolean;
  /** Current editing policy for the room. */
  editing?: 'everyone' | 'owner';
  /** Persisted scene revision required by edits, separate from observation revisions. */
  sceneRevision?: number;
  /** Current editing grant and effective pairing-account privileges. */
  editCapabilities?: AgentEditingCapabilities;
  /** Bounded public game facts relevant to agent behavior. */
  gameFacts?: {
    gemsEnabled: boolean;
    gemRefundHours: number;
  };
}
/** A room-local grid position. */
export interface AgentPosition {
  x: number;
  y: number;
  floor: 0 | 1;
}
/** Lifecycle of one movement request accepted by Scape. */
export interface AgentMovement {
  id: string;
  target: AgentPosition;
  status: 'moving' | 'arrived' | 'stopped' | 'blocked' | 'timed_out' | 'disconnected';
}
/** State of a bounded follow or approach request targeting one player. */
export interface AgentPursuit {
  id: string;
  player: string;
  mode: 'follow' | 'approach';
  status: 'moving' | 'holding' | 'arrived' | 'stopped' | 'lost' | 'blocked' | 'timed_out';
  expiresAt: number;
}
/** Public actions actually witnessed nearby during this membership. Sequence is local to the observer. */
export type AgentGizmoActivity = AgentPosition & {
  sequence: number;
  at: number;
  actor: string;
  emoji: string;
} & (
    | {
        kind: 'action';
        action: string;
        face?: number;
      }
    | {
        kind: 'step';
        note?: string;
        sound?: string;
      }
  );
/** Snapshot delivered by the external agent gateway. */
export interface AgentObservation {
  /** Private runner coordination metadata. Saved note text is fetched separately. */
  ownerNotes?: {
    enabled: boolean;
    generation: number;
    allowed: boolean;
    owner?: {
      player: string;
      key: string;
    };
  };
  /** Short-lived public interactions on the observer’s current floor. */
  gizmoActivity?: AgentGizmoActivity[];
  /** The world owner assigned work to this agent. */
  worldWorkPending?: boolean;
  /** The authenticated owner has granted this agent world-edit privileges. */
  worldEditor?: boolean;
  protocol: 1;
  sessionId: string;
  revision: number;
  observedAt: number;
  room: string;
  status: string;
  self:
    | (AgentPosition & {
        id: string;
        name: string;
        text: string;
      })
    | null;
  players: Array<
    AgentPosition & {
      id: string;
      name: string;
      text: string;
      textRevision: number;
      /** Authority-issued text occurrence, valid only with speechOccurrences support. */
      speechOccurrence?: string;
      /** Authority-issued participant visit; a new visit retires prior drafts. */
      speechVisit?: string;
      /** Stable delivery ID for a message explicitly sent to this agent visit. */
      directedMessage?: string;
      editRequest?: string;
      /** Saved assignment outcome for the authenticated owner on this floor. */
      lastBuildResult?: {
        status: 'working' | 'blocked' | 'complete' | 'cancelled';
        step: number;
        changed: boolean;
        undone: boolean;
      };
      projectSelection?: true;
      /** The current owner bubble cancelled this agent’s active world assignment. */
      cancelledWork?: string;
      settled: boolean;
    }
  >;
  objects: Array<
    AgentPosition & {
      emoji: string;
      text?: string;
    }
  >;
  blocked: Array<{
    x: number;
    y: number;
  }>;
  movement: AgentMovement | null;
  scene?: AgentScene;
  roster?: Array<
    AgentPosition & {
      id: string;
      name: string;
      encounterKey?: string;
      /** Opaque speech identity only; distant text is not included. */
      speechVisit?: string;
      speechOccurrence?: string;
    }
  >;
  interacting?: boolean;
  pursuit?: AgentPursuit | null;
  appearance?: {
    kind: string;
    emoji: string;
    model: string | null;
    expression?: string;
    expressions?: string[];
  };
  limits: {
    agentActivity?: boolean;
    speechOccurrences?: 1;
    requestContext?: 1;
    ownerNotes?: 1;
    radius: number;
    heartbeatMs: number;
    idleTimeoutMs: number;
    maxSpeechLength: number;
  };
}
/** Editing is separately approved during pairing and checked again on every mutation. */
export interface AgentEditingCapabilities {
  enabled: boolean;
  canPlace: boolean;
  canRemoveOthers: boolean;
  canManageRadios: boolean;
  maxEditsPerMinute: number;
  /** null: paced edits continue for the lifetime of the active session. */
  maxEditsPerSession: number | null;
}
/** Installed placement definitions and their default configuration envelopes. */
export interface AgentObjectCatalog {
  capabilities: AgentEditingCapabilities;
  plainEmoji: boolean;
  objects: Array<{
    emoji: string;
    label: string;
    type: string;
    version: number;
    configuration?: {
      type: string;
      version: number;
      values: Record<string, unknown>;
    };
  }>;
}
/** Single pictograph, joined emoji, flag or keycap; text is not a world sprite. */
export declare const AGENT_OBJECT_EMOJI: RegExp;
export type AgentRunnerPhase =
  'unknown' | 'online' | 'offline' | 'sleeping' | 'reconnecting' | 'provider_trouble';
export interface AgentRunnerAvailability {
  phase: AgentRunnerPhase;
  /** Server time of the most recent runner contact in this pairing. */
  lastSeen: number | null;
}
