/**
 * Async generators of a bundle whose `await` esbuild lowers (`bundleWorkerForBrowser` and
 * `bundleCompiler` with nodejs_compat, so that AsyncLocalStorage stores survive each `await`):
 * esbuild runs such a generator's body with its `__asyncGenerator` helper, whose object is a plain
 * one (`[object Object]`), where workerd's is an AsyncGenerator (statewalker/cellb.dev#587).
 *
 * `nativeAsyncGenerators()` makes the helper return a native AsyncGenerator object instead, made
 * by an async generator function written into the bundle after esbuild ran (so not lowered). Its
 * `next`, `return` and `throw` are the realm's `AsyncGenerator.prototype` methods, patched once per
 * realm: for such an object they call the lowered generator's own at once, in the caller's frame,
 * as the helper's object did, so the body runs and sees the stores it did; for any other object
 * they are the native methods. The generator function itself stays a plain function, and its
 * objects' prototype is one they all share, not the function's `prototype` (docs/gaps.md).
 */

/** What esbuild (0.25 to 0.28 at least) writes for its helper, not minified. */
const HELPER = /^var (__asyncGenerator\d*) = \(__this, __arguments, generator\) => \{$/m;

/**
 * The realm's maker of AsyncGenerator objects for lowered generators: an async generator whose
 * body (`yield*` of the lowered one) runs only if a native method saved before the patch is
 * called on it.
 */
const OBJECTS = `(() => {
  const key = Symbol.for("cellb.asyncGeneratorObjects");
  if (globalThis[key]) return globalThis[key];
  const make = async function* (lowered) {
    return yield* lowered;
  };
  const base = Object.getPrototypeOf(make.prototype);
  const lowered = new WeakMap();
  for (const name of ["next", "return", "throw"]) {
    const native = base[name];
    const method = {
      [name](value) {
        const it = lowered.get(this);
        return it ? it[name](value) : native.call(this, value);
      },
    }[name];
    Object.defineProperty(base, name, { value: method, writable: true, enumerable: false, configurable: true });
  }
  const object = (it) => {
    const gen = make(it);
    lowered.set(gen, it);
    return gen;
  };
  Object.defineProperty(globalThis, key, { value: object });
  return object;
})()`;

/**
 * A bundle's text with esbuild's lowered async generators made AsyncGenerator objects (see
 * above); the text as it is when it has none.
 */
export function nativeAsyncGenerators(text: string): string {
  return text.replace(
    HELPER,
    (_, name: string) =>
      `var ${name} = (__this, __arguments, generator) => __cellbAsyncGeneratorObject(__cellbLoweredAsyncGenerator(__this, __arguments, generator)), __cellbAsyncGeneratorObject = ${OBJECTS}, __cellbLoweredAsyncGenerator = (__this, __arguments, generator) => {`,
  );
}
