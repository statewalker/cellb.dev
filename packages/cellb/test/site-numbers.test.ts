// The numbers the site's pages state about CellB and workerd are the compatibility matrix's
// (conformance/workerd-matrix.ts, which counts the conformance corpus itself): a page that gives
// an older count fails here, as docs/workerd-matrix.md fails test/workerd-matrix.test.ts.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scenarios } from "../conformance/scenarios.js";
import { matrixCounts, verdictOf } from "../conformance/workerd-matrix.js";
import { differs } from "../conformance/workerd-serve-differs.js";

const site = (page: string) =>
  readFileSync(join(import.meta.dirname, "../../../site/content", page), "utf8");
/** A page's prose with its line breaks as spaces: a sentence the page wraps reads as one line. */
const prose = (page: string) => site(page).replace(/\s+/g, " ");

const counts = matrixCounts();
const known = counts.knownGaps.length;
const knownDifferences = `${known} ${known === 1 ? "scenario is a known difference" : "scenarios are known differences"}`;

/** Sentences both pages carry, with the matrix's numbers. */
const shared = [
  `\`workerd serve\` records answers for ${counts.recorded} scenarios, and CellB matches ${counts.alike} of them.`,
  knownDifferences,
  `All ${counts.scenarios} recorded scenarios are replayed`,
];

/** The cells of each table row of a page, by its first cell. */
function tableRows(page: string): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  for (const line of page.split("\n")) {
    if (!line.startsWith("| ") || line.startsWith("|---")) continue;
    const cells = line
      .slice(1, -1)
      .split(" | ")
      .map((c) => c.trim());
    rows.set(cells[0], cells);
  }
  return rows;
}

describe("the site's numbers", () => {
  it("are the matrix's on the compatibility page", () => {
    const page = prose("compatibility/index.md");
    for (const text of [
      ...shared,
      `**${counts.alike} / ${counts.recorded}**: same answers as \`workerd serve\`;`,
      `**${counts.scenarios}**: recorded scenarios;`,
      `**${known}**: known gaps`,
      `${counts.scenarios - counts.recorded} more cannot be recorded by \`workerd serve\`: ${counts.miniflare} need a field`,
      `through Miniflare, and CellB matches ${counts.miniflareAlike} of them.`,
      `${counts.flagsHonoured} of workerd's ${counts.flags} flags honoured`,
    ])
      expect(page.includes(text), `the page lacks: ${text}`).toBe(true);
  });

  it("name on the compatibility page each scenario that differs, and each celld judges", () => {
    const page = site("compatibility/index.md");
    for (const name of [
      ...Object.keys(differs),
      ...Object.keys(scenarios).filter((n) => !scenarios[n].judge),
    ])
      expect(page.includes(`\`${name}\``), `the page does not name ${name}`).toBe(true);
  });

  it("give each feature of the matrix a row with its counts", () => {
    const rows = tableRows(site("compatibility/index.md"));
    for (const [feature, c] of counts.features) {
      expect(rows.has(feature), feature).toBe(true);
      expect(rows.get(feature)?.[3], feature).toBe(verdictOf(c));
    }
  });

  it("are the matrix's on the home page", () => {
    const page = prose("index.md");
    for (const text of shared) expect(page.includes(text), `the page lacks: ${text}`).toBe(true);
  });

  it("list on Known gaps every known gap, and no other scenario", () => {
    const rows = tableRows(readFileSync(join(import.meta.dirname, "../docs/gaps.md"), "utf8"));
    const listed = [...rows.keys()]
      .map((cell) => /^`([^`]+)`$/.exec(cell)?.[1])
      .filter((n): n is string => !!n && n in scenarios);
    expect(listed.sort()).toEqual([...counts.knownGaps].sort());
  });
});
