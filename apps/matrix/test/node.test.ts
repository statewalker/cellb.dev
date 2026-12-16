// The homeserver on CellB in Node, over HTTP, without a browser: the Client-Server API calls a
// Matrix client makes for register, login, a room with an invite, messages and /sync, and the
// state kept across a restart on the same data folder. The browser client runs the same flow
// against both installations in test/browser/.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type MatrixNodeServer, startMatrixNode } from "../node/server.js";

// biome-ignore lint/suspicious/noExplicitAny: the API's JSON, read loosely by the test
type Json = Record<string, any>;

function api(base: string, token?: string) {
  return async (method: string, path: string, body?: unknown): Promise<Json> => {
    const res = await fetch(`${base}/_matrix/client${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await res.json()) as Json;
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
    return json;
  };
}

const password = "correct horse battery";
const register = (base: string, username: string) =>
  api(base)("POST", "/v3/register", { username, password, auth: { type: "m.login.dummy" } });
const login = (base: string, user: string) =>
  api(base)("POST", "/v3/login", {
    type: "m.login.password",
    identifier: { type: "m.id.user", user },
    password,
  });

/** Syncs until `found` returns something, as a client's sync loop does. */
async function syncUntil<T>(
  call: ReturnType<typeof api>,
  found: (sync: Json) => T | undefined,
): Promise<T> {
  let since: string | undefined;
  for (let i = 0; i < 50; i++) {
    const sync = await call("GET", `/v3/sync?timeout=1000${since ? `&since=${since}` : ""}`);
    const hit = found(sync);
    if (hit !== undefined) return hit;
    since = sync.next_batch;
  }
  throw new Error("not seen in /sync");
}

const messages = (sync: Json, roomId: string): string[] =>
  (sync.rooms?.join?.[roomId]?.timeline?.events ?? [])
    .filter((e: Json) => e.type === "m.room.message")
    .map((e: Json) => e.content.body);

describe("Matrix homeserver on CellB in Node", () => {
  const data = mkdtempSync(join(tmpdir(), "matrix-on-cellb-"));
  let server: MatrixNodeServer;
  beforeAll(async () => {
    server = await startMatrixNode({ data });
  });
  afterAll(() => server?.close());

  it("answers the versions and login flows a client asks for first", async () => {
    const versions = await api(server.url)("GET", "/versions");
    expect(versions.versions).toContain("v1.12");
    const flows = await api(server.url)("GET", "/v3/login");
    expect(flows.flows.map((f: Json) => f.type)).toContain("m.login.password");
  });

  it("registers two users who meet in a room, exchange messages and see them in /sync", async () => {
    const alice = await register(server.url, "alice");
    const bob = await register(server.url, "bob");
    expect(alice.user_id).toBe("@alice:localhost");
    const asAlice = api(server.url, alice.access_token);
    const asBob = api(server.url, bob.access_token);

    const { room_id } = await asAlice("POST", "/v3/createRoom", {
      name: "Cells",
      invite: [bob.user_id],
    });
    const invited = await syncUntil(asBob, (s) => s.rooms?.invite?.[room_id]);
    expect(invited).toBeDefined();
    await asBob("POST", `/v3/join/${encodeURIComponent(room_id)}`, {});

    await asAlice("PUT", `/v3/rooms/${encodeURIComponent(room_id)}/send/m.room.message/t1`, {
      msgtype: "m.text",
      body: "hello bob",
    });
    expect(
      await syncUntil(asBob, (s) =>
        messages(s, room_id).includes("hello bob") ? true : undefined,
      ),
    ).toBe(true);

    const history = await asBob(
      "GET",
      `/v3/rooms/${encodeURIComponent(room_id)}/messages?dir=b&limit=10`,
    );
    expect(history.chunk.map((e: Json) => e.content?.body)).toContain("hello bob");
  });

  it("stores media (R2), a profile, and device and one-time keys (E2EE)", async () => {
    const carol = await register(server.url, "carol");
    const asCarol = api(server.url, carol.access_token);
    const auth = { authorization: `Bearer ${carol.access_token}` };

    const bytes = new TextEncoder().encode("a file kept in R2");
    const up = await fetch(`${server.url}/_matrix/media/v3/upload?filename=note.txt`, {
      method: "POST",
      headers: { ...auth, "content-type": "text/plain" },
      body: bytes,
    });
    expect(up.status).toBe(200);
    const { content_uri } = (await up.json()) as Json;
    expect(content_uri).toMatch(/^mxc:\/\/localhost\//);
    const down = await fetch(
      `${server.url}/_matrix/client/v1/media/download/${content_uri.slice("mxc://".length)}`,
      { headers: auth },
    );
    expect(down.status).toBe(200);
    expect(await down.text()).toBe("a file kept in R2");

    const me = encodeURIComponent(carol.user_id);
    await asCarol("PUT", `/v3/profile/${me}/displayname`, { displayname: "Carol" });
    expect((await asCarol("GET", `/v3/profile/${me}`)).displayname).toBe("Carol");

    const device = carol.device_id;
    const uploaded = await asCarol("POST", "/v3/keys/upload", {
      device_keys: {
        user_id: carol.user_id,
        device_id: device,
        algorithms: ["m.olm.v1.curve25519-aes-sha2", "m.megolm.v1.aes-sha2"],
        keys: { [`curve25519:${device}`]: "curve-key", [`ed25519:${device}`]: "ed-key" },
        signatures: { [carol.user_id]: { [`ed25519:${device}`]: "sig" } },
      },
      one_time_keys: { "signed_curve25519:AAAAAQ": { key: "otk", signatures: {} } },
    });
    expect(uploaded.one_time_key_counts.signed_curve25519).toBe(1);
    const query = await asCarol("POST", "/v3/keys/query", { device_keys: { [carol.user_id]: [] } });
    expect(Object.keys(query.device_keys[carol.user_id])).toEqual([device]);
  });

  it("keeps users, rooms and messages across a restart on the same data folder", async () => {
    await server.close();
    server = await startMatrixNode({ data });
    const bob = await login(server.url, "bob");
    expect(bob.user_id).toBe("@bob:localhost");
    const sync = await api(server.url, bob.access_token)("GET", "/v3/sync");
    const [roomId] = Object.keys(sync.rooms?.join ?? {});
    expect(roomId).toBeDefined();
    expect(messages(sync, roomId)).toContain("hello bob");
  });
});
