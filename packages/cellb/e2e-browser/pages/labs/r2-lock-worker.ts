// One runtime of e2e-browser/r2-lock.spec.ts: workerd's R2 store (r2-blobs.ts) over an OPFS
// directory another worker uses too, making create-only writes.
import { BrowserFilesApi } from "@statewalker/webrun-files-browser";
import { LocalBucketStore } from "../../../src/bindings/r2-blobs.ts";

self.onmessage = async (e: MessageEvent<{ dir: string; keys: string[]; who: string }>) => {
  try {
    const { dir, keys, who } = e.data;
    const root = await navigator.storage.getDirectory();
    const rootHandle = await root.getDirectoryHandle(dir, { create: true });
    const store = new LocalBucketStore(new BrowserFilesApi({ rootHandle }), "/r2");
    await store.open();
    const body = new TextEncoder().encode(who);
    const won = await Promise.all(keys.map((k) => store.write(k, body, "absent", {}, [])));
    self.postMessage({ ok: true, won: won.filter((w) => w !== undefined).length });
  } catch (err) {
    self.postMessage({ ok: false, error: String((err as Error)?.stack ?? err) });
  }
};
