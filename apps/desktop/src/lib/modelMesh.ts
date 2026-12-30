export function modelRef(source: string) {
  const match = /^([a-z0-9-]{1,160}) ([1-9]\d{0,8})$/.exec(source.trim());
  return match ? { design: match[1]!, version: Number(match[2]) } : null;
}
export function binary(data: string) {
  return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
}

export function modelMesh(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.length >= 84 ? view.getUint32(80, true) : 0;
  if (!count || count > 170000 || bytes.length !== 84 + count * 50) throw new Error("Invalid binary STL.");
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  const points = new Float32Array(count * 9);
  for (let t = 0; t < count; t++) {
    for (let i = 0; i < 9; i++) {
      const n = view.getFloat32(96 + t * 50 + i * 4, true);
      if (!Number.isFinite(n)) throw new Error("Invalid model coordinate.");
      min[i % 3] = Math.min(min[i % 3]!, n);
      max[i % 3] = Math.max(max[i % 3]!, n);
      points[t * 9 + i] = n;
    }
  }
  const span = Math.hypot(...max.map((v, i) => v - min[i]!));
  if (!span) throw new Error("Empty model.");
  for (let i = 0; i < points.length; i++) points[i] = (points[i]! - (min[i % 3]! + max[i % 3]!) / 2) / span;
  return points;
}

export function paintModel(
  canvas: HTMLCanvasElement,
  points: Float32Array,
  yaw: number,
  pitch: number,
  zoom: number,
  x: number,
  y: number,
) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width,
    h = canvas.height;
  const color = getComputedStyle(canvas).color;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 1, 1);
  const rgb = ctx.getImageData(0, 0, 1, 1).data;
  const frame = ctx.createImageData(w, h);
  if (!rasterize(frame, rgb, points, yaw, pitch, zoom, x, y)) return false;
  ctx.putImageData(frame, 0, 0);
}

export function rasterize(
  frame: Pick<ImageData, "data" | "width" | "height">,
  rgb: Uint8ClampedArray,
  points: Float32Array,
  yaw: number,
  pitch: number,
  zoom: number,
  x: number,
  y: number,
) {
  const { width: w, height: h } = frame;
  const depth = new Float32Array(w * h).fill(-Infinity);
  const scale = Math.min(w, h) * zoom;
  const c = Math.cos(yaw),
    s = Math.sin(yaw),
    u = Math.cos(pitch),
    v = Math.sin(pitch);
  const vertex: [number, number, number, number, number, number, number, number, number] = [
    0, 0, 0, 0, 0, 0, 0, 0, 0,
  ];
  let budget = 24_000_000;
  for (let i = 0; i < points.length; i += 9) {
    for (let j = 0; j < 9; j += 3) {
      const a = points[i + j]!,
        b = points[i + j + 1]!,
        z = points[i + j + 2]!,
        d = s * a + c * b;
      vertex[j] = w / 2 + x + scale * (c * a - s * b);
      vertex[j + 1] = h / 2 + y - scale * (v * d + u * z);
      vertex[j + 2] = scale * (v * z - u * d);
    }
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = vertex;
    const dx = bx - ax,
      dy = by - ay,
      dz = bz - az,
      ex = cx - ax,
      ey = cy - ay,
      ez = cz - az;
    const nx = dy * ez - dz * ey,
      ny = dz * ex - dx * ez,
      nz = dx * ey - dy * ex;
    if (Math.abs(nz) < 1e-6) continue;
    const light =
      0.52 +
      0.56 * Math.max(0, (Math.sign(nz) * (-0.4 * nx - 0.76 * ny + 0.5 * nz)) / Math.hypot(nx, ny, nz));
    const left = Math.max(0, Math.ceil(Math.min(ax, bx, cx))),
      right = Math.min(w - 1, Math.floor(Math.max(ax, bx, cx)));
    const bottom = Math.min(h - 1, Math.floor(Math.max(ay, by, cy)));
    const top = Math.max(0, Math.ceil(Math.min(ay, by, cy)));
    if (top > bottom || left > right) continue;
    budget -= bottom - top + 1;
    if (budget < 0) return false;
    for (let py = top; py <= bottom; py++) {
      let lo = Infinity,
        hi = -Infinity;
      for (let j = 0; j < 9; j += 3) {
        const k = (j + 3) % 9;
        const y0 = vertex[j + 1]!,
          y1 = vertex[k + 1]!;
        if (y0 === y1 || py < Math.min(y0, y1) || py > Math.max(y0, y1)) continue;
        const edge = vertex[j]! + ((vertex[k]! - vertex[j]!) * (py - y0)) / (y1 - y0);
        lo = Math.min(lo, edge);
        hi = Math.max(hi, edge);
      }
      const start = Math.max(left, Math.floor(lo)),
        end = Math.min(right, Math.ceil(hi));
      if (start > end) continue;
      budget -= end - start + 1;
      if (budget < 0) return false;
      for (let px = start; px <= end; px++) {
        const l = ((px - ax) * ey - (py - ay) * ex) / nz,
          r = ((py - ay) * dx - (px - ax) * dy) / nz;
        if (l < 0 || r < 0 || l + r > 1) continue;
        const at = py * w + px,
          z = az + l * dz + r * ez;
        if (z <= depth[at]!) continue;
        depth[at] = z;
        for (let k = 0; k < 3; k++) frame.data[4 * at + k] = rgb[k]! * light;
        frame.data[4 * at + 3] = 255;
      }
    }
  }
  return true;
}
