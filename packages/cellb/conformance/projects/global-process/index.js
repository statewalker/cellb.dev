// `process` is a writable property of the global object (statewalker/cellb.dev#583): assigning
// `globalThis.process` replaces the global `process` too, not `node:process`.
import nodeProcess from "node:process";

function assigned() {
  const replacement = { replaced: true };
  globalThis.process = replacement;
  const seen = {
    bare: process === replacement,
    self: self.process === replacement,
    module: nodeProcess === replacement,
    moduleVersion: nodeProcess.version,
  };
  globalThis.process = nodeProcess;
  return { ...seen, restored: process === nodeProcess };
}

export default {
  fetch() {
    return Response.json({ assigned: assigned(), selfIsGlobal: self.process === globalThis.process });
  },
};
