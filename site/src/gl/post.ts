// SPDX-License-Identifier: AGPL-3.0-only
// Shared passes: the full-screen triangle, the bloom chain and the composite.

export const VERT = /* glsl */ `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

// A 4-tap bilinear box: each pass halves the size and averages a 4x4 block.
export const DOWN = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uSrc;
uniform vec2 uTexel;
uniform float uThreshold; // bright pass on the first step: only light above it blooms
void main() {
  vec3 c = texture(uSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb
         + texture(uSrc, vUv + uTexel * vec2(1.0, -1.0)).rgb
         + texture(uSrc, vUv + uTexel * vec2(-1.0, 1.0)).rgb
         + texture(uSrc, vUv + uTexel * vec2(1.0, 1.0)).rgb;
  outColor = vec4(max(c * 0.25 - uThreshold, 0.0), 1.0);
}`;

// Separable Gaussian; uStep is one texel along the pass direction.
export const BLUR = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uSrc;
uniform vec2 uStep;
uniform float uSigma;
void main() {
  vec3 acc = vec3(0.0);
  float sum = 0.0;
  for (int i = -24; i <= 24; i++) {
    float x = float(i);
    float w = exp(-0.5 * x * x / (uSigma * uSigma));
    acc += texture(uSrc, vUv + uStep * x).rgb * w;
    sum += w;
  }
  outColor = vec4(acc / sum, 1.0);
}`;

// Ground + scene + tight bloom + wide haze, tone-mapped, then dithered so the haze never bands.
export const COMPOSITE = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uScene;
uniform sampler2D uTight;
uniform sampler2D uWide;
uniform vec2 uMix;
uniform float uTime;
uniform vec3 uGround;
uniform float uFilmic; // 1: filmic curve for HDR scenes; 0: a hard clip at 1
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
vec3 filmic(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
void main() {
  vec3 c = uGround + texture(uScene, vUv).rgb + uMix.x * texture(uTight, vUv).rgb + uMix.y * texture(uWide, vUv).rgb;
  c = uFilmic > 0.5 ? filmic(c) : min(c, vec3(1.0));
  c += (hash(gl_FragCoord.xy + fract(uTime * 7.0) * 113.0) - 0.5) * (1.6 / 255.0);
  outColor = vec4(c, 1.0);
}`;
