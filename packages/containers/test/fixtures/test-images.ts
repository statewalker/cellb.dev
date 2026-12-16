// Two-layer app images for the image tests, written as git commits by vcs-images in a memory
// repository: a base layer, and a top layer that overwrites a file, whites one out (OCI's
// `.wh.<name>`) and adds a server answering its argv and env. Each image is opened as the image
// tests' hosts open them: gitImages(history), which checks the image commit and composes its
// layers.
import { createMemoryHistory } from "@statewalker/vcs-core";
import { writeImage, writeLayer } from "@statewalker/vcs-images";
import { writeText } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { gitImages, type ImageConfig, type ImageSource } from "../../src/images/index.ts";

export type TestImage = "python" | "node";

export interface BuiltImage {
  name: TestImage;
  commit: string;
  /** Its layer commits, bottom-up */
  layers: string[];
  config: ImageConfig;
}

export interface TestImages {
  images: BuiltImage[];
  /** Opens an image of the repository by commit id */
  source: ImageSource;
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

const ME = {
  name: "Builder",
  email: "builder@example.com",
  timestamp: 1700000000,
  tzOffset: "+0000",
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

/** The test images, as image commits of a new memory repository. */
export async function buildTestImages(): Promise<TestImages> {
  const history = createMemoryHistory();
  const images: BuiltImage[] = [];
  for (const name of ["python", "node"] as const) {
    const [base, top] = await testLayers(name);
    const layers = [];
    for (const [i, files] of [base, top].entries())
      layers.push(
        await writeLayer(history, {
          files: files as never,
          subject: `${name} layer ${i}`,
          inputsRecord: `command build ${name} ${i}`,
          author: ME,
        }),
      );
    const image = await writeImage(history, {
      name,
      tag: "1.0",
      layers: layers.map((l) => l.commit),
      config: IMAGE_CONFIGS[name],
      author: ME,
    });
    images.push({
      name,
      commit: image.commit,
      layers: layers.map((l) => l.commit),
      config: IMAGE_CONFIGS[name],
    });
  }
  return { images, source: gitImages(history) };
}
