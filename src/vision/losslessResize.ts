import { PNG } from "pngjs";

/**
 * pi 1.8.0's `resizeImage` prefers JPEG whenever the JPEG candidate encodes
 * smaller than the PNG one (image-resize-core's documented "pick the smaller
 * one" strategy). That silently turns our lossless downscale into a lossy one:
 * flat-colour screenshots, the most common paste, are exactly where JPEG wins
 * on bytes. The lossless path therefore enforces the format itself.
 *
 * This re-encodes a PNG at the target dimensions the resizer chose, using a
 * box filter (each target pixel averages the source rectangle that maps onto
 * it, weighted by overlap). It is lossless in the sense the budget path means:
 * the only change is pixel count, no compression artefacts.
 */
export function resizePngLosslessly(
  bytes: Uint8Array,
  width: number,
  height: number,
): { data: string; mimeType: "image/png"; width: number; height: number } | null {
  if (width < 1 || height < 1) return null;
  let source: PNG;
  try {
    source = PNG.sync.read(Buffer.from(bytes));
  } catch {
    return null;
  }
  if (source.width === width && source.height === height) return null;

  // pngjs allocates an RGBA buffer for positive dimensions; the packer writes
  // truecolor+alpha (colorType 6) by default, matching the decoded source.
  const out = new PNG({ width, height });
  const { width: sw, height: sh, data: src } = source;
  for (let ty = 0; ty < height; ty++) {
    const y0 = (ty * sh) / height;
    const y1 = ((ty + 1) * sh) / height;
    for (let tx = 0; tx < width; tx++) {
      const x0 = (tx * sw) / width;
      const x1 = ((tx + 1) * sw) / width;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let weight = 0;
      for (let sy = Math.floor(y0); sy < Math.ceil(y1); sy++) {
        const wy = Math.min(y1, sy + 1) - Math.max(y0, sy);
        if (wy <= 0) continue;
        for (let sx = Math.floor(x0); sx < Math.ceil(x1); sx++) {
          const wx = Math.min(x1, sx + 1) - Math.max(x0, sx);
          if (wx <= 0) continue;
          const w = wx * wy;
          const i = (sy * sw + sx) * 4;
          r += src[i]! * w;
          g += src[i + 1]! * w;
          b += src[i + 2]! * w;
          a += src[i + 3]! * w;
          weight += w;
        }
      }
      if (weight <= 0) continue;
      const o = (ty * width + tx) * 4;
      out.data[o] = Math.round(r / weight);
      out.data[o + 1] = Math.round(g / weight);
      out.data[o + 2] = Math.round(b / weight);
      out.data[o + 3] = Math.round(a / weight);
    }
  }
  return {
    data: PNG.sync.write(out).toString("base64"),
    mimeType: "image/png",
    width,
    height,
  };
}
