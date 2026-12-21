/**
 * The Images binding (`env.IMAGES`, wrangler `images: { binding }`), as workerd's client gives it
 * and as `wrangler dev` (Miniflare's local Images) answers it:
 *
 *   env.IMAGES.info(stream, { encoding? })            → { format, fileSize, width, height }
 *                                                        ({ format } alone for SVG)
 *   env.IMAGES.input(stream, { encoding? })
 *     .transform({ width, height, fit, rotate, flip, gravity, background })…
 *     .output({ format, quality?, background? })      → { response(), contentType(), image() }
 *
 * Failures reject with an `ImagesError` whose message is workerd's
 * (`IMAGES_INFO_ERROR <code>: …`, `IMAGES_TRANSFORM_ERROR <code>: …`): 9412 when the bytes are
 * not an image, 9520 for an output this host cannot encode, 9523 otherwise. Astro's `/_image`
 * endpoint relies on the 9412 prefix.
 *
 * `info()` reads the image's header here, on every host. Transforms need a codec: the host's
 * (`ProjectHost.images`); otherwise `OffscreenCanvas` where there is one (a browser tab's
 * workers), else sharp in Node (an optional peer dependency, as Miniflare uses it). Like
 * Miniflare's local mode, `draw()`, `text()`, hosted images and `rgb`/`rgba` output are not
 * provided.
 */

import { presentHeaders, textInitBytes } from "../ws/fetch-text.js";

export type ImageFormat =
  | "image/jpeg"
  | "image/png"
  | "image/gif"
  | "image/webp"
  | "image/avif"
  | "image/svg+xml";

export type ImageInfo =
  | { format: "image/svg+xml" }
  | { format: string; fileSize: number; width: number; height: number };

/** The parts of workerd's `ImageTransform` CellB applies (others are accepted and ignored). */
export interface ImageTransform {
  width?: number;
  height?: number;
  fit?: "scale-down" | "contain" | "pad" | "squeeze" | "cover" | "crop" | null;
  gravity?: unknown;
  rotate?: 0 | 90 | 180 | 270;
  flip?: "h" | "v" | "hv";
  background?: string;
  [other: string]: unknown;
}

export interface ImageOutput {
  format: string;
  quality?: number;
  background?: string;
}

/** Encodes `source` after `transforms`; throws an `ImagesError` (9520) for formats it cannot write. */
export interface ImageCodec {
  transform(
    source: Uint8Array,
    info: ImageInfo,
    transforms: ImageTransform[],
    output: ImageOutput,
  ): Promise<{ bytes: Uint8Array; contentType: string }>;
}

/** workerd's ImagesError: `code` is Cloudflare Images' error code. */
export class ImagesError extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.name = "ImagesError";
    this.code = code;
  }
}

const INFO = "IMAGES_INFO_ERROR";
const TRANSFORM = "IMAGES_TRANSFORM_ERROR";
const fail = (op: string, code: number, message: string) =>
  new ImagesError(`${op} ${code}: ${message}`, code);

/** The image's format and size from its header, or undefined when the bytes are no image. */
export function readImageInfo(b: Uint8Array): ImageInfo | undefined {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const ascii = (o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));
  const sized = (format: string, width: number, height: number) =>
    width > 0 && height > 0 ? { format, fileSize: b.length, width, height } : undefined;
  // PNG: the IHDR chunk comes first.
  if (b.length >= 24 && v.getUint32(0) === 0x89504e47 && ascii(12, 4) === "IHDR")
    return sized("image/png", v.getUint32(16), v.getUint32(20));
  // GIF87a / GIF89a: the logical screen size.
  if (b.length >= 10 && ascii(0, 4) === "GIF8")
    return sized("image/gif", v.getUint16(6, true), v.getUint16(8, true));
  // JPEG: the first start-of-frame marker (SOF0…SOF15 but DHT, JPG and DAC).
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let o = 2;
    while (o + 9 <= b.length) {
      if (b[o] !== 0xff) return undefined;
      const marker = b[o + 1];
      if (marker === 0xff) {
        o++;
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        o += 2;
        continue;
      }
      const len = v.getUint16(o + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return sized("image/jpeg", v.getUint16(o + 7), v.getUint16(o + 5));
      o += 2 + len;
    }
    return undefined;
  }
  // WebP: RIFF….WEBP, then VP8 (lossy), VP8L (lossless) or VP8X (extended).
  if (b.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const chunk = ascii(12, 4);
    if (chunk === "VP8 ")
      return sized("image/webp", v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff);
    if (chunk === "VP8L" && b[20] === 0x2f) {
      const bits = v.getUint32(21, true);
      return sized("image/webp", (bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    if (chunk === "VP8X") {
      const u24 = (o: number) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
      return sized("image/webp", u24(24) + 1, u24(27) + 1);
    }
    return undefined;
  }
  // AVIF: an ISO-BMFF `ftyp` with an AVIF brand; the size is the first `ispe` property.
  if (
    b.length >= 16 &&
    ascii(4, 4) === "ftyp" &&
    /avi[fs]/.test(ascii(8, Math.min(32, b.length - 8)))
  ) {
    for (let o = 8; o + 20 <= b.length; o++)
      if (b[o] === 0x69 && ascii(o, 4) === "ispe")
        return sized("image/avif", v.getUint32(o + 8), v.getUint32(o + 12));
    return undefined;
  }
  // SVG: XML text whose root element is <svg>.
  const head = new TextDecoder().decode(b.subarray(0, 4096)).replace(/^﻿/, "");
  if (/^\s*</.test(head) && /<svg[\s>]/i.test(head.replace(/<!--[\s\S]*?-->/g, "")))
    return { format: "image/svg+xml" };
  return undefined;
}

async function readAll(stream: ReadableStream<Uint8Array>, encoding?: "base64") {
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  if (encoding !== "base64") return bytes;
  const bin = atob(new TextDecoder().decode(bytes).trim());
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Cloudflare's `fit` as a box: the drawn size and the canvas size for a source of `w`×`h`. */
export function fitBox(
  w: number,
  h: number,
  t: Pick<ImageTransform, "width" | "height" | "fit">,
): { width: number; height: number; canvasWidth: number; canvasHeight: number } {
  const tw = t.width || undefined;
  const th = t.height || undefined;
  if (!tw && !th) return { width: w, height: h, canvasWidth: w, canvasHeight: h };
  const fit = t.fit ?? "scale-down";
  if (fit === "squeeze") {
    const width = tw ?? w;
    const height = th ?? h;
    return { width, height, canvasWidth: width, canvasHeight: height };
  }
  const sx = tw ? tw / w : Number.POSITIVE_INFINITY;
  const sy = th ? th / h : Number.POSITIVE_INFINITY;
  const inside = Math.min(sx, sy);
  const outside = tw && th ? Math.max(sx, sy) : inside;
  let scale = fit === "cover" || fit === "crop" ? outside : inside;
  if (fit === "scale-down" || fit === "crop") scale = Math.min(scale, 1);
  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(h * scale));
  if (fit === "cover" || fit === "crop" || fit === "pad")
    return {
      width,
      height,
      canvasWidth: fit === "pad" ? (tw ?? width) : Math.min(width, tw ?? width),
      canvasHeight: fit === "pad" ? (th ?? height) : Math.min(height, th ?? height),
    };
  return { width, height, canvasWidth: width, canvasHeight: height };
}

function ctx2d(c: OffscreenCanvas): OffscreenCanvasRenderingContext2D {
  const g = c.getContext("2d");
  if (!g) throw fail(TRANSFORM, 9523, "no 2d context on OffscreenCanvas");
  return g;
}

/** Transforms on `OffscreenCanvas` (a browser's workers): JPEG, PNG and WebP out. */
export function canvasImageCodec(): ImageCodec {
  return {
    async transform(source, info, transforms, output) {
      if (info.format === "image/svg+xml")
        throw fail(TRANSFORM, 9520, "SVG input is not rasterized on this host");
      let img: ImageBitmap | OffscreenCanvas;
      try {
        img = await createImageBitmap(new Blob([source as BlobPart], { type: info.format }));
      } catch (e) {
        throw fail(TRANSFORM, 9412, `the image could not be decoded (${(e as Error).message})`);
      }
      for (const t of transforms) {
        const rotate = ((t.rotate ?? 0) % 360) as number;
        if (rotate || t.flip) {
          const swap = rotate === 90 || rotate === 270;
          const c: OffscreenCanvas = new OffscreenCanvas(
            swap ? img.height : img.width,
            swap ? img.width : img.height,
          );
          const g = ctx2d(c);
          g.translate(c.width / 2, c.height / 2);
          g.rotate((rotate * Math.PI) / 180);
          g.scale(t.flip?.includes("h") ? -1 : 1, t.flip?.includes("v") ? -1 : 1);
          g.drawImage(img, -img.width / 2, -img.height / 2);
          img = c;
        }
        if (t.width || t.height) {
          const box = fitBox(img.width, img.height, t);
          const c: OffscreenCanvas = new OffscreenCanvas(box.canvasWidth, box.canvasHeight);
          const g = ctx2d(c);
          const bg = t.background ?? (t.fit === "pad" ? "#ffffff" : undefined);
          if (bg) {
            g.fillStyle = bg;
            g.fillRect(0, 0, c.width, c.height);
          }
          g.imageSmoothingQuality = "high";
          g.drawImage(
            img,
            Math.round((box.canvasWidth - box.width) / 2),
            Math.round((box.canvasHeight - box.height) / 2),
            box.width,
            box.height,
          );
          img = c;
        }
      }
      const type = outputType(output.format);
      const c: OffscreenCanvas =
        img instanceof OffscreenCanvas ? img : new OffscreenCanvas(img.width, img.height);
      if (!(img instanceof OffscreenCanvas)) {
        const g = ctx2d(c);
        if (output.background || type === "image/jpeg") {
          g.fillStyle = output.background ?? "#ffffff";
          g.fillRect(0, 0, c.width, c.height);
        }
        g.drawImage(img, 0, 0);
      }
      const blob = await c.convertToBlob({
        type,
        ...(output.quality !== undefined && {
          quality: Math.min(100, Math.max(1, output.quality)) / 100,
        }),
      });
      // A canvas writes PNG for a type it cannot encode (AVIF, GIF).
      if (blob.type !== type)
        throw fail(TRANSFORM, 9520, `${type} output is not supported on this host`);
      return { bytes: new Uint8Array(await blob.arrayBuffer()), contentType: type };
    },
  };
}

/** Miniflare's output rules: rgb/rgba are refused, an unknown format is JPEG. */
function outputType(format: string): string {
  if (format === "rgb" || format === "rgba")
    throw fail(TRANSFORM, 9520, "RGB/RGBA output is not supported in local mode");
  return ["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif"].includes(format)
    ? format
    : "image/jpeg";
}

// biome-ignore lint/suspicious/noExplicitAny: sharp's types are not a dependency of cellb
type Sharp = (input: Uint8Array, options?: Record<string, unknown>) => any;

/**
 * Transforms with sharp (Node), as Miniflare's local Images does. sharp is an optional peer
 * dependency: loaded on the first transform, and its absence is the binding's 9523 error.
 */
export function sharpImageCodec(load: () => Promise<Sharp> = importSharp): ImageCodec {
  let sharp: Promise<Sharp> | undefined;
  return {
    async transform(source, _info, transforms, output) {
      let s: Sharp;
      try {
        sharp ??= load();
        s = await sharp;
      } catch {
        sharp = undefined;
        throw fail(
          TRANSFORM,
          9523,
          "no image codec on this host: install sharp (an optional peer dependency of @statewalker/cellb) to transform images in Node",
        );
      }
      const fits: Record<string, { fit: string; withoutEnlargement?: boolean }> = {
        contain: { fit: "inside" },
        cover: { fit: "cover" },
        crop: { fit: "cover", withoutEnlargement: true },
        pad: { fit: "contain" },
        squeeze: { fit: "fill" },
      };
      const type = outputType(output.format);
      try {
        let x = s(source, { autoOrient: true });
        for (const t of transforms) {
          if (t.rotate !== undefined) x = x.rotate(t.rotate);
          if (t.flip?.includes("v")) x = x.flip();
          if (t.flip?.includes("h")) x = x.flop();
          if (t.width !== undefined || t.height !== undefined) {
            const fit = fits[t.fit ?? ""] ?? { fit: "inside", withoutEnlargement: true };
            x = x.resize(t.width || null, t.height || null, {
              ...fit,
              ...(typeof t.gravity === "string" &&
                ["left", "right", "top", "bottom", "center"].includes(t.gravity) && {
                  position: t.gravity === "center" ? "centre" : t.gravity,
                }),
              background: t.background ?? (t.fit === "pad" ? "#ffffff" : undefined),
            });
          }
        }
        if (output.background) x = x.flatten({ background: output.background });
        const q =
          output.quality !== undefined
            ? { quality: Math.min(100, Math.max(1, Math.round(output.quality))) }
            : {};
        x = type === "image/png" ? x.png() : type === "image/gif" ? x.gif() : x[type.slice(6)](q);
        return { bytes: new Uint8Array(await x.toBuffer()), contentType: type };
      } catch (e) {
        if (e instanceof ImagesError) throw e;
        throw fail(TRANSFORM, 9523, (e as Error).message);
      }
    },
  };
}

async function importSharp(): Promise<Sharp> {
  // A specifier no bundler can read (esbuild and Vite fold a constant one): browser bundles of
  // cellb never try to resolve sharp, and only Node, which has no OffscreenCanvas, loads it.
  const name = ["sh", "arp"].join("");
  const m = await import(/* @vite-ignore */ name);
  return (m.default ?? m) as Sharp;
}

/** The codec of this host: `OffscreenCanvas` where there is one, else sharp. */
export function defaultImageCodec(): ImageCodec {
  return typeof OffscreenCanvas === "function" && typeof createImageBitmap === "function"
    ? canvasImageCodec()
    : sharpImageCodec();
}

class TransformationResult {
  private readonly bytes: Uint8Array;
  private readonly type: string;
  constructor(bytes: Uint8Array, type: string) {
    this.bytes = bytes;
    this.type = type;
  }
  contentType(): string {
    return this.type;
  }
  image(options?: { encoding?: "base64" }): ReadableStream<Uint8Array> {
    const body =
      options?.encoding === "base64" ? new TextEncoder().encode(base64(this.bytes)) : this.bytes;
    return new Blob([body as BlobPart]).stream();
  }
  response(options?: { headers?: HeadersInit }): Response {
    // Headers of any text, kept as their UTF-8 and read back as text (statewalker/cellb.dev#530).
    const given = options?.headers;
    const headers = new Headers(given === undefined ? undefined : textInitBytes(given));
    headers.set("content-type", this.type);
    const res = new Response(this.image(), { headers });
    presentHeaders(res.headers);
    return res;
  }
}

class ImageTransformer {
  private readonly transforms: ImageTransform[] = [];
  private drawn = false;
  private readonly codec: () => ImageCodec;
  private readonly source: Promise<Uint8Array>;
  constructor(codec: () => ImageCodec, source: Promise<Uint8Array>) {
    this.codec = codec;
    this.source = source;
    // Read now (as workerd sends it); a failure surfaces in output().
    source.catch(() => {});
  }
  transform(transform: ImageTransform): this {
    this.transforms.push({ ...transform });
    return this;
  }
  draw(_image: unknown, _options?: unknown): this {
    this.drawn = true;
    return this;
  }
  async output(options: ImageOutput): Promise<TransformationResult> {
    if (!options || typeof options.format !== "string")
      throw fail(TRANSFORM, 9523, "output() needs a format");
    if (this.drawn) throw fail(TRANSFORM, 9523, "draw() is not supported by CellB");
    const source = await this.source;
    const info = readImageInfo(source);
    if (!info) throw fail(TRANSFORM, 9412, "Input is not an image");
    const { bytes, contentType } = await this.codec().transform(
      source,
      info,
      this.transforms,
      options,
    );
    return new TransformationResult(bytes, contentType);
  }
}

/** `env.IMAGES`: `codec` transforms (the host's, or this host's default, made on first use). */
export function imagesBinding(codec?: ImageCodec) {
  let c = codec;
  const getCodec = () => {
    c ??= defaultImageCodec();
    return c;
  };
  return {
    async info(stream: ReadableStream<Uint8Array>, options?: { encoding?: "base64" }) {
      const info = readImageInfo(await readAll(stream, options?.encoding));
      if (!info) throw fail(INFO, 9412, "Input is not an image");
      return info;
    },
    input(stream: ReadableStream<Uint8Array>, options?: { encoding?: "base64" }) {
      return new ImageTransformer(getCodec, readAll(stream, options?.encoding));
    },
    text(): never {
      throw fail(TRANSFORM, 9523, "text() is not supported by CellB");
    },
    /** Hosted images (Cloudflare's image storage): every call is refused. */
    hosted: new Proxy(
      {},
      {
        get: (_t, name) =>
          typeof name === "string" && name !== "then"
            ? () => Promise.reject(fail(INFO, 9523, "hosted images are not supported by CellB"))
            : undefined,
      },
    ),
  };
}
