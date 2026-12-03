/**
 * The pixel size of an image, read from its header (statewalker/cellb.dev#319): what Astro's
 * ImageMetadata carries for an imported image (`import x from "./x.png"`), which `<Image>`
 * needs. PNG, JPEG, GIF, WebP, AVIF and SVG; `undefined` when the header cannot be read.
 */
export function imageSize(
  b: Uint8Array,
  format: string,
): { width: number; height: number } | undefined {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const ok = (w: number, h: number) => (w > 0 && h > 0 ? { width: w, height: h } : undefined);
  try {
    switch (format) {
      case "png":
        return ok(v.getUint32(16), v.getUint32(20));
      case "gif":
        return ok(v.getUint16(6, true), v.getUint16(8, true));
      case "jpg":
      case "jpeg": {
        for (let at = 2; at + 9 < b.length; ) {
          if (b[at] !== 0xff) return undefined;
          const marker = b[at + 1];
          // SOF0..SOF15, without DHT (c4), JPG (c8) and DAC (cc)
          if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
            return ok(v.getUint16(at + 7), v.getUint16(at + 5));
          at += 2 + v.getUint16(at + 2);
        }
        return undefined;
      }
      case "webp": {
        const kind = String.fromCharCode(...b.subarray(12, 16));
        if (kind === "VP8 ")
          return ok(v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff);
        if (kind === "VP8L") {
          const bits = v.getUint32(21, true);
          return ok((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
        }
        if (kind === "VP8X") {
          const u24 = (at: number) => b[at] | (b[at + 1] << 8) | (b[at + 2] << 16);
          return ok(u24(24) + 1, u24(27) + 1);
        }
        return undefined;
      }
      case "avif": {
        for (let at = 4; at + 16 <= b.length; at++)
          if (b[at] === 0x69 && b[at + 1] === 0x73 && b[at + 2] === 0x70 && b[at + 3] === 0x65)
            return ok(v.getUint32(at + 8), v.getUint32(at + 12)); // "ispe", version and flags
        return undefined;
      }
      case "svg": {
        const tag = new TextDecoder().decode(b).match(/<svg\b[^>]*>/i)?.[0] ?? "";
        const attr = (n: string) =>
          tag.match(new RegExp(`\\s${n}\\s*=\\s*["']([^"']*)["']`, "i"))?.[1];
        const px = (s?: string) =>
          s && /^\s*[\d.]+\s*(px)?\s*$/.test(s) ? Number.parseFloat(s) : undefined;
        const [w, h] = [px(attr("width")), px(attr("height"))];
        if (w && h) return ok(w, h);
        const box = attr("viewBox")
          ?.trim()
          .split(/[\s,]+/)
          .map(Number);
        return box?.length === 4 ? ok(box[2], box[3]) : undefined;
      }
    }
  } catch {
    // shorter than its header
  }
  return undefined;
}
