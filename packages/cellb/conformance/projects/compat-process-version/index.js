// The Node.js version workerd's `process` reports, as `node:process` and as the global
// (statewalker/cellb.dev#583): `version` and `versions` (every component but `node` empty) by
// nodejs_process_version_24, none at all before enable_nodejs_process_v2.
import nodeProcess from "node:process";

const report = (p) => ({
  version: typeof p.version === "string" ? p.version : typeof p.version,
  inVersion: "version" in p,
  versions: typeof p.versions === "object" ? p.versions : typeof p.versions,
});

export default {
  fetch() {
    return Response.json({
      module: report(nodeProcess),
      global: report(process),
      globalThis: report(globalThis.process),
      same: process === nodeProcess && globalThis.process === nodeProcess,
    });
  },
};
