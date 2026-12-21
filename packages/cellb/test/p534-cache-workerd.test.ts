import type { FilesApi } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import {
  CacheDirectory,
  entryName,
  HeaderList,
  httpDateMs,
  lifetime,
  MAX_ENTRY,
  notModified,
  parseHead,
  parseRanges,
  parseRecord,
  recordHead,
} from "../src/bindings/cache-directory.js";

// The Cache API as `workerd serve` keeps it (statewalker/cellb.dev#534): workerd's `cache`
// service (server/services/cache.rs), the backend its `caches` speak to. These are workerd's own
// tests of that service (cache-test.rs), then the service over a FilesApi: what a put stores,
// for how long, and how a match answers. The conformance scenarios `cache-api*` check the API
// against workerd serve's recordings.

const NOW = 1_700_000_000_000n;
const date = (ms: bigint) => new Date(Number(ms)).toUTCString();
const utf8 = (s: string) => new TextEncoder().encode(s);
const headers = (pairs: [string, string][]) => new HeaderList(pairs);
/** The lifetime of a 200 with `pairs`, put at `NOW` without `Authorization`. */
const ttl = (pairs: [string, string][]) => lifetime(200, headers(pairs), false, NOW);
const DAY_MS = 24n * 3600n * 1000n;

describe("workerd's cache service, its pure parts (cache-test.rs)", () => {
  it("a lifetime is s-maxage or max-age, less Age", () => {
    expect(ttl([["cache-control", "max-age=3600"]])).toBe(3_600_000n);
    expect(ttl([["cache-control", "s-maxage=1, max-age=10"]])).toBe(1000n);
    expect(
      ttl([
        ["cache-control", "max-age=10"],
        ["age", "4"],
      ]),
    ).toBe(6000n);
    expect(
      ttl([
        ["cache-control", "max-age=10"],
        ["age", "40"],
      ]),
    ).toBe(0n);
    expect(ttl([["cache-control", 'max-age="10s"']])).toBe(10_000n);
    expect(ttl([["cache-control", "max-age"]])).toBe(0n);
    expect(ttl([["cache-control", "max-age=60, no-cache"]])).toBe(0n);
  });

  it("a lifetime is Expires less Date, else a tenth since Last-Modified", () => {
    const at = (ms: bigint) => date(NOW - ms);
    expect(
      ttl([
        ["date", at(5000n)],
        ["expires", at(3000n)],
      ]),
    ).toBe(2000n);
    // Without a Date, from when it was put.
    expect(ttl([["expires", date(NOW + 2000n)]])).toBe(2000n);
    expect(ttl([["expires", at(2000n)]])).toBe(0n);
    expect(ttl([["expires", "0"]])).toBe(0n);
    const modified = at(20_000n);
    expect(
      ttl([
        ["date", date(NOW)],
        ["last-modified", modified],
      ]),
    ).toBe(2000n);
    expect(ttl([["last-modified", modified]])).toBe(2000n);
    expect(
      ttl([
        ["last-modified", modified],
        ["cache-control", "immutable"],
      ]),
    ).toBe(DAY_MS);
    // No freshness information: a 200 is stored for no time.
    expect(ttl([])).toBe(0n);
    expect(
      ttl([
        ["pragma", "no-cache"],
        ["expires", date(NOW + 2000n)],
      ]),
    ).toBe(0n);
  });

  it("some responses are not stored", () => {
    const hour: [string, string] = ["cache-control", "max-age=3600"];
    expect(ttl([["cache-control", "private"]])).toBeUndefined();
    expect(ttl([["cache-control", "no-store, max-age=60"]])).toBeUndefined();
    expect(ttl([hour, ["set-cookie", "key=value"]])).toBeUndefined();
    // A status http-cache-semantics does not know, or does not store without freshness
    // information.
    const status = (s: number, pairs: [string, string][]) =>
      lifetime(s, headers(pairs), false, NOW);
    expect(status(500, [hour])).toBeUndefined();
    expect(status(206, [])).toBeUndefined();
    expect(status(302, [hour])).toBe(3_600_000n);
    expect(status(404, [])).toBe(0n);
    // A put with Authorization, unless the response is public or similar.
    expect(lifetime(200, headers([hour]), true, NOW)).toBeUndefined();
    const pub: [string, string] = ["cache-control", "public, max-age=60"];
    expect(lifetime(200, headers([pub]), true, NOW)).toBe(60_000n);
  });

  it("stored headers drop hop-by-hop ones and private cookies", () => {
    const stored = headers([
      ["cache-control", "max-age=60, private=set-cookie"],
      ["set-cookie", "key=value"],
      ["transfer-encoding", "chunked"],
      ["connection", "X-Hop"],
      ["x-hop", "1"],
      ["x-kept", "2"],
    ]);
    expect(lifetime(200, stored, false, NOW)).toBe(60_000n);
    expect(stored.entries).toEqual([
      ["cache-control", "max-age=60"],
      ["x-kept", "2"],
    ]);
    const bare = headers([
      ["cache-control", "private=set-cookie"],
      ["expires", date(NOW)],
    ]);
    expect(lifetime(200, bare, false, NOW)).toBe(0n);
    expect(bare.has("cache-control")).toBe(false);
  });

  it("ranges parse as Miniflare parses them", () => {
    const ranges = (header: string) => parseRanges(header, 10);
    expect(ranges("bytes=2-4")).toEqual([[2, 4]]);
    expect(ranges("bytes=-3")).toEqual([[7, 9]]);
    expect(ranges("bytes=5-")).toEqual([[5, 9]]);
    expect(ranges("bytes=0-100")).toEqual([[0, 9]]);
    expect(ranges("bytes=1-3,5-6")).toEqual([
      [1, 3],
      [5, 6],
    ]);
    expect(ranges(" BYTES = 1 - 3 , 5-")).toEqual([
      [1, 3],
      [5, 9],
    ]);
    // The whole body.
    for (const header of ["bytes=", "bytes=-10", "bytes=-0"]) expect(ranges(header)).toEqual([]);
    for (const header of [
      "bytes=15-",
      "bytes=10-",
      "bytes=4-2",
      "bytes=-",
      "bytes=a-b",
      "bytes=+1-2",
      "items=0-1",
      "0-1",
    ])
      expect(ranges(header), header).toBeUndefined();
    expect(parseRanges("bytes=0-", 0)).toBeUndefined();
  });

  it("conditionals match weak entity tags and IMF dates", () => {
    const stored = headers([
      ["etag", '"thing"'],
      ["last-modified", "Tue, 13 Sep 2022 12:00:00 GMT"],
    ]);
    const ifNoneMatch = (v: string) => notModified(v, undefined, stored);
    expect(ifNoneMatch('"thing"')).toBe(true);
    expect(ifNoneMatch('   W/"thing"      ')).toBe(true);
    expect(ifNoneMatch('"not the thing"')).toBe(false);
    expect(ifNoneMatch('"not the thing",    "thing"    , W/"still not"')).toBe(true);
    expect(ifNoneMatch("*")).toBe(true);
    expect(ifNoneMatch("    *   ")).toBe(true);
    expect(notModified("*", undefined, new HeaderList())).toBe(false);
    const ifModifiedSince = (v: string) => notModified(undefined, v, stored);
    expect(ifModifiedSince("Tue, 13 Sep 2022 11:00:00 GMT")).toBe(false);
    expect(ifModifiedSince("Tue, 13 Sep 2022 12:00:00 GMT")).toBe(true);
    expect(ifModifiedSince("Tue, 13 Sep 2022 13:00:00 GMT")).toBe(true);
    expect(ifModifiedSince("13 Sep 2022 13:00:00 GMT")).toBe(false);
  });

  it("HTTP dates are read as the httpdate crate reads them", () => {
    const at = 1663070400000n; // Tue, 13 Sep 2022 12:00:00 GMT
    expect(httpDateMs("Tue, 13 Sep 2022 12:00:00 GMT")).toBe(at);
    expect(httpDateMs("Tuesday, 13-Sep-22 12:00:00 GMT")).toBe(at);
    expect(httpDateMs("Tue Sep 13 12:00:00 2022")).toBe(at);
    expect(httpDateMs("Sun Nov  6 08:49:37 1994")).toBe(784111777000n);
    expect(httpDateMs("  Tue, 13 Sep 2022 12:00:00 GMT\t")).toBe(at);
    // The weekday must be the date's, the date real, the zone GMT.
    expect(httpDateMs("Wed, 13 Sep 2022 12:00:00 GMT")).toBeUndefined();
    expect(httpDateMs("Thu, 31 Feb 2022 12:00:00 GMT")).toBeUndefined();
    expect(httpDateMs("Tue, 13 Sep 2022 12:00:00 UTC")).toBeUndefined();
    expect(httpDateMs("Tue, 13 Sep 1969 12:00:00 GMT")).toBeUndefined();
    expect(httpDateMs("0")).toBeUndefined();
  });

  it("heads parse strictly", () => {
    expect(parseHead(utf8("HTTP/1.1 200 OK\r\nA: b \r\nc:d"))).toEqual({
      status: 200,
      text: "OK",
      headers: headers([
        ["a", "b"],
        ["c", "d"],
      ]),
    });
    expect(parseHead(utf8("HTTP/1.1 204"))).toEqual({
      status: 204,
      text: "",
      headers: new HeaderList(),
    });
    for (const head of [
      "HTTP/1.1 2000 OK",
      "HTTP/1.1 OK",
      "HTP/1.1 200 OK",
      "HTTP/1.1 200 OK\r\nno colon",
      "HTTP/1.1 200 OK\r\nbad name: x",
    ])
      expect(parseHead(utf8(head)), head).toBeUndefined();
  });

  it("a record is its expiry, then the response head", () => {
    const stored = headers([
      ["content-type", "text/plain"],
      ["x", "1"],
      ["x", "2"],
    ]);
    const head = recordHead(NOW, { status: 404, text: "Not Found", headers: stored });
    const text = new TextDecoder().decode(head);
    expect(text).toBe(
      "1700000000000\r\nHTTP/1.1 404 Not Found\r\ncontent-type: text/plain\r\nx: 1\r\nx: 2\r\n\r\n",
    );
    const end = head.length - 4;
    expect(parseRecord(head.subarray(0, end), NOW - 1n)).toEqual({
      status: 404,
      text: "Not Found",
      headers: stored,
    });
    expect(parseRecord(head.subarray(0, end), NOW)).toBeUndefined();
    expect(parseRecord(utf8("soon\r\nHTTP/1.1 200 OK"), 0n)).toBeUndefined();
  });

  it("keys are the namespace and the cf.cacheKey or URL", () => {
    const key = "282a35d7a0da6ae48eee116ad6193fa861bd88958a4c38a8042f6712ed9474f7";
    expect(entryName(new Uint8Array(0), utf8("http://a/"))).toBe(`default/${key}`);
    // The name decoded: `a b`.
    const cache = "c8687a08aa5d6ed2044328fa6a697ab8e96dc34291e8c2034ae8c38e6fcc6d65";
    expect(entryName(utf8("a b"), utf8("http://a/"))).toBe(`${cache}/${key}`);
  });
});

// =======================================================================================

/** A payload: a response serialized as HTTP/1.1, as workerd's `caches` put it. */
function payload(head: string, body: string | Uint8Array = ""): AsyncIterable<Uint8Array> {
  const bytes = typeof body === "string" ? utf8(body) : body;
  return (async function* () {
    yield utf8(head);
    if (bytes.length) yield bytes;
  })();
}

async function text(stream: ReadableStream<Uint8Array> | null): Promise<string | null> {
  if (!stream) return null;
  return new Response(stream).text();
}

async function fileText(files: FilesApi, path: string): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of files.read(path)) chunks.push(chunk);
  return Buffer.concat(chunks).toString("latin1");
}

const URL_KEY = entryName(new Uint8Array(0), utf8("https://example.com/a"));

describe("workerd's cache service over a FilesApi", () => {
  const setup = () => {
    const files = new MemFilesApi();
    const clock = { now: Number(NOW) };
    const cache = new CacheDirectory(files, { now: () => clock.now });
    return { files, clock, cache };
  };

  it("keeps a put, as a record in <root>/<cache>/<key>, until it expires", async () => {
    const { files, clock, cache } = setup();
    const head =
      "HTTP/1.1 200 OK\r\nCache-Control: max-age=10\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\n";
    expect(await cache.put(URL_KEY, payload(head, "hello"))).toBe(204);
    expect(await fileText(files, `/cache/${URL_KEY}`)).toBe(
      `${NOW + 10_000n}\r\nHTTP/1.1 200 OK\r\ncache-control: max-age=10\r\ncontent-type: text/plain\r\ncontent-length: 5\r\n\r\nhello`,
    );
    const hit = await cache.get(URL_KEY);
    expect(hit?.status).toBe(200);
    expect(hit?.text).toBe("OK");
    expect(hit?.headers.entries).toEqual([
      ["cache-control", "max-age=10"],
      ["content-type", "text/plain"],
      ["content-length", "5"],
      ["cf-cache-status", "HIT"],
    ]);
    expect(await text(hit?.body ?? null)).toBe("hello");
    clock.now += 9_999;
    expect((await cache.get(URL_KEY))?.status).toBe(200);
    clock.now += 1;
    expect(await cache.get(URL_KEY)).toBeUndefined();
    // An expired entry is removed when read.
    expect(await files.exists(`/cache/${URL_KEY}`)).toBe(false);
  });

  it("refuses what workerd refuses: 413 not stored, 400 a head that does not parse", async () => {
    const { files, cache } = setup();
    const put = (head: string, body = "", authorization = false) =>
      cache.put(URL_KEY, payload(head, body), authorization);
    expect(await put("HTTP/1.1 200 OK\r\nCache-Control: no-store\r\n\r\n")).toBe(413);
    expect(await put("HTTP/1.1 200 OK\r\nCache-Control: private\r\n\r\n")).toBe(413);
    expect(
      await put("HTTP/1.1 200 OK\r\nCache-Control: max-age=60\r\nSet-Cookie: a=b\r\n\r\n"),
    ).toBe(413);
    expect(await put("HTTP/1.1 500 Oops\r\nCache-Control: max-age=60\r\n\r\n")).toBe(413);
    expect(await put("HTTP/1.1 200 OK\r\nCache-Control: max-age=60\r\n\r\n", "", true)).toBe(413);
    expect(
      await put(
        `HTTP/1.1 200 OK\r\nCache-Control: max-age=60\r\nContent-Length: ${MAX_ENTRY + 1}\r\n\r\n`,
      ),
    ).toBe(413);
    expect(await put("HTTP/1.1 200 OK\r\nCache-Control max-age=60\r\n\r\n")).toBe(400);
    expect(await put("no head at all")).toBe(400);
    // A body that is not its Content-Length.
    expect(
      await put(
        "HTTP/1.1 200 OK\r\nCache-Control: max-age=60\r\nContent-Length: 3\r\n\r\n",
        "four",
      ),
    ).toBe(400);
    expect(
      await put("HTTP/1.1 200 OK\r\nCache-Control: max-age=60\r\nContent-Length: x\r\n\r\n", "x"),
    ).toBe(400);
    expect(await cache.get(URL_KEY)).toBeUndefined();
    expect([...(await listAll(files))]).toEqual([]);
  });

  it("refuses a body past 512 MiB, and keeps no draft", async () => {
    const written: string[] = [];
    const removed: string[] = [];
    // Files that count what is written without keeping it.
    const files = {
      async write(path: string, content: AsyncIterable<Uint8Array>) {
        written.push(path);
        for await (const _ of content);
      },
      async remove(path: string) {
        removed.push(path);
        return true;
      },
    } as unknown as FilesApi;
    const cache = new CacheDirectory(files);
    const chunk = new Uint8Array(64 * 1024 * 1024);
    let sent = 0;
    const big = (async function* () {
      yield utf8("HTTP/1.1 200 OK\r\nCache-Control: max-age=60\r\n\r\n");
      for (let i = 0; i < 10; i++) {
        sent++;
        yield chunk;
      }
    })();
    expect(await cache.put(URL_KEY, big)).toBe(413);
    // The rest of the body read, as workerd drains a body it refuses.
    expect(sent).toBe(10);
    expect(written).toHaveLength(1);
    expect(removed).toEqual(written);
  });

  it("a put fresh for no time deletes the entry", async () => {
    const { cache } = setup();
    expect(
      await cache.put(URL_KEY, payload("HTTP/1.1 200 OK\r\nCache-Control: max-age=60\r\n\r\n")),
    ).toBe(204);
    expect(await cache.put(URL_KEY, payload("HTTP/1.1 200 OK\r\n\r\n", "x"))).toBe(204);
    expect(await cache.get(URL_KEY)).toBeUndefined();
  });

  it("a purge says whether a fresh entry was there", async () => {
    const { files, clock, cache } = setup();
    expect(await cache.purge(URL_KEY)).toBe(false);
    await cache.put(URL_KEY, payload("HTTP/1.1 200 OK\r\nCache-Control: max-age=1\r\n\r\n"));
    expect(await cache.purge(URL_KEY)).toBe(true);
    expect(await cache.purge(URL_KEY)).toBe(false);
    await cache.put(URL_KEY, payload("HTTP/1.1 200 OK\r\nCache-Control: max-age=1\r\n\r\n"));
    clock.now += 1000;
    expect(await cache.purge(URL_KEY)).toBe(false);
    expect(await files.exists(`/cache/${URL_KEY}`)).toBe(false);
  });

  it("answers ranges, conditionals, and a corrupt entry as a miss", async () => {
    const { files, cache } = setup();
    const head =
      'HTTP/1.1 200 OK\r\nCache-Control: max-age=60\r\nContent-Type: text/plain\r\nETag: "v1"\r\nLast-Modified: Tue, 13 Sep 2022 12:00:00 GMT\r\n\r\n';
    await cache.put(URL_KEY, payload(head, "0123456789"));
    const one = await cache.get(URL_KEY, { range: "bytes=2-4" });
    expect([one?.status, one?.text]).toEqual([206, "Partial Content"]);
    expect(one?.headers.get("content-range")).toBe("bytes 2-4/10");
    expect(one?.headers.get("content-length")).toBe("3");
    expect(await text(one?.body ?? null)).toBe("234");
    const several = await cache.get(URL_KEY, { range: "bytes=0-1,-2" });
    const type = several?.headers.get("content-type") ?? "";
    const boundary = /^multipart\/byteranges; boundary=(workerd-boundary-[0-9a-f]{32})$/.exec(
      type,
    )?.[1];
    expect(boundary).toBeDefined();
    const body = await text(several?.body ?? null);
    expect(body).toBe(
      `--${boundary}\r\nContent-Type: text/plain\r\nContent-Range: bytes 0-1/10\r\n\r\n01\r\n` +
        `--${boundary}\r\nContent-Type: text/plain\r\nContent-Range: bytes 8-9/10\r\n\r\n89\r\n` +
        `--${boundary}--`,
    );
    expect(several?.headers.get("content-length")).toBe(`${body?.length}`);
    const unsatisfiable = await cache.get(URL_KEY, { range: "bytes=20-" });
    expect([unsatisfiable?.status, unsatisfiable?.text]).toEqual([416, "Range Not Satisfiable"]);
    expect(unsatisfiable?.headers.get("content-range")).toBe("bytes */10");
    expect(unsatisfiable?.headers.has("content-length")).toBe(false);
    expect(await text(unsatisfiable?.body ?? null)).toBe("");
    const notModified = await cache.get(URL_KEY, { ifNoneMatch: 'W/"v1"' });
    expect([notModified?.status, notModified?.body]).toEqual([304, null]);
    expect(notModified?.headers.has("content-length")).toBe(false);
    const since = await cache.get(URL_KEY, { ifModifiedSince: "Tue, 13 Sep 2022 12:00:00 GMT" });
    expect(since?.status).toBe(304);
    // A range is looked at before a conditional.
    expect((await cache.get(URL_KEY, { range: "bytes=20-", ifNoneMatch: "*" }))?.status).toBe(416);
    await files.write(`/cache/${URL_KEY}`, [utf8("not a record")]);
    expect(await cache.get(URL_KEY)).toBeUndefined();
    expect(await files.exists(`/cache/${URL_KEY}`)).toBe(false);
  });

  it("keeps each cache's entries apart", async () => {
    const { cache } = setup();
    const named = entryName(utf8("named"), utf8("https://example.com/a"));
    await cache.put(URL_KEY, payload("HTTP/1.1 200 OK\r\nCache-Control: max-age=60\r\n\r\n", "d"));
    expect(await cache.get(named)).toBeUndefined();
    await cache.put(named, payload("HTTP/1.1 200 OK\r\nCache-Control: max-age=60\r\n\r\n", "n"));
    expect(await text((await cache.get(URL_KEY))?.body ?? null)).toBe("d");
    expect(await text((await cache.get(named))?.body ?? null)).toBe("n");
  });
});

async function listAll(files: FilesApi): Promise<string[]> {
  const out: string[] = [];
  for await (const entry of files.list("/", { recursive: true }))
    if (entry.kind === "file") out.push(entry.path);
  return out;
}
