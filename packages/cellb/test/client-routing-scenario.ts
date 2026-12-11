// The requests of the client-routing parity check (statewalker/cellb.dev#447), run against any
// host of the fixtures in test/fixtures/ingress: real workerd, CellB on Node or Bun, or a page of
// CellB's browser fragment host. Each host's transcript must equal workerd's.

/** A host as the scenario reaches it: a request, or a socket that answers one message. */
export interface ClientTarget {
  get(path: string): Promise<{ status: number; body: string }>;
  /** Opens a WebSocket at `path`, sends `message`, returns the first reply. */
  ask(path: string, message: string): Promise<string>;
}

type Seen = Record<string, unknown>;

/**
 * Runs the scenario under `base` (the client's own mount: `/` on workerd and Node). Object ids
 * differ between runtimes (each derives its own), so the transcript records only whether two
 * answers came from the same object.
 */
export async function clientRoutingScenario(target: ClientTarget, base = "/") {
  const ids = new Map<string, string>();
  /** The id as a label: `#1` for the first object seen, `#2` for the next, … */
  const label = (id: unknown) => {
    const key = String(id);
    if (!ids.has(key)) ids.set(key, `#${ids.size + 1}`);
    return ids.get(key);
  };
  const strip = (path: unknown) =>
    typeof path === "string" && path.startsWith(base) ? `/${path.slice(base.length)}` : path;
  const seen = (s: Seen) => {
    const { id, built: _built, ...rest } = s;
    return { ...rest, ...(id !== undefined ? { id: label(id) } : {}), path: strip(s.path) };
  };
  const get = async (path: string) => {
    const res = await target.get(`${base}${path}`);
    if (res.status !== 200) return { path, status: res.status, body: res.body };
    return { path, status: 200, seen: seen(JSON.parse(res.body) as Seen) };
  };
  const ask = async (path: string, message: string) => {
    const reply = JSON.parse(await target.ask(`${base}${path}`, message)) as Seen;
    const { id, built: _built, ...rest } = reply;
    return { path, socket: { ...rest, id: label(id) } };
  };
  return [
    // The app runtime `<user>/<name>` sees the request's URL as the client sent it.
    await get("runtimes/alice/work/notes/1?q=2"),
    await get("runtimes/alice/work"),
    await get("runtimes/bob/work/x"),
    await get("runtimes/alice/work/x"),
    await get("runtimes/alice/home/x"),
    // Another fragment, through the ingress's service binding.
    await get("fragments/notes/a"),
    await get("fragments/notes/b"),
    // The same instance over a socket.
    await ask("runtimes/alice/work/ws", "hi"),
    await ask("runtimes/bob/work/ws", "yo"),
    // What the client's routing refuses.
    await get("runtimes/alice%2Fwork/x/y"),
    await get("runtimes/alice"),
    await get("runtimes//work/x"),
    await get("runtimes/%E0/work/x"),
    await get("elsewhere"),
  ];
}
