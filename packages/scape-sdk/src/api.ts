import type { GizmoMarket } from './market.js';
import type { GizmoPendingFeedback, GizmoPendingContext } from './pendingFeedback.js';
import type { ActionButton } from './actionButtons.js';
import type { GizmoWebView } from './web.js';
import type { GizmoMedia } from './media.js';
import type { GizmoConnection, GizmoInput, GizmoOutput, GizmoSignals } from './connections.js';
import type { GizmoNavigation, GizmoWorldEditor } from './navigation.js';
import type { GizmoLink, GizmoTravel, GizmoEnvironment } from './travel.js';
import type {
  GizmoInteraction,
  GizmoInteractionFeedback,
  GizmoReaction,
  GizmoReactionContext,
} from './reaction.js';
import type { GizmoSpriteRecipe } from './sprite.js';
import type { GizmoConfiguration } from './configuration.js';
import type { GizmoPreview } from './soundBank.js';
import type { GizmoPush } from './push.js';
import type { GizmoLightingState } from './lighting.js';
import type { GizmoStepEvent, GizmoStepEffects } from './step.js';
import type { GizmoLight } from './light.js';
import type { GizmoSequence } from './sequence.js';
import type { GizmoGlow } from './glow.js';
import type { GizmoAmbience, GizmoSounds, GizmoAudioTimeline } from './audio.js';
import type { GizmoTextEditor } from './text.js';
import type { GizmoPresentation, GizmoTimeline } from './presentation.js';
/** Scape object definition. Scape isolates uploaded code; local SDK tests do not. */
export interface ObjectInstance {
  /** Stable identity assigned by Scape for one placed instance. */
  id: string;
  /** Namespaced definition type that created this instance. */
  type: string;
  /** Definition version used to validate the saved state. */
  version: number;
  /** Author-owned state returned by the definition's `initial` and actions. */
  state: unknown;
  /** Optional Scape-managed link identity for grouped world behavior. */
  linkId?: string;
  /** Scape-owned outgoing wires; excluded from portable configuration. */
  connections?: GizmoConnection[];
  /** Last applied held inputs, maintained by Scape, never authored state. */
  signalInputs?: Record<string, boolean>;
}
/** Portable editor values only; identities and live state never cross placements. */
export interface ObjectConfiguration {
  /** Definition type whose configuration is being stored. */
  type: string;
  /** Definition version that established the configuration shape. */
  version: number;
  /** Declared editor values; never include identity, credentials, or live state. */
  values: Record<string, unknown>;
}
/** Identity and editing authority visible to a view callback. */
export interface ObjectViewer {
  /** Host-issued actor identifier for the viewer. */
  actorId: string;
  /** Whether the viewer may invoke editor-permission actions. */
  canEdit: boolean;
}
/** Authority, clock, and bounded randomness supplied to an authoritative action. */
export interface ObjectContext extends ObjectViewer {
  /** Whether this actor may remove the placed instance. */
  canRemove?: boolean;
  /** Host time in milliseconds; do not use a process clock for game decisions. */
  now: number;
  /** Host-provided inclusive random integer source. */
  randomInt: (min: number, max: number) => number;
}
/** Name and JSON payload submitted to a definition action. */
export interface ObjectAction {
  /** Action key declared in the definition. */
  name: string;
  /** JSON-compatible action input, validated by Scape before execution. */
  payload: Record<string, unknown>;
}
/** A participant/editor control rendered by Scape's shared configuration UI. */
export interface ObjectControl {
  /** Stable control identifier used by Scape for focus and drafts. */
  id: string;
  /** Accessible button label and tooltip. */
  label: string;
  /** Action invoked when the control is submitted. */
  action: ObjectAction;
  /** Disables submission without changing the action's permission. */
  disabled?: boolean;
  /** Current state for a toggle control. */
  pressed?: boolean;
  /** Confirmation message shown before an action. Required for an icon-first button. */
  confirm?: string;
  /** Two-step content action using a preset or approved icon ID; requires confirm. */
  button?: ActionButton;
  /** Editor field identifiers submitted with this control. */
  fields?: string[];
  /** Host action-row switch or tab-open/tab-close toggle; requires boolean pressed state and no fields. */
  icon?: 'toggle' | 'tab';
  /** Icon-only action row button; defaults to Scape’s media-play-filled icon. Permissions are unchanged. */
  placement?: 'action';
  /** Save on a committed native change, with no separate button. Text fields require explicit submission. */
  trigger?: 'change';
  /** A local preview control resolves its action through definition.previews, never the server. */
  kind?: 'preview';
  /** Audition this named local preview with the same payload before a normal action. */
  preview?: string;
}
/** A finite choice is author data; Scape never interprets its value as a game feature. */
export interface ObjectChoice {
  /** Stable submitted value. */
  value: string;
  /** Human-readable label shown in the control. */
  label: string;
}
/** A bounded native editor. Dates/times are calendar strings, never implicit timestamps. */
export type ObjectField =
  | {
      id: string;
      label: string;
      value: string;
      kind?: 'text';
      maxLength: number;
      multiline?: boolean;
    }
  | { id: string; label: string; value: string; kind: 'select'; options: ObjectChoice[] }
  | { id: string; label: string; value: string; kind: 'radio'; options: ObjectChoice[] }
  | { id: string; label: string; value: string; kind: 'date' | 'time'; min?: string; max?: string }
  | { id: string; label: string; value: string; kind: 'color'; palette?: string[] }
  /** Host-owned picker restricted to Scape's current scene emoji library. */
  | { id: string; label: string; value: string; kind: 'emoji' }
  | {
      id: string;
      label: string;
      value: number;
      kind: 'number';
      min: number;
      max: number;
      step: number;
    }
  | {
      id: string;
      label: string;
      value: number;
      kind: 'slider';
      min: number;
      max: number;
      step: number;
    }
  | { id: string; label: string; value: boolean; kind: 'boolean' }
  | { id: string; label: string; value: string[]; kind: 'checklist'; options: ObjectChoice[] };
/** One read-only native list row. All content is plain text. */
export interface ObjectListItem {
  id: string;
  title: string;
  description?: string;
}
/** Reference an existing native element; layout never grants action permission. */
export type ObjectRowElement =
  { kind: 'field' | 'control' | 'item'; id: string } | { kind: 'title' | 'description' };
/** A bounded, responsive row. The host owns spacing, wrapping and field sizes. */
export interface ObjectViewRow {
  id: string;
  /** Optional accessible group name. */
  label?: string;
  /** Equal shares by default, or natural content widths. Both wrap when needed. */
  sizing?: 'equal' | 'content';
  elements: ObjectRowElement[];
}
/** Declarative editor content rendered inside Scape's shared popover. */
export interface ObjectView {
  /** Optional rows, in display order. Unreferenced content keeps its normal layout.
   * Public and editor-only elements remain in their respective sections.
   */
  rows?: ObjectViewRow[];
  /** Explicitly public data sent to the definition's opt-in web bridge. Never include credentials. */
  webData?: Record<string, unknown>;
  /** Accessible equivalent of an embedded web form. Controls bind only to declared web actions. */
  webForm?: Pick<ObjectView, 'description' | 'fields' | 'controls'>;
  /** Visible panel title. */
  title: string;
  /** Supporting description for the current state or controls. */
  description: string;
  /** Up to 32 read-only rows, rendered with native list styling. */
  items?: ObjectListItem[];
  /** Optional editable fields. */
  fields?: ObjectField[];
  /** Actions available to the current viewer. */
  controls: ObjectControl[];
}
/** Complete author-owned contract for one versioned Scape gizmo type. */
export interface ObjectDefinition {
  /** Namespaced, stable identifier for this definition. */
  type: string;
  /** Increment when saved state or behavior becomes incompatible. */
  version: number;
  /** Unique emoji identity used by Scape catalog. */
  emoji: string;
  /** Previous catalog identities accepted for saved instances; omitted from new-placement catalogs. */
  legacyEmojis?: string[];
  /** Short human-readable name shown in the developer and world UI. */
  label: string;
  /** Concise hint shown beside the gizmo in catalogs. */
  hint: string;
  /** Creates fresh state for a placement. Must not read external state. */
  initial: () => unknown;
  /** Returns true only for valid state for this definition version. */
  valid: (state: unknown) => boolean;
  /** Authoritative actions keyed by the names used in `ObjectControl.action`. */
  actions: Record<
    string,
    {
      permission: 'participant' | 'editor' | 'remover';
      run: (state: unknown, payload: Record<string, unknown>, context: ObjectContext) => unknown;
    }
  >;
  inputs?: Record<string, GizmoInput>;
  outputs?: Record<string, GizmoOutput>;
  signals?: (state: unknown, previous: unknown, action: ObjectAction | null) => GizmoSignals;
  interaction?: GizmoInteraction;
  /** Immediate local contact audio/bursts, keyed by participant tap/bump action name. */
  interactionFeedback?: Record<string, GizmoInteractionFeedback>;
  /** Optional local waiting visuals for any action; acceptance/rejection restore confirmed presentation. */
  pendingFeedback?: (
    state: unknown,
    action: ObjectAction,
    context: GizmoPendingContext,
  ) => GizmoPendingFeedback | null;
  areaRemoval?: { radiusCells: number };
  react?: (
    state: unknown,
    previous: unknown,
    action: ObjectAction,
    context: GizmoReactionContext,
  ) => GizmoReaction | null;
  view?: (state: unknown, viewer: ObjectViewer) => ObjectView;
  /** Fixed developer-authored website or bundled HTML. Never derived from saved configuration or view state. */
  web?: Omit<GizmoWebView, 'data'>;
  /** Host-rendered live media backed by a catalogue, with editor-only shared tuning. */
  media?: GizmoMedia;
  /** Host-owned market picker and transient quotes; state holds a token or market reference. */
  market?: GizmoMarket;
  /** Participant editing requires placement and build permission; placer-admin restricts editing to world administrators. Hosts may let administrators edit any creator’s items. */
  editPolicy?: 'placer' | 'placer-admin';
  textEditor?: GizmoTextEditor;
  worldEditor?: GizmoWorldEditor;
  /** Optional proximity limit for the world label, in cells. */
  worldTextRange?: number;
  navigate?: (state: unknown) => GizmoNavigation | null;
  configuration?: GizmoConfiguration;
  worldText?: (state: unknown) => string;
  presentation?: GizmoPresentation;
  sprite?: (state: unknown) => GizmoSpriteRecipe;
  sounds?: GizmoSounds;
  /** Alternative to static sounds: up to 16 pitch/state-specific recipes, at most 64 KiB. */
  soundBank?: (state: unknown) => GizmoSounds;
  previews?: Record<
    string,
    {
      permission: 'participant' | 'editor';
      run: (state: unknown, payload: Record<string, unknown>) => GizmoPreview;
    }
  >;

  audio?: (state: unknown, previous: unknown) => GizmoAudioTimeline | null;
  ambience?: GizmoAmbience;
  sequence?: GizmoSequence;
  glow?: GizmoGlow;
  light?: GizmoLight;
  /** Replaces fixed light/glow for this state; absent effects are off. */
  lighting?: (state: unknown, environment: GizmoEnvironment) => GizmoLightingState;
  /** Explicit collision policy. Defaults to false; fixed for this definition version. */
  walkable?: boolean;
  /** Host-assigned grouping, independent of movement. */
  link?: GizmoLink;
  travel?: (state: unknown) => GizmoTravel | null;
  /** Decorative rotation in radians/second; disabled for reduced motion. */
  spin?: number;
  /** State-derived directional push while occupied. Requires walkable: true; Scape handles movement. */
  push?: (state: unknown) => GizmoPush | null;
  /** Cosmetic arrival feedback only. Does not grant walkability or change saved state. */
  step?: (state: unknown, event: GizmoStepEvent) => GizmoStepEffects | null;
  animate?: (state: unknown, previous: unknown) => GizmoTimeline;
}
export class ObjectActionError extends Error {
  constructor(
    public readonly status: 400 | 403 | 409,
    message: string,
  ) {
    super(message);
  }
}
export const record = (value: unknown): value is Record<string, unknown> =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;
export const exactKeys = (value: Record<string, unknown>, keys: string[]): boolean =>
  Object.keys(value).every(key => keys.includes(key));
export const actorId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9-]{1,80}$/i.test(value);
export const objectId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9-]{16,80}$/i.test(value);

/** Typed authoring helper; the registry checks state before invoking an implementation. */
export function defineObject<S>(
  definition: Omit<
    ObjectDefinition,
    | 'signals'
    | 'initial'
    | 'valid'
    | 'actions'
    | 'view'
    | 'animate'
    | 'worldText'
    | 'audio'
    | 'lighting'
    | 'step'
    | 'push'
    | 'soundBank'
    | 'previews'
    | 'sprite'
    | 'react'
    | 'pendingFeedback'
    | 'travel'
    | 'navigate'
  > & {
    signals?: (state: S, previous: S, action: ObjectAction | null) => GizmoSignals;
    initial: () => S;
    valid: (state: unknown) => state is S;
    actions: Record<
      string,
      {
        permission: 'participant' | 'editor' | 'remover';
        run: (state: S, payload: Record<string, unknown>, context: ObjectContext) => S;
      }
    >;
    pendingFeedback?: (
      state: S,
      action: ObjectAction,
      context: GizmoPendingContext,
    ) => GizmoPendingFeedback | null;
    react?: (
      state: S,
      previous: S,
      action: ObjectAction,
      context: GizmoReactionContext,
    ) => GizmoReaction | null;
    view?: (state: S, viewer: ObjectViewer) => ObjectView;
    soundBank?: (state: S) => GizmoSounds;
    sprite?: (state: S) => GizmoSpriteRecipe;
    previews?: Record<
      string,
      {
        permission: 'participant' | 'editor';
        run: (state: S, payload: Record<string, unknown>) => GizmoPreview;
      }
    >;
    worldText?: (state: S) => string;
    navigate?: (state: S) => GizmoNavigation | null;
    travel?: (state: S) => GizmoTravel | null;
    lighting?: (state: S, environment: GizmoEnvironment) => GizmoLightingState;
    push?: (state: S) => GizmoPush | null;
    step?: (state: S, event: GizmoStepEvent) => GizmoStepEffects | null;
    animate?: (state: S, previous: S) => GizmoTimeline;
    audio?: (state: S, previous: S) => GizmoAudioTimeline | null;
  },
): ObjectDefinition {
  return definition as ObjectDefinition;
}

export function requirePayload(payload: Record<string, unknown>, keys: string[]): void {
  if (!exactKeys(payload, keys)) throw new ObjectActionError(400, 'Invalid gizmo action');
}

/** Validate untrusted structured-clone input without expanding shared graphs.
 * Work is bounded by the encoded-character budget, not just nesting depth.
 * Repeated object references and cycles are rejected before serialization.
 */
export function boundedJsonData(value: unknown, maxLength: number): boolean {
  if (!Number.isSafeInteger(maxLength) || maxLength < 1) return false;
  let remaining = maxLength;
  const seen = new WeakSet<object>();
  const string = (text: string): boolean => {
    if (text.length > remaining) return false;
    remaining -= JSON.stringify(text).length;
    return remaining >= 0;
  };
  const visit = (item: unknown, depth: number): boolean => {
    if (depth > 16 || remaining < 1) return false;
    if (item === null || typeof item === 'boolean' || typeof item === 'number') {
      if (typeof item === 'number' && !Number.isFinite(item)) return false;
      remaining -= String(item).length;
      return remaining >= 0;
    }
    if (typeof item === 'string') return string(item);
    if (!Array.isArray(item) && !record(item)) return false;
    if (seen.has(item)) return false;
    seen.add(item);
    remaining -= 2;
    if (remaining < 0) return false;
    if (Array.isArray(item)) {
      for (let index = 0; index < item.length; index++) {
        if (index) remaining--;
        if (!visit(item[index], depth + 1)) return false;
      }
    } else {
      let first = true;
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue;
        if (!first) remaining--;
        first = false;
        if (!string(key)) return false;
        remaining--; // Colon.
        if (!visit(item[key], depth + 1)) return false;
      }
    }
    return remaining >= 0;
  };
  return visit(value, 0);
}

/** Persistent state and action payloads must round-trip through JSON without loss. */
export function jsonData(value: unknown, depth = 0): boolean {
  if (depth > 16) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return [...value].every(item => jsonData(item, depth + 1));
  return record(value) && Object.values(value).every(item => jsonData(item, depth + 1));
}

/** Local simulation randomness; connected actions always use the server context. */
export function localObjectRandomInt(min: number, max: number): number {
  const range = max - min;
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || range < 1 || range > 0x100000000)
    throw new Error('Invalid random range');
  const limit = Math.floor(0x100000000 / range) * range,
    value = new Uint32Array(1);
  do {
    crypto.getRandomValues(value);
  } while (value[0] >= limit);
  return min + (value[0] % range);
}

/** One atomic development build. Object state remains independent per placed instance. */
export interface ProjectDefinition {
  /** Public product title. */
  name: string;
  /** Public product description, captured with each release. Required for shop submission. */
  description: string;
  objects: readonly ObjectDefinition[];
}
export interface ProjectMetadata {
  name: string;
  description: string;
}
/** Project copy uses the same bounds in the authoring SDK, sandbox and shop. */
export function validProjectMetadata(value: unknown): value is ProjectMetadata {
  return (
    record(value) &&
    typeof value.name === 'string' &&
    value.name.trim().length >= 1 &&
    value.name.length <= 80 &&
    typeof value.description === 'string' &&
    value.description.trim().length >= 10 &&
    value.description.length <= 1000
  );
}
export const PROJECT_OBJECT_LIMIT = 16;
export function defineProject(project: ProjectDefinition): ProjectDefinition {
  if (!validProjectMetadata(project))
    throw new ObjectActionError(
      400,
      'Provide a project name (1–80 characters) and description (10–1000 characters).',
    );
  return project;
}
