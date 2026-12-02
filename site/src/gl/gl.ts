// SPDX-License-Identifier: AGPL-3.0-only
export interface Target {
  fb: WebGLFramebuffer;
  tex: WebGLTexture;
  depth: WebGLRenderbuffer | null;
  w: number;
  h: number;
}

function shader(gl: WebGL2RenderingContext, type: GLenum, source: string): WebGLShader {
  const s = gl.createShader(type);
  if (!s) throw new Error("createShader failed");
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s) ?? "";
    gl.deleteShader(s);
    throw new Error(`shader compile failed: ${log}`);
  }
  return s;
}

// Attribute slots shared by every program: 0 position, 1 normal, 2 per-instance index.
const ATTRIBUTES = ["aPos", "aNormal", "aIndex"] as const;

export class Program {
  readonly handle: WebGLProgram;
  private readonly locations = new Map<string, WebGLUniformLocation | null>();

  constructor(private readonly gl: WebGL2RenderingContext, vertex: string, fragment: string) {
    const p = gl.createProgram();
    if (!p) throw new Error("createProgram failed");
    const vs = shader(gl, gl.VERTEX_SHADER, vertex);
    const fs = shader(gl, gl.FRAGMENT_SHADER, fragment);
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    ATTRIBUTES.forEach((name, slot) => gl.bindAttribLocation(p, slot, name));
    gl.linkProgram(p);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error(`program link failed: ${gl.getProgramInfoLog(p) ?? ""}`);
    }
    this.handle = p;
  }

  use(): this {
    this.gl.useProgram(this.handle);
    return this;
  }

  private at(name: string): WebGLUniformLocation | null {
    let loc = this.locations.get(name);
    if (loc === undefined) {
      loc = this.gl.getUniformLocation(this.handle, name);
      this.locations.set(name, loc);
    }
    return loc;
  }

  f(name: string, ...v: number[]): this {
    const loc = this.at(name);
    const [a = 0, b = 0, c = 0, d = 0] = v;
    if (v.length === 1) this.gl.uniform1f(loc, a);
    else if (v.length === 2) this.gl.uniform2f(loc, a, b);
    else if (v.length === 3) this.gl.uniform3f(loc, a, b, c);
    else if (v.length === 4) this.gl.uniform4f(loc, a, b, c, d);
    else throw new Error(`uniform ${name}: unsupported arity ${v.length}`);
    return this;
  }

  vec3s(name: string, v: Float32Array): this {
    this.gl.uniform3fv(this.at(name), v);
    return this;
  }

  vec4s(name: string, v: Float32Array): this {
    this.gl.uniform4fv(this.at(name), v);
    return this;
  }

  mat3(name: string, m: Float32Array): this {
    this.gl.uniformMatrix3fv(this.at(name), false, m);
    return this;
  }

  mat4(name: string, m: Float32Array): this {
    this.gl.uniformMatrix4fv(this.at(name), false, m);
    return this;
  }

  tex(name: string, unit: number, t: Target): this {
    this.gl.activeTexture(this.gl.TEXTURE0 + unit);
    this.gl.bindTexture(this.gl.TEXTURE_2D, t.tex);
    this.gl.uniform1i(this.at(name), unit);
    return this;
  }
}

export function makeTarget(gl: WebGL2RenderingContext, w: number, h: number, hdr: boolean, depth = false): Target {
  const tex = gl.createTexture();
  const fb = gl.createFramebuffer();
  const rb = depth ? gl.createRenderbuffer() : null;
  if (!tex || !fb || (depth && !rb)) throw new Error("render target allocation failed");
  const t: Target = { fb, tex, depth: rb, w: 0, h: 0 };
  sizeTarget(gl, t, w, h, hdr);
  return t;
}

export function sizeTarget(gl: WebGL2RenderingContext, t: Target, w: number, h: number, hdr: boolean): void {
  t.w = Math.max(1, Math.round(w));
  t.h = Math.max(1, Math.round(h));
  gl.bindTexture(gl.TEXTURE_2D, t.tex);
  if (hdr) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, t.w, t.h, 0, gl.RGBA, gl.HALF_FLOAT, null);
  else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, t.w, t.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.tex, 0);
  if (t.depth) {
    gl.bindRenderbuffer(gl.RENDERBUFFER, t.depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, t.w, t.h);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, t.depth);
  }
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    throw new Error("render target incomplete");
  }
}
