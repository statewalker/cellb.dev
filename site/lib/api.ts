// The API reference of the published package, from its TypeScript exports: /api/cellb/...,
// under { "generated": "api" } in the sidebar. The kit's generator gives the package one sidebar
// item (its README page); the sidebar here lists each entry point's page, in the order of the
// package's `exports`, so every entry point's index is one click away.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { GenerateContext, GenerateResult } from "@statewalker/site-astro";
import { apiReference } from "@statewalker/site-astro/api";

const generate = apiReference({ packages: ["packages/cellb"], label: "API reference" });

export default async function api(ctx: GenerateContext): Promise<GenerateResult> {
  const result = (await generate(ctx)) ?? {};
  const pkg = JSON.parse(readFileSync(join(ctx.repoRoot, "packages/cellb/package.json"), "utf8"));
  // "./node" → the page api/cellb/node, written by the generator for that entry point. Only
  // entry points with a TypeScript source have a page: not a built script such as
  // ./page-websocket.global.js.
  const entries = Object.entries(pkg.exports as Record<string, string>)
    .filter(([k, source]) => k !== "." && k !== "./package.json" && source.endsWith(".ts"))
    .map(([k]) => k.slice(2));
  const group = result.nav?.api?.[0];
  if (group && "items" in group)
    group.items = [
      { page: "api/cellb", label: "@statewalker/cellb" },
      ...entries.map((e) => ({ page: `api/cellb/${e}`, label: `/${e}` })),
    ];
  return result;
}
