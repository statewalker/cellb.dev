// A module declaring the names itself, as a bundle of injected timers does: each reads the global
// object's through `globalThis` and `self`, never its own declaration.
var setTimeout = (...a) => globalThis.setTimeout(...a);
var clearTimeout = (h) => self.clearTimeout(h);
const self = globalThis.self;

export async function declared() {
  await new Promise((resolve) => setTimeout(resolve, 1));
  clearTimeout(setTimeout(() => {}, 1000));
  return { self: self === globalThis, timer: typeof setTimeout(() => {}, 1) };
}
