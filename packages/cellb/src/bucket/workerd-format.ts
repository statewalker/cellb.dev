/**
 * workerd's cluster format (workerd `src/workerd/server/cluster/`: `lib.rs`, `log.rs`,
 * `frames.capnp`), on web APIs only (WebCrypto, CompressionStream), so Node and browsers share it.
 *
 * Under a bucket's `v1/` prefix:
 *
 *   nodes/<node>.json                                   a running instance's lease
 *   do/<namespace>/<actor>/leader.json                  {"node","epoch","from"}: the leader record
 *   do/<namespace>/<actor>/snapshot/<session>/<frame>   gzip: a SnapshotHeader, then each lane's file
 *   do/<namespace>/<actor>/log/<session>/<end>          gzip: Frames, a run of commits up to `end`
 *
 * `<namespace>` hashes the class's `uniqueKey` (`<script>-<Class>` for a wrangler.json class),
 * `<actor>` is the id's hex. A session is an ownership epoch. Sessions and snapshot frames are
 * written descending (`descendingKey`), batch ends ascending, so a listing comes newest first.
 * Each database of an object (the root's `db`, facet `a`'s `a/db`) is a lane whose frames are
 * the pages each commit wrote.
 */

// ---------------------------------------------------------------- numbers in keys

/** `a1`, `b10`, …: the hex digits, after a letter that gives their count. */
export function ascendingKey(v: number): string {
  const hex = v.toString(16);
  return String.fromCharCode(96 + hex.length) + hex;
}
/** `zf` (0), `ze` (1), …, `yef` (16): sorts in reverse. */
export function descendingKey(v: number): string {
  const hex = v.toString(16);
  return String.fromCharCode(123 - hex.length) + [...hex].map(flip).join("");
}
export const parseAscendingKey = (s: string): number => Number.parseInt(s.slice(1), 16);
export const parseDescendingKey = (s: string): number =>
  Number.parseInt([...s.slice(1)].map(flip).join(""), 16);
function flip(d: string): string {
  return "fedcba9876543210"[Number.parseInt(d, 16)];
}

// ---------------------------------------------------------------- addressing

const enc = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;
async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle().digest("SHA-256", data as BufferSource));
}
async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await subtle().importKey(
    "raw",
    key as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await subtle().sign("HMAC", k, data as BufferSource));
}
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
function base64url(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** workerd's `uniqueKey` of a wrangler.json Durable Object class (workerd `cli/wrangler.rs`). */
export const workerdUniqueKey = (script: string, className: string) =>
  SERVICE_UNIQUE_KEYS[className] ?? `${script}-${className}`;

/**
 * The `uniqueKey`s of the objects of workerd's own services that CellB runs, by the name CellB
 * stores them under: workerd's D1 Worker's `D1Database` (cli/project.rs, a bundled Worker's
 * namespace is keyed by its class); and of CellB's own, of no script.
 */
export const SERVICE_UNIQUE_KEYS: Readonly<Record<string, string>> = {
  // D1's, KV's and Queues' objects (core/workerd-state.ts `workerdStateStorage`).
  "workerd-state:d1:D1Database": "D1Database",
  // The storage name D1's objects had before (statewalker/cellb.dev#274): the same namespace.
  __D1Database_workerd: "D1Database",
  "workerd-state:kv:KVNamespace": "KVNamespace",
  "workerd-state:queues:QueueShard": "QueueShard",
  // CellB's own: the move of the R2 objects an older CellB kept in celld's layout into workerd's
  // (bindings/r2-cluster.ts), one object per R2 bucket, whichever script binds the bucket.
  __R2Move: "CellbR2Move",
};

/** A namespace's part of its objects' keys (workerd `namespace_hash`): the tenant is empty. */
export async function workerdNamespaceHash(uniqueKey: string): Promise<string> {
  const parts = ["workerd cluster namespace v1", "", uniqueKey].map((p) => enc.encode(p));
  const data = new Uint8Array(parts.reduce((n, p) => n + 8 + p.length, 0));
  const view = new DataView(data.buffer);
  let at = 0;
  for (const p of parts) {
    view.setBigUint64(at, BigInt(p.length));
    data.set(p, at + 8);
    at += 8 + p.length;
  }
  return base64url((await sha256(data)).subarray(0, 16));
}

/**
 * `idFromName` as workerd computes it (`ActorIdFactoryImpl`): CellB's own derivation
 * (core/id.ts) with workerd's `uniqueKey` as the namespace key. Here for checks and tools.
 */
export async function workerdActorIdFromName(uniqueKey: string, name: string): Promise<string> {
  const key = await sha256(enc.encode(uniqueKey));
  const a = (await hmac(key, enc.encode(name))).subarray(0, 16);
  const b = (await hmac(key, a)).subarray(0, 16);
  return hex(a) + hex(b);
}

/**
 * A facet's part of a lane name (workerd `cluster/log.rs` `facet_prefix`): every byte of the name
 * but `A-Za-z0-9-_.~` as `%XX`, then `/`. The root's lane is `db`, facet `a`'s `a/db`.
 */
export function workerdFacetPart(name: string): string {
  let out = "";
  for (const b of enc.encode(name))
    out +=
      (b >= 48 && b <= 57) ||
      (b >= 65 && b <= 90) ||
      (b >= 97 && b <= 122) ||
      b === 45 ||
      b === 95 ||
      b === 46 ||
      b === 126
        ? String.fromCharCode(b)
        : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  return `${out}/`;
}
/** A percent-encoded name back to its text. */
export function percentDecode(s: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++)
    if (s[i] === "%") {
      bytes.push(Number.parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(s.charCodeAt(i));
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** `do/<namespace>/<actor>/`, relative to the bucket's `v1/`. */
export async function workerdObjectPrefix(uniqueKey: string, actorHex: string): Promise<string> {
  return `do/${await workerdNamespaceHash(uniqueKey)}/${actorHex}/`;
}

/**
 * The leader record's name under an object's prefix. workerd 1.20261207 renamed it from
 * `own.json` (its "ownership" became "leadership"), with the same fields.
 */
export const WORKERD_LEADER_RECORD = "leader.json";

/**
 * The record's name before workerd 1.20261207 (and in CellB 0.17 to 0.22). workerd reads
 * it no more; CellB takes an object over from it when no leader.json exists, so buckets
 * written by older CellB keep their data, and advances it so an old node is fenced.
 */
export const WORKERD_LEGACY_LEADER_RECORD = "own.json";

/** leader.json. `node` is empty when released; `from` is the last opened epoch (0: none). */
export interface WorkerdLeaderRecord {
  node: string;
  epoch: number;
  from: number;
}
/** nodes/<node>.json, as workerd writes it. */
export interface WorkerdNodeRecord {
  node: string;
  address: string;
  expires_ms: number;
  instance: number;
  draining: boolean;
  write: number;
}

// ---------------------------------------------------------------- gzip

async function pipe(data: Uint8Array, stream: CompressionStream | DecompressionStream) {
  const out = new Response(new Blob([data as BlobPart]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}
export const gzip = (data: Uint8Array) => pipe(data, new CompressionStream("gzip"));
export const gunzip = (data: Uint8Array) => pipe(data, new DecompressionStream("gzip"));

// ---------------------------------------------------------------- Cap'n Proto, the parts used

interface Msg {
  segs: DataView[];
  bytes: Uint8Array[];
}
interface Struct {
  m: Msg;
  seg: number;
  at: number; // word
  dw: number;
  pw: number;
}

/** Stream framing: a segment table, then the segments; messages follow each other. */
function* readMessages(buf: Uint8Array): Generator<{ msg: Msg; end: number }> {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = 0;
  while (p + 4 <= buf.length) {
    const n = view.getUint32(p, true) + 1;
    let h = 4 + 4 * n;
    if (h % 8) h += 4;
    let at = p + h;
    const msg: Msg = { segs: [], bytes: [] };
    for (let i = 0; i < n; i++) {
      const size = view.getUint32(p + 4 + 4 * i, true) * 8;
      const bytes = buf.subarray(at, at + size);
      msg.bytes.push(bytes);
      msg.segs.push(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      at += size;
    }
    yield { msg, end: at };
    p = at;
  }
}

/** A pointer, after a far pointer's landing pad: [segment, word of the pointer, its two halves]. */
function pointer(m: Msg, seg: number, w: number): [number, number, number, number] {
  const lo = m.segs[seg].getUint32(w * 8, true);
  const hi = m.segs[seg].getUint32(w * 8 + 4, true);
  if ((lo & 3) === 2) {
    if (lo & 4) throw new Error("capnp: double-far pointers are not supported");
    return pointer(m, hi, lo >>> 3);
  }
  return [seg, w, lo, hi];
}
const target = (w: number, lo: number) => w + 1 + (lo >> 2); // signed 30-bit offset

function readStruct(m: Msg, seg: number, w: number): Struct | undefined {
  const [s, at, lo, hi] = pointer(m, seg, w);
  if (lo === 0 && hi === 0) return undefined;
  if ((lo & 3) !== 0) throw new Error("capnp: expected a struct pointer");
  return { m, seg: s, at: target(at, lo), dw: hi & 0xffff, pw: hi >>> 16 };
}
const root = (m: Msg) => readStruct(m, 0, 0);
function u32(s: Struct, i: number): number {
  return i * 4 + 4 <= s.dw * 8 ? s.m.segs[s.seg].getUint32(s.at * 8 + i * 4, true) : 0;
}
function u16(s: Struct, i: number): number {
  return i * 2 + 2 <= s.dw * 8 ? s.m.segs[s.seg].getUint16(s.at * 8 + i * 2, true) : 0;
}
function u64(s: Struct, i: number): number {
  return i < s.dw ? Number(s.m.segs[s.seg].getBigUint64((s.at + i) * 8, true)) : 0;
}
const ptrWord = (s: Struct, i: number) => (i < s.pw ? s.at + s.dw + i : -1);
function child(s: Struct, i: number): Struct | undefined {
  const w = ptrWord(s, i);
  return w < 0 ? undefined : readStruct(s.m, s.seg, w);
}
/** A Data or Text field (byte list); Text keeps its NUL off. */
function bytes(s: Struct, i: number): Uint8Array | undefined {
  const w = ptrWord(s, i);
  if (w < 0) return undefined;
  const [seg, at, lo, hi] = pointer(s.m, s.seg, w);
  if (lo === 0 && hi === 0) return undefined;
  if ((lo & 3) !== 1 || (hi & 7) !== 2) throw new Error("capnp: expected a byte list");
  const start = target(at, lo) * 8;
  return s.m.bytes[seg].subarray(start, start + (hi >>> 3));
}
const text = (s: Struct, i: number) => {
  const b = bytes(s, i);
  return b ? new TextDecoder().decode(b.subarray(0, b.length - 1)) : "";
};
function structList(s: Struct, i: number): Struct[] {
  const w = ptrWord(s, i);
  if (w < 0) return [];
  const [seg, at, lo, hi] = pointer(s.m, s.seg, w);
  if (lo === 0 && hi === 0) return [];
  if ((lo & 3) !== 1 || (hi & 7) !== 7) throw new Error("capnp: expected a struct list");
  const tagAt = target(at, lo);
  const view = s.m.segs[seg];
  const count = view.getUint32(tagAt * 8, true) >>> 2;
  const th = view.getUint32(tagAt * 8 + 4, true);
  const dw = th & 0xffff;
  const pw = th >>> 16;
  return Array.from({ length: count }, (_, k) => ({
    m: s.m,
    seg,
    at: tagAt + 1 + k * (dw + pw),
    dw,
    pw,
  }));
}

/** Builds one single-segment message, word by word. */
class Builder {
  words: Uint8Array[] = [];
  alloc(n: number): number {
    const at = this.words.length;
    for (let i = 0; i < n; i++) this.words.push(new Uint8Array(8));
    return at;
  }
  view(w: number) {
    const b = this.words[w];
    return new DataView(b.buffer, b.byteOffset, 8);
  }
  /** A struct of `dw` data and `pw` pointer words; `ptr` is the word that points at it. */
  struct(ptr: number, dw: number, pw: number): number {
    const at = this.alloc(dw + pw);
    this.setStructPtr(ptr, at, dw, pw);
    return at;
  }
  setStructPtr(ptr: number, at: number, dw: number, pw: number) {
    const v = this.view(ptr);
    v.setUint32(0, ((at - ptr - 1) << 2) >>> 0, true);
    v.setUint16(4, dw, true);
    v.setUint16(6, pw, true);
  }
  setU16(at: number, i: number, x: number) {
    this.view(at + (i >> 2)).setUint16((i & 3) * 2, x, true);
  }
  setU32(at: number, i: number, x: number) {
    this.view(at + (i >> 1)).setUint32((i & 1) * 4, x, true);
  }
  setU64(at: number, i: number, x: number) {
    this.view(at + i).setBigUint64(0, BigInt(x), true);
  }
  data(ptr: number, data: Uint8Array) {
    const at = this.alloc(Math.ceil(data.length / 8));
    for (let i = 0; i < data.length; i += 8) this.words[at + (i >> 3)].set(data.subarray(i, i + 8));
    const v = this.view(ptr);
    v.setUint32(0, (((at - ptr - 1) << 2) | 1) >>> 0, true);
    v.setUint32(4, ((data.length << 3) | 2) >>> 0, true);
  }
  text(ptr: number, s: string) {
    const b = enc.encode(s);
    const z = new Uint8Array(b.length + 1);
    z.set(b);
    this.data(ptr, z);
  }
  /** A list of `n` structs; returns each element's first word. */
  structList(ptr: number, n: number, dw: number, pw: number): number[] {
    const tag = this.alloc(1 + n * (dw + pw));
    const v = this.view(ptr);
    v.setUint32(0, (((tag - ptr - 1) << 2) | 1) >>> 0, true);
    v.setUint32(4, (((n * (dw + pw)) << 3) | 7) >>> 0, true);
    const t = this.view(tag);
    t.setUint32(0, (n << 2) >>> 0, true);
    t.setUint16(4, dw, true);
    t.setUint16(6, pw, true);
    return Array.from({ length: n }, (_, k) => tag + 1 + k * (dw + pw));
  }
  /** The message, stream-framed. */
  finish(): Uint8Array {
    const out = new Uint8Array(8 + this.words.length * 8);
    const v = new DataView(out.buffer);
    v.setUint32(0, 0, true);
    v.setUint32(4, this.words.length, true);
    for (const [i, w] of this.words.entries()) out.set(w, 8 + i * 8);
    return out;
  }
}

// ---------------------------------------------------------------- frames.capnp

/** One page of a `sqlitePages` lane: its number from 1, and its bytes. */
export interface WorkerdPage {
  number: number;
  data: Uint8Array;
}
interface FrameBase {
  session: number;
  sequence: number;
  lane: number;
}
/** The frames workerd writes, and `deleteLane`; others decode as `unsupported`. */
export type WorkerdFrame = FrameBase &
  (
    | { kind: "newLane"; name: string; laneKind?: "sqlite" | "sqlitePages" }
    | { kind: "deleteLane" }
    | { kind: "initialize"; image: Uint8Array }
    | { kind: "pages"; first: number; commit: number; pages: WorkerdPage[] }
    | { kind: "unsupported"; which: number }
  );

// Frame: data words 4, pointers 1. u32 slots: session 0, sequence 1, lane 2,
// continueFromSession 6 (default 0xffffffff, stored XORed), continueFromSequence 7; the union's
// tag is u16 slot 6 and its members share u32 slots 4–5 (word 2) and pointer 0.
const FRAME_DW = 4;
const FRAME_PW = 1;
// A union's members are numbered by their first field's ordinal (groups: their lowest), not by
// the order they are declared in.
const WHICH = {
  newLane: 0, // @3
  deleteLane: 1, // @4
  write: 2, // @5
  obsolete7: 3, // @7
  consume: 4, // @8
  initialize: 5, // @9
  setReplicaInformation: 6, // @12
  cloneLane: 7, // @13
  pages: 8, // @15
} as const;
// LaneDescription: name pointer 0; the kind's tag u16 slot 0 (sqlite 0, …, sqlitePages 3).
const LANE_KINDS = ["sqlite", "journal", "replicaInformation", "sqlitePages"] as const;

function decodeFrame(m: Msg): WorkerdFrame {
  const s = root(m);
  if (!s) throw new Error("capnp: an empty frame");
  const base = { session: u32(s, 0), sequence: u32(s, 1), lane: u32(s, 2) };
  const which = u16(s, 6);
  switch (which) {
    case WHICH.newLane: {
      const d = child(s, 0);
      const kind = d ? LANE_KINDS[u16(d, 0)] : undefined;
      return {
        ...base,
        kind: "newLane",
        name: d ? text(d, 0) : "",
        laneKind: kind === "sqlite" || kind === "sqlitePages" ? kind : undefined,
      };
    }
    case WHICH.deleteLane:
      return { ...base, kind: "deleteLane" };
    case WHICH.initialize:
      return { ...base, kind: "initialize", image: (bytes(s, 0) ?? new Uint8Array()).slice() };
    case WHICH.pages:
      return {
        ...base,
        kind: "pages",
        first: u32(s, 4),
        commit: u32(s, 5),
        // Page: data word 1 (number, u32 slot 0), pointer 1 (data).
        pages: structList(s, 0).map((p) => ({
          number: u32(p, 0),
          data: (bytes(p, 0) ?? new Uint8Array()).slice(),
        })),
      };
    default:
      return { ...base, kind: "unsupported", which };
  }
}

function encodeFrame(f: WorkerdFrame): Uint8Array {
  const b = new Builder();
  const ptr = b.alloc(1);
  const s = b.struct(ptr, FRAME_DW, FRAME_PW);
  const p0 = s + FRAME_DW;
  b.setU32(s, 0, f.session);
  b.setU32(s, 1, f.sequence);
  b.setU32(s, 2, f.lane);
  switch (f.kind) {
    case "newLane": {
      b.setU16(s, 6, WHICH.newLane);
      const d = b.struct(p0, 1, 1);
      b.setU16(d, 0, LANE_KINDS.indexOf(f.laneKind ?? "sqlitePages"));
      b.text(d + 1, f.name);
      break;
    }
    case "deleteLane":
      b.setU16(s, 6, WHICH.deleteLane);
      break;
    case "initialize":
      b.setU16(s, 6, WHICH.initialize);
      b.data(p0, f.image);
      break;
    case "pages": {
      b.setU16(s, 6, WHICH.pages);
      b.setU32(s, 4, f.first);
      b.setU32(s, 5, f.commit);
      const els = b.structList(p0, f.pages.length, 1, 1);
      f.pages.forEach((page, k) => {
        b.setU32(els[k], 0, page.number);
        b.data(els[k] + 1, page.data);
      });
      break;
    }
    default:
      throw new Error(`workerd format: cannot write a ${f.kind} frame`);
  }
  return b.finish();
}

/** A log batch: gzip of its frames, each one message. */
export async function decodeBatch(gz: Uint8Array): Promise<WorkerdFrame[]> {
  const out: WorkerdFrame[] = [];
  for (const { msg } of readMessages(await gunzip(gz))) out.push(decodeFrame(msg));
  return out;
}
export async function encodeBatch(frames: WorkerdFrame[]): Promise<Uint8Array> {
  return gzip(concat(frames.map(encodeFrame)));
}

/** A lane of a snapshot: the database file of `name`, or a lane number freed (`deleted`). */
export interface WorkerdSnapshotLane {
  name: string;
  kind: "sqlite" | "deleted";
  databaseSize: number;
}
export interface WorkerdSnapshot {
  session: number;
  /** The log continues from this frame. */
  frame: number;
  lanes: WorkerdSnapshotLane[];
  /** Each lane's database by lane number. */
  databases: Map<number, Uint8Array>;
}

// SnapshotHeader: data words 4 (session u32 0, frame u32 1, justification u16 slot 12),
// pointer 1 (lanes). Lane: data words 5 (tag u16 0: deleted 0, sqlite 1, journal 2,
// replicaInformation 3; sqlite.databaseSize u64 1, walSize 2, …), pointer 1 (name).
const COLD_START_MITIGATION = 5;

export async function decodeSnapshot(gz: Uint8Array): Promise<WorkerdSnapshot> {
  const buf = await gunzip(gz);
  const first = readMessages(buf).next();
  if (first.done) throw new Error("workerd format: an empty snapshot");
  const h = root(first.value.msg);
  if (!h) throw new Error("workerd format: a snapshot without a header");
  const lanes = structList(h, 0).map((l): WorkerdSnapshotLane => {
    const tag = u16(l, 0);
    if (tag !== 0 && tag !== 1)
      throw new Error(`workerd format: a snapshot lane of kind ${tag} is not supported`);
    return { name: text(l, 0), kind: tag === 1 ? "sqlite" : "deleted", databaseSize: u64(l, 1) };
  });
  const databases = new Map<number, Uint8Array>();
  let at = first.value.end;
  lanes.forEach((l, n) => {
    if (l.kind !== "sqlite") return;
    if (at + l.databaseSize > buf.length)
      throw new Error(`workerd format: a truncated snapshot (lane ${l.name})`);
    databases.set(n, buf.slice(at, at + l.databaseSize));
    at += l.databaseSize;
  });
  return { session: u32(h, 0), frame: u32(h, 1), lanes, databases };
}

/** A snapshot of `lanes` (by lane number; `undefined` for a freed number). */
export async function encodeSnapshot(o: {
  session: number;
  frame: number;
  lanes: ({ name: string; bytes: Uint8Array } | undefined)[];
}): Promise<Uint8Array> {
  const b = new Builder();
  const ptr = b.alloc(1);
  const h = b.struct(ptr, 4, 1);
  b.setU32(h, 0, o.session);
  b.setU32(h, 1, o.frame);
  b.setU16(h, 12, COLD_START_MITIGATION);
  const els = b.structList(h + 4, o.lanes.length, 5, 1);
  o.lanes.forEach((l, k) => {
    if (!l) return;
    b.setU16(els[k], 0, 1);
    b.setU64(els[k], 1, l.bytes.length);
    b.text(els[k] + 5, l.name);
  });
  const parts = [b.finish(), ...o.lanes.flatMap((l) => (l ? [l.bytes] : []))];
  return gzip(concat(parts));
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------- replay

/** An object's state at the end of a session: each database by lane name. */
export interface WorkerdObjectState {
  databases: Map<string, Uint8Array>;
  /** Lane numbers in use, by name, and the next sequence the session would write. */
  lanes: Map<string, number>;
  next: number;
}

/**
 * Replays `session` of an object: its newest snapshot, then the batches after it, skipping
 * frames a snapshot already holds (workerd `log.rs` `Replica`). `keys` are the object's keys
 * relative to its prefix (`snapshot/…`, `log/…`); `read` fetches one.
 */
export async function replayObject(
  session: number,
  read: (key: string) => Uint8Array | undefined | Promise<Uint8Array | undefined>,
  keys: string[],
): Promise<WorkerdObjectState> {
  const s = descendingKey(session);
  const snaps = keys.filter((k) => k.startsWith(`snapshot/${s}/`)).sort();
  const byNumber = new Map<number, { name: string; bytes: Uint8Array }>();
  let from = 0;
  if (snaps.length) {
    const raw = await read(snaps[0]);
    if (!raw) throw new Error(`workerd format: ${snaps[0]} is gone`);
    const snap = await decodeSnapshot(raw);
    from = snap.frame;
    snap.lanes.forEach((l, n) => {
      const db = snap.databases.get(n);
      if (db) byNumber.set(n, { name: l.name, bytes: db });
    });
  }
  const batches = keys
    .filter((k) => k.startsWith(`log/${s}/`))
    .map((k) => ({ k, end: parseAscendingKey(k.slice(k.lastIndexOf("/") + 1)) }))
    .filter((b) => b.end > from)
    .sort((a, b) => a.end - b.end);
  let next = from;
  for (const { k } of batches) {
    const raw = await read(k);
    if (!raw) throw new Error(`workerd format: ${k} is gone`);
    // workerd's Replica (log.rs): a frame covers first..=sequence (a merged run's page frames,
    // one per lane, share that range and its fate); one the log already covers is skipped, one
    // that starts past the next frame means frames are missing.
    let run: { first: number; last: number; applies: boolean } | undefined;
    for (const f of await decodeBatch(raw)) {
      const last = f.sequence;
      const first = f.kind === "pages" ? f.first : last;
      let applies: boolean;
      if (run && run.first === first && run.last === last) applies = run.applies;
      else if (last < next) applies = false;
      else if (first > next)
        throw new Error(`workerd format: the log is missing frames before ${first}`);
      else {
        // Pages a frame before already applied are rewritten with the same or newer versions.
        next = last + 1;
        applies = true;
      }
      run = { first, last, applies };
      if (applies) applyFrame(byNumber, f);
    }
  }
  const databases = new Map<string, Uint8Array>();
  const lanes = new Map<string, number>();
  for (const [n, l] of byNumber) {
    databases.set(l.name, l.bytes);
    lanes.set(l.name, n);
  }
  return { databases, lanes, next };
}

function applyFrame(lanes: Map<number, { name: string; bytes: Uint8Array }>, f: WorkerdFrame) {
  switch (f.kind) {
    case "newLane":
      lanes.set(f.lane, { name: f.name, bytes: new Uint8Array() });
      return;
    case "deleteLane":
      lanes.delete(f.lane);
      return;
    case "initialize": {
      const l = lanes.get(f.lane);
      if (!l) throw new Error(`workerd format: lane ${f.lane} initialized before it was named`);
      l.bytes = f.image.slice();
      return;
    }
    case "pages": {
      const l = lanes.get(f.lane);
      if (!l) throw new Error(`workerd format: pages for lane ${f.lane} before it was named`);
      const pageSize = f.pages[0]?.data.length ?? 0;
      if (!pageSize) return;
      l.bytes = applyPages(l.bytes, pageSize, f.commit, f.pages);
      return;
    }
    default:
      throw new Error(`workerd format: an unsupported frame (${f.which})`);
  }
}

/** The database after a commit: `pages` written, then cut or grown to `pageCount` pages. */
export function applyPages(
  db: Uint8Array,
  pageSize: number,
  pageCount: number,
  pages: Iterable<WorkerdPage>,
): Uint8Array {
  const size = pageCount * pageSize;
  const out = db.length === size ? db : new Uint8Array(size);
  if (out !== db) out.set(db.subarray(0, Math.min(size, db.length)));
  for (const p of pages) if (p.number <= pageCount) out.set(p.data, (p.number - 1) * pageSize);
  return out;
}
