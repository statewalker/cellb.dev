// Before `temporal` (on from 2026-12-01) workerd's global scope has no `Temporal`, by its bare
// name or through the global object, at load and in a request (statewalker/cellb.dev#584).
const report = () => ({
  type: typeof Temporal,
  viaGlobal: typeof globalThis.Temporal,
  viaSelf: typeof self.Temporal,
});
const atLoad = report();

export default {
  fetch() {
    return Response.json({ atLoad, inRequest: report() });
  },
};
