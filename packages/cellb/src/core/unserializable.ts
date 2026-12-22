/**
 * Objects of workerd's types that do not serialize (jsg resources without `JSG_SERIALIZABLE`,
 * such as `Cloudflare`): a Worker's `structuredClone()` of one, or of anything holding one,
 * throws workerd's DataCloneError naming its type (error-serialization.ts, cloneValue), where the
 * realm's own would copy its enumerable properties (statewalker/cellb.dev#561).
 */

const types = new WeakMap<object, string>();

/** Marks `value` as an object of workerd's type `type`, which does not serialize. */
export function markUnserializable<T extends object>(value: T, type: string): T {
  types.set(value, type);
  return value;
}

/** workerd's type of `value`, when it is one that does not serialize. */
export function unserializableType(value: object): string | undefined {
  return types.get(value);
}

/** workerd's message for an object of type `type` given to structuredClone(). */
export const unserializableMessage = (type: string): string =>
  `Could not serialize object of type "${type}". This type does not support serialization.`;
