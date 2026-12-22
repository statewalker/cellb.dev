// statewalker/cellb.dev#587: where `await` is lowered (a browser bundle with nodejs_compat, so
// that AsyncLocalStorage stores survive it), esbuild's async generators made plain objects;
// workerd's are AsyncGenerators. nativeAsyncGenerators() makes them so, with the stores their
// bodies see unchanged. The scenario modules-async-generators{,-als} checks it in Chromium.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as esbuildNode from "esbuild";
import * as esbuildWasm from "esbuild-wasm";
import { beforeAll, describe, expect, it } from "vitest";
import { AsyncLocalStorage, installAsyncContext } from "../src/node-compat/async_hooks.js";
import { bundleWorkerForBrowser } from "../src/project/browser-bundle.js";
import { nativeAsyncGenerators } from "../src/project/native-async-generators.js";

const PROJECT = join(import.meta.dirname, "../conformance/projects/modules-async-generators");
const golden = (name: string) =>
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, `../conformance/golden-workerd-serve/${name}.json`),
      "utf8",
    ),
  ).transcript as { request: string; body: unknown }[];

/** The scenario's Worker, with the polyfill's AsyncLocalStorage (the test's realm carries it). */
const SOURCE = readFileSync(join(PROJECT, "index.js"), "utf8").replace(
  'import { AsyncLocalStorage } from "node:async_hooks";',
  "const { AsyncLocalStorage } = globalThis.__p587;",
);

const LOWER = { "async-await": false, "async-generator": false, "for-await": false };

/** The Worker as esbuild lowers it for a browser bundle (bundleWorkerForBrowser's options). */
async function lowered(esbuild: typeof esbuildNode): Promise<string> {
  const r = await esbuild.build({
    stdin: { contents: SOURCE, loader: "js" },
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
    keepNames: true,
    supported: LOWER,
    logLevel: "silent",
  });
  return r.outputFiles[0].text;
}

const load = (code: string) =>
  import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`) as Promise<{
    default: { fetch(r: Request): Promise<Response> };
  }>;

async function answers(code: string, paths: string[]) {
  const worker = (await load(code)).default;
  const out: unknown[] = [];
  for (const path of paths)
    out.push(await (await worker.fetch(new Request(`http://x${path}`))).json());
  return out;
}

const AsyncGeneratorPrototype = Object.getPrototypeOf(async function* () {}.prototype);

beforeAll(async () => {
  (globalThis as Record<string, unknown>).__p587 = { AsyncLocalStorage };
  installAsyncContext();
  await esbuildWasm.initialize({});
});

describe("nativeAsyncGenerators", () => {
  it("the lowered Worker without it answers with esbuild's plain objects (#587)", async () => {
    const [shape] = (await answers(await lowered(esbuildNode), ["/shape"])) as {
      error?: string;
    }[];
    // Its prototype is Object.prototype, whose own prototype is null.
    expect(shape.error).toMatch(/^TypeError: Cannot read properties of null/);
  });

  for (const [name, esbuild] of [
    ["esbuild", esbuildNode],
    ["esbuild-wasm (bundleCompiler's)", esbuildWasm],
  ] as const)
    it(`makes ${name}'s lowered async generators AsyncGenerators, as workerd serve's`, async () => {
      const code = nativeAsyncGenerators(await lowered(esbuild as typeof esbuildNode));
      expect(code).toMatch(/__cellbAsyncGeneratorObject/);
      const expected = [
        ...golden("modules-async-generators"),
        ...golden("modules-async-generators-als"),
      ];
      expect(
        await answers(
          code,
          expected.map((s) => s.request.replace(/^GET /, "")),
        ),
      ).toEqual(expected.map((s) => s.body));
    });

  it("leaves a bundle without lowered async generators as it is", async () => {
    const r = await esbuildNode.build({
      stdin: { contents: "export async function* g() { yield 1; }", loader: "js" },
      bundle: true,
      write: false,
      format: "esm",
      target: "es2022",
      logLevel: "silent",
    });
    expect(nativeAsyncGenerators(r.outputFiles[0].text)).toBe(r.outputFiles[0].text);
  });

  it("keeps the realm's other async generators native", async () => {
    await load(nativeAsyncGenerators(await lowered(esbuildNode)));
    async function* native(): AsyncGenerator<unknown, unknown, unknown> {
      const got = yield 1;
      yield got;
      return undefined;
    }
    const gen = native();
    expect(Object.getPrototypeOf(Object.getPrototypeOf(gen))).toBe(AsyncGeneratorPrototype);
    expect(await gen.next()).toEqual({ value: 1, done: false });
    expect(await gen.next("back")).toEqual({ value: "back", done: false });
    expect(await gen.return("end")).toEqual({ value: "end", done: true });
    // A receiver that is no async generator: the native method's own refusal.
    await expect(AsyncGeneratorPrototype.next.call({}) as Promise<unknown>).rejects.toThrow(
      TypeError,
    );
    for (const m of ["next", "return", "throw"]) {
      const d = Object.getOwnPropertyDescriptor(AsyncGeneratorPrototype, m);
      expect([d?.enumerable, d?.writable, d?.configurable, d?.value.name, d?.value.length]).toEqual(
        [false, true, true, m, 1],
      );
    }
  });

  it("bundleWorkerForBrowser makes a nodejs_compat bundle's async generators AsyncGenerators", async () => {
    const code = await bundleWorkerForBrowser(join(PROJECT, "index.js"), { nodeCompat: true });
    expect(code).toMatch(/__cellbAsyncGeneratorObject\(__cellbLoweredAsyncGenerator\(/);
    // Not lowered (a realm with AsyncContext): native async generators.
    const plain = await bundleWorkerForBrowser(join(PROJECT, "index.js"), {
      nodeCompat: true,
      lowerAwait: false,
    });
    expect(plain).not.toMatch(/__asyncGenerator/);
  });
});
