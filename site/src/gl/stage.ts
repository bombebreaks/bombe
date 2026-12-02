// SPDX-License-Identifier: AGPL-3.0-only
import { Program, makeTarget, sizeTarget, type Target } from "./gl";
import { BLUR, COMPOSITE, DOWN, VERT } from "./post";

export interface Frame {
  readonly w: number; // drawing buffer, device px
  readonly h: number;
  readonly scale: number; // device px per CSS px
  readonly time: number; // seconds; 0 when motion is reduced
  readonly yaw: number; // the same orbit as angles, radians
  readonly pitch: number;
  readonly el: HTMLCanvasElement;
}

// A scene draws into `target` (the Stage's scene buffer); the Stage blooms and composites it afterwards.
export interface Scene {
  readonly depth?: boolean; // the scene buffer needs a depth attachment
  init(gl: WebGL2RenderingContext, hdr: boolean): void;
  resize?(gl: WebGL2RenderingContext, w: number, h: number): void;
  render(gl: WebGL2RenderingContext, f: Frame, target: Target): void;
}

export interface StageOptions {
  tilt?: readonly [number, number]; // max yaw and pitch, degrees; omit for a fixed camera
  bloom?: readonly [number, number]; // tight and wide sigma as fractions of the canvas width
  mix?: readonly [number, number]; // tight and wide strengths
  threshold?: number; // bright pass before bloom
  ground?: readonly [number, number, number]; // added under the scene in the composite
  filmic?: boolean;
}

const DEG = Math.PI / 180;
const PIXEL_BUDGET = 3_200_000;
const GROUND: readonly [number, number, number] = [0.0275, 0.0353, 0.0392];

export function bindTarget(gl: WebGL2RenderingContext, t: Target | null, w = 0, h = 0): void {
  gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fb : null);
  gl.viewport(0, 0, t ? t.w : w, t ? t.h : h);
}

export class Stage {
  onFrame: ((now: number) => void) | null = null;

  private readonly gl: WebGL2RenderingContext;
  private readonly hdr: boolean;
  private readonly down: Program;
  private readonly blur: Program;
  private readonly composite: Program;
  private readonly vao: WebGLVertexArrayObject;
  private readonly sceneTarget: Target;
  private readonly chain: Target[];
  private readonly tight: [Target, Target];
  private readonly wide: [Target, Target];
  private readonly maxYaw: number;
  private readonly maxPitch: number;
  private readonly bloom: readonly [number, number];
  private readonly mix: readonly [number, number];
  private readonly threshold: number;
  private readonly ground: readonly [number, number, number];
  private readonly filmic: boolean;
  private quality = 1;
  private scale = 1;
  private yaw = 0;
  private pitch = 0;
  private aimYaw = 0;
  private aimPitch = 0;
  private hasPointer = false;
  private raf = 0;
  private last = 0;
  private visible = true;
  private onscreen = true;
  private slowFrames = 0;
  private sampledFrames = 0;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly still: boolean,
    private readonly view: Scene,
    options: StageOptions = {},
  ) {
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
    });
    if (!gl) throw new Error("WebGL2 unavailable");
    this.gl = gl;
    this.hdr = gl.getExtension("EXT_color_buffer_float") !== null;
    this.maxYaw = (options.tilt?.[0] ?? 0) * DEG;
    this.maxPitch = (options.tilt?.[1] ?? 0) * DEG;
    this.bloom = options.bloom ?? [0.016, 0.057];
    this.mix = options.mix ?? [0.3, 0.5];
    this.threshold = options.threshold ?? 0;
    this.ground = options.ground ?? GROUND;
    this.filmic = options.filmic ?? false;

    this.down = new Program(gl, VERT, DOWN);
    this.blur = new Program(gl, VERT, BLUR);
    this.composite = new Program(gl, VERT, COMPOSITE);

    const vao = gl.createVertexArray();
    const buf = gl.createBuffer();
    if (!vao || !buf) throw new Error("buffer allocation failed");
    this.vao = vao;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const t = () => makeTarget(gl, 1, 1, this.hdr);
    this.sceneTarget = makeTarget(gl, 1, 1, this.hdr, view.depth ?? false);
    this.chain = [t(), t(), t(), t()];
    this.tight = [t(), t()];
    this.wide = [t(), t()];
    view.init(gl, this.hdr);
    gl.bindVertexArray(vao);

    this.resize();
    new ResizeObserver(() => this.resize()).observe(canvas);
    new IntersectionObserver(([e]) => {
      this.onscreen = e?.isIntersecting ?? true;
      this.wake();
    }).observe(canvas);
    document.addEventListener("visibilitychange", () => {
      this.visible = document.visibilityState === "visible";
      this.wake();
    });
    if (!still && (this.maxYaw > 0 || this.maxPitch > 0)) {
      window.addEventListener("pointermove", (e) => {
        if (e.pointerType !== "mouse") return;
        this.hasPointer = true;
        this.aimYaw = -((e.clientX / innerWidth) * 2 - 1) * this.maxYaw;
        this.aimPitch = ((e.clientY / innerHeight) * 2 - 1) * this.maxPitch;
      });
    }
  }

  start(): void {
    this.wake();
  }

  private wake(): void {
    const run = this.visible && this.onscreen;
    if (run && this.raf === 0) {
      this.last = performance.now();
      this.raf = requestAnimationFrame((n) => this.frame(n));
    } else if (!run && this.raf !== 0) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  }

  private resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const cssW = Math.max(1, rect.width), cssH = Math.max(1, rect.height);
    let scale = Math.min(devicePixelRatio || 1, 2) * this.quality;
    if (cssW * cssH * scale * scale > PIXEL_BUDGET) scale = Math.sqrt(PIXEL_BUDGET / (cssW * cssH));
    const w = Math.round(cssW * scale), h = Math.round(cssH * scale);
    this.scale = w / cssW;
    if (w === this.canvas.width && h === this.canvas.height && this.sceneTarget.w === w) return;
    this.canvas.width = w;
    this.canvas.height = h;
    const gl = this.gl;
    sizeTarget(gl, this.sceneTarget, w, h, this.hdr);
    let cw = w, ch = h;
    for (const c of this.chain) {
      cw = Math.ceil(cw / 2);
      ch = Math.ceil(ch / 2);
      sizeTarget(gl, c, cw, ch, this.hdr);
    }
    const eighth = this.chain[2], sixteenth = this.chain[3];
    if (!eighth || !sixteenth) throw new Error("bloom chain missing");
    for (const t of this.tight) sizeTarget(gl, t, eighth.w, eighth.h, this.hdr);
    for (const t of this.wide) sizeTarget(gl, t, sixteenth.w, sixteenth.h, this.hdr);
    this.view.resize?.(gl, w, h);
    if (this.raf === 0) this.draw(performance.now());
  }

  private frame(now: number): void {
    this.raf = requestAnimationFrame((n) => this.frame(n));
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.watchSpeed(now - this.last);
    this.last = now;
    if (!this.still && !this.hasPointer && (this.maxYaw > 0 || this.maxPitch > 0)) {
      const s = now / 1000;
      this.aimYaw = Math.sin(s * 0.35) * 0.4 * this.maxYaw;
      this.aimPitch = Math.cos(s * 0.27) * 0.35 * this.maxPitch;
    }
    const k = 1 - Math.exp(-dt * 5);
    this.yaw += (this.aimYaw - this.yaw) * k;
    this.pitch += (this.aimPitch - this.pitch) * k;
    this.onFrame?.(now);
    this.draw(now);
  }

  // One step down in resolution if the device cannot hold the frame rate.
  private watchSpeed(ms: number): void {
    if (this.quality < 1 || ms <= 0 || ms > 250) return;
    this.sampledFrames++;
    if (ms > 24) this.slowFrames++;
    if (this.sampledFrames === 120) {
      if (this.slowFrames > 40) {
        this.quality = 0.7;
        this.resize();
      }
      this.sampledFrames = 0;
      this.slowFrames = 0;
    }
  }

  private pass(target: Target | null): void {
    bindTarget(this.gl, target, this.canvas.width, this.canvas.height);
    this.gl.drawArrays(this.gl.TRIANGLES, 0, 3);
  }

  private blurInto(src: Target, [a, b]: [Target, Target], sigma: number): void {
    this.blur.use().tex("uSrc", 0, src).f("uStep", 1 / src.w, 0).f("uSigma", sigma);
    this.pass(a);
    this.blur.use().tex("uSrc", 0, a).f("uStep", 0, 1 / a.h).f("uSigma", sigma);
    this.pass(b);
  }

  private draw(now: number): void {
    const gl = this.gl;
    const w = this.canvas.width, h = this.canvas.height;
    const time = this.still ? 0 : now / 1000;

    gl.bindVertexArray(this.vao);
    bindTarget(gl, this.sceneTarget);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | (this.sceneTarget.depth ? gl.DEPTH_BUFFER_BIT : 0));
    this.view.render(gl, { w, h, scale: this.scale, time, yaw: this.yaw, pitch: this.pitch, el: this.canvas }, this.sceneTarget);
    gl.bindVertexArray(this.vao);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);

    let src = this.sceneTarget;
    let threshold = this.threshold;
    for (const dst of this.chain) {
      this.down.use().tex("uSrc", 0, src).f("uTexel", 1 / src.w, 1 / src.h).f("uThreshold", threshold);
      this.pass(dst);
      src = dst;
      threshold = 0;
    }
    const eighth = this.chain[2], sixteenth = this.chain[3];
    if (!eighth || !sixteenth) return;
    this.blurInto(eighth, this.tight, (this.bloom[0] * w) / 8);
    this.blurInto(sixteenth, this.wide, (this.bloom[1] * w) / 16);

    this.composite
      .use()
      .tex("uScene", 0, this.sceneTarget)
      .tex("uTight", 1, this.tight[1])
      .tex("uWide", 2, this.wide[1])
      .f("uMix", this.mix[0], this.mix[1])
      .f("uGround", this.ground[0], this.ground[1], this.ground[2])
      .f("uFilmic", this.filmic ? 1 : 0)
      .f("uTime", time);
    this.pass(null);
  }
}

export function cssNumber(el: Element, name: string, fallback: number): number {
  const v = parseFloat(getComputedStyle(el).getPropertyValue(name));
  return Number.isFinite(v) ? v : fallback;
}
