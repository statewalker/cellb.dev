// Outbound intercepts: cellb's Wasmer engine against workerd's own containers (Docker, with its
// egress sidecar), on one scenario. Both register the same intercepts, run the same probes from
// inside the container (busybox on workerd, Python on cellb), and must agree on every outcome:
// what each fetcher received, and what failed.
//
// workerd's outcomes are recorded in fixtures/outbound-conformance/workerd.json. With Docker (CI's
// `containers-outbound` job sets OUTBOUND_CONFORMANCE_WORKERD=1, which makes it required), the
// scenario also runs live on workerd and must still match the record:
//   OUTBOUND_CONFORMANCE_WORKERD=1 pnpm vitest run test/outbound-conformance
// RECORD=1 rewrites the record from the live run.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Wasmer } from "@wasmer/sdk/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createContainer } from "../src/container.ts";
import { type ContainerEngine, wasmerContainerEngine } from "../src/engine.ts";

const FIXTURE = new URL("./fixtures/outbound-conformance/", import.meta.url);
const RECORD = new URL("workerd.json", FIXTURE);
const IMAGE = "cellb-outbound-conformance:1";

/**
 * The scenarios: the intercepts (address -> the fetcher's name, in registration order; "https:"
 * before an address makes it an HTTPS intercept) and the
 * probes (name -> URL; a name starting with "post" POSTs "hello body"; "dns" resolves a name).
 */
const SCENARIOS = {
  specific: {
    intercepts: [
      ["api.example.com", "api"],
      ["first.svc.test", "first"],
      ["*.svc.test", "glob"],
      ["db.svc.test", "host"],
      ["10.1.2.3", "ip"],
      ["10.1.0.0/16", "cidr"],
      ["10.1.2.3:8080", "ipport"],
      ["10.1.2.3:8081", "ipport2"],
      ["https:secure.test", "tls"],
    ],
    probes: {
      post: "http://api.example.com/v1/items?q=1",
      posttls: "https://secure.test/s?x=1",
      tlsplain: "http://secure.test/",
      tlsonhttp: "https://api.example.com/",
      first: "http://first.svc.test/",
      glob: "http://web.svc.test/",
      host: "http://db.svc.test/",
      ip: "http://10.1.2.3/",
      cidr: "http://10.1.9.9/",
      ipport: "http://10.1.2.3:8080/",
      ipport2: "http://10.1.2.3:8081/x",
      hostport: "http://api.example.com:8080/",
      cidrport: "http://10.1.9.9:8081/",
      other: "http://example.org/",
      otherip: "http://1.1.1.1/",
      dns: "example.org",
    },
  },
  all: {
    intercepts: [
      ["api.example.com", "api"],
      ["*", "all"],
    ],
    probes: {
      post: "http://api.example.com/v1/items?q=1",
      other: "http://example.org/x",
      otherip: "http://1.1.1.1/",
      otherport: "http://example.org:8080/",
    },
  },
} satisfies Record<string, { intercepts: [string, string][]; probes: Record<string, string> }>;
type Scenario = keyof typeof SCENARIOS;

type Outcomes = Record<string, unknown>;

/** A probe's output as compared: what the fetcher saw (its JSON), or "ERR". */
function normalize(raw: Record<string, string>): Outcomes {
  const out: Outcomes = {};
  for (const [name, text] of Object.entries(raw)) {
    if (name === "done") continue;
    const t = text.trim();
    if (t.startsWith("{")) {
      const j = JSON.parse(t);
      out[name] = {
        url: j.url,
        method: j.method,
        probe: j.probe,
        type: j.type,
        body: j.body,
        from: j.from,
      };
    } else out[name] = t.startsWith("ERR") ? "ERR" : t;
  }
  return out;
}

// ---- cellb: the probes in Python, in a Wasmer container --------------------------------------
const PROBES_PY = `
import json, socket, sys, urllib.request
def http(url, method="GET", body=None, ctype=None):
    h = {"X-Probe": "yes"}
    if ctype: h["Content-Type"] = ctype
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data=body, method=method, headers=h), timeout=20) as r:
            return r.read().decode()
    except Exception:
        return "ERR"
def resolve(name):
    try:
        socket.gethostbyname(name); return "resolved"
    except Exception:
        return "ERR"
out = {}
for name, target in json.loads(sys.argv[1]).items():
    if name.startswith("post"): out[name] = http(target, "POST", b"hello body", "text/plain")
    elif name.startswith("dns"): out[name] = resolve(target)
    else: out[name] = http(target)
print(json.dumps(out))
`;

const echo = (name: string) => ({
  async fetch(req: Request) {
    const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
    return Response.json({
      url: req.url,
      method: req.method,
      probe: req.headers.get("x-probe"),
      type: req.headers.get("content-type"),
      body,
      from: name,
    });
  },
});

async function runCellb(engine: ContainerEngine, scenario: Scenario): Promise<Outcomes> {
  const { intercepts, probes } = SCENARIOS[scenario];
  const c = createContainer(engine, {
    packages: ["python/python"],
    files: { "probes.py": PROBES_PY },
  });
  for (const [addr, name] of intercepts)
    if (addr === "*") await c.interceptAllOutboundHttp(echo(name));
    else if (addr.startsWith("https:")) await c.interceptOutboundHttps(addr.slice(6), echo(name));
    else await c.interceptOutboundHttp(addr, echo(name));
  await c.start({ enableInternet: false });
  try {
    const r = await c.exec(["python", "/workspace/probes.py", JSON.stringify(probes)]);
    return normalize(JSON.parse(r.stdout));
  } finally {
    await c.destroy();
  }
}

// ---- workerd: the probes in busybox, in a Docker container -----------------------------------
const WORKER = `
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
export class Echo extends WorkerEntrypoint {
  async fetch(req) {
    const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
    return Response.json({ url: req.url, method: req.method, probe: req.headers.get("x-probe"), type: req.headers.get("content-type"), body, from: this.ctx.props.name });
  }
}
export class Report extends WorkerEntrypoint {
  fetch(req) { return this.env.SINK.get(this.env.SINK.idFromName("sink")).fetch(req); }
}
export class Sink extends DurableObject {
  reports = {};
  async fetch(req) {
    const u = new URL(req.url);
    if (req.method === "POST") { this.reports[u.pathname.slice(1)] = await req.text(); return new Response("ok"); }
    return Response.json(this.reports);
  }
}
export class Runner extends DurableObject {
  async fetch(req) {
    const c = this.ctx.container;
    // workerd recovers a container a previous run left running: start from a fresh one
    if (c.running) await c.destroy();
    if (new URL(req.url).pathname === "/stop") return new Response("stopped");
    const { intercepts, probes } = await req.json();
    // report.test first: the first registered intercept that matches takes the request
    await c.interceptOutboundHttp("report.test", this.ctx.exports.Report({}));
    for (const [addr, name] of intercepts) {
      const echo = this.ctx.exports.Echo({ props: { name } });
      if (addr === "*") await c.interceptAllOutboundHttp(echo);
      else if (addr.startsWith("https:")) await c.interceptOutboundHttps(addr.slice(6), echo);
      else await c.interceptOutboundHttp(addr, echo);
    }
    c.start({ enableInternet: false, env: { PROBES: Object.entries(probes).map(([n, u]) => n + "=" + u).join(" ") } });
    return new Response(this.ctx.id.toString());
  }
}
export default {
  fetch(req, env) {
    const u = new URL(req.url);
    // a container per run (its Docker name follows the object's id)
    if (u.pathname === "/start" || u.pathname === "/stop")
      return env.RUNNER.get(env.RUNNER.idFromName(u.searchParams.get("run"))).fetch(req);
    return env.SINK.get(env.SINK.idFromName("sink")).fetch("http://sink/");
  },
};
`;

async function runWorkerd(scenario: Scenario): Promise<Outcomes> {
  execFileSync("docker", ["build", "-q", "-t", IMAGE, "."], { cwd: FIXTURE, stdio: "pipe" });
  // miniflare is cellb's dev dependency (its workerd has the container intercepts)
  const require = createRequire(new URL("../../cellb/package.json", import.meta.url));
  const entry = require.resolve("miniflare");
  // workerd does not pull its egress sidecar itself (wrangler does): pull the one miniflare names
  const sidecar = /DEFAULT_CONTAINER_EGRESS_INTERCEPTOR_IMAGE = "([^"]+)"/.exec(
    readFileSync(entry, "utf8"),
  )?.[1];
  if (!sidecar) throw new Error("miniflare names no container egress image");
  execFileSync("docker", ["pull", "-q", sidecar], { stdio: "pipe" });
  const { Miniflare } = (await import(entry)) as {
    Miniflare: new (
      o: unknown,
    ) => {
      dispatchFetch(url: string, init?: RequestInit): Promise<Response>;
      dispose(): Promise<void>;
    };
  };
  const run = crypto.randomUUID();
  let id = "";
  const mf = new Miniflare({
    modules: true,
    script: WORKER,
    compatibilityDate: "2026-08-01",
    durableObjects: {
      RUNNER: { className: "Runner", container: { imageName: IMAGE } },
      SINK: "Sink",
    },
  } as never);
  try {
    const started = await mf.dispatchFetch(`http://x/start?run=${run}`, {
      method: "POST",
      body: JSON.stringify(SCENARIOS[scenario]),
    });
    id = await started.text();
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    const deadline = Date.now() + 120_000;
    for (;;) {
      const reports = (await (await mf.dispatchFetch("http://x/results")).json()) as Record<
        string,
        string
      >;
      if (reports.done) {
        if (process.env.DEBUG_PROBES) console.log(reports);
        return normalize(reports);
      }
      if (Date.now() > deadline)
        throw new Error(`workerd's probes did not finish: ${JSON.stringify(reports)}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  } finally {
    await mf.dispatchFetch(`http://x/stop?run=${run}`).catch(() => {});
    await mf.dispose();
    // workerd leaves the networking sidecar of the container it started (named by the object's id)
    if (id)
      spawnSync("docker", ["rm", "-f", `workerd--Runner-${id}`, `workerd--Runner-${id}-proxy`], {
        stdio: "ignore",
      });
  }
}

const live = process.env.OUTBOUND_CONFORMANCE_WORKERD === "1";
const hasDocker = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

let wasmer: Wasmer;
let engine: ContainerEngine;
beforeAll(() => {
  wasmer = new Wasmer({ cache: { directory: ".wasmer" } });
  engine = wasmerContainerEngine(wasmer as never);
});
afterAll(async () => {
  await engine?.close();
});

/**
 * Where cellb differs from workerd on purpose: with no egress, workerd's sidecar still resolves
 * every name (only the connection fails); cellb resolves only the names an intercept covers, so a
 * lookup leaks nothing (statewalker/cellb.dev#239: "DNS for other names doesn't resolve").
 */
const DIVERGENCES: Record<Scenario, Outcomes> = {
  specific: { dns: { workerd: "resolved", cellb: "ERR" } },
  all: {},
};
function expectAgree(cellb: Outcomes, workerd: Outcomes, scenario: Scenario) {
  const differ = DIVERGENCES[scenario] as Record<string, { workerd: unknown; cellb: unknown }>;
  for (const [name, d] of Object.entries(differ)) {
    expect(workerd[name], `workerd: ${name}`).toEqual(d.workerd);
    expect(cellb[name], `cellb: ${name}`).toEqual(d.cellb);
  }
  const same = (o: Outcomes) =>
    Object.fromEntries(Object.entries(o).filter(([k]) => !(k in differ)));
  expect(same(cellb)).toEqual(same(workerd));
}

const recorded = (): Record<Scenario, Outcomes> => JSON.parse(readFileSync(RECORD, "utf8"));

describe("outbound intercepts: cellb (Wasmer) against workerd", () => {
  for (const scenario of Object.keys(SCENARIOS) as Scenario[]) {
    it(`${scenario}: cellb's outcomes are workerd's (as recorded)`, async () => {
      expectAgree(await runCellb(engine, scenario), recorded()[scenario], scenario);
    });
  }

  it.runIf(live || hasDocker)(
    "workerd, live, still gives the recorded outcomes",
    async () => {
      if (live && !hasDocker) throw new Error("OUTBOUND_CONFORMANCE_WORKERD=1 needs Docker");
      const got = {} as Record<Scenario, Outcomes>;
      for (const scenario of Object.keys(SCENARIOS) as Scenario[])
        got[scenario] = await runWorkerd(scenario);
      if (process.env.RECORD === "1") writeFileSync(RECORD, `${JSON.stringify(got, null, 2)}\n`);
      expect(got).toEqual(recorded());
    },
    600_000,
  );
});
