// Vendors workerd serve's KV, Queues and cron services (Apache-2.0), the modules workerd serves as
// `bundled = "/workerd/kv.js"`, `"/workerd/queues.js"` and `"/workerd/cron.js"`, at the commit of the workerd
// release cellb records its conformance goldens with (the `workerd` devDependency):
//   node scripts/vendor-workerd-services.mjs              (fetches them from GitHub)
//   WORKERD_SRC=/path/to/cloudflare/workerd node scripts/vendor-workerd-services.mjs
//   WORKERD_GIT=/path/to/a/clone node scripts/vendor-workerd-services.mjs  (git show, no checkout)
//
// As scripts/vendor-workerd-workflows.mjs does for the Workflows engine, each module's text is
// kept as it is. Only how it is reached changes, mechanically: workerd evaluates it as a Worker of
// its own whose `cloudflare:workers` and `workerd:bundled` are that Worker's, so here it is
// wrapped as a function a host calls with what those imports give (`kvService(cloudflareWorkers,
// bundled, Response)`, `queuesService(cloudflareWorkers, bundled)`). Its `import`s become the
// function's head, its `export`s declarations the function returns. `unwrap()` undoes exactly
// that, and test/p99-workerd-services-vendor.test.ts checks that it gives back the files whose
// SHA-256 PROVENANCE records.
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** workerd v1.20261217.1: the release of the `workerd` devDependency. */
export const COMMIT = "12d79f4236ce9115700f348e7fb9dbd31246c6fc";
export const TAG = "v1.20261217.1";

/** Each vendored module: its path upstream, the file it becomes, and how it is wrapped. */
export const MODULES = {
  kv: {
    path: "src/workerd/server/kv/kv.js",
    file: "kv.js",
    fn: "kvService",
    args: "cloudflareWorkers, bundled, Response",
    imports: `import { DurableObject } from 'cloudflare:workers';
import bundled from 'workerd:bundled';
`,
    // `Response`: workerd's, whose headers and status text carry any text as its UTF-8, where a
    // host's refuses what is beyond Latin-1, as a value's metadata may be
    // (src/bindings/workerd-headers.ts).
    head: `export function kvService({ DurableObject }, bundled, Response = globalThis.Response) {
`,
    exports: [
      [
        "export class KVNamespace extends DurableObject {",
        "class KVNamespace extends DurableObject {",
      ],
      [
        "export default {\n  async fetch(request, env, ctx) {",
        "const fetchHandler = {\n  async fetch(request, env, ctx) {",
      ],
    ],
    tail: "return { KVNamespace, default: fetchHandler };\n}\n",
  },
  queues: {
    path: "src/workerd/server/queues/queues.js",
    file: "queues.js",
    fn: "queuesService",
    imports: `import { DurableObject, env } from 'cloudflare:workers';
import bundled from 'workerd:bundled';
`,
    head: `export function queuesService({ DurableObject, env }, bundled) {
`,
    exports: [
      [
        "export class QueueShard extends DurableObject {",
        "class QueueShard extends DurableObject {",
      ],
      [
        "export default {\n  async fetch(request, _env, ctx) {",
        "const fetchHandler = {\n  async fetch(request, _env, ctx) {",
      ],
    ],
    tail: "return { QueueShard, default: fetchHandler };\n}\n",
  },
  cron: {
    path: "src/workerd/server/cron/cron.js",
    file: "cron.js",
    fn: "cronService",
    args: "cloudflareWorkers, bundled, Date",
    imports: `import { DurableObject, env } from 'cloudflare:workers';
import bundled from 'workerd:bundled';
`,
    // \`Date\`: the host's clock (a Worker's Date is its I/O time; a host may run a test clock).
    head: `export function cronService({ DurableObject, env }, bundled, Date = globalThis.Date) {
`,
    exports: [
      ["export function parse(expression) {", "function parse(expression) {"],
      ["export function next(c, after) {", "function next(c, after) {"],
      [
        "export function plan(crons, fired, now, retry, failed) {",
        "function plan(crons, fired, now, retry, failed) {",
      ],
      ["export default {\n  async scheduled() {", "const fetchHandler = {\n  async scheduled() {"],
      ["export class Schedule extends DurableObject {", "class Schedule extends DurableObject {"],
    ],
    tail: "return { Schedule, parse, next, plan, default: fetchHandler };\n}\n",
  },
};

const once = (text, part, what) => {
  const at = text.indexOf(part);
  if (at < 0 || text.indexOf(part, at + 1) >= 0)
    throw new Error(`${what}: expected exactly once: ${JSON.stringify(part.slice(0, 60))}`);
};

/** The upstream module `m` as the function a host calls. */
export function wrap(m, source) {
  once(source, m.imports, "the imports");
  let out = source.replace(m.imports, m.head);
  for (const [declared, inside] of m.exports) {
    once(source, declared, "an export");
    out = out.replace(declared, inside);
  }
  if ((out.match(/^(export|import) /gm) ?? []).length !== 1)
    throw new Error("the module imports or exports something this wrapper does not know");
  return out + m.tail;
}

/** The upstream module back from `wrap(m, source)`'s body (the text after the header comment). */
export function unwrap(m, body) {
  if (!body.endsWith(m.tail)) throw new Error("not a wrapped module");
  let out = body.slice(0, -m.tail.length).replace(m.head, m.imports);
  for (const [declared, inside] of m.exports) out = out.replace(inside, declared);
  return out;
}

export const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** The generated file's header: everything before the wrapped module. */
export const header = (m, hash) =>
  `// GENERATED by scripts/vendor-workerd-services.mjs from cloudflare/workerd@${COMMIT} (${TAG})
// ${m.path} (Apache-2.0, ./LICENSE), SHA-256 ${hash}.
// The module's text, unchanged, wrapped as ${m.fn}(${m.args ?? "cloudflareWorkers, bundled"}): its imports of
// cloudflare:workers and workerd:bundled are the function's parameters, its exports what the
// function returns. Do not edit.
`;

async function read(path) {
  // A clone of workerd (blobs fetched on demand): the file at the commit, without a checkout.
  const git = process.env.WORKERD_GIT;
  if (git) return execSync(`git show ${COMMIT}:${path}`, { cwd: git, encoding: "utf8" });
  const src = process.env.WORKERD_SRC;
  if (src) {
    const at = execSync("git rev-parse HEAD", { cwd: src }).toString().trim();
    if (at !== COMMIT) throw new Error(`WORKERD_SRC is at ${at}, not ${COMMIT}`);
    return readFileSync(join(src, path), "utf8");
  }
  const url = `https://raw.githubusercontent.com/cloudflare/workerd/${COMMIT}/${path}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.text();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = resolve(import.meta.dirname, "../vendor/workerd-services");
  mkdirSync(out, { recursive: true });
  const lines = [];
  for (const m of Object.values(MODULES)) {
    const source = await read(m.path);
    const hash = sha256(source);
    const wrapped = wrap(m, source);
    if (unwrap(m, wrapped) !== source) throw new Error(`${m.file}: wrap() does not undo exactly`);
    writeFileSync(join(out, m.file), header(m, hash) + wrapped);
    lines.push(`file    ${m.path}\nsha256  ${hash}`);
  }
  writeFileSync(join(out, "LICENSE"), await read("LICENSE"));
  writeFileSync(
    join(out, "PROVENANCE"),
    `cloudflare/workerd ${TAG}
commit  ${COMMIT}
${lines.join("\n")}
license Apache-2.0 (LICENSE, workerd's own)

kv.js, queues.js and cron.js are those files, unchanged, wrapped by
scripts/vendor-workerd-services.mjs as kvService(cloudflareWorkers, bundled, Response),
queuesService(cloudflareWorkers, bundled) and cronService(cloudflareWorkers, bundled, Date):
kv.js's Response is a parameter, so that its responses carry text as workerd's do, and cron.js's
Date, so that its clock is the host's.
test/p99-workerd-services-vendor.test.ts unwraps them and checks the hashes above.
`,
  );
  console.log(
    `vendor/workerd-services/{kv,queues,cron}.js ← cloudflare/workerd@${COMMIT.slice(0, 7)}`,
  );
}
