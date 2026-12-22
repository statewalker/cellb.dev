// workerd's internet service filter (server/services/network.rs, `PeerFilter`): which addresses
// Worker code's fetch()/connect()/WebSocket may reach, by default public ones only.
import { describe, expect, it } from "vitest";
import {
  fetchRefused,
  guardedFetch,
  ipBytes,
  knownAddresses,
  PeerFilter,
  PRIVATE_NETWORK,
  workerNetwork,
} from "../src/core/network.js";

describe("PeerFilter (workerd's network.rs)", () => {
  const publicOnly = new PeerFilter();
  it.each([
    "127.0.0.1",
    "127.255.0.9",
    "::1",
    "0.0.0.0",
    "::",
    "10.0.0.5",
    "100.64.0.1",
    "169.254.1.1",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "fd00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:10.1.2.3",
    "224.0.0.1",
    "255.255.255.255",
    "192.0.0.8",
    "ff02::1",
  ])("refuses %s by default", (ip) => {
    expect(publicOnly.allows(ip)).toBe(false);
  });
  it.each(["1.1.1.1", "8.8.8.8", "172.32.0.1", "2606:4700::1111", "::ffff:1.1.1.1"])(
    "allows public %s by default",
    (ip) => {
      expect(publicOnly.allows(ip)).toBe(true);
    },
  );
  it("allow public+private opens loopback and private ranges, not reserved ones", () => {
    const f = new PeerFilter(PRIVATE_NETWORK);
    for (const ip of ["127.0.0.1", "::1", "10.0.0.5", "192.168.1.1", "fd00::1", "1.1.1.1"])
      expect(f.allows(ip)).toBe(true);
    expect(f.allows("224.0.0.1")).toBe(false);
  });
  it("a deny rule at least as specific as the allow rule wins", () => {
    const f = new PeerFilter({ allow: ["public", "private"], deny: ["10.0.0.0/8"] });
    expect(f.allows("10.1.1.1")).toBe(false);
    expect(f.allows("192.168.0.1")).toBe(true);
    const g = new PeerFilter({ allow: ["10.1.0.0/16"], deny: ["10.0.0.0/8"] });
    expect(g.allows("10.1.0.1")).toBe(true);
    expect(g.allows("10.2.0.1")).toBe(false);
  });
  it("refuses workerd's invalid rules", () => {
    expect(() => new PeerFilter({ deny: ["public"] })).toThrow(
      "don't deny 'public', allow 'private' instead",
    );
    expect(() => new PeerFilter({ allow: ["10.0.0.0/33"] })).toThrow("invalid CIDR: 10.0.0.0/33");
  });
  it("parses IP literals", () => {
    expect([...ipBytes("1.2.3.4")!]).toEqual([1, 2, 3, 4]);
    expect(ipBytes("[::1]")?.[15]).toBe(1);
    expect(ipBytes("::ffff:1.2.3.4")?.slice(10)).toEqual(new Uint8Array([255, 255, 1, 2, 3, 4]));
    expect(ipBytes("example.com")).toBeUndefined();
    expect(ipBytes("1.2.3.256")).toBeUndefined();
    expect(knownAddresses("LOCALHOST")).toEqual(["127.0.0.1", "::1"]);
    expect(knownAddresses("a.localhost")).toEqual(["127.0.0.1", "::1"]);
    expect(knownAddresses("example.com")).toBeUndefined();
  });
});

describe("guardedFetch", () => {
  const ok = (async () => new Response("ok")) as typeof fetch;
  it("rejects a refused address with workerd's error, before the host's fetch", async () => {
    const f = guardedFetch(ok, workerNetwork());
    for (const [url, where] of [
      ["http://127.0.0.1:8080/x", "127.0.0.1:8080"],
      ["http://localhost/", "localhost:80"],
      ["https://[::1]/", "::1:443"],
      ["http://10.0.0.5/", "10.0.0.5:80"],
    ] as const) {
      const err = await f(url).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(
        `Network connection failed: connecting to ${where} is not allowed`,
      );
    }
    expect(fetchRefused("a", 1).name).toBe("Error");
  });
  it("a refused WebSocket upgrade is workerd's internal error", async () => {
    const f = guardedFetch(ok, workerNetwork());
    const err = (await f("http://127.0.0.1/", { headers: { Upgrade: "websocket" } }).catch(
      (e) => e,
    )) as Error;
    expect(err.message).toMatch(/^internal error; reference = [0-9a-z]{24}$/);
  });
  it("passes public URLs, names it cannot resolve, other schemes, and opted-in private ones", async () => {
    expect(await (await guardedFetch(ok, workerNetwork())("http://1.1.1.1/")).text()).toBe("ok");
    expect(await (await guardedFetch(ok, workerNetwork())("http://example.com/")).text()).toBe(
      "ok",
    );
    expect(await (await guardedFetch(ok, workerNetwork())("data:,x")).text()).toBe("ok");
    expect(
      await (await guardedFetch(ok, workerNetwork(PRIVATE_NETWORK))("http://127.0.0.1/")).text(),
    ).toBe("ok");
  });
  it("checks what a resolver gives a name", async () => {
    const f = guardedFetch(ok, { ...workerNetwork(), resolve: async () => ["192.168.0.2"] });
    expect(((await f("http://intranet.example/").catch((e) => e)) as Error).message).toBe(
      "Network connection failed: connecting to intranet.example:80 is not allowed",
    );
  });
});
