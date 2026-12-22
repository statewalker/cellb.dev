/// <reference lib="webworker" />
// Runs one project bundled on the Node side (conformance/browser-bundle.ts); the bundle and
// Worker-Loader code are Blob-URL modules.

import isolateWorker from "@statewalker/cellb/isolate-worker?worker&url";
import type { WranglerConfig } from "../../../src/index.js";
import { captureLogs, heldBench, heldRequest, runProject } from "./run-project.js";

const scope = self as unknown as DedicatedWorkerGlobalScope;
scope.onmessage = async (e) => {
  const reply = (v: unknown) => (e.ports[0] as MessagePort).postMessage(v);
  // Closed-loop load on the held node (runtimes bench).
  if (e.data && "bench" in e.data)
    return heldBench(e.data.bench).then(
      (r) => reply({ ok: true, ...r }),
      (err) => reply({ ok: false, error: String((err as Error)?.stack ?? err) }),
    );
  // A request to the node a `hold` run left running (null: stop it).
  if (e.data && "held" in e.data)
    return heldRequest(e.data.held).then(
      (text) => reply({ ok: true, text }),
      (err) => reply({ ok: false, error: String((err as Error)?.stack ?? err) }),
    );
  // Several projects side by side in this one realm, as a fragment host's shard worker holds them
  // (#191): each its own runtime and OPFS pool, their scenarios run at once.
  if (Array.isArray(e.data?.jobs)) {
    const jobs = e.data.jobs as {
      project: {
        name: string;
        config: WranglerConfig;
        code: string | null;
        assets: [string, string, string?][];
      };
      scenario: string;
      pool: string;
    }[];
    const results = await Promise.all(
      jobs.map((job) =>
        runProject({
          name: job.project.name,
          scenario: job.scenario,
          config: job.project.config,
          code: { bundle: job.project.code },
          isolateScript: new URL(isolateWorker, import.meta.url),
          assets: job.project.assets,
          pool: job.pool,
          logs: [],
        }).then(
          (r) => ({ ok: true, ...r }),
          (err) => ({ ok: false, error: String((err as Error)?.stack ?? err) }),
        ),
      ),
    );
    return reply(results);
  }
  const { project, scenario, wsServer, format, bucket, paths, pool, hold, noIsolate } = e.data as {
    project: {
      name: string;
      config: WranglerConfig;
      code: string | null;
      assets: [string, string, string?][];
    };
    scenario: string;
    wsServer?: string;
    format?: "celld" | "workerd";
    bucket?: Parameters<typeof runProject>[0]["bucket"];
    paths?: string[];
    pool?: string;
    hold?: boolean;
    /** Loaded Workers in this realm instead of isolates. */
    noIsolate?: boolean;
  };
  const logs = captureLogs();
  try {
    const r = await runProject({
      name: project.name,
      scenario,
      config: project.config,
      code: { bundle: project.code },
      isolateScript: noIsolate ? undefined : new URL(isolateWorker, import.meta.url),
      assets: project.assets,
      wsServer,
      format,
      bucket,
      paths,
      pool,
      hold,
      logs,
    });
    reply({ ok: true, ...r });
  } catch (err) {
    reply({ ok: false, error: String((err as Error)?.stack ?? err) });
  }
};
