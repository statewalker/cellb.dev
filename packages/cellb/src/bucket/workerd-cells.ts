import type { BackupInfo, CellBackup, CellDurability, CellStorage, Lease } from "../ports.js";
import { pageSizeOf, toRollback } from "./celld-format.js";
import { type ObjectStore, PreconditionFailedError } from "./object-store.js";
import { WorkerdAlarmIndex } from "./workerd-alarms.js";
import {
  ascendingKey,
  descendingKey,
  encodeBatch,
  encodeSnapshot,
  parseDescendingKey,
  percentDecode,
  replayObject,
  type WorkerdFrame,
  type WorkerdNodeRecord,
  type WorkerdOwnerRecord,
  type WorkerdPage,
  workerdFacetPart,
  workerdNamespaceHash,
  workerdUniqueKey,
} from "./workerd-format.js";

/**
 * Objects stored as workerd's cluster stores them (workerd `server/cluster/`, format in
 * workerd-format.ts), so CellB and workerd instances share one bucket: an object written by
 * either is continued by the other once its owner released it (a clean stop) or its owner's
 * lease expired.
 *
 *   v1/nodes/<node>.json                  this node's lease, renewed every ttl/3
 *   v1/do/<ns>/<actor>/own.json           claimed with the next epoch (conditional write),
 *                                         opened (`from` = epoch) once the session's snapshot is in
 *   v1/do/<ns>/<actor>/snapshot/<s>/<f>   the state a session starts from, and compactions
 *   v1/do/<ns>/<actor>/log/<s>/<end>      one batch per commit: each changed database's pages
 *
 * An object's databases are lanes, named as workerd names them: the root's `db`, facet `a`'s
 * `a/db`, its facet `b`'s `a/b/db` (names URI-encoded).
 * A commit is acknowledged once its batch is in the bucket and own.json still names this
 * session (workerd's rule), and only while this node's lease holds (self-fencing).
 *
 * Not here: workerd's peer protocol (a request for an object a live workerd node owns is not
 * forwarded; the claim is refused), its bucket alarm index (`v1/alarms/`), and deployments.
 */
export interface WorkerdBucketOptions {
  /** This node's name: 16 random bytes in hex by default, as workerd's. */
  node?: string;
  /** Where workerd peers would reach this node (`host:port`); published in its node record. */
  address?: string;
  /** The node lease's length (default 20 s, as workerd's). */
  leaseTtlMs?: number;
  /** The script's name, for workerd's `uniqueKey` (`<script>-<Class>`); default "worker". */
  scriptName?: string;
  /** A class's `uniqueKey`, when it is not `<script>-<Class>`. */
  uniqueKey?: (className: string) => string;
  /** Batches after which a session gets a new snapshot (default 64). */
  compactAfter?: number;
  now?: () => number;
}

interface Lane {
  n: number;
  pageSize: number;
  pageCount: number;
  /** The lane's database, as the log has it now. */
  bytes: Uint8Array;
}
interface Obj {
  prefix: string;
  epoch: number;
  next: number;
  lanes: Map<string, Lane>;
  batches: number;
  /** This session's files in the bucket (its snapshots and batches) and the frame each covers. */
  files: { key: string; frame: number }[];
  /** Bytes of batches since the last snapshot, and that snapshot's size (workerd's trigger). */
  logBytes: number;
  imageBytes: number;
  /** Deletes on their way (what a snapshot covers, older sessions). */
  cleaning: Promise<void>;
  /** Writes of this object in order: a batch's frames continue the last one's sequence. */
  chain: Promise<void>;
  ownEtag: string;
  lost: AbortController;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const randomHex = (n: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

/** `Class/id[/facets/seg[/facets/seg2]]` → the root's key and the database's lane name. */
function splitCellKey(cellKey: string): {
  root: string;
  className: string;
  id: string;
  lane: string;
} {
  const [className, id, ...rest] = cellKey.split("/");
  const segs: string[] = [];
  for (let i = 0; i + 1 < rest.length; i += 2) if (rest[i] === "facets") segs.push(rest[i + 1]);
  return {
    root: `${className}/${id}`,
    className,
    id,
    // CellB's facet segments are the facet's name percent-encoded (object-host.ts facetSegment);
    // the lane is named as workerd names it.
    lane: `${segs.map((seg) => workerdFacetPart(percentDecode(seg))).join("")}db`,
  };
}

export function workerdBucket(
  store: ObjectStore & { close?(): void },
  opts: WorkerdBucketOptions = {},
): CellStorage & {
  format: "workerd";
  node: string;
  nodeAddress(node: string): Promise<string | undefined>;
  locate(cellKey: string): Promise<{ node: string; address: string } | undefined>;
  advertise(address: string): Promise<void>;
  flush(cellKey?: string): Promise<void>;
  close(): Promise<void>;
} {
  const now = opts.now ?? (() => Date.now());
  const ttl = opts.leaseTtlMs ?? 20_000;
  const compactAfter = opts.compactAfter ?? 64;
  const node = opts.node ?? randomHex(16);
  const uniqueKey =
    opts.uniqueKey ?? ((cls: string) => workerdUniqueKey(opts.scriptName ?? "worker", cls));
  const instance = Number.parseInt(randomHex(6), 16);
  const V1 = "v1/";

  // ---- this node's lease
  let closed = false;
  let validUntil = 0;
  let writes = 0;
  let leaseEtag: string | undefined;
  let renew: ReturnType<typeof setTimeout> | undefined;
  let leaseReady: Promise<void> | undefined;
  let fenceAll = new AbortController();
  const leaseKey = `${V1}nodes/${node}.json`;
  /** Where peers reach this node (its cluster port), published in its record. */
  let address = opts.address ?? "127.0.0.1:1";
  const putLease = async (expires = now() + ttl, draining = false) => {
    const record: WorkerdNodeRecord = {
      node,
      address,
      expires_ms: expires,
      instance,
      draining,
      write: ++writes,
    };
    const t = now();
    leaseEtag = await store.put(
      leaseKey,
      enc.encode(JSON.stringify(record)),
      leaseEtag === undefined ? { ifNoneMatch: "*" } : { ifMatch: leaseEtag },
    );
    // Stop acknowledging a little before the record expires: a peer may take over at expiry.
    if (!draining) validUntil = t + ttl - Math.min(1_000, ttl / 4);
  };
  const fence = (reason: unknown) => {
    const was = fenceAll;
    fenceAll = new AbortController();
    was.abort(reason);
  };
  const ensureLease = () => {
    leaseReady ??= putLease().then(() => {
      const tick = () => {
        if (closed) return;
        renew = setTimeout(() => {
          putLease().then(tick, (e) => {
            fence(e);
            tick();
          });
        }, ttl / 3);
        (renew as { unref?: () => void }).unref?.();
      };
      tick();
    });
    return leaseReady;
  };
  const authorized = () => !closed && now() < validUntil;

  // ---- addressing
  const prefixes = new Map<string, Promise<string>>();
  const prefixOf = (root: string) => {
    let p = prefixes.get(root);
    if (!p) {
      const { className, id } = splitCellKey(root);
      p = workerdNamespaceHash(uniqueKey(className)).then((ns) => `${V1}do/${ns}/${id}/`);
      prefixes.set(root, p);
    }
    return p;
  };
  const readJson = async <T>(key: string) => {
    const o = await store.get(key);
    return o ? { value: JSON.parse(dec.decode(o.body)) as T, etag: o.etag } : undefined;
  };

  // ---- objects this node owns
  const objects = new Map<string, Obj>();

  const snapshotOf = (o: Obj) => {
    const lanes: ({ name: string; bytes: Uint8Array } | undefined)[] = [];
    for (const [name, l] of o.lanes) lanes[l.n] = { name, bytes: l.bytes };
    return encodeSnapshot({ session: o.epoch, frame: o.next, lanes: [...lanes] });
  };
  /** Deletes `keys` in the background; `o.cleaning` settles once they are gone (or failed). */
  const remove = (o: Obj, keys: string[]) => {
    if (!keys.length) return;
    o.cleaning = o.cleaning.then(() =>
      Promise.all(keys.map((k) => store.delete(k).catch(() => {}))).then(() => {}),
    );
  };
  /**
   * The session's state as one snapshot at the current frame; once it is in the bucket, the files
   * it covers go (workerd's compaction), so a restore reads one file and the bucket stays bounded.
   */
  const putSnapshot = async (o: Obj) => {
    const key = `${o.prefix}snapshot/${descendingKey(o.epoch)}/${descendingKey(o.next)}`;
    const bytes = await snapshotOf(o);
    await store.put(key, bytes, { ifNoneMatch: "*" });
    const covered = o.files.filter((f) => f.frame <= o.next && f.key !== key).map((f) => f.key);
    o.files = [...o.files.filter((f) => f.frame > o.next), { key, frame: o.next }];
    o.batches = 0;
    o.logBytes = 0;
    o.imageBytes = bytes.length;
    remove(o, covered);
  };
  /** Every file of the sessions before `o`'s (workerd's prune_older): a superseded owner's too. */
  const pruneOlder = async (o: Obj) => {
    const older: string[] = [];
    for (const kind of ["snapshot/", "log/"])
      for (const k of await store.list(`${o.prefix}${kind}`).catch(() => [] as string[])) {
        const session = k.slice(o.prefix.length + kind.length).split("/")[0];
        if (session && parseDescendingKey(session) < o.epoch) older.push(k);
      }
    remove(o, older);
  };
  /** own.json still names our session (after an upload: workerd's acknowledgement rule). */
  const stillOurs = async (o: Obj) => {
    const cur = await readJson<WorkerdOwnerRecord>(`${o.prefix}own.json`);
    return !!cur && cur.value.node === node && cur.value.epoch === o.epoch;
  };

  const ownership: Lease = {
    async tryAcquire(cellKey) {
      await ensureLease();
      if (!authorized()) throw new Error(`node ${node}: lease lapsed; ${cellKey} is not claimed`);
      const prefix = await prefixOf(cellKey);
      const key = `${prefix}own.json`;
      const cur = await readJson<WorkerdOwnerRecord>(key);
      let claim: WorkerdOwnerRecord;
      let etag: string;
      try {
        if (!cur) {
          claim = { node, epoch: 1, from: 0 };
          etag = await store.put(key, enc.encode(JSON.stringify(claim)), { ifNoneMatch: "*" });
        } else {
          const holder = cur.value.node;
          if (holder && holder !== node) {
            const lease = await readJson<WorkerdNodeRecord>(`${V1}nodes/${holder}.json`);
            if (lease && lease.value.expires_ms > now()) return undefined; // a live owner
          }
          // workerd's successor(): the next epoch, recovering the last one that opened.
          claim = { node, epoch: cur.value.epoch + 1, from: cur.value.from };
          etag = await store.put(key, enc.encode(JSON.stringify(claim)), { ifMatch: cur.etag });
        }
      } catch (e) {
        if (e instanceof PreconditionFailedError) return undefined; // another node won the race
        throw e;
      }
      // Recover the last opened session, then start ours from a snapshot of it.
      const keys = claim.from
        ? (await store.list(`${prefix}snapshot/${descendingKey(claim.from)}/`))
            .concat(await store.list(`${prefix}log/${descendingKey(claim.from)}/`))
            .map((k) => k.slice(prefix.length))
        : [];
      const state = claim.from
        ? await replayObject(claim.from, async (k) => (await store.get(prefix + k))?.body, keys)
        : { databases: new Map<string, Uint8Array>(), lanes: new Map<string, number>(), next: 0 };
      const o: Obj = {
        prefix,
        epoch: claim.epoch,
        next: 0,
        lanes: new Map(),
        batches: 0,
        files: [],
        logBytes: 0,
        imageBytes: 0,
        cleaning: Promise.resolve(),
        chain: Promise.resolve(),
        ownEtag: etag,
        lost: new AbortController(),
      };
      for (const [name, bytes] of state.databases) {
        const pageSize = bytes.length ? pageSizeOf(bytes) : 4096;
        o.lanes.set(name, {
          n: state.lanes.get(name) ?? o.lanes.size,
          pageSize,
          pageCount: bytes.length / pageSize,
          bytes,
        });
      }
      await putSnapshot(o);
      const opened: WorkerdOwnerRecord = { node, epoch: claim.epoch, from: claim.epoch };
      try {
        o.ownEtag = await store.put(key, enc.encode(JSON.stringify(opened)), { ifMatch: etag });
      } catch (e) {
        if (e instanceof PreconditionFailedError) return undefined; // taken over meanwhile
        throw e;
      }
      objects.set(cellKey, o);
      // The session is open: the ones before it are history.
      o.cleaning = o.cleaning.then(() => pruneOlder(o)).catch(() => {});
      const fenced = fenceAll.signal;
      const lost = o.lost;
      fenced.addEventListener("abort", () => lost.abort(fenced.reason), { once: true });
      return {
        name: cellKey,
        epoch: claim.epoch,
        lost: lost.signal,
        release: async () => {
          await o.chain.catch(() => {});
          objects.delete(cellKey);
          await o.cleaning;
          if (lost.signal.aborted) return;
          // workerd's clean stop: a snapshot of the final state, then the record released.
          if (o.batches > 0) {
            await putSnapshot(o).catch(() => {});
            await o.cleaning;
          }
          const rec = await readJson<WorkerdOwnerRecord>(key);
          if (rec?.value.node === node && rec.value.epoch === o.epoch)
            await store
              .put(key, enc.encode(JSON.stringify({ node: "", epoch: o.epoch, from: o.epoch })), {
                ifMatch: rec.etag,
              })
              .catch(() => {});
        },
      };
    },
  };

  /** A database's frames for one commit, against the lane's last state. */
  function commitFrames(
    o: Obj,
    laneName: string,
    pageSize: number,
    pageCount: number,
    pages: Map<number, Uint8Array>,
  ): WorkerdFrame[] {
    const frames: WorkerdFrame[] = [];
    let lane = o.lanes.get(laneName);
    if (!lane) {
      const used = new Set([...o.lanes.values()].map((l) => l.n));
      let n = 0;
      while (used.has(n)) n++;
      lane = { n, pageSize, pageCount: 0, bytes: new Uint8Array() };
      o.lanes.set(laneName, lane);
      frames.push({
        session: o.epoch,
        sequence: o.next++,
        lane: n,
        kind: "newLane",
        name: laneName,
        laneKind: "sqlitePages",
      });
    }
    const list: WorkerdPage[] = [...pages]
      .filter(([p]) => p <= pageCount)
      .sort(([a], [b]) => a - b)
      .map(([number, data]) => ({ number, data: data.slice() }));
    const sequence = o.next++;
    frames.push({
      session: o.epoch,
      sequence,
      lane: lane.n,
      kind: "pages",
      first: sequence,
      commit: pageCount,
      pages: list,
    });
    const size = pageCount * pageSize;
    const bytes = lane.bytes.length === size ? lane.bytes : new Uint8Array(size);
    if (bytes !== lane.bytes) bytes.set(lane.bytes.subarray(0, Math.min(size, lane.bytes.length)));
    for (const p of list) bytes.set(p.data, (p.number - 1) * pageSize);
    lane.bytes = bytes;
    lane.pageSize = pageSize;
    lane.pageCount = pageCount;
    return frames;
  }

  // ---- workerd's alarm index
  const alarmIndex = new WorkerdAlarmIndex(store, node);
  const addressOf = async (cellKey: string) => {
    const prefix = await prefixOf(splitCellKey(cellKey).root);
    const [, , ns, actor] = prefix.split("/"); // v1/do/<ns>/<actor>/
    return { ns, actor };
  };
  /** Namespace hashes of the runtime's classes, for wake hints. */
  const classOfNs = new Map<string, string>();

  const durability: CellDurability & CellBackup = {
    capturePages: true,
    async publishWake(cellKey, w) {
      const { ns, actor } = await addressOf(cellKey);
      if (w.opened && w.at !== null) await alarmIndex.opened(ns, actor, w.name, w.at);
      else await alarmIndex.arm(ns, actor, w.name, w.at);
    },
    async wakes(classNames = []) {
      for (const cls of classNames)
        if (![...classOfNs.values()].includes(cls))
          classOfNs.set(await workerdNamespaceHash(uniqueKey(cls)), cls);
      await ensureLease();
      // One round of workerd's alarm loop: who is live, adopt this node's share of the dead
      // nodes' (and orphans') alarms, then bring this node's entries in line.
      const t = now();
      const records: WorkerdNodeRecord[] = [];
      for (const key of await store.list(`${V1}nodes/`)) {
        const o = await store.get(key).catch(() => undefined);
        if (o) records.push(JSON.parse(dec.decode(o.body)) as WorkerdNodeRecord);
      }
      const live = records.filter((r) => r.expires_ms > t);
      const serving = live.filter((r) => !r.draining).map((r) => r.node);
      const recorded = new Set(records.map((r) => r.node));
      const dead = records.filter((r) => r.expires_ms <= t).map((r) => r.node);
      const orphans = (await alarmIndex.nodes()).filter((n) => !recorded.has(n));
      if (serving.length) await alarmIndex.adopt(serving, [...dead, ...orphans]);
      await alarmIndex.tidy();
      const hints = [];
      for (const w of alarmIndex.wanted()) {
        const className = classOfNs.get(w.namespace);
        if (className)
          hints.push({ cellKey: `${className}/${w.actor}`, className, at: w.at, name: w.name });
      }
      return hints;
    },
    async committed(cellKey, info) {
      const { root, lane } = splitCellKey(cellKey);
      const o = objects.get(root);
      if (!o) throw new Error(`${cellKey}: not owned by this node`);
      const run = o.chain.then(async () => {
        if (!authorized())
          throw new Error(`${cellKey}: this node's lease has lapsed; the write is refused`);
        let pageSize: number;
        let pageCount: number;
        let pages: Map<number, Uint8Array>;
        const known = o.lanes.get(lane);
        if (info.pages && known) {
          ({ pageSize, pageCount, pages } = info.pages);
        } else {
          const image = typeof info.image === "function" ? await info.image() : info.image;
          if (!image) return;
          pageSize = pageSizeOf(image);
          pageCount = image.length / pageSize;
          pages = new Map();
          for (let p = 1; p <= pageCount; p++) {
            const cur = image.subarray((p - 1) * pageSize, p * pageSize);
            const prev = known?.bytes.subarray((p - 1) * pageSize, p * pageSize);
            if (!prev || prev.length !== pageSize || !sameBytes(prev, cur)) pages.set(p, cur);
          }
        }
        if (known && pages.size === 0 && known.pageCount === pageCount) return;
        const frames = commitFrames(o, lane, pageSize, pageCount, pages);
        const end = o.next;
        const batchKey = `${o.prefix}log/${descendingKey(o.epoch)}/${ascendingKey(end)}`;
        const batch = await encodeBatch(frames);
        await store.put(batchKey, batch, { ifNoneMatch: "*" });
        o.files.push({ key: batchKey, frame: end });
        o.logBytes += batch.length;
        if (!(await stillOurs(o))) {
          const err = new Error(`${cellKey}: taken over by another node; the write is refused`);
          o.lost.abort(err);
          throw err;
        }
        // Compacted once the log since the snapshot outgrows it (workerd), or every compactAfter.
        if (++o.batches >= compactAfter || (o.imageBytes > 0 && o.logBytes >= o.imageBytes))
          await putSnapshot(o);
      });
      o.chain = run.catch(() => {});
      return run;
    },
    async save(_cellKey: string, _image: Uint8Array, _info: BackupInfo) {
      // Every commit is already in the bucket; a session compacts itself (compactAfter).
    },
    async load(cellKey: string) {
      const { root, lane } = splitCellKey(cellKey);
      const bytes = objects.get(root)?.lanes.get(lane)?.bytes;
      return bytes?.length ? toRollback(bytes.slice()) : undefined;
    },
  };

  /** A live node's address, from its record (undefined: no live record). */
  const nodeAddress = async (peer: string) => {
    const rec = await readJson<WorkerdNodeRecord>(`${V1}nodes/${peer}.json`);
    return rec && rec.value.expires_ms > now() && !rec.value.draining
      ? rec.value.address
      : undefined;
  };

  return {
    format: "workerd",
    node,
    nodeAddress,
    /** The live node other than this one that owns the object, and where to reach it. */
    async locate(cellKey: string): Promise<{ node: string; address: string } | undefined> {
      const prefix = await prefixOf(splitCellKey(cellKey).root);
      const own = await readJson<WorkerdOwnerRecord>(`${prefix}own.json`);
      const owner = own?.value.node;
      if (!owner || owner === node) return undefined;
      const at = await nodeAddress(owner);
      return at ? { node: owner, address: at } : undefined;
    },
    /** Publishes where workerd peers reach this node (its cluster port). */
    async advertise(addr: string) {
      address = addr;
      if (leaseReady) await putLease();
    },
    ownership,
    durability,
    backup: durability,
    objects: store,
    async flush(cellKey?: string) {
      const os = cellKey
        ? [objects.get(splitCellKey(cellKey).root)].filter((o): o is Obj => !!o)
        : [...objects.values()];
      await Promise.all(os.map((o) => o.chain.then(() => o.cleaning)));
    },
    async close() {
      closed = true;
      if (renew) clearTimeout(renew);
      validUntil = 0;
      await Promise.all([...objects.values()].map((o) => o.chain));
      await Promise.all([...objects.values()].map((o) => o.cleaning));
      await alarmIndex.tidy().catch(() => {});
      if (leaseReady) {
        // A node that indexes alarms keeps its record, expired, until a survivor adopts them
        // (workerd's registry keeps a dead node's record while it has alarms).
        if (alarmIndex.holding) await putLease(now(), true).catch(() => {});
        else await store.delete(leaseKey).catch(() => {});
      }
      store.close?.();
    },
  };
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
