// statewalker/cellb.dev#242: in the fragment host, each nodejs_compat project reads its own text
// vars from process.env (the global and node:process), and never writes the real process.env.
import { resolve } from "node:path";
import { createFragmentHost } from "@statewalker/cellb/node";
import { afterEach, describe, expect, test } from "vitest";
import { addRouter, ROUTER } from "./fragment-router.js";

const PKG = resolve(import.meta.dirname, "..");
const A = resolve(PKG, "test/fixtures/fragments/env-a");
const B = resolve(PKG, "test/fixtures/fragments/env-b");
const opened: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const p of opened.splice(0)) await p.close();
});

async function read(host: { fetch(r: Request): Promise<Response> }, id: string) {
  const res = await host.fetch(new Request(`http://localhost/fragments/${id}/`));
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, string | null>;
}

describe("P82 process.env per project in the fragment host", () => {
  test("two nodejs_compat projects with the same var names each read their own", async () => {
    const before = {
      LABEL: process.env.LABEL,
      ONLY_A: process.env.ONLY_A,
      ONLY_B: process.env.ONLY_B,
    };
    // Reached through the tests' router (the engine routes no path, statewalker/cellb.dev#447).
    const host = createFragmentHost({ ingress: ROUTER });
    opened.push(host);
    await addRouter(host, ["org.example.env-a", "org.example.env-b"]);
    await host.add("org.example.env-a", A);
    await host.add("org.example.env-b", B);
    expect(await read(host, "org.example.env-a")).toEqual({
      global: "env-a",
      imported: "env-a",
      named: "env-a",
      cjs: "env-a",
      cjsEmitter: "function",
      env: "env-a",
      onlyA: "yes",
      onlyB: null,
    });
    expect(await read(host, "org.example.env-b")).toEqual({
      global: "env-b",
      imported: "env-b",
      named: "env-b",
      cjs: "env-b",
      cjsEmitter: "function",
      env: "env-b",
      onlyA: null,
      onlyB: "yes",
    });
    // The host's own process.env is left as it was, before and after remove().
    expect({
      LABEL: process.env.LABEL,
      ONLY_A: process.env.ONLY_A,
      ONLY_B: process.env.ONLY_B,
    }).toEqual(before);
    await host.remove("org.example.env-a");
    expect(process.env.ONLY_A).toBe(before.ONLY_A);
    expect(await read(host, "org.example.env-b")).toMatchObject({ global: "env-b", onlyA: null });
  });
});
