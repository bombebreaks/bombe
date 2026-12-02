// SPDX-License-Identifier: AGPL-3.0-only
// Small column-major matrix and vector helpers for the 3D scenes.

export type Vec3 = [number, number, number];

export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const normalize = (a: Vec3): Vec3 => scale(a, 1 / Math.hypot(a[0], a[1], a[2]));

export interface Camera {
  eye: Vec3;
  fwd: Vec3;
  right: Vec3;
  up: Vec3;
  tanHalf: number; // tan(fovy / 2)
  aspect: number;
  shift: [number, number]; // lens shift in NDC: where the look-at point lands on screen
  viewProj: Float32Array;
}

// A camera orbiting `target` (yaw about Y, pitch above the horizon) with an off-centre lens, so the subject can sit
// anywhere on screen without being seen at an angle.
export function orbitCamera(
  target: Vec3,
  yaw: number,
  pitch: number,
  distance: number,
  fovy: number,
  aspect: number,
  shift: [number, number],
  out: Float32Array,
): Camera {
  const eye: Vec3 = add(target, [
    Math.sin(yaw) * Math.cos(pitch) * distance,
    Math.sin(pitch) * distance,
    Math.cos(yaw) * Math.cos(pitch) * distance,
  ]);
  const fwd = normalize(sub(target, eye));
  const right = normalize(cross(fwd, [0, 1, 0]));
  const up = cross(right, fwd);
  const tanHalf = Math.tan(fovy / 2);
  const near = 0.05, far = 60;
  const f = 1 / tanHalf;

  // view = rows right, up, -fwd; translated by -eye
  const v = new Float32Array([
    right[0], up[0], -fwd[0], 0,
    right[1], up[1], -fwd[1], 0,
    right[2], up[2], -fwd[2], 0,
    -dot(right, eye), -dot(up, eye), dot(fwd, eye), 1,
  ]);
  const p = new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    -shift[0], -shift[1], (far + near) / (near - far), -1,
    0, 0, (2 * far * near) / (near - far), 0,
  ]);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += (p[k * 4 + r] ?? 0) * (v[c * 4 + k] ?? 0);
      out[c * 4 + r] = s;
    }
  }
  return { eye, fwd, right, up, tanHalf, aspect, shift, viewProj: out };
}

// World point to CSS pixels (y down); null when behind the camera.
export function project(cam: Camera, p: Vec3, w: number, h: number): [number, number] | null {
  const m = cam.viewProj;
  const x = (m[0] ?? 0) * p[0] + (m[4] ?? 0) * p[1] + (m[8] ?? 0) * p[2] + (m[12] ?? 0);
  const y = (m[1] ?? 0) * p[0] + (m[5] ?? 0) * p[1] + (m[9] ?? 0) * p[2] + (m[13] ?? 0);
  const wv = (m[3] ?? 0) * p[0] + (m[7] ?? 0) * p[1] + (m[11] ?? 0) * p[2] + (m[15] ?? 0);
  if (wv <= 1e-6) return null;
  return [((x / wv) * 0.5 + 0.5) * w, (1 - ((y / wv) * 0.5 + 0.5)) * h];
}

// The ray through a CSS pixel.
export function ray(cam: Camera, px: number, py: number, w: number, h: number): { o: Vec3; d: Vec3 } {
  const nx = (px / w) * 2 - 1 - cam.shift[0];
  const ny = 1 - (py / h) * 2 - cam.shift[1];
  const d = normalize(add(add(cam.fwd, scale(cam.right, nx * cam.tanHalf * cam.aspect)), scale(cam.up, ny * cam.tanHalf)));
  return { o: cam.eye, d };
}
