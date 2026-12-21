---
"@statewalker/cellb": patch
---

A Worker Loader's `commonJsModule` now loads in a page whose Content Security Policy has no `'unsafe-eval'` (statewalker/cellb.dev#274). As on workerd, CellB runs a CommonJS module as a sloppy-mode function of `module`, `exports` and `require`, which only `new Function` builds from source; where the realm building the module refuses that, the module's code becomes the body of a strict-mode function in the generated ES module instead. Nearly every CommonJS module runs so unchanged (`this` at the top level is still `module.exports`); one strict mode cannot parse (`with`, an octal literal, `await` as a name) throws `EvalError` saying it needs `'unsafe-eval'`, and one that relies on sloppy mode at run time (assigning an undeclared name, `this` of a plain call) behaves as in strict mode. Where `new Function` works, as on Node, nothing changes.
