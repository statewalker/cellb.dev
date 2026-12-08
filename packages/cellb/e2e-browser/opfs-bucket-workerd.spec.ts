import { expect, test } from "@playwright/test";
import { bundleProjectForBrowser } from "../conformance/browser-bundle.ts";

// The OPFS bucket of opfs-bucket.spec.ts in workerd's format (`format: "workerd"`,
// statewalker/cellb.dev#269): cells move between browser nodes through workerd's ownership
// records, snapshots and per-commit batches of SQLite pages (gzipped Cap'n Proto), and the
// bucket holds workerd's layout, so a workerd cluster could share it.
test("cells and facets continue across browser nodes through an OPFS bucket in workerd's format", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("/projects/");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const fleet = `fleet-wd-${Date.now().toString(36)}`;
  const run = async (name: string, node: string, paths: string[], pool?: string) => {
    const project = await bundleProjectForBrowser(name);
    const r = await page.evaluate((job) => (window as any).__runProject(job), {
      project,
      scenario: name,
      paths,
      pool,
      bucket: { opfs: fleet, node, format: "workerd" },
    });
    expect(r.ok, r.error).toBe(true);
    return (r.answers as string[]).map((t) => JSON.parse(t));
  };
  const n = (xs: { n: number }[]) => xs.map((x) => x.n);
  const poolA = `cells-${fleet}-a`;
  const inc = ["/increment?name=x"];
  expect(n(await run("counter", "browser-a", [...inc, ...inc], poolA))).toEqual([1, 2]);
  expect(n(await run("counter", "browser-b", inc))).toEqual([3]);
  expect(n(await run("counter", "browser-a", inc, poolA))).toEqual([4]);
  expect(await run("facet-store", "browser-a", ["/"])).toEqual([{ facet: 1, parent: 1 }]);
  expect(await run("facet-store", "browser-b", ["/"])).toEqual([{ facet: 2, parent: 2 }]);

  // workerd's layout in the bucket: v1/nodes, v1/do/<ns>/<actor>/{leader.json,snapshot/…,log/…}.
  const keys: string[] = await page.evaluate(async (dir) => {
    const out: string[] = [];
    const walk = async (h: FileSystemDirectoryHandle, path: string) => {
      for await (const [name, child] of (h as any).entries())
        if (child.kind === "directory") await walk(child, `${path}${name}/`);
        else out.push(`${path}${name}`);
    };
    const root = await navigator.storage.getDirectory();
    await walk(await root.getDirectoryHandle(dir), "");
    return out.sort();
  }, fleet);
  expect(keys.some((k) => /^v1\/do\/[\w-]{22}\/[0-9a-f]{64}\/leader\.json$/.test(k))).toBe(true);
  expect(
    keys.some((k) => /^v1\/do\/[\w-]{22}\/[0-9a-f]{64}\/snapshot\/z[0-9a-f]+\/z[0-9a-f]+$/.test(k)),
  ).toBe(true);
  // Every node stopped cleanly: each session folded into its snapshot, its batches deleted.
  expect(keys.filter((k) => /\/log\//.test(k))).toEqual([]);
  expect(keys.filter((k) => k.startsWith("cells/"))).toEqual([]);
});
