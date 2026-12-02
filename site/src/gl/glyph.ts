// SPDX-License-Identifier: AGPL-3.0-only
// GLSL shared by every scene that draws the >_ : its signed distance and the brand light behind it.
// Glyph units: the chevron's vertex is the origin, its half-height is 1 and its arms reach back REACH = 186/160.

export const GLYPH = /* glsl */ `
const float REACH = 1.1625;
const float CUT = 0.2;
const vec2 CUR_C = vec2(0.7875, -0.7640625);
const vec2 CUR_B = vec2(0.525, 0.1734375);
const float CUR_R = 0.0875;

float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h);
}

float sdRoundBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

// x: signed distance to the chevron, y: to the cursor (negative inside).
vec2 cuts(vec2 g) {
  float chevron = min(sdSegment(g, vec2(-REACH, 1.0), vec2(0.0)), sdSegment(g, vec2(0.0), vec2(-REACH, -1.0))) - CUT;
  float cursor = sdRoundBox(g - CUR_C, CUR_B, CUR_R);
  return vec2(chevron, cursor);
}

// Radial falloff of one light: linear through 1, .8, .42, .14, 0 at x = 0, .2, .45, .7, 1 (close.html's gradient stops).
float falloff(float x) {
  x = clamp(x, 0.0, 1.0);
  if (x < 0.2) return mix(1.0, 0.8, x / 0.2);
  if (x < 0.45) return mix(0.8, 0.42, (x - 0.2) / 0.25);
  if (x < 0.7) return mix(0.42, 0.14, (x - 0.45) / 0.25);
  return mix(0.14, 0.0, (x - 0.7) / 0.3);
}

vec3 lightField(vec2 g, float time) {
  vec2 drift = vec2(sin(time * 0.21), cos(time * 0.17)) * 0.05;
  vec3 l = vec3(0.0);
  l += vec3(0.165, 0.357, 1.000) * 0.80 * falloff(length(g - vec2(-0.969, 0.906) - drift) / 1.9375);
  l += vec3(0.416, 0.294, 1.000) * 0.62 * falloff(length(g - vec2(-0.969, -0.969) + drift) / 1.9375);
  l += vec3(0.208, 0.878, 0.816) * 0.58 * falloff(length(g - vec2(-0.1875, 0.0)) / 2.25);
  l += vec3(0.957, 1.000, 0.992) * 0.85 * falloff(length(g - vec2(-0.0156, 0.0)) / 0.78125);
  l += vec3(0.239, 0.961, 0.761) * 0.62 * falloff(length(g - vec2(1.0, -0.775) - drift.yx) / 1.5);
  l += vec3(0.910, 1.000, 0.973) * 0.30 * falloff(length(g - vec2(0.71875, -0.7656)) / 0.625);
  return l;
}

// The flat >_ seen face on, anti-aliased: light where the glyph is, cursor scaled by its blink.
vec3 flatGlyph(vec2 g, float aa, float cursorOn, float time) {
  vec2 c = cuts(g);
  float chev = 1.0 - smoothstep(-aa, aa, c.x);
  float cur = (1.0 - smoothstep(-aa, aa, c.y)) * mix(0.03, 1.0, cursorOn);
  return lightField(g, time) * max(chev, cur);
}
`;
