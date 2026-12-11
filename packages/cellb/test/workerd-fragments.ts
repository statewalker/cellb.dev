// Runs fragments on the real workerd (the pinned `workerd` devDependency), from the same
// wrangler.jsonc folders that CellB's fragment host loads (statewalker/cellb.dev#447): one
// workerd service per fragment, named by its id, its `services` bound to the others by id, and
// the socket on the ingress fragment, as `createFragmentHost({ ingress })` serves it. Only what
// the fixtures use is translated: a single-module Worker, text vars, service bindings, and SQLite
// Durable Objects kept on disk.
import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import workerdBinary from "workerd";
import { parseJsonc } from "../src/project/jsonc.js";

// The binary itself: node_modules/.bin/workerd is a Node wrapper that a signal would stop without
// stopping workerd.
const bin =
  typeof workerdBinary === "string"
    ? workerdBinary
    : (workerdBinary as unknown as { default: string }).default;

interface Config {
  main: string;
  compatibility_date: string;
  compatibility_flags?: string[];
  vars?: Record<string, string>;
  services?: { binding: string; service: string }[];
  durable_objects?: { bindings: { name: string; class_name: string }[] };
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

const str = (s: string) => JSON.stringify(s);

/** The workerd config for `fragments` (id → folder), served on `port` through `ingress`. */
function capnp(
  fragments: Record<string, string>,
  ingress: string,
  port: number,
  vars: Record<string, Record<string, string>>,
): { config: string; files: Record<string, string> } {
  const files: Record<string, string> = {};
  const services: string[] = [];
  const workers: string[] = [];
  Object.entries(fragments).forEach(([id, dir], i) => {
    const config = parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")) as Config;
    const module = `${id}/${config.main}`;
    files[module] = join(dir, config.main);
    const bindings = [
      ...Object.entries({ ...config.vars, ...vars[id] }).map(
        ([name, value]) => `(name = ${str(name)}, text = ${str(value)})`,
      ),
      ...(config.services ?? []).map(
        (s) => `(name = ${str(s.binding)}, service = ${str(s.service)})`,
      ),
      ...(config.durable_objects?.bindings ?? []).map(
        (b) => `(name = ${str(b.name)}, durableObjectNamespace = ${str(b.class_name)})`,
      ),
    ];
    const classes = (config.durable_objects?.bindings ?? []).map(
      (b) =>
        `(className = ${str(b.class_name)}, uniqueKey = ${str(`${id}-${b.class_name}`)}, enableSql = true)`,
    );
    services.push(`(name = ${str(id)}, worker = .w${i})`);
    workers.push(`const w${i} :Workerd.Worker = (
  modules = [(name = ${str(config.main)}, esModule = embed ${str(module)})],
  compatibilityDate = ${str(config.compatibility_date)},
  ${config.compatibility_flags?.length ? `compatibilityFlags = [${config.compatibility_flags.map(str).join(", ")}],` : ""}
  bindings = [${bindings.join(", ")}],
  ${classes.length ? `durableObjectNamespaces = [${classes.join(", ")}],\n  durableObjectStorage = (localDisk = "disk"),` : ""}
);`);
  });
  const config = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [${[...services, '(name = "disk", disk = (path = "data", writable = true))'].join(", ")}],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = ${str(ingress)})],
);
${workers.join("\n")}
`;
  return { config, files };
}

export interface WorkerdFragments {
  /** `http://127.0.0.1:<port>`: the ingress fragment's Worker answers every request. */
  readonly origin: string;
  stop(): Promise<void>;
}

/** Starts workerd with `fragments` (id → wrangler folder), its socket on `ingress`. */
export async function startWorkerdFragments(
  fragments: Record<string, string>,
  ingress: string,
  options: { vars?: Record<string, Record<string, string>> } = {},
): Promise<WorkerdFragments> {
  const dir = mkdtempSync(join(tmpdir(), "workerd-fragments-"));
  const port = await freePort();
  const { config, files } = capnp(fragments, ingress, port, options.vars ?? {});
  for (const [to, from] of Object.entries(files)) {
    mkdirSync(join(dir, to, ".."), { recursive: true });
    cpSync(from, join(dir, to));
  }
  mkdirSync(join(dir, "data"));
  writeFileSync(join(dir, "config.capnp"), config);
  const proc: ChildProcess = spawn(bin, ["serve", "--experimental", "config.capnp"], {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  await new Promise<void>((resolve, reject) => {
    const onData = (b: Buffer) => {
      output += b.toString();
      if (output.includes("Listening on")) resolve();
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    proc.on("exit", (code) => reject(new Error(`workerd exited (${code}): ${output.trim()}`)));
    setTimeout(() => reject(new Error(`workerd did not start: ${output.trim()}`)), 30_000);
  });
  return {
    origin: `http://127.0.0.1:${port}`,
    async stop() {
      proc.kill("SIGINT");
      await new Promise((r) => proc.once("exit", r));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
