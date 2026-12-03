// statewalker/cellb.dev#319: an imported image (`import x from "./x.png"`) becomes Astro's
// ImageMetadata, whose width and height the builder reads from the file's own header.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { imageSize } from "../src/image-size.js";

const hex = (s: string) => new Uint8Array(s.match(/../g)!.map((b) => Number.parseInt(b, 16)));
const text = (s: string) => new TextEncoder().encode(s);

describe("imageSize", () => {
  it("reads a PNG's IHDR", () => {
    const png = readFileSync(
      join(import.meta.dirname, "../../../examples/platform-astro/public/dot.png"),
    );
    expect(imageSize(new Uint8Array(png), "png")).toEqual({ width: 4, height: 4 });
  });

  it("reads a GIF's logical screen", () => {
    expect(imageSize(hex("47494638396103000200"), "gif")).toEqual({ width: 3, height: 2 });
  });

  it("reads a JPEG's start of frame, after other segments", () => {
    const jpeg = hex("ffd8" + "ffe000041234" + "ffc0001108" + "0007" + "0005" + "03");
    expect(imageSize(jpeg, "jpg")).toEqual({ width: 5, height: 7 });
  });

  it("reads the three WebP headers", () => {
    /** RIFF, WEBP, then one chunk: its FourCC and these bytes (from offset 20). */
    const webp = (fourcc: string, data: number[]) => {
      const b = new Uint8Array(20 + data.length);
      b.set(text("RIFF"), 0);
      b.set(text(`WEBP${fourcc}`), 8);
      b.set(data, 20);
      return b;
    };
    // VP8 (lossy): a frame tag, the start code, then 14-bit width and height
    expect(imageSize(webp("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, 10, 0, 6, 0]), "webp")).toEqual({
      width: 10,
      height: 6,
    });
    // VP8L (lossless): the signature, then width-1 and height-1 in 14 bits each
    const vp8l = 9 | (1 << 14); // 10 by 2
    expect(
      imageSize(webp("VP8L", [0x2f, vp8l & 255, (vp8l >> 8) & 255, (vp8l >> 16) & 255, 0]), "webp"),
    ).toEqual({ width: 10, height: 2 });
    // VP8X (extended): flags, then 24-bit width-1 and height-1
    expect(imageSize(webp("VP8X", [0, 0, 0, 0, 9, 0, 0, 5, 0, 0]), "webp")).toEqual({
      width: 10,
      height: 6,
    });
  });

  it("reads an AVIF's ispe box", () => {
    const avif = hex(
      `000000146674797061766966` + "0000001469737065" + "00000000" + "00000010" + "00000009",
    );
    expect(imageSize(avif, "avif")).toEqual({ width: 16, height: 9 });
  });

  it("reads an SVG's width and height, else its viewBox", () => {
    expect(imageSize(text('<svg width="20" height="10px"></svg>'), "svg")).toEqual({
      width: 20,
      height: 10,
    });
    expect(imageSize(text('<svg viewBox="0 0 30 15"></svg>'), "svg")).toEqual({
      width: 30,
      height: 15,
    });
  });

  it("answers undefined for a file it cannot read", () => {
    expect(imageSize(hex("00"), "png")).toBeUndefined();
  });
});
