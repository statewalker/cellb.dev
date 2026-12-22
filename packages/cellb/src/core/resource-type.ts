/**
 * workerd's JSG resource types as Worker code sees them (jsg/resource.h): the class's
 * `constructor.name` is the type's name, its prototype's `Symbol.toStringTag` (non-enumerable,
 * writable, configurable) makes `Object.prototype.toString` of an instance `[object <name>]`, and
 * the methods on the prototype are enumerable (`for…in` lists them), the constructor not.
 *
 * The name is given as a string: a host's minifier (a site's Vite build) renames the class
 * itself (test/p274-minified-names).
 */
export function resourceType<T extends { prototype: object }>(cls: T, name: string): T {
  Object.defineProperty(cls, "name", { value: name, configurable: true });
  const proto = cls.prototype;
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key === "constructor") continue;
    const d = Object.getOwnPropertyDescriptor(proto, key) as PropertyDescriptor;
    if (typeof d.value === "function")
      Object.defineProperty(proto, key, { ...d, enumerable: true });
  }
  Object.defineProperty(proto, Symbol.toStringTag, {
    value: name,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  return cls;
}

/** What a JSG method called on an object not of its type throws (jsg's signature check). */
export const ILLEGAL_INVOCATION =
  "Illegal invocation: function called with incorrect `this` reference. See https://developers.cloudflare.com/workers/observability/errors/#illegal-invocation-errors for details.";
