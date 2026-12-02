// SPDX-License-Identifier: AGPL-3.0-only
import { GLYPH } from "../gl/glyph";
import { Program, makeTarget, sizeTarget, type Target } from "../gl/gl";
import { orbitCamera, type Camera, type Vec3 } from "../gl/math";
import { VERT } from "../gl/post";
import { bindTarget, cssNumber, type Frame, type Scene } from "../gl/stage";

// The ladder as a monument: 160 bars of light stacked on a dark rail in a dark hall. The floor, black glass, runs just
// under the target rung: the open puzzles stand above it with their reflection, the solved ones lie buried below.
// World units: floor at y = 0, rungs start at x = 0 (the rail) and run toward +x, the tower faces +z.

export const RUNGS = 160;
export const TARGET_RUNG = 71;
export const GEO = { base: -70 * 0.0155 + 0.0155 * 0.6, pitch: 0.0155, maxLen: 1.75, thick: 0.0062, depth: 0.034, y256: 1.73 } as const;
export const rungY = (n: number): number => GEO.base + (n - 1) * GEO.pitch;
export const rungLen = (n: number): number => (GEO.maxLen * n) / RUNGS;

const TOWER_CENTRE: Vec3 = [0.8, 0.62, 0];
const FOVY = (36 * Math.PI) / 180;
const BASE_YAW = -0.34;
const BASE_PITCH = 0.13;
const BASE_DIST = 7.6;
const LIGHTS = 9;
// The opening's first frame: the agent's >_ close and centred, just over the glass, seen from the tower's left.
const AGENT: Vec3 = [-0.2, rungY(TARGET_RUNG) + 0.05, 0];
const CLOSE_DIST = 1.05;
const GLYPH_W = 0.15; // the >_'s width in the world, at the sprite's size
const CLOSE_YAW = -0.82;
const CLOSE_PITCH = 0.06;
// Scrolling the hero away raises the look-at point, so the tower falls behind the page a little: depth, not a slide.
const LIFT_Y = 1.1;

export interface TowerState {
  wave: number; // the power-on front, in rungs (passes 160 to reach the 256-bit line)
  intro: number; // 0..1, the opening's camera: from the agent's >_ close up to the tower's framing
  agent: number; // 0..1, the agent's light: it comes on first, before the tower
  lift: number; // 0..1, how far the hero has scrolled away
  hover: number; // hovered rung, 0 for none
  scan: number; // 0..1 along the target rung, -1 while the run is off
  cursor: number; // the agent's cursor light
}

// Open rungs cool with height: near-white at the frontier, cyan, blue, violet at the top (mirrors the shader).
function openColour(n: number): Vec3 {
  const h = Math.min(1, Math.max(0, (n - 71) / 89));
  const mix = (a: Vec3, b: Vec3, t: number): Vec3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  const hot: Vec3 = [0.92, 1, 0.98], cyan: Vec3 = [0.21, 0.88, 0.82], blue: Vec3 = [0.17, 0.4, 1], violet: Vec3 = [0.42, 0.3, 1];
  const c = h < 0.12 ? mix(hot, cyan, h / 0.12) : h < 0.55 ? mix(cyan, blue, (h - 0.12) / 0.43) : mix(blue, violet, (h - 0.55) / 0.45);
  const k = 1 - 0.26 * h;
  return [c[0] * k, c[1] * k, c[2] * k];
}

const COLOUR_GLSL = /* glsl */ `
vec3 openColour(float n) {
  float h = clamp((n - 71.0) / 89.0, 0.0, 1.0);
  vec3 hot = vec3(0.92, 1.0, 0.98), cyan = vec3(0.21, 0.88, 0.82), blue = vec3(0.17, 0.40, 1.0), violet = vec3(0.42, 0.30, 1.0);
  vec3 c = h < 0.12 ? mix(hot, cyan, h / 0.12) : h < 0.55 ? mix(cyan, blue, (h - 0.12) / 0.43) : mix(blue, violet, (h - 0.55) / 0.45);
  return c * (1.0 - 0.26 * h);
}`;

const RUNG_VERT = /* glsl */ `#version 300 es
in vec3 aPos;
in vec3 aNormal;
in float aIndex;
uniform mat4 uViewProj;
uniform float uMirror;
uniform float uSpine;
uniform float uOffset; // first rung of this draw
uniform vec4 uData[40];
out vec3 vLocal;
out vec3 vNormal;
out vec3 vWorld;
flat out float vN;
flat out float vValue;

float rungValue(int i) {
  vec4 v = uData[i / 4];
  int k = i - (i / 4) * 4;
  return k == 0 ? v.x : k == 1 ? v.y : k == 2 ? v.z : v.w;
}

void main() {
  vec3 p;
  if (uSpine > 0.5) {
    p = vec3(-0.05 + aPos.x * 0.012, -1.14 + (aPos.y + 0.5) * 2.92, aPos.z * 0.024);
  } else {
    float i = aIndex + uOffset;
    float n = i + 1.0;
    p = vec3(aPos.x * ${GEO.maxLen.toFixed(4)} * n / 160.0, ${GEO.base.toFixed(4)} + i * ${GEO.pitch.toFixed(4)} + aPos.y * ${GEO.thick.toFixed(4)}, aPos.z * ${GEO.depth.toFixed(4)});
  }
  if (uMirror > 0.5) p.y = -p.y;
  vLocal = aPos;
  vNormal = aNormal;
  vWorld = p;
  vN = aIndex + uOffset + 1.0;
  vValue = rungValue(int(aIndex + uOffset));
  gl_Position = uViewProj * vec4(p, 1.0);
}`;

const RUNG_FRAG = /* glsl */ `#version 300 es
precision highp float;
in vec3 vLocal;
in vec3 vNormal;
in vec3 vWorld;
flat in float vN;
flat in float vValue;
uniform float uWave;
uniform float uHover;
uniform float uTime;
uniform float uMirror;
uniform float uSpine;
out vec4 outColor;
${COLOUR_GLSL}

void main() {
  vec3 c;
  if (uSpine > 0.5) {
    float frontier = exp(-pow(abs(vWorld.y) / 0.6, 2.0)) * smoothstep(60.0, 80.0, uWave);
    c = vec3(0.03, 0.037, 0.042) + vec3(0.1, 0.36, 0.36) * frontier * 0.35;
    c *= vNormal.z > 0.5 ? 1.0 : (vNormal.x > 0.5 ? 1.4 : 0.6);
  } else {
    float lit = smoothstep(vN - 6.0, vN, uWave);
    if (vValue <= 0.0) {
      float flash = exp(-max(uWave - vN, 0.0) * 0.08) * lit;
      c = vec3(0.045, 0.058, 0.064) * lit + vec3(0.2, 0.6, 0.65) * flash * 0.7;
    } else {
      float along = mix(0.62, 1.0, vLocal.x);
      float shimmer = 0.92 + 0.08 * sin(vLocal.x * 30.0 - uTime * 1.5 + vN * 1.7);
      c = openColour(vN) * along * shimmer * lit * 2.3;
    }
    c *= vNormal.y > 0.5 ? 1.2 : (vNormal.z > 0.5 ? 1.0 : 0.7);
    if (abs(vN - uHover) < 0.5) c = c * 1.9 + vec3(0.1);
  }
  if (uMirror > 0.5) c *= 0.42 * exp(vWorld.y * 2.4);
  outColor = vec4(c, 1.0);
}`;

const FLOOR_FRAG = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform vec2 uRes;
uniform vec2 uShift;
uniform vec3 uEye;
uniform vec3 uFwd;
uniform vec3 uRight;
uniform vec3 uUp;
uniform float uTanHalf;
uniform float uAspect;
uniform vec4 uLightPos[${LIGHTS}];
uniform vec3 uLightCol[${LIGHTS}];
uniform sampler2D uReflect;
uniform sampler2D uReflectNear; // the same mirror at half size, for the opening's close camera
uniform float uNear;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) { return 0.5 * noise(p) + 0.3 * noise(p * 2.1 + 3.7) + 0.2 * noise(p * 4.3 + 9.1); }

void main() {
  vec2 ndc = vUv * 2.0 - 1.0;
  vec3 rd = normalize(uFwd + uRight * (ndc.x - uShift.x) * uTanHalf * uAspect + uUp * (ndc.y - uShift.y) * uTanHalf);
  float tFloor = rd.y < -1e-4 ? -uEye.y / rd.y : 1e4;
  float tMax = min(tFloor, 40.0);

  // Light scattered toward the eye by a thin haze: the closed-form integral of 1/d^2 along the ray, per light.
  vec3 haze = vec3(0.0);
  for (int i = 0; i < ${LIGHTS}; i++) {
    vec3 L = uLightPos[i].xyz - uEye;
    float tca = dot(L, rd);
    float h = sqrt(max(dot(L, L) - tca * tca, 0.0) + 0.09);
    haze += uLightCol[i] * uLightPos[i].w * (atan((tMax - tca) / h) - atan(-tca / h)) / h;
  }

  vec3 sky = mix(vec3(0.011, 0.014, 0.018), vec3(0.004, 0.005, 0.007), smoothstep(-0.02, 0.45, rd.y));
  vec3 col = sky;
  if (tFloor < 1e3) {
    vec3 p = uEye + rd * tFloor;
    vec3 base = vec3(0.012, 0.015, 0.017) * (0.65 + 0.7 * fbm(p.xz * 1.6));
    vec3 pool = vec3(0.0);
    for (int i = 0; i < ${LIGHTS}; i++) {
      vec3 L = uLightPos[i].xyz - p;
      float d2 = dot(L, L);
      pool += uLightCol[i] * uLightPos[i].w * L.y / (d2 * sqrt(d2) + 0.03);
    }
    vec2 suv = gl_FragCoord.xy / uRes;
    vec2 wob = (vec2(fbm(p.xz * 6.5), fbm(p.xz * 6.5 + 11.7)) - 0.5) * 0.0035;
    vec3 refl = vec3(0.0);
    for (int k = -2; k <= 2; k++) refl += texture(uReflect, suv + wob + vec2(0.0, float(k) * 0.004)).rgb * (3.0 - abs(float(k)));
    if (uNear > 0.0) {
      // close up, the quarter-size mirror shows its texels as a crawling dot grid: the half-size one takes over
      vec3 sharp = vec3(0.0);
      for (int k = -2; k <= 2; k++) sharp += texture(uReflectNear, suv + wob + vec2(0.0, float(k) * 0.004)).rgb * (3.0 - abs(float(k)));
      refl = mix(refl, sharp, uNear);
    }
    refl /= 9.0;
    float fres = 0.06 + 0.94 * pow(1.0 - clamp(-rd.y, 0.0, 1.0), 5.0);
    // The glass also mirrors the lit haze above it: the same closed-form scatter along the reflected ray.
    vec3 rr = reflect(rd, vec3(0.0, 1.0, 0.0));
    vec3 hazeUp = vec3(0.0);
    for (int i = 0; i < ${LIGHTS}; i++) {
      vec3 L = uLightPos[i].xyz - p;
      float tca = dot(L, rr);
      float h = sqrt(max(dot(L, L) - tca * tca, 0.0) + 0.09);
      hazeUp += uLightCol[i] * uLightPos[i].w * (atan((12.0 - tca) / h) - atan(-tca / h)) / h;
    }
    col = base + pool * 0.045 + (refl + hazeUp * 0.0028) * (0.55 + 0.45 * fres);
    float far = 1.0 - exp(-tFloor * 0.06);
    col = mix(col, sky, far);
    col += haze * 0.0035;
    outColor = vec4(col, mix(0.88, 1.0, far)); // dark glass: the buried rungs show faintly through it
    return;
  }
  col += haze * 0.0035;
  outColor = vec4(col, 1.0);
}`;

const POINT_VERT = /* glsl */ `#version 300 es
in vec3 aPos;
in vec3 aNormal; // x: seed, y: kind (0 a mote of dust, 1 a dot of the 256-bit line)
uniform mat4 uViewProj;
uniform float uTime;
uniform float uScale;
uniform float uWave;
uniform vec4 uLightPos[${LIGHTS}];
uniform vec3 uLightCol[${LIGHTS}];
out vec3 vCol;
void main() {
  float seed = aNormal.x;
  vec3 p = aPos;
  if (aNormal.y < 0.5) {
    p.y = 0.03 + mod(p.y - 0.03 + uTime * (0.01 + 0.022 * seed), 2.0);
    p.x += sin(uTime * 0.23 + seed * 6.283) * 0.06;
    p.z += cos(uTime * 0.19 + seed * 4.1) * 0.05;
    vec3 light = vec3(0.0);
    for (int i = 0; i < ${LIGHTS}; i++) {
      vec3 d = uLightPos[i].xyz - p;
      light += uLightCol[i] * uLightPos[i].w / (0.2 + 5.0 * dot(d, d));
    }
    float twinkle = 0.55 + 0.45 * sin(uTime * (1.1 + seed * 1.8) + seed * 40.0);
    vCol = light * 0.5 * twinkle * smoothstep(0.03, 0.25, p.y);
    gl_PointSize = (1.1 + 1.7 * seed) * uScale;
  } else {
    float fade = 1.0 - smoothstep(1.5, 2.85, p.x);
    vCol = vec3(0.45, 0.34, 1.0) * 1.1 * fade * smoothstep(168.0, 178.0, uWave);
    gl_PointSize = 2.2 * uScale;
  }
  gl_Position = uViewProj * vec4(p, 1.0);
}`;

const POINT_FRAG = /* glsl */ `#version 300 es
precision highp float;
in vec3 vCol;
out vec4 outColor;
void main() {
  float d = length(gl_PointCoord - 0.5);
  outColor = vec4(vCol * smoothstep(0.5, 0.12, d), 1.0);
}`;

const SPRITE_VERT = /* glsl */ `#version 300 es
in vec3 aPos;
uniform mat4 uViewProj;
uniform vec3 uCentre;
uniform vec3 uAxisX;
uniform vec3 uAxisY;
out vec2 vQ;
void main() {
  vQ = aPos.xy;
  gl_Position = uViewProj * vec4(uCentre + uAxisX * aPos.x + uAxisY * aPos.y, 1.0);
}`;

const SPRITE_FRAG = /* glsl */ `#version 300 es
precision highp float;
in vec2 vQ;
out vec4 outColor;
uniform float uMode;   // 0 the agent's >_, 1 the scan head, 2 the scan trail
uniform float uCursor;
uniform float uPower;
uniform float uTime;
${GLYPH}
void main() {
  vec3 c;
  if (uMode < 0.5) {
    vec2 g = vQ * 2.0 - vec2(0.025, 0.0);
    float aa = max(fwidth(g.x), 1e-4) * 0.9;
    c = flatGlyph(g, aa, uCursor, uTime) * 1.9;
  } else if (uMode < 1.5) {
    float r2 = dot(vQ, vQ);
    c = vec3(0.95, 1.0, 1.0) * (exp(-r2 * 22.0) * 5.0 + exp(-r2 * 3.5) * 0.35);
  } else {
    float along = smoothstep(-1.0, 1.0, vQ.x);
    c = vec3(0.55, 1.0, 0.95) * along * along * exp(-vQ.y * vQ.y * 6.0) * 1.4;
  }
  outColor = vec4(c * uPower, 1.0);
}`;

function cube(): { pos: Float32Array<ArrayBuffer>; nrm: Float32Array<ArrayBuffer>; idx: Uint16Array<ArrayBuffer> } {
  const faces: Array<[Vec3, Vec3[]]> = [
    [[1, 0, 0], [[1, -0.5, -0.5], [1, 0.5, -0.5], [1, 0.5, 0.5], [1, -0.5, 0.5]]],
    [[-1, 0, 0], [[0, -0.5, 0.5], [0, 0.5, 0.5], [0, 0.5, -0.5], [0, -0.5, -0.5]]],
    [[0, 1, 0], [[0, 0.5, -0.5], [0, 0.5, 0.5], [1, 0.5, 0.5], [1, 0.5, -0.5]]],
    [[0, -1, 0], [[0, -0.5, 0.5], [0, -0.5, -0.5], [1, -0.5, -0.5], [1, -0.5, 0.5]]],
    [[0, 0, 1], [[0, -0.5, 0.5], [1, -0.5, 0.5], [1, 0.5, 0.5], [0, 0.5, 0.5]]],
    [[0, 0, -1], [[1, -0.5, -0.5], [0, -0.5, -0.5], [0, 0.5, -0.5], [1, 0.5, -0.5]]],
  ];
  const pos: number[] = [], nrm: number[] = [], idx: number[] = [];
  faces.forEach(([n, vs], f) => {
    for (const v of vs) {
      pos.push(...v);
      nrm.push(...n);
    }
    idx.push(f * 4, f * 4 + 1, f * 4 + 2, f * 4, f * 4 + 2, f * 4 + 3);
  });
  return { pos: new Float32Array(pos), nrm: new Float32Array(nrm), idx: new Uint16Array(idx) };
}

// Deterministic dust, so every visit looks the same.
function motes(count: number): Float32Array<ArrayBuffer> {
  let s = 0x9e3779b9;
  const rnd = (): number => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(-0.9 + rnd() * 3.6, 0.03 + rnd() * 2.0, -1.5 + rnd() * 2.8, rnd(), 0, 0);
  for (let x = 0; x <= 2.86; x += 0.036) out.push(x, GEO.y256, 0, 0, 1, 0);
  return new Float32Array(out);
}

export class Tower implements Scene {
  readonly depth = true;
  camera: Camera | null = null;

  private readonly data = new Float32Array(RUNGS);
  private readonly lightPos = new Float32Array(LIGHTS * 4);
  private readonly lightCol = new Float32Array(LIGHTS * 3);
  private readonly viewProj = new Float32Array(16);
  private hdr = false;
  private rung: Program | null = null;
  private floor: Program | null = null;
  private points: Program | null = null;
  private sprite: Program | null = null;
  private cubeVao: WebGLVertexArrayObject | null = null;
  private pointVao: WebGLVertexArrayObject | null = null;
  private quadVao: WebGLVertexArrayObject | null = null;
  private triVao: WebGLVertexArrayObject | null = null;
  private pointCount = 0;
  private reflect: Target | null = null;
  private reflectNear: Target | null = null;
  private framedAt: [number, number] = [0, 0];
  private frame: [number, number, number] = [0.7, 0.5, 1];

  constructor(private readonly state: TowerState, values: readonly number[]) {
    values.forEach((v, i) => (this.data[i] = v));
  }

  init(gl: WebGL2RenderingContext, hdr: boolean): void {
    this.hdr = hdr;
    this.rung = new Program(gl, RUNG_VERT, RUNG_FRAG);
    this.floor = new Program(gl, VERT, FLOOR_FRAG);
    this.points = new Program(gl, POINT_VERT, POINT_FRAG);
    this.sprite = new Program(gl, SPRITE_VERT, SPRITE_FRAG);
    const buffer = (target: GLenum, data: BufferSource): void => {
      const b = gl.createBuffer();
      if (!b) throw new Error("buffer allocation failed");
      gl.bindBuffer(target, b);
      gl.bufferData(target, data, gl.STATIC_DRAW);
    };
    const vao = (): WebGLVertexArrayObject => {
      const v = gl.createVertexArray();
      if (!v) throw new Error("vertex array allocation failed");
      gl.bindVertexArray(v);
      return v;
    };

    const c = cube();
    this.cubeVao = vao();
    buffer(gl.ARRAY_BUFFER, c.pos);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    buffer(gl.ARRAY_BUFFER, c.nrm);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
    buffer(gl.ARRAY_BUFFER, new Float32Array(Array.from({ length: RUNGS }, (_, i) => i)));
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(2, 1);
    buffer(gl.ELEMENT_ARRAY_BUFFER, c.idx);

    const m = motes(300);
    this.pointCount = m.length / 6;
    this.pointVao = vao();
    buffer(gl.ARRAY_BUFFER, m);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);

    this.quadVao = vao();
    buffer(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0]));
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

    this.triVao = vao();
    buffer(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]));
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.reflect = makeTarget(gl, 1, 1, hdr);
    this.reflectNear = makeTarget(gl, 1, 1, hdr);
  }

  resize(gl: WebGL2RenderingContext, w: number, h: number): void {
    if (this.reflect) sizeTarget(gl, this.reflect, Math.ceil(w / 4), Math.ceil(h / 4), this.hdr);
    if (this.reflectNear) sizeTarget(gl, this.reflectNear, Math.ceil(w / 2), Math.ceil(h / 2), this.hdr);
  }

  // The tower's light, as a few point sources along the open rungs plus the agent, for the floor, haze and dust.
  private updateLights(): void {
    const s = this.state;
    const along = LIGHTS - 1; // open-rung lights, then the agent
    for (let k = 0; k < along; k++) {
      const n = 71 + (k * 89) / (along - 1);
      const c = openColour(n);
      const on = Math.min(1, Math.max(0, (s.wave - n) / 8));
      this.lightPos.set([rungLen(n) * 0.5, rungY(n), 0, on * 0.9], k * 4);
      this.lightCol.set(c, k * 3);
    }
    this.lightPos.set([AGENT[0], AGENT[1], 0.06, s.agent * (0.5 + 0.4 * s.cursor)], (LIGHTS - 1) * 4);
    this.lightCol.set([0.6, 1, 0.95], (LIGHTS - 1) * 3);
  }

  render(gl: WebGL2RenderingContext, f: Frame, target: Target): void {
    const { rung, floor, points, sprite, reflect, reflectNear } = this;
    if (!rung || !floor || !points || !sprite || !reflect || !reflectNear) return;
    const s = this.state;
    // The framing comes from CSS (it changes only with the window), so it is read again only when the size changes.
    if (this.framedAt[0] !== f.w || this.framedAt[1] !== f.h) {
      this.framedAt = [f.w, f.h];
      this.frame = [cssNumber(f.el, "--tower-x", 0.7), cssNumber(f.el, "--tower-y", 0.5), cssNumber(f.el, "--tower-zoom", 1)];
    }
    const [tx, ty, zoom] = this.frame;
    // The opening pulls back from the >_ to the tower in one move. Distance runs in log space, so the pull-back keeps
    // one pace from a few centimetres to the whole hall; the look-at point and the lens shift follow the distance,
    // so the >_ holds the middle while it is close and glides to its rung as the tower comes into frame.
    const k = Math.min(1, Math.max(0, s.intro));
    const far = BASE_DIST / zoom;
    // a narrow window stands further back, so the >_ never takes more than about a third of its width
    const close = Math.max(CLOSE_DIST, GLYPH_W / (0.34 * 2 * Math.tan(FOVY / 2) * (f.w / f.h)));
    const dist = close * Math.pow(far / close, k);
    const m = (dist - close) / (far - close);
    const lift = Math.min(1, Math.max(0, s.lift));
    const look: Vec3 = [
      AGENT[0] + (TOWER_CENTRE[0] - AGENT[0]) * m,
      AGENT[1] + (TOWER_CENTRE[1] - AGENT[1]) * m + LIFT_Y * lift,
      0,
    ];
    // The eye never drops through the glass.
    const lowest = Math.asin(Math.min(1, Math.max(-1, (0.12 - look[1]) / dist)));
    const cam = orbitCamera(
      look,
      CLOSE_YAW + (BASE_YAW - CLOSE_YAW) * k + f.yaw * k,
      Math.max(lowest, CLOSE_PITCH + (BASE_PITCH - CLOSE_PITCH) * k + f.pitch * 0.5 * k),
      dist,
      FOVY,
      f.w / f.h,
      [(tx * 2 - 1) * m, (1 - ty * 2) * m],
      this.viewProj,
    );
    this.camera = cam;
    this.updateLights();

    const BURIED = TARGET_RUNG - 1;
    const drawRungs = (mirror: number, from: number, count: number, spine: boolean): void => {
      gl.bindVertexArray(this.cubeVao);
      rung
        .use()
        .mat4("uViewProj", cam.viewProj)
        .vec4s("uData", this.data)
        .f("uMirror", mirror)
        .f("uWave", s.wave)
        .f("uHover", s.hover)
        .f("uTime", f.time)
        .f("uOffset", from)
        .f("uSpine", 0);
      gl.drawElementsInstanced(gl.TRIANGLES, 36, gl.UNSIGNED_SHORT, 0, count);
      if (spine) {
        rung.f("uSpine", 1).f("uOffset", 0);
        gl.drawElementsInstanced(gl.TRIANGLES, 36, gl.UNSIGNED_SHORT, 0, 1);
      }
    };
    const drawSprite = (centre: Vec3, ax: Vec3, ay: Vec3, mode: number, power: number): void => {
      gl.bindVertexArray(this.quadVao);
      sprite
        .use()
        .mat4("uViewProj", cam.viewProj)
        .f("uCentre", ...centre)
        .f("uAxisX", ...ax)
        .f("uAxisY", ...ay)
        .f("uMode", mode)
        .f("uCursor", s.cursor)
        .f("uPower", power)
        .f("uTime", f.time);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };
    const y71 = rungY(TARGET_RUNG);
    const agentOn = s.agent;
    const gs = 0.11;
    const gx: Vec3 = [cam.right[0] * gs, cam.right[1] * gs, cam.right[2] * gs];
    const gy: Vec3 = [cam.up[0] * gs, cam.up[1] * gs, cam.up[2] * gs];

    // 1. The floor's reflection: the tower mirrored under y = 0, at quarter size so it comes out soft. While the
    // opening's camera is close, a half-size copy is drawn too and the floor blends over to the quarter one as it lands.
    const near = 1 - Math.min(1, Math.max(0, (k - 0.6) / 0.35));
    for (const mirror of near > 0 ? [reflect, reflectNear] : [reflect]) {
      bindTarget(gl, mirror);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      drawRungs(1, BURIED, RUNGS - BURIED, false);
      drawSprite([AGENT[0], -AGENT[1], 0], gx, [-gy[0], -gy[1], -gy[2]], 0, agentOn * 0.5);
    }

    // 2. The buried rungs, then the hall over them: sky, haze and a floor of dark glass.
    bindTarget(gl, target);
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    drawRungs(0, 0, BURIED, true);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindVertexArray(this.triVao);
    floor
      .use()
      .f("uRes", f.w, f.h)
      .f("uShift", cam.shift[0], cam.shift[1])
      .f("uEye", ...cam.eye)
      .f("uFwd", ...cam.fwd)
      .f("uRight", ...cam.right)
      .f("uUp", ...cam.up)
      .f("uTanHalf", cam.tanHalf)
      .f("uAspect", cam.aspect)
      .vec4s("uLightPos", this.lightPos)
      .vec3s("uLightCol", this.lightCol)
      .tex("uReflect", 0, reflect)
      .tex("uReflectNear", 1, reflectNear)
      .f("uNear", near * near * (3 - 2 * near));
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 3. The open tower above the floor.
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    drawRungs(0, BURIED, RUNGS - BURIED, false);

    // 4. Light that adds: dust, the 256-bit line, the agent and its scan.
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.depthMask(false);
    gl.bindVertexArray(this.pointVao);
    points
      .use()
      .mat4("uViewProj", cam.viewProj)
      .f("uTime", f.time)
      .f("uScale", f.scale)
      .f("uWave", s.wave)
      .vec4s("uLightPos", this.lightPos)
      .vec3s("uLightCol", this.lightCol);
    gl.drawArrays(gl.POINTS, 0, this.pointCount);
    drawSprite(AGENT, gx, gy, 0, agentOn);
    if (s.scan >= 0) {
      const len = rungLen(TARGET_RUNG);
      const hx = s.scan * len;
      const z = GEO.depth * 0.6;
      drawSprite([hx, y71, z], [0.06, 0, 0], [0, 0.06, 0], 1, 1);
      const tl = Math.min(0.42, hx);
      drawSprite([hx - tl / 2, y71, z], [tl / 2, 0, 0], [0, 0.012, 0], 2, 1);
    }
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
  }
}
