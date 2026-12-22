import { deflateSync } from "node:zlib";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterEach, describe, expect, it } from "vitest";
import {
  createProjectRuntime,
  loadProjectBindings,
  type ProjectHost,
  type ProjectRuntime,
  type WranglerConfig,
} from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#396: Astro's Cloudflare adapter (14.4.9 and later) declares an `images`
// binding by default (`imageService: "cloudflare-binding"`) and its `/_image` endpoint transforms
// through it: `env.IMAGES.input(body).transform({ width }).output({ format })`. EmDash 1.7.1's
// build reported `images (not provided by CellB)`. workerd's binding (wrangler dev: Miniflare's
// local Images, on sharp) answers `info()` and `input().transform().output()`; CellB does too.

/** A `width`×`height` RGBA PNG, every pixel `rgba`. */
function png(width: number, height: number, rgba = [200, 30, 30, 255]): Uint8Array {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Uint8Array) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    v.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const h = new DataView(ihdr.buffer);
  h.setUint32(0, width);
  h.setUint32(4, height);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) raw.set(rgba, y * (1 + width * 4) + 1 + x * 4);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const bytes = (...xs: number[]) => new Uint8Array(xs);
/** Headers enough for `info()`: GIF 7×9, a baseline JPEG 640×480, WebP (VP8L) 33×17, VP8X 300×200. */
const GIF = bytes(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 7, 0, 9, 0, 0, 0, 0, 0x3b);
const JPEG = bytes(
  0xff,
  0xd8,
  0xff,
  0xe0,
  0,
  4,
  0,
  0,
  0xff,
  0xc0,
  0,
  11,
  8,
  0x01,
  0xe0,
  0x02,
  0x80,
  1,
  1,
  0x11,
  0,
  0xff,
  0xd9,
);
function webpVp8l(w: number, h: number) {
  const b = new Uint8Array(30);
  b.set(new TextEncoder().encode("RIFF"), 0);
  new DataView(b.buffer).setUint32(4, 22, true);
  b.set(new TextEncoder().encode("WEBPVP8L"), 8);
  new DataView(b.buffer).setUint32(16, 10, true);
  b[20] = 0x2f;
  const bits = (w - 1) | ((h - 1) << 14);
  new DataView(b.buffer).setUint32(21, bits, true);
  return b;
}
function webpVp8x(w: number, h: number) {
  const b = new Uint8Array(30);
  b.set(new TextEncoder().encode("RIFF"), 0);
  new DataView(b.buffer).setUint32(4, 22, true);
  b.set(new TextEncoder().encode("WEBPVP8X"), 8);
  new DataView(b.buffer).setUint32(16, 10, true);
  const put24 = (o: number, v: number) => b.set([v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff], o);
  put24(24, w - 1);
  put24(27, h - 1);
  return b;
}
const SVG = new TextEncoder().encode(
  '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"></svg>',
);

const stream = (b: Uint8Array) => new Blob([b as BlobPart]).stream();

type Images = {
  info(s: ReadableStream, o?: { encoding?: "base64" }): Promise<Record<string, unknown>>;
  input(
    s: ReadableStream,
    o?: { encoding?: "base64" },
  ): {
    transform(t: Record<string, unknown>): ReturnType<Images["input"]>;
    output(o: { format: string; quality?: number }): Promise<{
      response(o?: { headers?: HeadersInit }): Response;
      contentType(): string;
      image(o?: { encoding?: "base64" }): ReadableStream<Uint8Array>;
    }>;
  };
};

let project: ProjectRuntime | undefined;
afterEach(async () => {
  await project?.runtime.close();
  project = undefined;
});

/** A project whose wrangler config declares `images: { binding: "IMAGES" }`, as Astro writes it. */
async function load(): Promise<Images> {
  const config: WranglerConfig = {
    name: "w",
    compatibility_date: "2026-02-24",
    images: { binding: "IMAGES" },
  } as WranglerConfig;
  let images: Images | undefined;
  const module = {
    default: {
      fetch(_req: Request, env: Record<string, unknown>) {
        images = env.IMAGES as Images;
        return new Response("ok");
      },
    },
  };
  project = createProjectRuntime(
    config,
    module as never,
    {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
      bindings: await loadProjectBindings(config),
    } as ProjectHost,
  );
  expect(project.unsupported.filter((u) => !u.startsWith("compatibility_date:"))).toEqual([]);
  await project.runtime.fetch(new Request("http://w/"));
  expect(images, "env.IMAGES").toBeTruthy();
  return images as Images;
}

describe("P93 the Images binding (env.IMAGES), as workerd's", () => {
  it("is provided, not reported unsupported", async () => {
    await load();
  });

  it("info(): format, size and dimensions of PNG, GIF, JPEG and WebP; SVG by its format", async () => {
    const images = await load();
    const p = png(40, 20);
    expect(await images.info(stream(p))).toEqual({
      format: "image/png",
      fileSize: p.length,
      width: 40,
      height: 20,
    });
    expect(await images.info(stream(GIF))).toMatchObject({
      format: "image/gif",
      width: 7,
      height: 9,
    });
    expect(await images.info(stream(JPEG))).toMatchObject({
      format: "image/jpeg",
      width: 640,
      height: 480,
    });
    expect(await images.info(stream(webpVp8l(33, 17)))).toMatchObject({
      format: "image/webp",
      width: 33,
      height: 17,
    });
    expect(await images.info(stream(webpVp8x(300, 200)))).toMatchObject({
      format: "image/webp",
      width: 300,
      height: 200,
    });
    expect(await images.info(stream(SVG))).toEqual({ format: "image/svg+xml" });
    // `encoding: "base64"`: the stream holds the image's base64 text.
    const b64 = new TextEncoder().encode(Buffer.from(p).toString("base64"));
    expect(await images.info(stream(b64), { encoding: "base64" })).toMatchObject({ width: 40 });
  });

  it("refuses bytes that are not an image with ImagesError 9412, as Cloudflare does", async () => {
    const images = await load();
    const text = new TextEncoder().encode("<!doctype html><p>not an image</p>");
    await expect(images.info(stream(text))).rejects.toMatchObject({
      code: 9412,
      message: expect.stringMatching(/^IMAGES_INFO_ERROR 9412: /),
    });
    // Astro's /_image endpoint answers 400 on this prefix.
    await expect(
      images.input(stream(text)).transform({ width: 10 }).output({ format: "image/webp" }),
    ).rejects.toMatchObject({
      code: 9412,
      message: expect.stringMatching(/^IMAGES_TRANSFORM_ERROR 9412: /),
    });
  });

  it("input().transform().output(): resizes and re-encodes (Astro's /_image call)", async () => {
    const images = await load();
    // What @astrojs/cloudflare's image-binding-transform-stream.js does.
    const result = await images
      .input(stream(png(40, 20)))
      .transform({ width: 10, height: undefined, fit: null })
      .output({ quality: 85, format: "image/webp" });
    expect(result.contentType()).toBe("image/webp");
    const res = result.response({ headers: { "cache-control": "max-age=60" } });
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(res.headers.get("cache-control")).toBe("max-age=60");
    const out = new Uint8Array(await res.arrayBuffer());
    expect(await images.info(stream(out))).toMatchObject({
      format: "image/webp",
      width: 10,
      height: 5,
    });
    // scale-down (the default fit) never enlarges; rotate turns it; png and jpeg encode too.
    const big = await images
      .input(stream(png(40, 20)))
      .transform({ width: 400, rotate: 90 })
      .output({ format: "image/png" });
    const bigBytes = new Uint8Array(await new Response(big.image()).arrayBuffer());
    expect(await images.info(stream(bigBytes))).toMatchObject({
      format: "image/png",
      width: 20,
      height: 40,
    });
    const jpeg = await images.input(stream(png(8, 8))).output({ format: "image/jpeg" });
    expect(jpeg.contentType()).toBe("image/jpeg");
    // `image({ encoding: "base64" })`: the bytes as base64 text.
    const b64 = await new Response(jpeg.image({ encoding: "base64" })).text();
    expect(Buffer.from(b64, "base64").subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  });
});
