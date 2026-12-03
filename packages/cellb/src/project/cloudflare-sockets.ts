/**
 * The `cloudflare:sockets` module for Worker code run by cellb. cellb opens no raw TCP sockets
 * from Worker code, so the module only lets code that imports it load; `connect()` throws.
 */
export function connect(_address: unknown, _options?: unknown): never {
  throw new Error("cloudflare:sockets is not supported by cellb");
}
