import { defineConfig } from "vitest/config";

// Node 24's V8 (13.6) keeps one cache of wasm-to-JS import wrappers per process. When its wasm
// code GC frees a dead wrapper while another thread looks it up (WasmImportWrapperCache::MaybeGet
// takes a reference before checking `is_dying()`), the wrapper is freed twice and the process
// aborts: `Check failed: jit_page.has_value()`, SIGTRAP (nodejs/node#66366; fixed by V8
// 9b8ca54d5a and 68210d500a, in no Node 24 release yet). Every engine of these tests is a Wasmer
// client in a worker thread, whose guests run in threads of their own: closing one ends isolates
// while the others instantiate the same modules, and the capabilities tests aborted that way now
// and then (statewalker/cellb.dev#527). Without wasm code GC no wrapper is ever freed; the cost is
// the dead engines' code, kept until the test file's process exits.
const sharedWasmWrappers = Number(process.versions.node.split(".")[0]) === 24;

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Containers download and compile WASIX packages (cached in .wasmer/ after the first run).
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // One Wasmer client per file; files in parallel would multiply worker pools.
    fileParallelism: false,
    execArgv: sharedWasmWrappers ? ["--no-wasm-code-gc"] : [],
  },
});
