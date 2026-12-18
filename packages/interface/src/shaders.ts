// SPDX-License-Identifier: GPL-3.0-or-later
//
// Every WebGL program the interface ships, in one list. `CollabGod --bridge-check`
// compiles and links each one in the real web view, and CI runs that check in WKWebView
// on macOS and WebView2 on Windows (#20), because WebKit refused a shader that Chromium
// accepted (webview-ui finding 2). A shader written anywhere else is never checked, so
// `test/shaders.test.ts` fails if GLSL appears in any other file.
//
// Build a program from here with `buildProgram` in `glsl.ts`, the same code the check
// uses.
//
// Every stage says `precision highp float`, so a uniform used in both stages has the
// same precision in both, which WebKit enforces and Chromium does not (finding 2).
// GLSL ES 3.00 guarantees highp in fragment shaders.

export interface ShaderProgramSource {
  /** Unique; names the program in check failures. */
  readonly name: string;
  /** GLSL ES 3.00: starts with `#version 300 es`. */
  readonly vertex: string;
  readonly fragment: string;
}

/** Peaks per row of the waveform texture. `renderer.ts` lays peaks out at the same width. */
export const PEAK_ATLAS_WIDTH = 4096;

/**
 * Flat rectangles in CSS pixels: track lanes, grid lines, the ruler, track headers and the
 * playhead. One instance per rectangle: `a_rect` is x, y, width, height and `a_colour`
 * straight RGBA.
 */
export const rectProgram: ShaderProgramSource = {
  name: 'timeline: rects',
  vertex: `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec4 a_rect;
layout(location = 2) in vec4 a_colour;
uniform vec2 u_view;
out vec4 v_colour;
void main() {
  vec2 p = a_rect.xy + a_corner * a_rect.zw;
  v_colour = a_colour;
  gl_Position = vec4(p.x / u_view.x * 2.0 - 1.0, 1.0 - p.y / u_view.y * 2.0, 0.0, 1.0);
}
`,
  fragment: `#version 300 es
precision highp float;
in vec4 v_colour;
out vec4 o_colour;
void main() {
  o_colour = vec4(v_colour.rgb * v_colour.a, v_colour.a);
}
`,
};

/**
 * Clips, in timeline coordinates, so pan and zoom change uniforms only. One instance per
 * clip:
 *   a_place  start tick, track row, length in ticks, offset into the file in seconds
 *   a_look   the track's colour, and the state of its peaks: 0 loading, 1 ready,
 *            2 missing on this machine (drawn as a placeholder), 3 unreadable
 *   a_peaks  the first texel of its pyramid in u_peaks, level-0 peaks, seconds per
 *            level-0 peak, levels
 *   a_shape  linear gain, fade-in and fade-out in ticks (as `effectiveFades` gives them),
 *            1 if it has a name strip
 *   a_curve  the fade in's and the fade out's exponents (`fadeExponent` in @collabgod/session):
 *            each fade's level is t^exponent, as the engine plays it (#198)
 * u_camera is the left edge as a tick in two parts (high and low, so a long session
 * keeps its precision), ticks per CSS pixel, and the vertical scroll. The waveform is
 * read as `peakAt` in `timeline/peaks.ts` reads it, at most three peaks a pixel.
 */
export const clipProgram: ShaderProgramSource = {
  name: 'timeline: clips',
  vertex: `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec4 a_place;
layout(location = 2) in vec4 a_look;
layout(location = 3) in vec4 a_peaks;
layout(location = 4) in vec4 a_shape;
layout(location = 5) in vec4 a_curve;
uniform vec2 u_view;
uniform vec4 u_area;
uniform vec4 u_camera;
uniform float u_trackHeight;
out vec2 v_local;
flat out vec2 v_size;
flat out vec4 v_place;
flat out vec4 v_look;
flat out vec4 v_peaks;
flat out vec4 v_shape;
flat out vec4 v_curve;
void main() {
  float x0 = ((a_place.x - u_camera.x) - u_camera.y) / u_camera.z;
  float w = max(a_place.z / u_camera.z, 1.0);
  float y0 = a_place.y * u_trackHeight - u_camera.w + 1.0;
  float h = max(u_trackHeight - 2.0, 1.0);
  // Only the part on screen, so a long clip zoomed far in keeps its precision.
  float left = max(x0, -8.0);
  float right = max(min(x0 + w, u_area.z + 8.0), left);
  vec2 local = vec2(mix(left, right, a_corner.x) - x0, a_corner.y * h);
  v_local = local;
  v_size = vec2(w, h);
  v_place = a_place;
  v_look = a_look;
  v_peaks = a_peaks;
  v_shape = a_shape;
  v_curve = a_curve;
  vec2 p = u_area.xy + vec2(x0, y0) + local;
  gl_Position = vec4(p.x / u_view.x * 2.0 - 1.0, 1.0 - p.y / u_view.y * 2.0, 0.0, 1.0);
}
`,
  fragment: `#version 300 es
precision highp float;
precision highp int;
uniform vec4 u_camera;
uniform float u_secPerTick;
uniform float u_dpr;
uniform float u_header;
uniform mediump sampler2D u_peaks;
in vec2 v_local;
flat in vec2 v_size;
flat in vec4 v_place;
flat in vec4 v_look;
flat in vec4 v_peaks;
flat in vec4 v_shape;
flat in vec4 v_curve;
out vec4 o_colour;

const int ATLAS_WIDTH = ${PEAK_ATLAS_WIDTH};

// A fade's level t of the way from silent to full, along its curve: fadeGain in @collabgod/session.
float fadeGain(float t, float exponent) {
  return t > 0.0 ? pow(min(t, 1.0), exponent) : 0.0;
}

vec2 peakTexel(int index) {
  return texelFetch(u_peaks, ivec2(index % ATLAS_WIDTH, index / ATLAS_WIDTH), 0).rg;
}

// The low and high of the audio in a column centred fileSec into the file, spanSec wide;
// x above y when the column is outside the file.
vec2 waveform(float fileSec, float spanSec) {
  float perPeak = v_peaks.z;
  float centre = fileSec / perPeak;
  float span = max(spanSec / perPeak, 1e-6);
  float count0 = v_peaks.y;
  if (centre + span * 0.5 < 0.0 || centre - span * 0.5 >= count0) return vec2(1.0, -1.0);
  int levels = int(v_peaks.w + 0.5);
  int level = clamp(int(floor(log2(max(1.0, span)))), 0, levels - 1);
  int start = int(v_peaks.x + 0.5);
  int count = int(count0 + 0.5);
  for (int l = 0; l < 32; l++) {
    if (l >= level) break;
    start += count;
    count = (count + 1) / 2;
  }
  float scale = exp2(float(level));
  int first = max(0, int(floor((centre - span * 0.5) / scale)));
  int last = min(min(count - 1, int(floor((centre + span * 0.5) / scale))), first + 2);
  vec2 range = vec2(1.0, 0.0);
  for (int i = 0; i < 3; i++) {
    int k = first + i;
    if (k > last) break;
    vec2 peak = peakTexel(start + k);
    range = vec2(min(range.x, peak.x), max(range.y, peak.y));
  }
  return range * 2.0 - 1.0;
}

void main() {
  vec2 size = v_size;
  vec2 p = v_local;
  float px = 1.0 / u_dpr;

  // A rounded rectangle, antialiased.
  float radius = min(3.0, 0.5 * min(size.x, size.y));
  vec2 q = abs(p - size * 0.5) - (size * 0.5 - radius);
  float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;
  float coverage = clamp(0.5 - d * u_dpr, 0.0, 1.0);
  if (coverage <= 0.0) discard;

  vec3 tint = v_look.rgb;
  float state = v_look.a;
  bool missing = state > 1.5 && state < 2.5;
  float header = v_shape.w > 0.5 ? u_header : 0.0;
  float gray = dot(tint, vec3(0.299, 0.587, 0.114));
  vec3 base = missing ? mix(tint, vec3(gray), 0.75) : tint;

  vec3 colour = base * 0.32 + vec3(0.02);
  if (p.y < header) colour = base * 0.62 + vec3(0.03);

  float localTick = p.x * u_camera.z;
  float bodyTop = header;
  float bodyHeight = max(size.y - header, 1.0);

  if (missing) {
    // A placeholder: diagonal stripes where the waveform would be.
    float stripe = mod(gl_FragCoord.x + gl_FragCoord.y, 10.0 * u_dpr);
    if (p.y >= header && stripe < 3.0 * u_dpr) colour = base * 0.45 + vec3(0.04);
  } else if (state > 0.5 && state < 1.5 && p.y >= header) {
    float fileSec = v_place.w + localTick * u_secPerTick;
    float spanSec = u_camera.z * px * u_secPerTick;
    vec2 range = waveform(fileSec, spanSec);
    if (range.x <= range.y) {
      // Gain and fades shape what is drawn, as they shape what plays.
      float envelope = v_shape.x;
      if (v_shape.y > 0.0) envelope *= fadeGain(localTick / v_shape.y, v_curve.x);
      if (v_shape.z > 0.0) envelope *= fadeGain((v_place.z - localTick) / v_shape.z, v_curve.y);
      range = clamp(range * envelope, -1.0, 1.0);
      float centreY = bodyTop + bodyHeight * 0.5;
      float halfHeight = max(bodyHeight * 0.5 - 1.0, 0.5);
      float top = centreY - range.y * halfHeight - 0.5 * px;
      float bottom = centreY - range.x * halfHeight + 0.5 * px;
      if (p.y >= top && p.y <= bottom) colour = mix(base, vec3(1.0), 0.35);
    }
  } else if (p.y >= header && abs(p.y - (bodyTop + bodyHeight * 0.5)) < 0.5 * px) {
    // Loading or unreadable: a centre line, no waveform.
    colour = base * 0.5;
  }

  // Fades, as the shaded part above the curve each one draws.
  if (p.y >= header) {
    float level = 1.0 - (p.y - bodyTop) / bodyHeight;
    if (v_shape.y > 0.0 && localTick < v_shape.y && level > fadeGain(localTick / v_shape.y, v_curve.x)) colour *= 0.55;
    if (v_shape.z > 0.0 && localTick > v_place.z - v_shape.z
        && level > fadeGain((v_place.z - localTick) / v_shape.z, v_curve.y)) colour *= 0.55;
  }

  // A one-pixel edge, lighter along the top.
  float edge = clamp(0.5 - (d + px) * u_dpr, 0.0, 1.0);
  colour = mix(base * 0.85, colour, edge);
  float alpha = coverage;
  o_colour = vec4(colour * alpha, alpha);
}
`,
};

/**
 * Text, from a texture of rendered labels (`timeline/labels.ts`). One instance per label:
 *   a_anchor  on screen (u_world 0): x, y, the x past which it fades out
 *             on a clip (u_world 1): its start tick, track row, end tick; the name sticks
 *             to the left edge of the arrangement while the clip runs past it
 *   a_glyph   the label's place in the texture, in its pixels
 *   a_colour  straight RGBA
 * Labels are placed on whole device pixels and drawn texel for texel, so text stays sharp.
 */
export const labelProgram: ShaderProgramSource = {
  name: 'timeline: labels',
  vertex: `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec4 a_anchor;
layout(location = 2) in vec4 a_glyph;
layout(location = 3) in vec4 a_colour;
uniform vec2 u_view;
uniform vec4 u_area;
uniform vec4 u_camera;
uniform float u_trackHeight;
uniform float u_world;
uniform float u_dpr;
uniform vec2 u_atlasSize;
out vec2 v_uv;
out float v_x;
flat out float v_maxX;
out vec4 v_colour;
void main() {
  vec2 origin;
  float maxX;
  if (u_world > 0.5) {
    float x0 = ((a_anchor.x - u_camera.x) - u_camera.y) / u_camera.z;
    float x1 = ((a_anchor.z - u_camera.x) - u_camera.y) / u_camera.z;
    float y0 = a_anchor.y * u_trackHeight - u_camera.w;
    origin = u_area.xy + vec2(max(x0, 0.0) + 5.0, y0 + 2.0);
    maxX = u_area.x + x1 - 4.0;
  } else {
    origin = a_anchor.xy;
    maxX = a_anchor.z;
  }
  origin = floor(origin * u_dpr + 0.5) / u_dpr;
  vec2 p = origin + a_corner * a_glyph.zw / u_dpr;
  v_uv = (a_glyph.xy + a_corner * a_glyph.zw) / u_atlasSize;
  v_x = p.x;
  v_maxX = maxX;
  v_colour = a_colour;
  gl_Position = vec4(p.x / u_view.x * 2.0 - 1.0, 1.0 - p.y / u_view.y * 2.0, 0.0, 1.0);
}
`,
  fragment: `#version 300 es
precision highp float;
uniform mediump sampler2D u_atlas;
in vec2 v_uv;
in float v_x;
flat in float v_maxX;
in vec4 v_colour;
out vec4 o_colour;
void main() {
  float fade = clamp((v_maxX - v_x) / 8.0, 0.0, 1.0);
  float a = texture(u_atlas, v_uv).a * v_colour.a * fade;
  if (a <= 0.0) discard;
  o_colour = vec4(v_colour.rgb * a, a);
}
`,
};

export const shaderPrograms: readonly ShaderProgramSource[] = [rectProgram, clipProgram, labelProgram];
