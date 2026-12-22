// A module that binds the names of the globals it reads through the global object, as unenv's
// node:timers does (`export const setTimeout = globalThis.setTimeout?.bind(globalThis)`): it reads
// the global, not its own binding.
export const setTimeout = globalThis.setTimeout?.bind(globalThis);
const process = globalThis.process;
export const nextTick = process?.nextTick;
