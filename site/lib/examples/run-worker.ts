/// <reference lib="webworker" />
// The example pages' worker (a module worker: the `await` below is a top-level one). The runner
// (and cellb with it) is imported once this worker's message handler is in place: messages that
// arrive while it loads wait.
export {};

const scope = self as unknown as DedicatedWorkerGlobalScope;
const early: MessageEvent[] = [];
scope.onmessage = (e) => early.push(e);
const { handle } = await import("./runner");
scope.onmessage = handle;
for (const e of early) void handle(e);
