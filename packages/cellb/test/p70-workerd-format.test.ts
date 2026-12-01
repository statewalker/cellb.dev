import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deserialize } from "node:v8";
import { describe, expect, it } from "vitest";
import {
  ascendingKey,
  decodeBatch,
  decodeSnapshot,
  descendingKey,
  encodeBatch,
  encodeSnapshot,
  gunzip,
  parseAscendingKey,
  parseDescendingKey,
  percentDecode,
  replayObject,
  type WorkerdFrame,
  workerdActorIdFromName,
  workerdFacetPart,
  workerdNamespaceHash,
  workerdObjectPrefix,
} from "../src/bucket/workerd-format.js";
import { facetSegment } from "../src/core/object-host.js";

// Recorded from workerd 2026-11-29 in cluster mode on RustFS (statewalker/cellb.dev#269): the
// object `alice` of class Counter in script `b` after 11 increments, as its newest session left
// it in the bucket: the session's opening snapshot and three log batches.
const fixture = (name: string) =>
  new Uint8Array(
    readFileSync(new URL(`./fixtures/workerd-cluster/alice/${name}`, import.meta.url)),
  );

const dir = mkdtempSync(join(tmpdir(), "p70-"));
let files = 0;
function kvValue(db: Uint8Array, key: string): unknown {
  const path = join(dir, `${files++}.sqlite`);
  writeFileSync(path, db);
  const d = new DatabaseSync(path, { readOnly: true });
  const row = d.prepare("SELECT value FROM _cf_KV WHERE key = ?").get(key) as { value: Uint8Array };
  d.close();
  return deserialize(Buffer.from(row.value));
}

describe("P70 workerd's cluster format", () => {
  it("numbers its keys as workerd does", () => {
    expect([0, 1, 2, 15, 16, 0x1234].map(ascendingKey)).toEqual([
      "a0",
      "a1",
      "a2",
      "af",
      "b10",
      "d1234",
    ]);
    expect([0, 1, 2, 15, 16].map(descendingKey)).toEqual(["zf", "ze", "zd", "z0", "yef"]);
    for (const n of [0, 1, 2, 15, 16, 255, 0x1234, 2 ** 32 - 1]) {
      expect(parseAscendingKey(ascendingKey(n))).toBe(n);
      expect(parseDescendingKey(descendingKey(n))).toBe(n);
    }
    // Sorting by key sorts ascending numbers up and descending numbers down.
    const nums = [0, 1, 9, 10, 15, 16, 255, 256, 4096];
    expect(nums.map(ascendingKey).sort()).toEqual(nums.map(ascendingKey));
    expect(nums.map(descendingKey).sort()).toEqual([...nums].reverse().map(descendingKey));
  });

  it("addresses objects as workerd does", async () => {
    expect(await workerdNamespaceHash("b-Counter")).toBe("atFeDIWEdPyfZq1_IsdNsQ");
    expect(await workerdActorIdFromName("b-Counter", "alice")).toBe(
      "dca20044531f411dba123ded8d652bb04fb7f74fd67b2b347500a7eed153bf7f",
    );
    expect(await workerdActorIdFromName("c-Counter", "alice")).toBe(
      "da9288f2fcb80294063152c953a98d51a43012a09cbe07c0e8821f1671f60d30",
    );
    expect(await workerdObjectPrefix("b-Counter", "dca2")).toBe("do/atFeDIWEdPyfZq1_IsdNsQ/dca2/");
  });

  it("reads a snapshot workerd wrote", async () => {
    const snap = await decodeSnapshot(fixture("snapshot-zd-zf.gz"));
    expect(snap.session).toBe(2);
    expect(snap.frame).toBe(0);
    expect(snap.lanes).toEqual([{ name: "db", kind: "sqlite", databaseSize: 8192 }]);
    expect(snap.databases.get(0)?.length).toBe(8192);
    expect(kvValue(snap.databases.get(0) as Uint8Array, "n")).toBe(8);
  });

  it("reads log batches workerd wrote", async () => {
    const frames = await decodeBatch(fixture("log-zd-a1.gz"));
    expect(frames).toHaveLength(1);
    const [f] = frames;
    expect(f).toMatchObject({
      session: 2,
      sequence: 0,
      lane: 0,
      kind: "pages",
      first: 0,
      commit: 2,
    });
    expect(f.kind === "pages" && f.pages.map((p) => [p.number, p.data.length])).toEqual([
      [2, 4096],
    ]);
  });

  it("replays an object's session to the state workerd served", async () => {
    const files = new Map<string, Uint8Array>([
      ["snapshot/zd/zf", fixture("snapshot-zd-zf.gz")],
      ["log/zd/a1", fixture("log-zd-a1.gz")],
      ["log/zd/a2", fixture("log-zd-a2.gz")],
      ["log/zd/a3", fixture("log-zd-a3.gz")],
    ]);
    const state = await replayObject(2, (key) => files.get(key), [...files.keys()]);
    expect(state.next).toBe(3);
    expect([...state.databases.keys()]).toEqual(["db"]);
    expect(kvValue(state.databases.get("db") as Uint8Array, "n")).toBe(11);
  });

  it("numbers a frame's kind as Cap'n Proto does: by its first field's ordinal", async () => {
    const page = new Uint8Array(8).fill(1);
    const kinds: [WorkerdFrame, number][] = [
      [{ session: 1, sequence: 0, lane: 0, kind: "newLane", name: "db" }, 0],
      [{ session: 1, sequence: 1, lane: 0, kind: "deleteLane" }, 1],
      [{ session: 1, sequence: 2, lane: 0, kind: "initialize", image: page }, 5],
      [{ session: 1, sequence: 3, lane: 0, kind: "pages", first: 3, commit: 1, pages: [] }, 8],
    ];
    for (const [frame, tag] of kinds) {
      const raw = await gunzip(await encodeBatch([frame]));
      // Stream header (8 bytes), root pointer (8), data word 1 (session, sequence), then the
      // tag: u16 slot 6 of the struct, bytes 12–13 of its data.
      expect(new DataView(raw.buffer, raw.byteOffset).getUint16(8 + 8 + 12, true)).toBe(tag);
    }
  });

  it("writes snapshots and batches it reads back the same", async () => {
    const db = fixture("snapshot-zd-zf.gz");
    const image = (await decodeSnapshot(db)).databases.get(0) as Uint8Array;
    const facet = new Uint8Array(4096).fill(7);
    const snap = await encodeSnapshot({
      session: 5,
      frame: 3,
      lanes: [
        { name: "db", bytes: image },
        { name: "a/db", bytes: facet },
      ],
    });
    const back = await decodeSnapshot(snap);
    expect(back).toMatchObject({ session: 5, frame: 3 });
    expect(back.lanes.map((l) => [l.name, l.databaseSize])).toEqual([
      ["db", 8192],
      ["a/db", 4096],
    ]);
    expect(back.databases.get(1)).toEqual(facet);

    const page = new Uint8Array(4096).fill(9);
    const batch = await encodeBatch([
      { session: 5, sequence: 3, lane: 2, kind: "newLane", name: "b/db" },
      { session: 5, sequence: 4, lane: 2, kind: "initialize", image: facet },
      {
        session: 5,
        sequence: 5,
        lane: 0,
        kind: "pages",
        first: 5,
        commit: 3,
        pages: [{ number: 3, data: page }],
      },
      { session: 5, sequence: 6, lane: 1, kind: "deleteLane" },
    ]);
    const frames = await decodeBatch(batch);
    expect(frames.map((f) => [f.sequence, f.lane, f.kind])).toEqual([
      [3, 2, "newLane"],
      [4, 2, "initialize"],
      [5, 0, "pages"],
      [6, 1, "deleteLane"],
    ]);
    expect(frames[0]).toMatchObject({ name: "b/db" });
    expect(frames[1].kind === "initialize" && frames[1].image).toEqual(facet);
    expect(frames[2]).toMatchObject({ first: 5, commit: 3 });
    expect(frames[2].kind === "pages" && frames[2].pages[0].data).toEqual(page);
  });

  it("names facet lanes as workerd does, from cell keys that stay one file per facet", () => {
    // workerd cluster/log.rs facet_prefix: A-Za-z0-9-_.~ kept, every other byte %XX.
    expect(workerdFacetPart("child box")).toBe("child%20box/");
    expect(workerdFacetPart("a-b_c.d~e")).toBe("a-b_c.d~e/");
    expect(workerdFacetPart("é/x")).toBe("%C3%A9%2Fx/");
    for (const name of ["child box", "a-b_c.d~e", "é/x", "a_20b", "%41"]) {
      const seg = facetSegment(name, "workerd");
      expect(seg).toMatch(/^[A-Za-z0-9%]*$/);
      expect(percentDecode(seg)).toBe(name);
    }
    // The cell's file name maps [^\w.-] to "_": distinct facets keep distinct files.
    const file = (n: string) => facetSegment(n, "workerd").replace(/[^\w.-]/g, "_");
    expect(file("a b")).not.toBe(file("a_20b"));
    expect(facetSegment("child")).toMatch(/^[0-9a-f]{32}$/); // celld's: a hash
  });

  it("replays workerd's merged batches: one frame per database for a run of commits", async () => {
    // workerd uploads several commits as one batch (log::merge): per lane, one pages frame
    // whose range first..=sequence spans the run, the same range for every lane in it.
    const page = (n: number, fill: number) => ({ number: n, data: new Uint8Array(512).fill(fill) });
    const files = new Map<string, Uint8Array>([
      [
        "log/zf/a1",
        await encodeBatch([
          {
            session: 0,
            sequence: 0,
            lane: 0,
            kind: "newLane",
            name: "db",
            laneKind: "sqlitePages",
          },
        ]),
      ],
      [
        "log/zf/a4",
        await encodeBatch([
          {
            session: 0,
            sequence: 1,
            lane: 1,
            kind: "newLane",
            name: "a/db",
            laneKind: "sqlitePages",
          },
          // commits 2..=3 merged: lane 0 and lane 1 each get one frame with that range
          {
            session: 0,
            sequence: 3,
            lane: 0,
            kind: "pages",
            first: 2,
            commit: 1,
            pages: [page(1, 7)],
          },
          {
            session: 0,
            sequence: 3,
            lane: 1,
            kind: "pages",
            first: 2,
            commit: 1,
            pages: [page(1, 8)],
          },
        ]),
      ],
      [
        "log/zf/a5",
        await encodeBatch([
          // a frame the run above already covers is skipped
          {
            session: 0,
            sequence: 3,
            lane: 0,
            kind: "pages",
            first: 3,
            commit: 1,
            pages: [page(1, 1)],
          },
          {
            session: 0,
            sequence: 4,
            lane: 0,
            kind: "pages",
            first: 4,
            commit: 1,
            pages: [page(1, 9)],
          },
        ]),
      ],
    ]);
    const state = await replayObject(0, (k) => files.get(k), [...files.keys()]);
    expect(state.next).toBe(5);
    expect(state.databases.get("db")?.[0]).toBe(9);
    expect(state.databases.get("a/db")?.[0]).toBe(8);

    // A run that starts past the next frame: frames are missing.
    const gap = new Map([
      [
        "log/zf/a3",
        await encodeBatch([
          {
            session: 0,
            sequence: 2,
            lane: 0,
            kind: "pages",
            first: 1,
            commit: 1,
            pages: [page(1, 1)],
          },
        ]),
      ],
    ]);
    await expect(replayObject(0, (k) => gap.get(k), [...gap.keys()])).rejects.toThrow(/missing/);
  });
});
