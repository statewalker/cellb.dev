// Two-layer app images for the image tests: a base layer and a top layer that overwrites a file,
// whites one out (OCI's `.wh.<name>`) and adds a server answering its argv and env.
import { writeText } from "@statewalker/webrun-files";
import { overlay } from "@statewalker/webrun-files-composite";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import type { ImageConfig } from "../../src/images/index.ts";

export type TestImage = "python" | "node";

export interface BuiltImage {
  name: TestImage;
  commit: string;
  config: ImageConfig;
  /** The image's files, composed */
  open(): Promise<unknown>;
}

const PY_SERVER = `import http.server, json, os, socketserver, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(s):
        b = json.dumps({"argv": sys.argv, "env": os.environ.get("IMAGE_ENV")}).encode()
        s.send_response(200); s.send_header("content-length", str(len(b))); s.end_headers(); s.wfile.write(b)
    def log_message(s, *a): pass
socketserver.TCPServer(("0.0.0.0", 8080), H).serve_forever()
`;
const JS_SERVER = `require("http").createServer((q, r) => {
  const b = JSON.stringify({ argv: process.argv, env: process.env.IMAGE_ENV ?? null });
  r.writeHead(200, { "content-type": "application/json" }); r.end(b);
}).listen(8080);
`;

export const IMAGE_CONFIGS: Record<TestImage, ImageConfig> = {
  python: {
    entrypoint: ["python", "/app/serve"],
    cmd: ["--greeting", "hi"],
    env: { IMAGE_ENV: "from-image" },
    packages: ["python/python"],
  },
  node: {
    entrypoint: ["node", "/app/serve"],
    cmd: ["--greeting", "hi"],
    env: { IMAGE_ENV: "from-image" },
    packages: [],
  },
};

/** The files of each layer of image `name`, bottom-up. */
export async function testLayers(name: TestImage): Promise<MemFilesApi[]> {
  const base = new MemFilesApi();
  await writeText(base, "/hello.txt", "hello from the base layer\n");
  await writeText(base, "/lib/util.txt", "from the base layer\n");
  await writeText(base, "/removed.txt", "whited out above\n");
  const top = new MemFilesApi();
  await writeText(top, "/hello.txt", "hello from the top layer\n");
  await writeText(top, "/.wh.removed.txt", "");
  await writeText(top, "/serve", name === "python" ? PY_SERVER : JS_SERVER);
  return [base, top];
}

/** The test images, each composed from its layers with OCI's whiteout rules. */
export async function buildTestImages(): Promise<BuiltImage[]> {
  const out: BuiltImage[] = [];
  for (const [i, name] of (["python", "node"] as const).entries()) {
    const [base, top] = await testLayers(name);
    out.push({
      name,
      commit: String(i + 1).repeat(40),
      config: IMAGE_CONFIGS[name],
      open: async () => overlay(top, base),
    });
  }
  return out;
}
