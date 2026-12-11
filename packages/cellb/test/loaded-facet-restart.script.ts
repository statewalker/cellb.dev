// One run of a project with a loaded class's facet, in a process of its own (the Bun half of
// test/p11m-loaded-facet-data.test.ts): `<runtime> loaded-facet-restart.script.ts <project> <data>`
// prints what the facet answered. Two runs on the same data are a process restart.
import { loadProject } from "../src/node.js";

const [project, data] = process.argv.slice(2);
const loaded = await loadProject(project, { data });
const answer = await (await loaded.fetch(new Request("http://x/facet"))).json();
await loaded.close();
console.log(JSON.stringify(answer));
process.exit(0);
