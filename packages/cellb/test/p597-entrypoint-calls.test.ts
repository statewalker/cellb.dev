import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFragmentHost } from "@statewalker/cellb/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadProject } from "../src/node.js";

// A call into the Worker's own entrypoints, through `ctx.exports` or a service binding to itself,
// is a request of its own on workerd (statewalker/cellb.dev#597): with
// bind_asynclocalstorage_snapshot_to_request (on from 2025-06-16) a function the caller bound
// throws in the callee, one the callee bound throws in the caller, and one bound in one call
// throws in the next. Answers recorded from workerd 1.20261217.1 (Miniflare on the pinned binary,
// for the service binding, which `workerd serve`'s wrangler reading does not take; `workerd serve`
// gives the same for ctx.exports).

const WORKER = `
import { AsyncLocalStorage } from "node:async_hooks";
import { WorkerEntrypoint } from "cloudflare:workers";
let saved;
const call = () => {
  try {
    return "ran " + saved(() => "inner");
  } catch (e) {
    return "threw " + e.message;
  }
};
export class Ep extends WorkerEntrypoint {
  run() {
    return call();
  }
  save() {
    saved = AsyncLocalStorage.snapshot();
    return "saved";
  }
  async fetch(req) {
    if (new URL(req.url).pathname === "/save") {
      saved = AsyncLocalStorage.snapshot();
      return new Response("saved");
    }
    return new Response(call());
  }
}
const steps = {
  // a function the caller bound, run by the callee
  run: (s) => {
    saved = AsyncLocalStorage.snapshot();
    return s.run();
  },
  // a function the callee bound, run by the caller
  save: async (s) => {
    await s.save();
    return call();
  },
  // bound in one call, run in the next one
  twice: async (s) => {
    await s.save();
    return s.run();
  },
  // the same through fetch()
  fetch: async (s) => {
    saved = AsyncLocalStorage.snapshot();
    return (await s.fetch("http://x/run")).text();
  },
  fetchTwice: async (s) => {
    await s.fetch("http://x/save");
    return (await s.fetch("http://x/run")).text();
  },
};
export default {
  async fetch(req, env, ctx) {
    const [, via, step] = new URL(req.url).pathname.split("/");
    const stub = via === "exports" ? ctx.exports.Ep : env.SELF;
    if (!steps[step]) return new Response("not found", { status: 404 });
    return new Response(await steps[step](stub));
  },
};
`;

const THREW =
  "threw Cannot call this AsyncLocalStorage bound function outside of the request in which it was created.";
const STEPS = ["run", "save", "twice", "fetch", "fetchTwice"];

describe("a call into the Worker's own entrypoints is a request of its own (#597)", () => {
  let dir: string;
  let project: Awaited<ReturnType<typeof loadProject>>;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "p597-"));
    writeFileSync(join(dir, "index.js"), WORKER);
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "p597",
        main: "index.js",
        compatibility_date: "2026-12-17",
        services: [{ binding: "SELF", service: "p597", entrypoint: "Ep" }],
      }),
    );
    project = await loadProject(dir);
  });
  afterAll(async () => {
    await project?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  for (const via of ["exports", "binding"])
    it(`through ${via === "exports" ? "ctx.exports" : "a service binding to itself"}`, async () => {
      const answers: Record<string, string> = {};
      for (const step of STEPS) {
        const r = await project.fetch(new Request(`http://w/${via}/${step}`));
        answers[step] = `${r.status} ${await r.text()}`;
      }
      expect(answers).toEqual(Object.fromEntries(STEPS.map((s) => [s, `200 ${THREW}`])));
    });
});

// A service binding to another project of a fragment host: each call is a request of the target
// Worker, by the target's own flags (workerd's, recorded through Miniflare with two Workers): a
// function bound in one call throws in the next where the target has
// bind_asynclocalstorage_snapshot_to_request, and runs where it is dated before it.
const TARGET = `
import { AsyncLocalStorage } from "node:async_hooks";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
export class Fragment extends DurableObject {}
let saved;
export class Ep extends WorkerEntrypoint {
  save() {
    saved = AsyncLocalStorage.snapshot();
    return "saved";
  }
  run() {
    try {
      return "ran " + saved(() => "inner");
    } catch (e) {
      return "threw " + e.message;
    }
  }
}
export default { fetch: () => new Response("target") };
`;
const CALLER = `
import { DurableObject } from "cloudflare:workers";
export class Fragment extends DurableObject {}
export default { fetch: () => new Response("caller") };
`;

describe("a call through a service binding to another project is a request of the target's (#597)", () => {
  const dirs: string[] = [];
  const fragment = (worker: string, date: string, services?: unknown[]) => {
    const dir = mkdtempSync(join(tmpdir(), "p597-"));
    dirs.push(dir);
    writeFileSync(join(dir, "worker.js"), worker);
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "fragment",
        main: "worker.js",
        compatibility_date: date,
        // node:async_hooks before nodejs_compat's own date (2026-08-04), as in the recording.
        compatibility_flags: ["nodejs_compat"],
        durable_objects: { bindings: [{ name: "FRAGMENT", class_name: "Fragment" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["Fragment"] }],
        ...(services && { services }),
      }),
    );
    return dir;
  };
  const host = createFragmentHost();
  afterAll(async () => {
    await host.close();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("by the target's flags", async () => {
    await host.add("org.example.bound", fragment(TARGET, "2026-12-17"));
    await host.add("org.example.unbound", fragment(TARGET, "2025-06-01"));
    await host.add(
      "org.example.caller",
      fragment(CALLER, "2026-12-17", [
        { binding: "BOUND", service: "org.example.bound", entrypoint: "Ep" },
        { binding: "UNBOUND", service: "org.example.unbound", entrypoint: "Ep" },
      ]),
    );
    // biome-ignore lint/suspicious/noExplicitAny: bindings are untyped stubs
    const env = host.project("org.example.caller")?.runtime.env as Record<string, any>;
    const out: Record<string, string> = {};
    for (const b of ["BOUND", "UNBOUND"]) {
      await env[b].save();
      out[b] = await env[b].run();
    }
    expect(out).toEqual({ BOUND: THREW, UNBOUND: "ran inner" });
  });
});
