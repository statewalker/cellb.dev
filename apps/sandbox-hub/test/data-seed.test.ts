// The preview's data in a deploy (Ship with "the preview's data": .cellb-data/), on the host alone
// (no mesh): the databases of a data directory as CellB keeps it, in workerd's storage format
// (`<namespace>/<id>.sqlite`, the default of new data) or in celld's (flat `<Class>_<id>.sqlite`,
// deprecated, kept where it is found). A new app starts from them, a redeploy keeps its own data
// unless replaceData.
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProject } from "@statewalker/cellb/node";
import { createAppHost } from "../src/host.ts";

const b64 = (t: string | Uint8Array) => Buffer.from(t).toString("base64");
const config = {
  name: "counter",
  main: "worker.js",
  no_bundle: true,
  compatibility_date: "2026-02-24",
  durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
  migrations: [{ tag: "v1", new_sqlite_classes: ["Counter"] }],
};
const worker = `import { DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject {
  async hit() {
    const n = ((await this.ctx.storage.get("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return n;
  }
}
export default {
  async fetch(request, env) {
    return new Response(\`#\${await env.COUNTER.get(env.COUNTER.idFromName("one")).hit()}\`);
  },
};
`;
const folder = { "/wrangler.json": b64(JSON.stringify(config)), "/worker.js": b64(worker) };

const fail = (m: string) => {
  throw new Error(m);
};
const dir = await mkdtemp(join(tmpdir(), "sandbox-hub-seed-"));
const host = createAppHost({ dir, log: () => {} });
const put = async (app: string, files: Record<string, string>, replaceData = false) => {
  const res = await host.mounts["/host"](
    new Request(`http://local/host/apps/${app}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ files: { ...folder, ...files }, replaceData }),
    }),
  );
  return { status: res.status, body: await res.text() };
};
const hit = async (app: string) =>
  (await host.mounts["/apps"](new Request(`http://local/apps/${app}/`))).text();
const expectStatus = (what: string, got: { status: number; body: string }, status: number) => {
  if (got.status !== status) fail(`${what}: ${got.status} ${got.body.slice(0, 300)}`);
};
const expectHit = async (app: string, n: number) => {
  const got = await hit(app);
  if (got !== `#${n}`) fail(`${app}: ${got}, not #${n}`);
};
/** The data directory's databases, as `.cellb-data/` files of a deploy. */
const seedOf = async (data: string) => {
  const files: Record<string, string> = {};
  for (const rel of await readdir(data, { recursive: true }))
    if (/\.(sqlite|facets)$/.test(rel) && !rel.startsWith("__cellb"))
      files[`/.cellb-data/${rel.split("\\").join("/")}`] = b64(await readFile(join(data, rel)));
  return files;
};

/** A preview's data, as its project left it once closed: `hits` hits in `format`. */
const previewData = async (format: "workerd" | "celld", hits: number) => {
  const root = await mkdtemp(join(tmpdir(), `sandbox-hub-${format}-`));
  const app = join(root, "app");
  await mkdir(app);
  await writeFile(join(app, "wrangler.json"), JSON.stringify(config));
  await writeFile(join(app, "worker.js"), worker);
  const p = await loadProject(app, { data: join(root, "data"), format });
  for (let i = 0; i < hits; i++) await p.fetch(new Request("http://x/"));
  await p.close();
  return seedOf(join(root, "data"));
};

try {
  // A new app's data: workerd's format, as workerd serve lays it out.
  expectStatus("deploy counter", await put("counter", {}), 200);
  await expectHit("counter", 1);
  const layout = await readdir(join(dir, "counter", "data"), { recursive: true });
  if (!layout.some((f) => /^counter-Counter\/[0-9a-f]{64}\.sqlite$/.test(f.split("\\").join("/"))))
    fail(`not workerd's layout: ${layout.join(", ")}`);

  // A preview's data in workerd's format.
  const seed = await previewData("workerd", 3);
  if (
    !Object.keys(seed).some((f) =>
      /^\/\.cellb-data\/counter-Counter\/[0-9a-f]{64}\.sqlite$/.test(f),
    )
  )
    fail(`not workerd's layout: ${Object.keys(seed).join(", ")}`);
  expectStatus("deploy counter2 with a preview's data", await put("counter2", seed), 200);
  await expectHit("counter2", 4);
  expectStatus("redeploy counter2 with data", await put("counter2", seed), 200);
  await expectHit("counter2", 5); // its own data kept
  expectStatus("replace counter2's data", await put("counter2", seed, true), 200);
  await expectHit("counter2", 4);

  // A preview's data in celld's format (a pool kept in it): flat files, kept so.
  const flat = await previewData("celld", 7);
  if (!Object.keys(flat).some((f) => /^\/\.cellb-data\/Counter_[0-9a-f]{64}\.sqlite$/.test(f)))
    fail(`not celld's layout: ${Object.keys(flat).join(", ")}`);
  expectStatus("deploy counter3 with celld's data", await put("counter3", flat), 200);
  await expectHit("counter3", 8);
  // An app replacing its data with a preview's of the other format takes the preview's.
  expectStatus("replace counter3's data with workerd's", await put("counter3", seed, true), 200);
  await expectHit("counter3", 4);
  expectStatus("replace counter2's data with celld's", await put("counter2", flat, true), 200);
  await expectHit("counter2", 8);

  // Only a data directory's databases under .cellb-data/.
  for (const bad of [
    "/.cellb-data/x.sqlite/y",
    "/.cellb-data/a/b/c/d.sqlite",
    "/.cellb-data/x.txt",
  ])
    expectStatus(`a bad path ${bad}`, await put("counter4", { [bad]: b64("x") }), 400);
  console.log("data seeding: workerd's and celld's layouts seed an app; bad paths refused");
} finally {
  await host.close();
}
