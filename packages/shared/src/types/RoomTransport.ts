/** Cloudflare room wire contract. Capacity is a service ceiling, not the shipping room limit. */
export const ROOM_PROTOCOL = 1;
/** Each state frame must advertise support; an old Worker may retain stale JSON fields. */
export const SPEECH_OCCURRENCE_VERSION = 1;
export function isSpeechOccurrence(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  );
}
/** Wire safety bound; conversational brevity is a soft model instruction. */
export const MAX_STATUS_TEXT_LENGTH = 320;
export const CAPACITY = 100;
export interface GridRectangle {
  width: number;
  height: number;
  minX?: number;
  minY?: number;
}
export interface PlotLand {
  base: GridRectangle;
  count: number;
}
export interface RoomGrid extends GridRectangle {
  land?: PlotLand;
}
export interface PlotAddress {
  x: number;
  y: number;
}
export interface PlotClaim extends PlotAddress {
  ordinal: number;
}
export const LARGE_GRID: Readonly<RoomGrid> = { width: 200, height: 128 };
export const GRID: Readonly<RoomGrid> = { width: 64, height: 40 };
/** Default visible Away grace after the last authenticated player contact. */
export const AWAY_MS = 5 * 60_000;
/** Lost connections retain the same inactive display grace as backgrounding. */
export const RECONNECT_MS = AWAY_MS;
/** Upper bound for directory-configured Away reservations and cleanup grace. */
export const MAX_AWAY_MS = 10 * 60_000;
export const HEARTBEAT_MS = 10_000;
export const MAX_TICKET_MS = 10 * 60_000;
/** Validate a public room slug before it reaches routing or storage. */
export const roomName = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
/** Validate an external identity used in room transport messages. */
export const identity = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9._~-]{1,128}$/.test(value);
/** Signed admission claims used only between the room authority and transport. */
export interface Admission {
  v: 1;
  aud: 'koro-room' | 'koro-observer';
  room: string;
  sub: string;
  session: string;
  name: string;
  jti: string;
  iat: number;
  exp: number;
  world?: RoomWorld;
  worldRevision?: { instance: number; revision: number };
  profilePolicy?: { v: 1; locked: boolean; blocked: string[] };
  /** Directory-issued, room-scoped identity for restoring position; never public presence. */
  returnKey?: string;
  /** Directory-configured presence grace after last contact; clients cannot override it. */
  awayMs?: number;
}
/** Signed scene geometry; never supplied by a player message. */
/** Signed cross-floor travel geometry. */
export interface RoomTravel {
  activateOnArrival?: boolean;
  source: number;
  target: number;
  exits: [number, number][];
  relative?: boolean;
  cooldownMs: number;
}
/** Collision, portal, spawn, and travel data for one floor. */
export interface RoomFloorGeometry {
  grid?: RoomGrid;
  travels?: RoomTravel[];
  blocked: number[];
  portals: [number, number][];
  spawn: [number, number];
}
/** Signed room geometry delivered during admission. */
export interface RoomWorld extends RoomFloorGeometry {
  basement?: RoomFloorGeometry;
  entrance?: number;
  exit?: number;
  instance: number;
  revision: number;
}
/** Public player appearance metadata, separate from live identity credentials. */
export interface RoomProfile {
  revision: number;
  /** Empty means no emoji selection; absent imagery renders the neutral pearl. */
  emoji: string;
  avatar: string | null;
  avatarCircular: boolean;
  model: string | null;
}
export type RoomEvent =
  | { type: 'scene-committed'; grid?: RoomGrid }
  | { type: 'coins-committed' | 'room-updated' }
  | { type: 'soundboard'; clipId: string }
  | { type: 'interaction'; target: string; interaction: 'press' | 'hurt' };
/** Compact player state used by room snapshots and deltas. */
export interface Player {
  floor?: 0 | 1;
  id: string;
  name: string;
  x: number;
  y: number;
  seq: number;
  connected: boolean;
  away?: boolean;
  profileRevision?: number;
  activity?: string;
  typingText?: string;
  /** Opaque room-authority occurrence; trusted only with negotiated per-frame support. */
  speechOccurrence?: string;
  /** Authenticated room visit; a changed visit retires drafts without replaying its old bubble. */
  speechVisit?: string;
  voiceOn?: boolean;
  teleported?: boolean;
}
/** Movement codec v1: flags bit 0 is basement, bit 1 is teleported. */
export type MovementPlayerWire = [id: string, seq: number, x: number, y: number, flags: number];
export type RoomMessage =
  | {
      type: 'welcome';
      movementCodec: 1;
      grid?: RoomGrid;
      v: 1;
      self: string;
      revision: number;
      players: Player[];
      agentActivity?: true;
      speechOccurrences?: 1;
      soundboardUnknownIds?: 'ignore';
      floors?: true;
      observer?: true;
      away?: true;
    }
  | { type: 'snapshot'; revision: number; players: Player[]; speechOccurrences?: 1 }
  | {
      type: 'delta';
      speechOccurrences?: 1;
      revision: number;
      players: Player[];
      removed: string[];
      m?: MovementPlayerWire[];
    }
  | { type: 'profile'; id: string; profile: RoomProfile }
  | { type: 'event'; from: string; event: RoomEvent }
  | {
      type: 'rejected';
      reason: string;
      seq?: number;
      position?: { x: number; y: number; seq: number };
    }
  | { type: 'pong'; now: number }
  | { type: 'lease'; expiresAt: number };
/** Application commands after wire decoding; move is transmitted as a codec tuple. */
export type ClientMessage =
  | { type: 'authenticate'; token: string; movementCodec: 1 }
  | { type: 'renew'; token: string }
  | { type: 'move'; seq: number; x: number; y: number; teleported?: boolean; floor?: 0 | 1 }
  | { type: 'floor-travel'; seq: number; floor: 0 | 1 }
  | { type: 'profile'; profile: RoomProfile }
  | { type: 'profile-request'; id: string }
  | { type: 'profile-ack'; id: string; revision: number }
  | { type: 'status'; text: string; voiceOn: boolean; activity?: string }
  | { type: 'event'; event: RoomEvent }
  | { type: 'ack'; revision: number }
  | { type: 'ping' }
  | { type: 'away' }
  | { type: 'leave' };

/** Short-lived room connection material; never log or persist the token. */
export interface RoomConnectionTicket {
  endpoint: string;
  token: string;
  handshakeToken?: string;
  expiresAt: number;
}
export const ROOM_ACCESS_TICKET_MS = 10_000;

/** Idempotent, session-scoped revocation. Newer authorized grants survive delayed delivery. */
export interface RoomRevocation {
  v: 1;
  aud: 'koro-room-revoke';
  room: string;
  sub: string;
  session: string;
  before: number;
  iat: number;
  exp: number;
}
