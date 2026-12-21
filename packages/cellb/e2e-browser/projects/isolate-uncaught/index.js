// A loaded Worker whose timer throws, as workerd's worker-loader-test.js facetUafRegression
// child does (ctx.abort() from a timer): nothing awaits the exception. Its isolate (a Dedicated
// Worker) reports it and lives on, with its module state, as on Node (test/p10d) and workerd.
const CHILD = `
let n = 0;
export default {
  fetch() {
    n++;
    setTimeout(() => { throw new Error("boom"); }, 5);
    return new Response(String(n));
  },
};`;
export default {
  async fetch(_request, env) {
    const child = env.LOADER.get("uncaught", () => ({
      compatibilityDate: "2026-01-01",
      mainModule: "child.js",
      modules: { "child.js": CHILD },
    })).getEntrypoint();
    const first = await (await child.fetch("http://child/")).text();
    await new Promise((r) => setTimeout(r, 50)); // the child's timer throws meanwhile
    const second = await (await child.fetch("http://child/")).text();
    await new Promise((r) => setTimeout(r, 50));
    return Response.json({ first, second });
  },
};
