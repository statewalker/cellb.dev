/**
 * Records, on workerd through Miniflare 4, the scenarios `workerd serve` cannot run
 * (record-workerd-serve.ts): Miniflare gives workerd what a wrangler.jsonc cannot ask of
 * `workerd serve`, Worker Loaders and service bindings to the Worker's own entrypoints.
 *   npx tsx conformance/record-workerd.ts [name...]
 * Writes conformance/golden-workerd/<name>.json, which judges the scenarios with
 * `judge: "workerd"`; without names it records those. Miniflare runs the pinned `workerd`
 * devDependency, the binary record-workerd-serve.ts runs, not the one Miniflare bundles.
 *
 * A scenario with `logs` also records what user code logged, formatted as Node's util.format,
 * masked and sorted: every level of the Worker's console, from workerd's structured logs, where
 * workerd's own messages are told apart (workerd-logs.ts). It prints, for information only,
 * whether celld's old recording (golden/) agrees. Projects with a binding it does not map
 * (another Worker's service, a celld-only flag) are skipped and listed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Miniflare } from "miniflare";
import workerdBinary from "workerd";
import { parseJsonc } from "../src/project/jsonc.ts";
import { startReferenceServer } from "../test/ws-reference-server.ts";
import { httpTarget } from "./http-target.ts";
import { projectDir } from "./projects.ts";
import { alignDocumentedDifferences, normalizeLogs, runScenario, scenarios } from "./scenarios.ts";
import { workerConsoleOfStructured } from "./workerd-logs.ts";

const MAPPED = new Set([
  "$schema",
  "name",
  "main",
  "compatibility_date",
  "compatibility_flags",
  "vars",
  "durable_objects",
  "migrations",
  "worker_loaders",
  "services",
  "kv_namespaces",
]);
// Flags only celld knows (workerd refuses to start on them).
const CELLD_ONLY_FLAGS = new Set(["sqlite_vec"]);
const here = import.meta.dirname;
const root = resolve(here, "../../..");
const names = process.argv.slice(2).length
  ? process.argv.slice(2)
  : Object.keys(scenarios).filter((n) => scenarios[n].judge === "workerd");
// The binary's path: the package's default export, or its `default` under some loaders.
process.env.MINIFLARE_WORKERD_PATH =
  typeof workerdBinary === "string"
    ? workerdBinary
    : (workerdBinary as unknown as { default: string }).default;
const miniflareVersion = JSON.parse(
  readFileSync(resolve(here, "../node_modules/miniflare/package.json"), "utf8"),
).version;
const workerdVersion = JSON.parse(
  readFileSync(resolve(here, "../node_modules/workerd/package.json"), "utf8"),
).version;
// What a terminal would color (workerd colors its console when Miniflare asks it to).
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
mkdirSync(resolve(here, "golden-workerd"), { recursive: true });
let failed = false;

for (const name of names) {
  const scenario = scenarios[name];
  const dir = projectDir(name);
  const config = parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")) as Record<
    string,
    unknown
  > & {
    name: string;
    main: string;
    compatibility_date: string;
    compatibility_flags?: string[];
    vars?: Record<string, string>;
    durable_objects?: { bindings: { name: string; class_name: string }[] };
    migrations?: { new_sqlite_classes?: string[]; new_classes?: string[] }[];
    worker_loaders?: { binding: string }[];
    services?: { binding: string; service: string; entrypoint?: string }[];
    kv_namespaces?: { binding: string; id: string }[];
  };
  const unmapped = [
    ...Object.keys(config).filter((k) => !MAPPED.has(k)),
    ...(config.compatibility_flags ?? []).filter((f) => CELLD_ONLY_FLAGS.has(f)),
    // A service binding to another Worker would need that Worker's project.
    ...(config.services ?? [])
      .filter((s) => s.service !== config.name)
      .map((s) => `service ${s.service}`),
  ];
  if (unmapped.length) {
    console.log(`skip ${name}: ${unmapped.join(", ")}`);
    continue;
  }
  const ref = scenario.wsServer ? await startReferenceServer() : undefined;
  let stdout = "";
  let stderr = "";
  const mf = new Miniflare({
    name: config.name,
    modules: true,
    scriptPath: join(dir, config.main),
    modulesRoot: dir,
    // As wrangler: .js/.mjs are ES modules (Miniflare's default reads .js as CommonJS).
    modulesRules: [{ type: "ESModule", include: ["**/*.js", "**/*.mjs"] }],
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags ?? [],
    bindings: config.vars ?? {},
    durableObjects: Object.fromEntries(
      [
        ...(config.durable_objects?.bindings ?? []),
        // As wrangler: every migrated class is a namespace (ctx.exports.<Class>), bound or not.
        // Miniflare declares namespaces only for bindings, so an unbound class gets one that
        // the scenarios do not use.
        ...(config.migrations ?? [])
          .flatMap((m) => [...(m.new_sqlite_classes ?? []), ...(m.new_classes ?? [])])
          .filter((c) => !config.durable_objects?.bindings.some((b) => b.class_name === c))
          .map((c) => ({ name: `__EXPORTS_${c}`, class_name: c })),
      ].map((b) => [b.name, { className: b.class_name, useSQLite: true }]),
    ),
    workerLoaders: Object.fromEntries((config.worker_loaders ?? []).map((l) => [l.binding, {}])),
    // The Worker's own entrypoints, by its name.
    serviceBindings: Object.fromEntries(
      (config.services ?? []).map((s) => [
        s.binding,
        s.entrypoint ? { name: s.service, entrypoint: s.entrypoint } : s.service,
      ]),
    ),
    kvNamespaces: Object.fromEntries((config.kv_namespaces ?? []).map((k) => [k.binding, k.id])),
    // The console as JSON lines with their level, workerd's own messages with their source:
    // console.warn and error then come apart from workerd's messages (statewalker/cellb.dev#537).
    structuredWorkerdLogs: true,
    handleRuntimeStdio(out, err) {
      out.on("data", (b: Buffer) => (stdout += b.toString()));
      err.on("data", (b: Buffer) => (stderr += b.toString()));
    },
  });
  try {
    const url = await mf.ready;
    const from = stdout.length;
    const errFrom = stderr.length;
    // workerd's stack traces name files of this checkout: kept out of the committed goldens.
    const transcript = JSON.parse(
      JSON.stringify(
        await runScenario(
          httpTarget(url.origin, ref ? `ws://127.0.0.1:${ref.port}` : undefined),
          scenario,
        ),
      )
        .split(root)
        .join("{root}"),
    );
    let logs: string[] | undefined;
    if (scenario.logs) {
      await new Promise((r) => setTimeout(r, scenario.settleMs ?? 1500));
      logs = normalizeLogs(
        workerConsoleOfStructured(stdout.slice(from), stderr.slice(errFrom)).map((line) =>
          line.replace(ANSI, ""),
        ),
        scenario,
      );
    }
    writeFileSync(
      resolve(here, "golden-workerd", `${name}.json`),
      `${JSON.stringify(
        {
          workerd: `${workerdVersion} (miniflare ${miniflareVersion})`,
          transcript,
          ...(logs ? { logs } : {}),
        },
        null,
        2,
      )}\n`,
    );
    const goldenFile = resolve(here, "golden", `${name}.json`);
    const celld = existsSync(goldenFile)
      ? JSON.parse(readFileSync(goldenFile, "utf8")).transcript
      : undefined;
    if (!celld) console.log(`✓ ${name} (no celld recording)`);
    else if (isDeepStrictEqual(alignDocumentedDifferences(transcript, celld), celld))
      console.log(`✓ ${name} (celld agrees)`);
    else console.log(`✓ ${name} (celld differs)`);
  } catch (e) {
    failed = true;
    console.log(`✗ ${name}: ${(e as Error).message.split("\n")[0]}`);
    // workerd's own messages: KJ's on stdout (structured logs), the command line's on stderr.
    for (const text of [stdout, stderr])
      if (text) console.log(text.trim().split("\n").slice(-20).join("\n"));
  } finally {
    await mf.dispose().catch(() => {}); // a project that failed to load has nothing to stop
    await ref?.close();
  }
}
process.exit(failed ? 1 : 0);
