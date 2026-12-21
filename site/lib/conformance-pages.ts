// Generates one page per conformance scenario (compatibility/conformance/<name>) and an index
// (compatibility/conformance/examples) from the data scripts/build-examples.ts writes into
// .cache/examples/ (examples.json, built/ and vendor/; run when examples.json is missing). The
// pages were under /examples/ until December 2026: site.json `redirects` sends the old URLs here.
// Each page's "Run it in this tab" is a cell: it runs the project on CellB in a Dedicated
// Worker and compares the answers with the ones celld (or workerd) recorded; lib/check.ts
// presses Run on every page in `sw-site check`.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GenerateContext, GenerateResult } from "@statewalker/site-astro";

interface Example {
  name: string;
  project: string;
  origin: "celld" | "cellb" | "workerd";
  about: string;
  source: string;
  upstream?: string;
  files: { path: string; text: string }[];
  steps: string[];
  seconds: number;
  logs: boolean;
  needsServer: boolean;
  assetEtags: boolean;
  judge: "celld" | "workerd";
  knownGap?: string;
  workerdDiffers?: string;
  workerdServe?: { agrees: boolean; why?: string };
  recorded: unknown;
}

const ORIGIN = {
  celld: "celld's example",
  cellb: "CellB's probe project (a small project written to test one feature)",
  workerd: "workerd's test",
};
/** Where the scenario pages live: `/<BASE>/<name>/`, the index at `/<BASE>/examples/`. */
const BASE = "compatibility/conformance";
/** A vendored file longer than this goes in a collapsed block. */
const LONG_FILE = 80;
const GROUP = {
  celld: "celld's examples",
  cellb: "CellB's probe projects",
  workerd: "workerd's tests",
};
const lang = (p: string) =>
  p.endsWith(".jsonc")
    ? "jsonc"
    : p.endsWith(".json")
      ? "json"
      : p.endsWith(".html")
        ? "html"
        : p.endsWith(".ts")
          ? "ts"
          : /(^|\/)_(headers|redirects)$/.test(p)
            ? "txt"
            : "js";
/** A fence longer than any backtick run in the text. */
const fence = (text: string, info: string) => {
  const ticks = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${ticks}${info}\n${text.replace(/\n$/, "")}\n${ticks}`;
};
const yaml = (s: string) => JSON.stringify(s);

export default function generate(ctx: GenerateContext): GenerateResult {
  const cache = join(ctx.siteDir, ".cache/examples");
  const data = join(cache, "examples.json");
  if (!existsSync(data))
    execFileSync("pnpm", ["--dir", ctx.siteDir, "examples"], { stdio: "inherit" });
  const examples = JSON.parse(readFileSync(data, "utf8")) as Example[];

  // The built projects and sqlite-vec, as the run worker fetches them (/built/<project>/, /vendor/).
  mkdirSync(ctx.publicDir, { recursive: true });
  for (const d of ["built", "vendor"])
    cpSync(join(cache, d), join(ctx.publicDir, d), { recursive: true });

  const out = join(ctx.contentDir, ...BASE.split("/"));
  mkdirSync(out, { recursive: true });
  mkdirSync(ctx.dataDir, { recursive: true });
  for (const e of examples) {
    writeFileSync(
      join(ctx.dataDir, `${e.name}.json`),
      JSON.stringify({
        name: e.name,
        project: e.project,
        judge: e.judge,
        steps: e.steps,
        seconds: e.seconds,
        needsServer: e.needsServer,
        recorded: e.recorded,
      }),
    );
    const files = [...e.files].sort(
      (a, b) =>
        (a.path === "index.js" ? 0 : a.path.startsWith("wrangler") ? 1 : 2) -
          (b.path === "index.js" ? 0 : b.path.startsWith("wrangler") ? 1 : 2) ||
        a.path.localeCompare(b.path),
    );
    const others = examples.filter((x) => x.project === e.project && x.name !== e.name);
    // The first HTTP step as a Request: "POST /x {...}" keeps its method and body.
    const first = e.steps.find((s) => /^[A-Z]+ \//.test(s));
    const [method = "GET", path = "/", ...rest] = first?.split(" ") ?? [];
    const url = `"http://localhost${path.replace(/\{[^}]+\}/g, "")}"`;
    const body = rest.join(" ");
    const init =
      method === "GET"
        ? ""
        : `, { method: ${JSON.stringify(method)}${body && method !== "HEAD" ? `, body: ${JSON.stringify(body)}` : ""} }`;
    const req = `new Request(${url}${init})`;
    const fileLink = (f: { path: string }) =>
      `${e.source.replace("/tree/", "/blob/")}/${f.path.split("/").map(encodeURIComponent).join("/")}`;
    const lines = (f: { text: string }) => f.text.replace(/\n$/, "").split("\n").length;
    // A long file (workerd's vendored tests run to 2,000 lines) is collapsed under its name.
    const showFile = (f: { path: string; text: string }) => {
      const code = fence(f.text, `${lang(f.path)} title=${yaml(`${e.project}/${f.path}`)}`);
      if (lines(f) <= LONG_FILE && !/-test\.js$/.test(f.path)) return `${code}\n`;
      return [
        "<details>",
        `<summary><code>${e.project}/${f.path}</code> (${lines(f).toLocaleString("en")} lines)</summary>`,
        "",
        `[The file on GitHub](${fileLink(f)})`,
        "",
        code,
        "",
        "</details>",
        "",
      ].join("\n");
    };
    const serve = e.workerdServe
      ? e.workerdServe.agrees
        ? "`workerd serve` gives the same answers."
        : `\`workerd serve\` answers differently${e.workerdServe.why ? `: ${e.workerdServe.why}` : ""}.`
      : "This scenario is not run on `workerd serve`.";
    const source =
      e.origin === "celld"
        ? `denoland/celld · examples/${e.project}`
        : `statewalker/cellb.dev · packages/cellb/conformance/${e.origin === "cellb" ? "projects" : "workerd-tests"}/${e.project}`;
    const md = [
      "---",
      `title: ${yaml(`Conformance: ${e.name}`)}`,
      `description: ${yaml(e.about || `The ${e.project} conformance scenario.`)}`,
      `tags: [conformance, ${e.origin}${e.knownGap ? ", known-difference" : ""}${e.judge === "workerd" ? ", judged-by-workerd" : ""}]`,
      "---",
      "",
      `**${ORIGIN[e.origin]}**${e.knownGap ? " · known difference" : ""}${e.judge === "workerd" ? " · judged by workerd" : ""}. ${e.about}`,
      "",
      `[${source}](${e.source})${e.upstream ? ` · [the test in cloudflare/workerd](${e.upstream})` : ""} · [all conformance examples](/${BASE}/examples/)`,
      "",
      serve,
      "",
      e.knownGap
        ? `:::caution[A known difference]\nThe answers below are expected to differ: ${e.knownGap}.\n:::\n`
        : "",
      e.judge === "workerd"
        ? `:::note[Judged by workerd]\nCellB follows workerd here on purpose, so the answers are compared with workerd's run of the same project, not celld's.${e.workerdDiffers ? ` The difference: ${e.workerdDiffers}.` : ""}\n:::\n`
        : "",
      others.length
        ? `The same project, other requests: ${others.map((x) => `[${x.name}](/${BASE}/${x.name}/)`).join(", ")}.\n`
        : "",
      "## Run it in this tab",
      "",
      `The button starts a Dedicated Worker that loads the project with \`loadProject\`, from the folder \`cellb build\` made when this site was built, and runs it on CellB with SQLite WASM on OPFS. Then it sends the requests below and puts each answer next to the one ${e.judge} gave to the same request.${e.seconds > 0 ? ` The run takes about ${e.seconds} s, as the script waits for timers to fire.` : ""}${e.needsServer ? " `{wsserver}` stands for a WebSocket server on 127.0.0.1, where the recording's ran: CellB's internet service refuses loopback addresses by default, as `workerd serve`'s does." : ""}${e.assetEtags ? " A folder loaded over HTTP carries no modification times, so CellB's `ETag` of an asset is the SHA-256 of its bytes (`<etag>`) where `workerd serve`'s holds the file's time: a [documented difference](/services/static-assets/#where-cellb-differs-from-workerd-serve), which the comparison takes as the same." : ""}`,
      "",
      fence(
        `import { runPanel } from "@site/lib/conformance-run.ts";\nimport example from "@generated/data/${e.name}.json";\ndisplay(runPanel(example));`,
        "js cell",
      ),
      "",
      "## Run it in your app",
      "",
      "The same project folder runs in Node and in a browser, through one function, `loadProject`. Node reads the folder and bundles the Worker as it loads it. A browser loads the folder that `cellb build` wrote ahead of time: this page does exactly that when you press Run.",
      "",
      fence(
        `import { loadProject } from "@statewalker/cellb/node";\n\n// The project folder: wrangler.jsonc and the Worker's sources\nconst project = await loadProject("./${e.project}", { data: "./data" });\n\nconst res = await project.fetch(${req});\nconsole.log(res.status, await res.text());\nawait project.close();`,
        'ts title="node.ts"',
      ),
      "",
      fence(
        `# Once, on your machine or in CI: the folder a browser loads\nnpx cellb build ./${e.project} --out public/built/${e.project}`,
        'sh title="shell"',
      ),
      "",
      fence(
        `// In a Dedicated Worker\nimport { loadProject } from "@statewalker/cellb/browser";\n\nconst project = await loadProject("/built/${e.project}/", { data: "${e.project}" });\n\nconst res = await project.fetch(${req});\nconsole.log(res.status, await res.text());\nawait project.close();`,
        'ts title="worker.ts"',
      ),
      "",
      "## The project",
      "",
      ...files.map(showFile),
    ].join("\n");
    writeFileSync(join(out, `${e.name}.md`), md);
  }

  // The index: every scenario, grouped by where its project comes from.
  const index = [
    "---",
    "title: Conformance examples",
    `description: ${yaml(`The ${examples.length} conformance scenarios, each runnable in this tab and compared with the answers celld or workerd recorded.`)}`,
    "---",
    "",
    `Each page below shows one conformance scenario: the project's sources, the requests it sends, and a button that runs it on CellB in this tab and puts each answer next to the one celld (or workerd) recorded for the same request. The pages are generated from \`packages/cellb/conformance\` when the site is built; how the answers are recorded and judged is in [Conformance](/compatibility/conformance/).`,
    "",
  ];
  for (const origin of ["celld", "cellb", "workerd"] as const) {
    const list = examples.filter((e) => e.origin === origin);
    index.push(
      `## ${GROUP[origin]} (${list.length})`,
      "",
      "| Example | What it shows |",
      "|---|---|",
      ...list.map(
        (e) =>
          `| [${e.name}](/${BASE}/${e.name}/)${e.knownGap ? " ⚠" : ""} | ${(e.about || "").replace(/\|/g, "\\|")} |`,
      ),
      "",
    );
  }
  index.push(
    "⚠ marks a known difference: its answers are expected to differ from the recorded ones.",
    "",
  );
  writeFileSync(join(out, "examples.md"), index.join("\n"));
  // The sidebar: every scenario, grouped as in the index; a known difference carries a badge.
  const nav = (["celld", "cellb", "workerd"] as const).map((origin) => ({
    label: GROUP[origin],
    collapsed: true,
    items: examples
      .filter((e) => e.origin === origin)
      .map((e) => ({
        label: e.name,
        page: `${BASE}/${e.name}`,
        ...(e.knownGap ? { badge: { text: "differs", variant: "caution" } } : {}),
      })),
  }));
  return { pages: examples.length + 1, nav: { conformance: nav } };
}
