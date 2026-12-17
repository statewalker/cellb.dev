// The guests of the capabilities tests (statewalker/statewalker-root#424), shared by Node
// (test/capabilities.test.ts) and Chromium (e2e-browser/pages/capabilities.ts): Python on Wasmer,
// Node-compatible JS on Lifo.

/** What each engine's guest runs: Python on Wasmer, Node-compatible JS on Lifo. */
export interface CapabilityGuest {
  image: { packages: string[] };
  /** Prints JSON: /data/in.txt, the listing after writing /data/out.txt, /lib's file, a write to /lib */
  files: string[];
  /** Prints "<status> <body>", or "ERR <what>" */
  request(url: string, method?: string, body?: string): string[];
  /** The same, to `$CAPABILITIES_URL<path>` (POST, the body) */
  rpc(path: string, body: string): string[];
}

const PY_HTTP = `
import os, sys, urllib.request
url, method = sys.argv[1], sys.argv[2]
if url.startswith("/"):
    url = os.environ["CAPABILITIES_URL"] + url
data = sys.argv[3].encode() if len(sys.argv) > 3 else None
req = urllib.request.Request(url, data=data, method=method)
try:
    with urllib.request.urlopen(req, timeout=30) as r:
        print(r.status, r.read().decode())
except urllib.error.HTTPError as e:
    print(e.code, e.read().decode())
except Exception as e:
    print("ERR", type(e).__name__, e)
`;
const JS_HTTP = (url: string, method: string, body?: string) => `
const url = ${JSON.stringify(url)};
fetch(url.startsWith("/") ? process.env.CAPABILITIES_URL + url : url, { method: ${JSON.stringify(method)}${
  body === undefined ? "" : `, body: ${JSON.stringify(body)}`
} }).then(async (r) => console.log(r.status, await r.text()), (e) => console.log("ERR", e.message));
`;

export const capabilityGuests: Record<string, CapabilityGuest> = {
  wasmer: {
    image: { packages: ["python/python"] },
    files: [
      "python",
      "-c",
      `
import errno, json, os
r = {"in": open("/data/in.txt").read()}
with open("/data/out.txt", "w") as f:
    f.write("written by the guest")
r["list"] = sorted(os.listdir("/data"))
r["lib"] = open("/lib/mod.txt").read()
try:
    with open("/lib/x.txt", "w") as f:
        f.write("X")
    r["libWrite"] = "ok"
except OSError as e:
    r["libWrite"] = errno.errorcode.get(e.errno, str(e.errno))
print(json.dumps(r))
`,
    ],
    request: (url, method = "GET", body) => [
      "python",
      "-c",
      PY_HTTP,
      url,
      method,
      ...(body === undefined ? [] : [body]),
    ],
    rpc: (path, body) => ["python", "-c", PY_HTTP, path, "POST", body],
  },
  lifo: {
    image: { packages: [] },
    files: [
      "node",
      "-e",
      `
const fs = require("fs");
const r = { in: fs.readFileSync("/data/in.txt", "utf8") };
fs.writeFileSync("/data/out.txt", "written by the guest");
r.list = fs.readdirSync("/data").sort();
r.lib = fs.readFileSync("/lib/mod.txt", "utf8");
try { fs.writeFileSync("/lib/x.txt", "X"); r.libWrite = "ok"; } catch (e) { r.libWrite = e.code; }
console.log(JSON.stringify(r));
`,
    ],
    request: (url, method = "GET", body) => ["node", "-e", JS_HTTP(url, method, body)],
    rpc: (path, body) => ["node", "-e", JS_HTTP(path, "POST", body)],
  },
};

/** What the guest of the capabilities project (fixtures/capabilities-project) runs, by engine. */
export const projectScripts: Record<string, { cls: string; argv: string[] }> = {
  wasmer: {
    cls: "PY",
    argv: [
      "python",
      "-c",
      `
import json, os, urllib.request
name = json.load(urllib.request.urlopen(urllib.request.Request(os.environ["CAPABILITIES_URL"] + "/cell/name", data=b"[]", method="POST")))["result"]
saw = urllib.request.urlopen("https://example.org/x").read().decode()
with open("/data/out.txt", "w") as f:
  f.write(open("/data/in.txt").read() + " | " + name + " | " + saw)
print("done")
`,
    ],
  },
  lifo: {
    cls: "JS",
    argv: [
      "node",
      "-e",
      `
const fs = require("fs");
(async () => {
const name = (await (await fetch(process.env.CAPABILITIES_URL + "/cell/name", { method: "POST", body: "[]" })).json()).result;
const saw = await (await fetch("https://example.org/x")).text();
fs.writeFileSync("/data/out.txt", fs.readFileSync("/data/in.txt", "utf8") + " | " + name + " | " + saw);
console.log("done");
})().catch((e) => {
console.log("ERR", e.message);
process.exit(1);
});
`,
    ],
  },
};
