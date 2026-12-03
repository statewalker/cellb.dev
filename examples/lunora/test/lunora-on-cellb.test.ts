import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProject } from "@statewalker/cellb/node";
import { describe, expect, it } from "vitest";
import { liveUpdate, rpc, type Todo } from "./scenario.js";

// Lunora's todo-app, built for `target: "celld"` (lunora.config.ts; `pnpm test` runs codegen).
const app = join(import.meta.dirname, "..");

describe("Lunora's todo-app (celld target) on cellb, Node", () => {
  it("loads, and todos:add and todos:list answer over POST /_lunora/rpc", async () => {
    const project = await loadProject(app);
    try {
      expect(project.unsupported).toEqual([]);
      const id = await rpc<string>(project, "todos:add", { text: "first" });
      expect(typeof id).toBe("string");
      const list = await rpc<Todo[]>(project, "todos:list");
      expect(list.map((t) => t.text)).toEqual(["first"]);
    } finally {
      await project.close();
    }
  }, 60_000);

  it("pushes the new list to a second client subscribed on /_lunora/ws", async () => {
    const project = await loadProject(app);
    try {
      const { seen, sockets, status } = await liveUpdate(project, "live");
      expect(seen[0]).toEqual([]);
      expect(seen.at(-1)).toEqual(["live"]);
      // The push came over the reader's socket, not a polling fallback.
      expect(sockets).toContain("/_lunora/ws");
      expect(status).toBe("connected");
    } finally {
      await project.close();
    }
  }, 60_000);

  it("keeps the data across a runtime restart", async () => {
    const data = mkdtempSync(join(tmpdir(), "lunora-on-cellb-"));
    const first = await loadProject(app, { data });
    try {
      await rpc(first, "todos:add", { text: "kept" });
    } finally {
      await first.close();
    }
    const second = await loadProject(app, { data });
    try {
      const list = await rpc<Todo[]>(second, "todos:list");
      expect(list.map((t) => t.text)).toEqual(["kept"]);
    } finally {
      await second.close();
    }
  }, 60_000);
});
