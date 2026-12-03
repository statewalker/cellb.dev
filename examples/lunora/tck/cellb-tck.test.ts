/**
 * Lunora's `@lunora/platform` and `@lunora/shard-engine` conformance suites, and the binding,
 * socket and SSE checks of `test:celld`, run against cellb instead of a live `celld dev` node.
 *
 * This file is Lunora's `packages/platform-celld/__tests__/celld/celld-tck.test.ts`
 * (anolilab/lunora at 3742718, Apache-2.0) with one change: the worker runs on cellb in this
 * process (`loadProject` from `@statewalker/cellb/node`), so `fetch` and `WebSocket` below reach
 * the cellb runtime instead of celld's port. The worker (`tck-worker.ts`) and its helpers are
 * Lunora's, unchanged except that `createCelldShardPlatform` comes from the published
 * `@lunora/platform-celld`. `pnpm test:tck` runs it; the results are recorded in README.md.
 */
import { createWebSocketClass } from "@statewalker/cellb";
import { loadProject } from "@statewalker/cellb/node";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { BindingResult } from "./tck-bindings";
import type { Factories, LegResult } from "./tck-legs";
import { collectLegs } from "./tck-legs";

type Project = Awaited<ReturnType<typeof loadProject>>;

const pause = async (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const pollUntil = async <T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  options: { deadlineMs: number; intervalMs?: number },
): Promise<T> => {
  const deadline = Date.now() + options.deadlineMs;
  let value = await read();

  while (!done(value) && Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop -- polling is sequential by nature
    await pause(options.intervalMs ?? 250);
    // eslint-disable-next-line no-await-in-loop -- polling is sequential by nature
    value = await read();
  }

  return value;
};

/**
 * Legs that fail on cellb, each a cellb gap filed in statewalker/cellb.dev. Pinned, not skipped:
 * such a leg must still fail, so the release that fixes the gap shows up here.
 */
const KNOWN_GAPS: Record<string, string> = {
  "host contract: celld > ShardHost > serializes mutations so no two closures interleave":
    "statewalker/cellb.dev#346",
};

/** The TCK worker on cellb, in place of Lunora's one `celld dev` node. */
let project: Project | undefined;

const running = (): Project => {
  if (project === undefined) {
    throw new Error("the TCK worker is not loaded");
  }

  return project;
};

/** `fetch` to the TCK worker's origin, answered by the cellb runtime. */
const fetch = async (input: string, init?: RequestInit): Promise<Response> =>
  running().fetch(new Request(input, init));

/** A WebSocket client whose connections the cellb runtime accepts. */
const WebSocket = createWebSocketClass(async (url, protocols) =>
  running().runtime.connectWebSocket(url, protocols),
) as unknown as typeof globalThis.WebSocket;

/** Collection never calls a factory; the worker supplies the real ones. */
const unusedFactories = {
  engine: () => {
    throw new Error("collected, not run");
  },
  platform: () => {
    throw new Error("collected, not run");
  },
} as unknown as Factories;

/** The origin the TCK worker answers on (any host: the runtime is called directly). */
const fleet = { origin: "http://tck.test" };

const runLeg = async (suite: "engine" | "platform", index: number): Promise<LegResult> => {
  const response = await fetch(`${fleet.origin}/leg?suite=${suite}&index=${String(index)}`);

  return response.json<LegResult>();
};

describe("Lunora's celld conformance run, on cellb", () => {
  beforeAll(async () => {
    project = await loadProject(import.meta.dirname);
    // What cellb does not run of the worker's configuration (recorded in README.md).
    console.log("unsupported:", JSON.stringify(project.unsupported));
  }, 120_000);

  afterAll(async () => {
    await project?.close();
  });

  describe.for(["platform", "engine"] as const)("%s contract suite on cellb", (suite) => {
    const legs = collectLegs(suite, unusedFactories, expect).map((leg, index) => {
      return { index, name: leg.name };
    });

    // A plain loop, not `it.for(legs)("$name")`: vitest truncates `$name`, and the names are
    // what KNOWN_GAPS and README.md record.
    for (const { index, name } of legs) {
      it(name, async (context) => {
        const result = await runLeg(suite, index);

        // A leg the suite itself skipped (a hook this host does not supply)
        // is reported as skipped here too, with the suite's reason — the
        // same outcome the workerd run shows, not a disabled test.
        context.skip(result.status === "skipped", result.message);

        const gap = KNOWN_GAPS[name];

        if (gap !== undefined) {
          expect(
            result.status,
            `${name}: the cellb gap ${gap} is fixed; remove it from KNOWN_GAPS`,
          ).toBe("failed");

          return;
        }

        expect(result.message ?? "", `leg ran inside cellb and reported ${result.status}`).toBe("");
        expect(result.status).toBe("passed");
      });
    }
  });

  describe("binding-backed ratings, through Lunora's adapters", () => {
    const binding = async (route: string): Promise<BindingResult> => {
      const response = await fetch(`${fleet.origin}/binding/${route}`);

      return response.json<BindingResult>();
    };

    /** Poll `route` until `done` accepts its result — deliveries and runs are not instant. */
    const settle = async (
      route: string,
      done: (result: BindingResult) => boolean,
      deadlineMs: number,
    ): Promise<BindingResult> =>
      pollUntil(async () => binding(route), done, { deadlineMs, intervalMs: 500 });

    const run = Date.now().toString();

    it.for(["d1", "ed25519", "kv", "loader", "r2", "registry", "vec"])(
      "%s runs the calls Lunora's adapter makes",
      async (name) => {
        expect.assertions(1);

        await expect(binding(name)).resolves.toStrictEqual({ status: "passed" });
      },
    );

    // The consumer is the same worker that exports `fetch` — the topology a
    // Lunora app has, which celld v0.4.0 refused.
    it("redelivers a queue message whose first delivery threw, through dispatchQueueBatch", async () => {
      expect.assertions(2);

      await expect(binding(`queue/start?id=q${run}`)).resolves.toStrictEqual({ status: "passed" });

      const delivered = await settle(
        `queue/status?id=q${run}`,
        (result) => result.status !== "pending",
        30_000,
      );

      expect(delivered.value).toMatchObject({ attempts: 2 });
    });

    it("runs a workflow through step.do and waitForEvent, and refuses a rollback step at first use", async () => {
      expect.assertions(3);

      await binding(`workflow/start?id=w${run}`);

      const waiting = await settle(
        `workflow/status?id=w${run}`,
        (result) => (result.value as { status?: string } | undefined)?.status === "waiting",
        30_000,
      );

      expect(waiting.value).toMatchObject({ status: "waiting" });

      await binding(`workflow/event?id=w${run}`);

      const finished = await settle(
        `workflow/status?id=w${run}`,
        (result) =>
          ["complete", "errored"].includes(
            String((result.value as { status?: string } | undefined)?.status),
          ),
        30_000,
      );

      expect(finished.value).toMatchObject({
        output: { approved: true, doubled: 42 },
        status: "complete",
      });
      // `defineStep({ rollback })` forwards this option; celld refuses it,
      // which is why the workflows rating names it.
      expect((finished.value as { output: { rollback: string } }).output.rollback).toMatch(
        /^refused: .*rollback/u,
      );
    });

    // One tick of `* * * * *` — up to a minute away.
    it("fires a cron trigger with the controller fields the scheduled handler reads", async () => {
      expect.assertions(2);

      const ticked = await settle("cron/status", (result) => result.status !== "pending", 75_000);

      expect(ticked.value).toMatchObject({ cron: "* * * * *" });
      expect((ticked.value as { scheduledTime: number }).scheduledTime % 60_000).toBe(0);
    });
  });

  describe("hibernatable sockets over a real transport", () => {
    /** Open a client on `/transport` and collect every frame it is sent. */
    const connect = async (): Promise<{ frames: string[]; socket: WebSocket }> => {
      const socket = new WebSocket(`${fleet.origin.replace("http", "ws")}/transport`);
      const frames: string[] = [];

      socket.addEventListener("message", (event) => {
        frames.push(String(event.data));
      });

      await new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => {
          resolve();
        });
        socket.addEventListener("error", () => {
          reject(new Error("the /transport upgrade failed"));
        });
      });

      return { frames, socket };
    };

    const until = async (predicate: () => boolean): Promise<void> => {
      await pollUntil(async () => predicate(), Boolean, { deadlineMs: 5000, intervalMs: 25 });
    };

    // The suites cannot run this leg from inside a cell: celld does not deliver
    // a frame sent on an `acceptWebSocket` socket to a peer in the same cell, so
    // the engine harness records at the send boundary instead. This is the
    // check that the frames it recorded really reach a client.
    it("delivers host sends on an accepted socket, across a wake, to every tagged peer", async () => {
      expect.assertions(4);

      const alice = await connect();
      const bob = await connect();

      try {
        await until(() => alice.frames.length > 0 && bob.frames.length > 0);

        const aliceId = alice.frames[0]?.replace("welcome:", "");

        expect(alice.frames[0]).toMatch(/^welcome:.+/u);

        alice.socket.send("hi");
        await until(() => alice.frames.length >= 3 && bob.frames.length >= 2);

        // The echo carries the id the host resolved on the WAKE, not at accept.
        expect(alice.frames).toContain(`echo:${String(aliceId)}:hi`);
        expect(alice.frames).toContain("fanout:hi");
        expect(bob.frames).toContain("fanout:hi");
      } finally {
        alice.socket.close();
        bob.socket.close();
      }
    });
  });

  describe("live streams over SSE through the node proxy", () => {
    // Runs the streamed body through celld's node-to-cell proxy: the cell must
    // hold the response open, deliver a publish to it, and still be serving
    // after an idle wait.
    it("delivers a publish to an open SSE body, and keeps the body open after a wait", async () => {
      expect.assertions(7);

      const response = await fetch(`${fleet.origin}/live`);

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/u);
      expect(response.body).not.toBeNull();

      const reader = (response.body ?? new ReadableStream<Uint8Array>()).getReader();
      const decoder = new TextDecoder();
      let received = "";

      // Drain the body in the background; a closed body ends the pump.
      const pump = (): Promise<void> =>
        reader.read().then(({ done, value }) => {
          if (done) {
            return undefined;
          }

          received += decoder.decode(value, { stream: true });

          return pump();
        });
      const draining = pump();

      const publish = async (payload: string): Promise<{ delivered: number }> => {
        const reply = await fetch(`${fleet.origin}/live/publish`, {
          body: payload,
          method: "POST",
        });

        return reply.json<{ delivered: number }>();
      };

      const waitForFrame = async (marker: string): Promise<string> =>
        pollUntil(
          async () => received,
          (text) => text.includes(marker),
          { deadlineMs: 5000, intervalMs: 25 },
        );

      try {
        await expect(publish("first")).resolves.toStrictEqual({ delivered: 1 });
        await expect(waitForFrame("data: first\n\n")).resolves.toContain(
          "event: live\ndata: first\n\n",
        );

        await pause(1500);

        await expect(publish("second")).resolves.toStrictEqual({ delivered: 1 });
        await expect(waitForFrame("data: second\n\n")).resolves.toContain(
          "event: live\ndata: second\n\n",
        );
      } finally {
        await reader.cancel();
        await draining;
      }
    });

    // The same SSE path, but through the real `ShardDO` live handlers and the
    // app surface: `defineLiveStream` serves connect and control, and
    // `ctx.live.publish` reaches the shard's publish route.
    it("serves connect, subscribe, publish and unsubscribe from the real ShardDO", async () => {
      expect.assertions(9);

      const connect = await fetch(`${fleet.origin}/live/tck-feed/connect`);

      expect(connect.status).toBe(200);

      const connectionId = connect.headers.get("x-lunora-live-connection") ?? "";

      expect(connectionId).toMatch(/^[0-9a-f-]{36}$/u);

      const reader = (connect.body ?? new ReadableStream<Uint8Array>()).getReader();
      const decoder = new TextDecoder();
      let received = "";

      const draining = (async (): Promise<void> => {
        for (;;) {
          // eslint-disable-next-line no-await-in-loop -- each chunk is decoded before the next read
          const { done, value } = await reader.read();

          if (done) {
            return;
          }

          received += decoder.decode(value, { stream: true });
        }
      })();

      const control = async (body: Record<string, string>): Promise<Response> =>
        fetch(`${fleet.origin}/live/tck-feed/control`, {
          body: JSON.stringify({ ...body, connectionId }),
          headers: { "content-type": "application/json" },
          method: "POST",
        });

      const publish = async (topic: string, data: unknown): Promise<Response> =>
        fetch(`${fleet.origin}/tck-live/publish`, {
          body: JSON.stringify({ data, topic }),
          headers: { "content-type": "application/json" },
          method: "POST",
        });

      const frameArrived = async (marker: string): Promise<void> => {
        await pollUntil(
          async () => received,
          (text) => text.includes(marker),
          { deadlineMs: 5000, intervalMs: 25 },
        );
      };

      try {
        const subscribed = await control({
          action: "subscribe",
          subscriptionId: "s1",
          topic: "tck:a",
        });

        expect(subscribed.status).toBe(200);
        await expect(
          control({ action: "subscribe", subscriptionId: "s2", topic: "tck:b" }),
        ).resolves.toHaveProperty("status", 200);

        await expect(publish("tck:a", { n: 1 })).resolves.toHaveProperty("status", 200);

        await frameArrived('event: live\ndata: {"topic":"tck:a","data":{"n":1}}\n\n');

        expect(received).toContain('event: live\ndata: {"topic":"tck:a","data":{"n":1}}\n\n');

        // Unsubscribing s1 must stop tck:a. The sentinel on tck:b arrives
        // after the late publish on tck:a, so its frame proves the late one
        // was dispatched and is absent.
        await expect(
          control({ action: "unsubscribe", subscriptionId: "s1", topic: "tck:a" }),
        ).resolves.toHaveProperty("status", 200);

        await publish("tck:a", { n: 2 });
        await publish("tck:b", { n: 3 });
        await frameArrived('data: {"topic":"tck:b","data":{"n":3}}');

        expect(received).not.toContain('"topic":"tck:a","data":{"n":2}');
        expect(received).toContain('event: live\ndata: {"topic":"tck:b","data":{"n":3}}\n\n');
      } finally {
        await reader.cancel();
        await draining;
      }
    });
  });
});
