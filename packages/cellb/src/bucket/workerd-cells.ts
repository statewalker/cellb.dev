import type { ClusterMembership } from "../bindings/cache-cluster-logic.js";
import type { BackupInfo, CellBackup, CellDurability, CellStorage, Lease } from "../ports.js";
import { pageSizeOf, toRollback } from "./celld-format.js";
import { type ObjectStore, PreconditionFailedError } from "./object-store.js";
import { WorkerdAlarmIndex } from "./workerd-alarms.js";
import {
  ascendingKey,
  descendingKey,
  encodeBatch,
  encodeSnapshot,
  parseAscendingKey,
  parseDescendingKey,
  percentDecode,
  replayObject,
  SERVICE_UNIQUE_KEYS,
  WORKERD_LEADER_RECORD,
  WORKERD_LEGACY_LEADER_RECORD,
  type WorkerdFrame,
  type WorkerdLeaderRecord,
  type WorkerdNodeRecord,
  type WorkerdPage,
  workerdFacetPart,
  workerdNamespaceHash,
  workerdUniqueKey,
} from "./workerd-format.js";
import { compareUtf8 } from "./workerd-handoff.js";

/**
 * Objects stored as workerd's cluster stores them (workerd `server/cluster/`, format in
 * workerd-format.ts), so CellB and workerd instances share one bucket: an object written by
 * either is continued by the other once its owner released it (a clean stop) or its owner's
 * lease expired.
 *
 *   v1/nodes/<node>.json                  this node's lease, renewed every ttl/3
 *   v1/do/<ns>/<actor>/leader.json           claimed with the next epoch (conditional write),
 *                                         opened (`from` = epoch) once the session's snapshot is in
 *   v1/do/<ns>/<actor>/snapshot/<s>/<f>   the state a session starts from, and compactions
 *   v1/do/<ns>/<actor>/log/<s>/<end>      one batch per commit: each changed database's pages
 *
 * An object's databases are lanes, named as workerd names them: the root's `db`, facet `a`'s
 * `a/db`, its facet `b`'s `a/b/db` (names URI-encoded).
 * A commit is acknowledged once its batch is in the bucket and leader.json still names this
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
  /**
   * A store on this node's own persistent storage (beside the cells' SQLite files) that records,
   * per object this node released cleanly, the session and frame its local copy holds. Opening the
   * object again, here or after a restart, then keeps that copy instead of restoring it from the
   * bucket, if the bucket shows nobody wrote since (workerd skips the restore of an object it held
   * the same way, within a process). Without it, every open restores from the bucket.
   */
  localCopies?: ObjectStore;
  now?: () => number;
}

/** A database of an object: its lane number and size (no copy of it is kept in memory). */
interface Lane {
  n: number;
  pageSize: number;
  pageCount: number;
}
interface Obj {
  prefix: string;
  epoch: number;
  /** The session this epoch recovers (the last one opened; 0: none). */
  from: number;
  /** The claim's version of leader.json, for the opening write. */
  claimEtag: string;
  /** Set once the session is open (its snapshot in, leader.json naming it); what the root got. */
  opening?: Promise<Uint8Array | undefined | "keep">;
  opened: boolean;
  /** Facets' databases restored with the root, until each facet opens (then dropped). */
  pending: Map<string, Uint8Array>;
  /** A commit failed to reach the bucket: the local copy may be ahead of it. */
  failed: boolean;
  /** Frames committed here but not in the bucket yet: they go again with the next batch. */
  unsent: WorkerdFrame[];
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
/** This node's record now names another live instance: it is no longer this node's. */
class LeaseLost extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "LeaseLost";
  }
}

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
  objectsDirectory: "do";
  node: string;
  nodeAddress(node: string): Promise<string | undefined>;
  membership(): ClusterMembership;
  listedAddress(node: string): string | undefined;
  locate(cellKey: string): Promise<{ node: string; address: string } | undefined>;
  advertise(address: string): Promise<void>;
  flush(cellKey?: string): Promise<void>;
  close(): Promise<void>;
} {
  const now = opts.now ?? (() => Date.now());
  const ttl = opts.leaseTtlMs ?? 20_000;
  const compactAfter = opts.compactAfter ?? 64;
  const node = opts.node ?? randomHex(16);
  const uniqueKey = (cls: string) =>
    SERVICE_UNIQUE_KEYS[cls] ??
    (opts.uniqueKey ?? ((c: string) => workerdUniqueKey(opts.scriptName ?? "worker", c)))(cls);
  const instance = Number.parseInt(randomHex(6), 16);
  const V1 = "v1/";

  // ---- this node's lease
  let closed = false;
  let validUntil = 0;
  /** When this node's registration answered (workerd's `registered`), while its lease holds. */
  let registered: number | undefined;
  let writes = 0;
  let leaseEtag: string | undefined;
  let renew: ReturnType<typeof setTimeout> | undefined;
  let leaseReady: Promise<void> | undefined;
  let fenceAll = new AbortController();
  const leaseKey = `${V1}nodes/${node}.json`;
  /** Where peers reach this node (its cluster port), published in its record. */
  let address = opts.address ?? "127.0.0.1:1";
  /** The renewal on its way, if any (close() waits for it before its own write). */
  let renewing: Promise<void> = Promise.resolve();
  /**
   * Writes this node's record (workerd's registry): conditional on the version last written. A
   * write refused, or whose answer was lost, is settled by reading the record back: if it holds
   * this instance's latest write, it landed; another instance's record means this node lost it.
   */
  let leaseWrites: Promise<unknown> = Promise.resolve();
  /** One write of the record at a time: each is conditional on the version the last one wrote. */
  const putLease = (expires?: number, draining = false): Promise<void> => {
    const run = leaseWrites.then(
      () => writeLease(expires ?? now() + ttl, draining),
      () => writeLease(expires ?? now() + ttl, draining),
    );
    leaseWrites = run.catch(() => {});
    return run;
  };
  const writeLease = async (expires: number, draining: boolean) => {
    const write = ++writes;
    const record: WorkerdNodeRecord = {
      node,
      address,
      expires_ms: expires,
      instance,
      draining,
      write,
    };
    const t = now();
    const body = enc.encode(JSON.stringify(record));
    try {
      leaseEtag = await store.put(
        leaseKey,
        body,
        leaseEtag === undefined ? { ifNoneMatch: "*" } : { ifMatch: leaseEtag },
      );
    } catch (e) {
      const cur = await store.get(leaseKey).catch(() => undefined);
      const rec = cur ? (JSON.parse(dec.decode(cur.body)) as WorkerdNodeRecord) : undefined;
      if (cur && rec?.instance === instance && rec.write === write)
        leaseEtag = cur.etag; // landed
      else if (
        cur &&
        leaseEtag === undefined &&
        rec &&
        (rec.instance === instance || rec.expires_ms <= now())
      ) {
        // A record under this name from an earlier process, expired: this one takes it over.
        leaseEtag = await store.put(leaseKey, body, { ifMatch: cur.etag });
      } else if (cur && rec?.instance !== instance && rec?.expires_ms && rec.expires_ms > now())
        throw new LeaseLost(`node ${node}: another instance holds its record`, e);
      else throw e;
    }
    if (!draining) {
      // Registered when the first write answered, or the first after the lease did not hold: a
      // node peers may have judged dead joins again (workerd's `join`, after a restart).
      const answered = now();
      if (registered === undefined || answered >= validUntil) registered = answered;
      // Stop acknowledging well before the record expires (workerd: twice the clock skew
      // allowed), since another node may take the objects over at expiry.
      validUntil = t + ttl - Math.min(4_000, ttl / 4);
    }
  };
  const fence = (reason: unknown) => {
    validUntil = 0; // no claim and no write until a renewal lands
    registered = undefined;
    const was = fenceAll;
    fenceAll = new AbortController();
    was.abort(reason);
  };
  const ensureLease = () => {
    leaseReady ??= putLease().then(() => {
      const tick = () => {
        if (closed) return;
        renew = setTimeout(() => {
          renewing = putLease().then(tick, (e) => {
            // Lost to another instance: fenced now. Otherwise (the bucket unreachable) retry
            // until the lease nearly lapses, when authorized() stops writes by itself; a lapse
            // fences the objects, as workerd's keeper does.
            if (e instanceof LeaseLost || now() >= validUntil) fence(e);
            tick();
          });
        }, ttl / 3);
        (renew as { unref?: () => void }).unref?.();
      };
      tick();
    });
    leaseReady.catch(() => {
      leaseReady = undefined; // the next claim tries again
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

  /** A snapshot of `databases` (by lane name) at the session's current frame. */
  const snapshotOf = (o: Obj, databases: Map<string, Uint8Array>) => {
    const lanes: ({ name: string; bytes: Uint8Array } | undefined)[] = [];
    for (const [name, l] of o.lanes) {
      const bytes = databases.get(name);
      if (bytes) lanes[l.n] = { name, bytes };
    }
    return encodeSnapshot({ session: o.epoch, frame: o.next, lanes: [...lanes] });
  };
  /** The object's files of session `session` (keys relative to its prefix). */
  const sessionKeys = async (o: Obj, session: number) => {
    const s = descendingKey(session);
    return (await store.list(`${o.prefix}snapshot/${s}/`))
      .concat(await store.list(`${o.prefix}log/${s}/`))
      .map((k) => k.slice(o.prefix.length));
  };
  /** Session `session` replayed from the bucket: every database, in memory for the moment. */
  const replay = async (o: Obj, session: number) =>
    replayObject(
      session,
      async (k) => (await store.get(o.prefix + k))?.body,
      await sessionKeys(o, session),
    );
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
  const putSnapshot = async (o: Obj, databases: Map<string, Uint8Array>) => {
    const key = `${o.prefix}snapshot/${descendingKey(o.epoch)}/${descendingKey(o.next)}`;
    const bytes = await snapshotOf(o, databases);
    await store.put(key, bytes, { ifNoneMatch: "*" });
    const covered = o.files.filter((f) => f.frame <= o.next && f.key !== key).map((f) => f.key);
    o.files = [...o.files.filter((f) => f.frame > o.next), { key, frame: o.next }];
    o.batches = 0;
    o.logBytes = 0;
    o.imageBytes = bytes.length;
    remove(o, covered);
  };
  /**
   * Compaction: the session's state as one snapshot, from `image` (the root's database at the
   * current frame, when it is the only one) or else rebuilt from the bucket's files, as workerd
   * rebuilds it from its log; nothing of it stays in memory.
   */
  const compact = async (o: Obj, image?: Uint8Array) => {
    const single = o.lanes.size === 1 && o.lanes.has("db");
    const databases =
      image && single ? new Map([["db", image]]) : (await replay(o, o.epoch)).databases;
    await putSnapshot(o, databases);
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
  /** Uploads the unsent frames as one batch ending at the current frame. */
  const upload = async (o: Obj) => {
    if (!o.unsent.length) return;
    const end = o.next;
    const batchKey = `${o.prefix}log/${descendingKey(o.epoch)}/${ascendingKey(end)}`;
    const batch = await encodeBatch(o.unsent);
    await store.put(batchKey, batch, { ifNoneMatch: "*" });
    o.unsent = [];
    o.failed = false;
    o.files.push({ key: batchKey, frame: end });
    o.logBytes += batch.length;
  };
  /** leader.json still names our session (after an upload: workerd's acknowledgement rule). */
  const stillOurs = async (o: Obj) => {
    const cur = await readJson<WorkerdLeaderRecord>(`${o.prefix}${WORKERD_LEADER_RECORD}`);
    return !!cur && cur.value.node === node && cur.value.epoch === o.epoch;
  };

  const ownership: Lease = {
    async tryAcquire(cellKey) {
      await ensureLease();
      if (!authorized()) throw new Error(`node ${node}: lease lapsed; ${cellKey} is not claimed`);
      const prefix = await prefixOf(cellKey);
      const key = `${prefix}${WORKERD_LEADER_RECORD}`;
      const cur = await readJson<WorkerdLeaderRecord>(key);
      let claim: WorkerdLeaderRecord;
      let etag: string;
      try {
        const liveHolder = async (holder: string) => {
          if (!holder || holder === node) return false;
          const lease = await readJson<WorkerdNodeRecord>(`${V1}nodes/${holder}.json`);
          return !!lease && lease.value.expires_ms > now();
        };
        if (!cur) {
          // A bucket written before the rename: carry its object over, never start it empty
          // (its sessions would be lost, then pruned). The old record is advanced first, so
          // a node still reading own.json sees it was taken over.
          const legacyKey = `${prefix}${WORKERD_LEGACY_LEADER_RECORD}`;
          const legacy = await readJson<WorkerdLeaderRecord>(legacyKey);
          if (legacy) {
            if (await liveHolder(legacy.value.node)) return undefined; // a live owner
            claim = { node, epoch: legacy.value.epoch + 1, from: legacy.value.from };
            await store.put(legacyKey, enc.encode(JSON.stringify(claim)), {
              ifMatch: legacy.etag,
            });
          } else {
            claim = { node, epoch: 1, from: 0 };
          }
          etag = await store.put(key, enc.encode(JSON.stringify(claim)), { ifNoneMatch: "*" });
        } else {
          if (await liveHolder(cur.value.node)) return undefined; // a live owner
          // workerd's successor(): the next epoch, recovering the last one that opened.
          claim = { node, epoch: cur.value.epoch + 1, from: cur.value.from };
          etag = await store.put(key, enc.encode(JSON.stringify(claim)), { ifMatch: cur.etag });
        }
      } catch (e) {
        if (e instanceof PreconditionFailedError) return undefined; // another node won the race
        throw e;
      }
      // Claimed: the session opens with the first load (restore or reuse, then its snapshot).
      const o: Obj = {
        prefix,
        epoch: claim.epoch,
        from: claim.from,
        claimEtag: etag,
        opened: false,
        pending: new Map(),
        failed: false,
        unsent: [],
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
      objects.set(cellKey, o);
      const fenced = fenceAll.signal;
      const lost = o.lost;
      fenced.addEventListener("abort", () => lost.abort(fenced.reason), { once: true });
      return {
        name: cellKey,
        epoch: claim.epoch,
        lost: lost.signal,
        release: async () => {
          await o.opening?.catch(() => {});
          await o.chain.catch(() => {});
          objects.delete(cellKey);
          await o.cleaning;
          // A node whose lease lapsed (or was fenced) writes nothing more: another may own it now.
          if (lost.signal.aborted || !o.opened || !authorized()) return;
          // Frames not in the bucket yet go first; if they cannot, the object is not handed
          // over (its record keeps naming this node until the lease lapses, as after a crash).
          if (
            o.unsent.length &&
            !(await upload(o).then(
              () => true,
              () => false,
            ))
          )
            return;
          // workerd's clean stop: the session as one snapshot (from the final save's image, or
          // rebuilt from the bucket), then the record released.
          let folded = o.batches === 0;
          if (!folded)
            folded = await compact(o).then(
              () => true,
              () => false,
            );
          await o.cleaning;
          const rec = await readJson<WorkerdLeaderRecord>(key);
          if (rec?.value.node !== node || rec.value.epoch !== o.epoch) return;
          const released = await store
            .put(key, enc.encode(JSON.stringify({ node: "", epoch: o.epoch, from: o.epoch })), {
              ifMatch: rec.etag,
            })
            .then(
              () => true,
              () => false,
            );
          // This node's copy holds the session's last snapshot: a later open may keep it.
          if (released && folded && !o.failed && o.lanes.size <= 1)
            await opts.localCopies
              ?.put(
                copyKey(cellKey),
                enc.encode(JSON.stringify({ session: o.epoch, frame: o.next })),
              )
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
      lane = { n, pageSize, pageCount: 0 };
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
  /** Objects whose due alarm another live node owns: since when, and which owner. */
  const elsewhere = new Map<string, { owner: string; since: number }>();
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
      // Nodes with entries but no record: confirmed by reading their record now (one that
      // registered since the listing is not an orphan; workerd's `recorded`).
      const orphans: string[] = [];
      for (const n of await alarmIndex.nodes())
        if (
          !recorded.has(n) &&
          n !== node &&
          !(await store.get(`${V1}nodes/${n}.json`).catch(() => 1))
        )
          orphans.push(n);
      if (serving.length) await alarmIndex.adopt(serving, [...dead, ...orphans]);
      await alarmIndex.tidy();
      // An alarm due here for an object a live node elsewhere owns: that owner indexed it when
      // it opened the object, unless it died first; past a lease's grace the entry goes
      // (workerd's Index::elsewhere).
      for (const w of alarmIndex.wanted()) {
        if (w.at > t) continue;
        const k = `${w.namespace}/${w.actor}`;
        const own = await readJson<WorkerdLeaderRecord>(
          `${V1}do/${w.namespace}/${w.actor}/${WORKERD_LEADER_RECORD}`,
        );
        const owner = own?.value.node;
        const live =
          owner && owner !== node && records.some((r) => r.node === owner && r.expires_ms > t);
        if (!live) {
          elsewhere.delete(k);
          continue;
        }
        const seen = elsewhere.get(k);
        if (!seen || seen.owner !== owner) elsewhere.set(k, { owner, since: t });
        else if (t >= seen.since + ttl) {
          elsewhere.delete(k);
          await alarmIndex.arm(w.namespace, w.actor, undefined, null);
        }
      }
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
        await o.opening;
        if (!authorized())
          throw new Error(`${cellKey}: this node's lease has lapsed; the write is refused`);
        let pageSize: number;
        let pageCount: number;
        let pages: Map<number, Uint8Array>;
        const known = o.lanes.get(lane);
        const imageOf = async () =>
          typeof info.image === "function" ? await info.image() : info.image;
        if (info.pages && known) {
          ({ pageSize, pageCount, pages } = info.pages);
        } else {
          // A new database, or a driver that hooks no pages: every page of it.
          const image = await imageOf();
          if (!image) return;
          pageSize = pageSizeOf(image);
          pageCount = image.length / pageSize;
          pages = new Map();
          for (let p = 1; p <= pageCount; p++)
            pages.set(p, image.subarray((p - 1) * pageSize, p * pageSize));
        }
        if (known && pages.size === 0 && known.pageCount === pageCount) return;
        // With the frames an earlier, failed upload left (workerd stages from its last upload).
        o.unsent.push(...commitFrames(o, lane, pageSize, pageCount, pages));
        await upload(o);
        if (!(await stillOurs(o))) {
          const err = new Error(`${cellKey}: taken over by another node; the write is refused`);
          o.lost.abort(err);
          throw err;
        }
        // Compacted once the log since the snapshot outgrows it (workerd), or every compactAfter.
        // The batch is durable: a failed compaction does not fail the commit (the next one, or
        // the release, compacts again), as workerd compacts off the acknowledgement path.
        if (++o.batches >= compactAfter || (o.imageBytes > 0 && o.logBytes >= o.imageBytes))
          await (async () => {
            // The image may fail to read now (another event's transaction holds the file):
            // the snapshot is then rebuilt from the bucket.
            const image = lane === "db" ? await imageOf().catch(() => undefined) : undefined;
            await compact(o, image);
          })().catch((e) => console.warn(`${cellKey}: compaction failed, retried later: ${e}`));
      });
      o.chain = run.catch(() => {
        o.failed = true;
      });
      return run;
    },
    async save(cellKey: string, image: Uint8Array, _info: BackupInfo) {
      // (Only with every commit in the bucket: a snapshot must not run ahead of the log.)
      // The runtime's backup of an object whose root is its only database (its final one when
      // it closes): the session folds into a snapshot of it, with no download.
      const { root, lane } = splitCellKey(cellKey);
      const o = objects.get(root);
      if (!o || lane !== "db" || !o.opened || o.lanes.size !== 1) return;
      const run = o.chain.then(async () => {
        if (o.batches > 0 && !o.unsent.length && authorized()) await compact(o, image);
      });
      o.chain = run.catch(() => {});
      await run;
    },
    async load(cellKey: string, local?: () => Uint8Array | undefined) {
      const { root, lane } = splitCellKey(cellKey);
      const o = objects.get(root);
      if (!o) return undefined;
      if (lane === "db") {
        if (!o.opening) {
          o.opening = open(o, cellKey, local);
          o.opening.catch((e) => o.lost.abort(e));
        }
        if (!o.opened) return o.opening;
        // Open already (a database closed and reopened empty): the session's state now.
        await o.chain;
        const bytes = (await replay(o, o.epoch)).databases.get("db");
        return bytes?.length ? toRollback(bytes) : undefined;
      }
      await o.opening;
      const bytes = o.pending.get(lane);
      if (bytes) {
        o.pending.delete(lane);
        return toRollback(bytes);
      }
      if (!o.lanes.has(lane)) return undefined;
      await o.chain;
      const now = (await replay(o, o.epoch)).databases.get(lane);
      return now?.length ? toRollback(now) : undefined;
    },
  };

  /**
   * Opens the session an object was claimed for: from this node's own copy when the record of
   * its last clean release shows the bucket holds nothing newer (workerd keeps a dormant object's
   * file the same way), else restored from the session it recovers; then its opening snapshot,
   * then leader.json naming it open.
   */
  const open = async (
    o: Obj,
    cellKey: string,
    local?: () => Uint8Array | undefined,
  ): Promise<Uint8Array | undefined | "keep"> => {
    const copy = opts.localCopies
      ? await opts.localCopies.get(copyKey(cellKey)).catch(() => undefined)
      : undefined;
    // Gone before this node writes again: should it crash, its copy is not vouched for.
    if (copy) await opts.localCopies?.delete(copyKey(cellKey)).catch(() => {});
    let databases = new Map<string, Uint8Array>();
    let result: Uint8Array | undefined | "keep";
    const kept = copy && local ? await current(o, JSON.parse(dec.decode(copy.body))) : false;
    const image = kept ? local?.() : undefined;
    if (image?.length) {
      databases.set("db", image);
      o.lanes.set("db", {
        n: 0,
        pageSize: pageSizeOf(image),
        pageCount: image.length / pageSizeOf(image),
      });
      result = "keep";
    } else if (o.from) {
      const state = await replay(o, o.from);
      databases = state.databases;
      for (const [name, bytes] of databases) {
        const pageSize = bytes.length ? pageSizeOf(bytes) : 4096;
        o.lanes.set(name, {
          n: state.lanes.get(name) ?? o.lanes.size,
          pageSize,
          pageCount: bytes.length / pageSize,
        });
      }
      const root = databases.get("db");
      result = root?.length ? toRollback(root.slice()) : undefined;
      for (const [name, bytes] of databases) if (name !== "db") o.pending.set(name, bytes);
    }
    await putSnapshot(o, databases);
    const key = `${o.prefix}${WORKERD_LEADER_RECORD}`;
    const opened: WorkerdLeaderRecord = { node, epoch: o.epoch, from: o.epoch };
    try {
      o.ownEtag = await store.put(key, enc.encode(JSON.stringify(opened)), {
        ifMatch: o.claimEtag,
      });
    } catch (e) {
      throw e instanceof PreconditionFailedError
        ? new Error(`${cellKey}: taken over before its session opened`)
        : e;
    }
    o.opened = true;
    // The session is open: the ones before it are history.
    o.cleaning = o.cleaning.then(() => pruneOlder(o)).catch(() => {});
    return result;
  };
  /** Whether the bucket still holds exactly what this node's copy holds (`session`, `frame`). */
  const current = async (o: Obj, c: { session: number; frame: number }) => {
    if (o.from !== c.session) return false; // a later session opened since
    const keys = await sessionKeys(o, c.session);
    const snaps = keys.filter((k) => k.startsWith("snapshot/")).sort();
    const newest = snaps[0] ? parseDescendingKey(snaps[0].split("/")[2]) : -1;
    const later = keys.some(
      (k) => k.startsWith("log/") && parseAscendingKey(k.split("/")[2]) > c.frame,
    );
    return newest === c.frame && !later;
  };
  const copyKey = (cellKey: string) => `copies/${splitCellKey(cellKey).root}.json`;

  // ---- the cluster's membership, for what routes by it (workerd's `Cluster::membership`): from
  // the first call on, a listing of the nodes' records every 3/20 of a lease (workerd's
  // `interval_ms`, 3 s of 20), each bounded by a tenth of one (`list_timeout_ms`).
  let listing: readonly [number, readonly string[]] | undefined;
  let listed = new Map<string, WorkerdNodeRecord>();
  let listTimer: ReturnType<typeof setTimeout> | undefined;
  let listingStarted = false;
  const listRound = async () => {
    const t = now();
    let late = false;
    const round = (async () => {
      const keys = (await store.list(`${V1}nodes/`)).filter((k) => k.endsWith(".json"));
      // Read side by side, as workerd reads them; one that does not parse fails the round.
      const records = await Promise.all(
        keys.map(async (k) => {
          const o = await store.get(k);
          return o ? (JSON.parse(dec.decode(o.body)) as WorkerdNodeRecord) : undefined;
        }),
      );
      // Listings overlap: the latest started is kept; one that timed out is dropped.
      if (late || (listing && listing[0] > t)) return;
      const live = records.filter((r): r is WorkerdNodeRecord => !!r && r.expires_ms > t);
      listing = [t, live.map((r) => r.node).sort(compareUtf8)];
      listed = new Map(live.map((r) => [r.node, r]));
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      round,
      new Promise<void>((done) => {
        timer = setTimeout(done, ttl / 10);
      }),
    ])
      .catch(() => {})
      .finally(() => clearTimeout(timer));
    late = true;
  };
  const listLoop = async () => {
    if (closed) return;
    await listRound();
    if (closed) return;
    listTimer = setTimeout(() => void listLoop(), (ttl * 3) / 20);
    (listTimer as { unref?: () => void }).unref?.();
  };
  const membership = (): ClusterMembership => {
    if (!listingStarted && !closed) {
      listingStarted = true;
      // The membership is a registered node's: this one registers, as workerd's nodes do at start.
      void ensureLease().catch(() => {});
      void listLoop();
    }
    return { listing, registered, leaseUntil: validUntil, draining: closed };
  };

  /** A live node's address, from its record (undefined: no live record). */
  const nodeAddress = async (peer: string) => {
    const rec = await readJson<WorkerdNodeRecord>(`${V1}nodes/${peer}.json`);
    // A draining owner still serves what it owns until it hands it off (workerd routes there).
    return rec && rec.value.expires_ms > now() ? rec.value.address : undefined;
  };

  return {
    format: "workerd",
    // A node of workerd's cluster keeps its objects in the data directory's `do/`.
    objectsDirectory: "do",
    node,
    nodeAddress,
    /**
     * What this node knows of the cluster's membership (workerd's `Cluster::membership`): the
     * latest listing that succeeded (when it started, and the live nodes it found, this one
     * included, sorted), when this node's registration answered, and until when its lease holds
     * as peers may judge it. The first call registers this node and starts the listings.
     */
    membership,
    /** Where node `peer` listens, while the latest listing has it live (workerd's `address`). */
    listedAddress(peer: string): string | undefined {
      const r = listed.get(peer);
      return r && r.expires_ms > now() ? r.address : undefined;
    },
    /** The live node other than this one that owns the object, and where to reach it. */
    async locate(cellKey: string): Promise<{ node: string; address: string } | undefined> {
      const prefix = await prefixOf(splitCellKey(cellKey).root);
      const own = await readJson<WorkerdLeaderRecord>(`${prefix}${WORKERD_LEADER_RECORD}`);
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
    /** workerd's services' objects, as its cluster keeps them: `v1/services/<path>/`. */
    services: { store, prefix: "v1/services/" },
    /** Whether this node's lease holds now, short of its end by the margin (`validUntil`). */
    authorized,
    /** Whether the bucket holds the object: its leader record or storage, by any node. */
    async holds(cellKey: string) {
      const prefix = await prefixOf(splitCellKey(cellKey).root);
      return (await store.list(prefix, { limit: 1 })).length > 0;
    },
    async flush(cellKey?: string) {
      const os = cellKey
        ? [objects.get(splitCellKey(cellKey).root)].filter((o): o is Obj => !!o)
        : [...objects.values()];
      await Promise.all(os.map((o) => o.chain.then(() => o.cleaning)));
    },
    async close() {
      closed = true;
      if (renew) clearTimeout(renew);
      if (listTimer) clearTimeout(listTimer);
      validUntil = 0;
      // A renewal on its way would land after the final write and keep the record live.
      await renewing.catch(() => {});
      await Promise.all([...objects.values()].map((o) => o.opening?.catch(() => {})));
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
