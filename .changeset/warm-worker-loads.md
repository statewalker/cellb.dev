---
"@statewalker/cellb": patch
---

Loaded Workers start faster on Node (statewalker/cellb.dev#463). The published package ships the isolate threads' entry already bundled (`dist/isolate/node-entry.bundle.mjs`), so a project no longer runs esbuild at every start. A loaded Worker's prepared code is cached by its modules: in memory, and from the published package on disk (`<tmpdir>/cellb-prepared/<build>/`), except code with wasm modules. A load of code prepared before skips the module analysis and the bundle. A Worker Loader keeps more spare isolates booting through a burst of loads (two, then one more per load of the burst, up to `maxSpares`, default 4), so loads one after another no longer wait for a thread to boot.
