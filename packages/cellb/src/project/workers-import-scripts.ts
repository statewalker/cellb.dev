/**
 * workerd's global `importScripts` for a project without `no_global_importscripts` (a date before
 * 2024-03-04, or `global_importscripts`): defined, and not implemented (workerd's
 * `jsg::Unimplemented`). With the flag Worker code has none, as on workerd, whatever the host's
 * realm has (a browser worker's own `importScripts` is never Worker code's: worker-globals-flags.ts).
 */
export function unimplementedImportScripts(): never {
  throw new Error(
    "Failed to execute 'importScripts' on 'WorkerGlobalScope': the method is not implemented.",
  );
}
// Worker code reads it (`importScripts.name`): kept under a host's minifier.
Object.defineProperty(unimplementedImportScripts, "name", { value: "importScripts" });
