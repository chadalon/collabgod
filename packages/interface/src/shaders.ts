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
//
// A `flat` output must be the same on every vertex of an instance: worked out from the
// instance's attributes, uniforms and gl_InstanceID, never from `a_corner`. The renderer
// takes flat outputs from the first vertex where it can (`WEBGL_provoking_vertex`), to
// spare ANGLE on Metal a wait for the GPU on every draw, and where it cannot, from whichever
// vertex the back end uses (ADR-0021).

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
 *
 * How it looks is Signal's clip (docs/design/directions/signal.html, ADR-0028), every
 * number a uniform from the palette (`palette.ts`, `renderer.ts`), none written here:
 *   u_geom     inset above and below in the lane, the seam under it and the gap at each
 *              end, corner radius, name strip height (0 when tracks are too short for one)
 *   u_wave     pad around the waveform, gap under the strip, narrowest clip with a strip,
 *              stripe width
 *   u_dash     stripe period, dash and gap of a dashed edge and the dotted centre line,
 *              the loading shimmer's falloff
 *   u_surface  the surface under the clip, and the body's alpha over it
 *   u_lift     the colour the waveform's core is lifted toward, and how far
 *   u_shade    what a fade shades toward above its curve, and how strongly
 *   u_curve    the fade curve's line colour and alpha
 *   u_stripe   a missing clip's stripes: colour and alpha
 *   u_missing  a missing clip's dashed edge colour, and a pending body's alpha
 *   u_alphas   the strip, the edge, the waveform's edge, the dotted centre line
 *   u_shimmer  how far the loading shimmer is through its sweep, 0 to 1, or below 0 for
 *              none (reduced motion); its alpha
 * Body and strip are the track colour mixed over the surface, so a clip is opaque; a 1 px
 * edge in the full track colour; the waveform a vertical gradient from the track colour at
 * the edges to the lifted core; each fade shaded above its curve with a line on the curve
 * the engine plays (`fadeGain`); a missing clip the surface with stripes and a dashed edge;
 * a clip still loading, or unreadable, a dotted centre line.
 */
export const clipProgram: ShaderProgramSource = {
  name: 'timeline: clips',
  // What is the same for every pixel of a clip is worked out once a clip, here, and passed
  // on flat: its shape, where its waveform goes, which level of peaks a pixel reads and
  // its fades' widths. The fragment shader runs for every pixel of every clip, and on the
  // Intel Mac half of a frame's page work grows with pixels drawn (ADR-0021, #171). Each
  // value is worked out with the same operations, in the same order, as it was per pixel,
  // so what is drawn is the same.
  vertex: `#version 300 es
precision highp float;
precision highp int;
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
uniform float u_secPerTick;
uniform float u_dpr;
uniform vec4 u_geom;
uniform vec4 u_wave;
out vec2 v_local;
flat out vec4 v_box;
flat out vec4 v_look;
flat out vec4 v_band;
flat out vec4 v_level;
flat out vec4 v_file;
flat out vec4 v_shape;
flat out vec4 v_fade;
flat out vec4 v_curve;
void main() {
  float inset = u_geom.x;
  float line = u_geom.y;
  float x0 = ((a_place.x - u_camera.x) - u_camera.y) / u_camera.z + line;
  float w = max(a_place.z / u_camera.z - 2.0 * line, 1.0);
  float y0 = a_place.y * u_trackHeight - u_camera.w + inset;
  float h = max(u_trackHeight - 2.0 * inset - line, 1.0);
  // Only the part on screen, so a long clip zoomed far in keeps its precision.
  float left = max(x0, -8.0);
  float right = max(min(x0 + w, u_area.z + 8.0), left);
  vec2 local = vec2(mix(left, right, a_corner.x) - x0, a_corner.y * h);
  v_local = local;

  // Its shape: a rounded rectangle, with a name strip if it has one and is wide enough.
  vec2 size = vec2(w, h);
  float radius = min(u_geom.z, 0.5 * min(size.x, size.y));
  float state = a_look.a;
  bool missing = state > 1.5 && state < 2.5;
  float strip = a_shape.w > 0.5 && size.x >= u_wave.z && !missing ? u_geom.w : 0.0;
  v_box = vec4(size, radius, strip);
  v_look = a_look;

  // The waveform's area: under the strip and a gap, or inside a pad, and a pad above the bottom.
  float top = strip > 0.0 ? strip + u_wave.y : u_wave.x;
  float bottom = max(size.y - u_wave.x, top + 1.0);
  v_band = vec4(top, bottom, 0.5 * (top + bottom), max(0.5 * (bottom - top), 0.5));

  // The level of peaks a pixel's column reads, at most three peaks a pixel: the same for
  // every pixel of the clip at this zoom.
  float px = 1.0 / u_dpr;
  float perPeak = a_peaks.z;
  float spanSec = u_camera.z * px * u_secPerTick;
  float span = max(spanSec / perPeak, 1e-6);
  int levels = int(a_peaks.w + 0.5);
  int level = clamp(int(floor(log2(max(1.0, span)))), 0, levels - 1);
  int start = int(a_peaks.x + 0.5);
  int count = int(a_peaks.y + 0.5);
  for (int l = 0; l < 32; l++) {
    if (l >= level) break;
    start += count;
    count = (count + 1) / 2;
  }
  v_level = vec4(float(start), float(count), exp2(float(level)), span);
  v_file = vec4(a_place.w, perPeak, a_peaks.y, 0.0);

  // Fades, in CSS pixels, and the inverse of each one's exponent, for finding its curve.
  v_shape = vec4(a_shape.xyz, a_place.z);
  v_fade = vec4(a_shape.y / u_camera.z, a_shape.z / u_camera.z, a_place.z / u_camera.z, 0.0);
  v_curve = vec4(a_curve.xy, 1.0 / a_curve.x, 1.0 / a_curve.y);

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
uniform vec4 u_geom;
uniform vec4 u_wave;
uniform vec4 u_dash;
uniform vec4 u_surface;
uniform vec4 u_lift;
uniform vec4 u_shade;
uniform vec4 u_curve;
uniform vec4 u_stripe;
uniform vec4 u_missing;
uniform vec4 u_alphas;
uniform vec4 u_shimmer;
uniform mediump sampler2D u_peaks;
in vec2 v_local;
// size, corner radius, name strip height
flat in vec4 v_box;
// the track's colour, and the state of its peaks
flat in vec4 v_look;
// the waveform's area: top, bottom, middle, half its height
flat in vec4 v_band;
// the level of peaks read: its first texel and count, peaks per level-0 peak, and level-0
// peaks a pixel spans
flat in vec4 v_level;
// offset into the file in seconds, seconds per level-0 peak, level-0 peaks
flat in vec4 v_file;
// linear gain, fade-in and fade-out in ticks, length in ticks
flat in vec4 v_shape;
// fade-in, fade-out and length in CSS pixels
flat in vec4 v_fade;
// the fade in's and the fade out's exponents, and their inverses
flat in vec4 v_curve;
out vec4 o_colour;

const int ATLAS_WIDTH = ${PEAK_ATLAS_WIDTH};

// A fade's level t of the way from silent to full, along its curve: fadeGain in @collabgod/session.
float fadeGain(float t, float exponent) {
  return t > 0.0 ? pow(min(t, 1.0), exponent) : 0.0;
}

// How near p is to a fade's curve, in CSS pixels. x runs from the fade's silent end, which is
// at the bottom of the waveform's area, to its full end, width pixels on, at the top; t is
// x / width, gain the curve's level there (fadeGain), and level how far up p is, 0 to 1. From
// the distances across and down to the curve, so a steep end is as wide as a flat middle.
float curveDistance(float t, float x, float y, float width, float gain, float level, float inverse) {
  if (t < 0.0 || t > 1.0) return 1e6;
  float top = v_band.x;
  float bottom = v_band.y;
  float dy = abs(y - (bottom - (bottom - top) * gain));
  float dx = level < 0.0 || level > 1.0 ? 1e6 : abs(x - width * pow(level, inverse));
  return dx * dy / max(sqrt(dx * dx + dy * dy), 1e-6);
}

vec2 peakTexel(int index) {
  return texelFetch(u_peaks, ivec2(index % ATLAS_WIDTH, index / ATLAS_WIDTH), 0).rg;
}

// The low and high of the audio in a column centred fileSec into the file; x above y when the
// column is outside the file. The column's width and its level of peaks are the clip's (v_level).
vec2 waveform(float fileSec) {
  float centre = fileSec / v_file.y;
  float span = v_level.w;
  if (centre + span * 0.5 < 0.0 || centre - span * 0.5 >= v_file.z) return vec2(1.0, -1.0);
  int start = int(v_level.x);
  int count = int(v_level.y);
  float scale = v_level.z;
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
  vec2 size = v_box.xy;
  vec2 p = v_local;
  float px = 1.0 / u_dpr;
  float line = u_geom.y;

  // A rounded rectangle, antialiased.
  float radius = v_box.z;
  vec2 q = abs(p - size * 0.5) - (size * 0.5 - radius);
  float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;
  float coverage = clamp(0.5 - d * u_dpr, 0.0, 1.0);
  if (coverage <= 0.0) discard;

  vec3 base = v_look.rgb;
  float state = v_look.a;
  bool missing = state > 1.5 && state < 2.5;
  bool ready = state > 0.5 && state < 1.5;
  bool loading = state < 0.5;
  float strip = v_box.w;
  float top = v_band.x;
  float bottom = v_band.y;
  float centreY = v_band.z;
  float halfHeight = v_band.w;
  float localTick = (p.x + line) * u_camera.z;

  vec3 surface = u_surface.rgb;
  vec3 body = mix(surface, base, ready ? u_surface.a : u_missing.a);
  vec3 core = mix(base, u_lift.rgb, u_lift.a);
  vec3 colour = body;

  if (missing) {
    // A placeholder: the surface, with diagonal stripes, every one at 45 degrees.
    colour = surface;
    float s = mod(p.x + p.y, u_dash.x);
    float across = min(s, u_dash.x - s) * 0.70710678;
    float stripe = clamp((0.5 * u_wave.w - across) * u_dpr + 0.5, 0.0, 1.0);
    colour = mix(colour, u_stripe.rgb, stripe * u_stripe.a);
  } else {
    if (p.y < strip) colour = mix(body, base, u_alphas.x);
    // The waveform is drawn only inside its area, a pixel's antialiasing either way, so
    // it is read only there: not on the strip or the pads.
    if (ready && p.y >= top - px && p.y <= bottom + px) {
      float fileSec = v_file.x + localTick * u_secPerTick;
      vec2 range = waveform(fileSec);
      if (range.x <= range.y) {
        // Gain and fades shape what is drawn, as they shape what plays.
        float envelope = v_shape.x;
        if (v_shape.y > 0.0) envelope *= fadeGain(localTick / v_shape.y, v_curve.x);
        if (v_shape.z > 0.0) envelope *= fadeGain((v_shape.w - localTick) / v_shape.z, v_curve.y);
        range = clamp(range * envelope, -1.0, 1.0);
        float high = centreY - range.y * halfHeight - 0.5 * px;
        float low = centreY - range.x * halfHeight + 0.5 * px;
        if (p.y >= high && p.y <= low) {
          // Brightest in the middle, the track's colour at the edges of the waveform's area.
          vec3 edge = mix(body, base, u_alphas.z);
          colour = mix(core, edge, clamp(abs(p.y - centreY) / halfHeight, 0.0, 1.0));
        }
      }
    } else if (!ready) {
      // No waveform yet, or none to be had: a dotted line along the middle. Its centre is
      // put on a pixel row, so a centre on a pixel boundary still covers one, antialiased.
      float dotAt = mod(p.x - u_dash.z, u_dash.y);
      float dotY = floor(centreY) + 0.5 * line;
      float dotCover = clamp((0.5 * line - abs(p.y - dotY)) * u_dpr + 0.5, 0.0, 1.0);
      if (p.x >= u_dash.z && dotAt < u_wave.y) {
        colour = mix(colour, base, u_alphas.w * dotCover);
      }
      // Still loading: a sweep of light along it, from start to end, again and again.
      if (loading && u_shimmer.x >= 0.0 && p.y >= top && p.y <= bottom) {
        float sweep = mix(-u_dash.w, size.x + u_dash.w, u_shimmer.x);
        colour = mix(colour, core, u_shimmer.y * exp(-abs(p.x - sweep) / u_dash.w));
      }
    }

    // Fades: shaded above the curve each one draws, with a line on the curve. Only pixels
    // inside a fade can be either, so the rest skip it.
    float x = localTick / u_camera.z;
    float fadeIn = v_fade.x;
    float fadeOut = v_fade.y;
    float fromEnd = v_fade.z - x;
    bool inFadeIn = fadeIn > 0.0 && x < fadeIn;
    bool inFadeOut = fadeOut > 0.0 && fromEnd < fadeOut;
    if (inFadeIn || inFadeOut) {
      float level = (bottom - p.y) / max(bottom - top, 1e-3);
      float near = 1e6;
      if (inFadeIn) {
        float t = x / fadeIn;
        float gain = fadeGain(t, v_curve.x);
        if (level > gain) colour = mix(colour, u_shade.rgb, u_shade.a);
        near = curveDistance(t, x, p.y, fadeIn, gain, level, v_curve.z);
      }
      if (inFadeOut) {
        float t = fromEnd / fadeOut;
        float gain = fadeGain(t, v_curve.y);
        if (level > gain) colour = mix(colour, u_shade.rgb, u_shade.a);
        near = min(near, curveDistance(t, fromEnd, p.y, fadeOut, gain, level, v_curve.w));
      }
      float onCurve = clamp((0.5 * line - near) * u_dpr + 0.5, 0.0, 1.0);
      colour = mix(colour, u_curve.rgb, onCurve * u_curve.a);
    }
  }

  // The edge, one line wide: the track's colour, or dashed in the missing colour.
  float edge = clamp(0.5 - (d + line) * u_dpr, 0.0, 1.0);
  if (missing) {
    // Along the top and bottom by x, down the sides by y: dashes meet at the corners.
    float along = q.y > q.x ? p.x : p.y;
    if (mod(along, u_dash.y + u_dash.z) < u_dash.y) colour = mix(u_missing.rgb, colour, edge);
  } else {
    colour = mix(mix(colour, base, u_alphas.y), colour, edge);
  }
  float alpha = coverage;
  o_colour = vec4(colour * alpha, alpha);
}
`,
};

/**
 * Text, from a texture of rendered labels (`timeline/labels.ts`). One instance per label:
 *   a_anchor  on screen (u_world 0): x, y, the x past which it fades out
 *             on a clip (u_world 1): its start tick, track row, end tick, and the narrowest
 *             the clip may be to show it, in CSS pixels; below 0, the widest, and the
 *             label is centred on the clip instead. The name sticks to the left edge of
 *             the arrangement while the clip runs past it
 *   a_glyph   the label's place in the texture, in its pixels
 *   a_colour  straight RGBA
 *   a_offset  on a clip: x from its left edge, y of the label's middle from the lane's
 *             top (below 0, from its bottom), how far in from the clip's right end it
 *             fades out; and, everywhere, how wide that fade is
 * u_hidden is the one instance on a clip not to show, the selected clip's name, or -1.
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
layout(location = 4) in vec4 a_offset;
uniform vec2 u_view;
uniform vec4 u_area;
uniform vec4 u_camera;
uniform float u_trackHeight;
uniform float u_world;
uniform float u_dpr;
uniform vec2 u_atlasSize;
uniform int u_hidden;
out vec2 v_uv;
out float v_x;
flat out float v_maxX;
flat out float v_fade;
out vec4 v_colour;
void main() {
  vec2 origin;
  float maxX;
  vec2 glyph = a_glyph.zw / u_dpr;
  float shown = 1.0;
  if (u_world > 0.5) {
    float x0 = ((a_anchor.x - u_camera.x) - u_camera.y) / u_camera.z;
    float x1 = ((a_anchor.z - u_camera.x) - u_camera.y) / u_camera.z;
    float y0 = a_anchor.y * u_trackHeight - u_camera.w;
    float y = a_offset.y < 0.0 ? y0 + u_trackHeight + a_offset.y : y0 + a_offset.y;
    if (a_anchor.w < 0.0) {
      // Centred on a clip narrower than -a_anchor.w.
      shown = x1 - x0 < -a_anchor.w ? 1.0 : 0.0;
      origin = u_area.xy + vec2(0.5 * (x0 + x1) - 0.5 * glyph.x, y0 + 0.5 * u_trackHeight - 0.5 * glyph.y);
      maxX = u_area.x + x1;
    } else {
      // The selected clip's name is drawn on screen, clear of its handles, instead.
      shown = x1 - x0 >= a_anchor.w && gl_InstanceID != u_hidden ? 1.0 : 0.0;
      origin = u_area.xy + vec2(max(x0, 0.0) + a_offset.x, y - 0.5 * glyph.y);
      maxX = u_area.x + x1 - a_offset.z;
    }
  } else {
    origin = a_anchor.xy;
    maxX = a_anchor.z;
  }
  origin = floor(origin * u_dpr + 0.5) / u_dpr;
  vec2 p = origin + a_corner * glyph * shown;
  v_uv = (a_glyph.xy + a_corner * a_glyph.zw) / u_atlasSize;
  v_x = p.x;
  v_maxX = maxX;
  v_fade = max(a_offset.w, 1.0);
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
flat in float v_fade;
in vec4 v_colour;
out vec4 o_colour;
void main() {
  float fade = clamp((v_maxX - v_x) / v_fade, 0.0, 1.0);
  float a = texture(u_atlas, v_uv).a * v_colour.a * fade;
  if (a <= 0.0) discard;
  o_colour = vec4(v_colour.rgb * a, a);
}
`,
};

/**
 * Shapes with rounded corners, in CSS pixels: the selection around a clip, its trim bars
 * and handles, a dashed gain line, the track headers' colour bars and the playhead's tab
 * (Signal's marks, ADR-0028). One instance per shape:
 *   a_rect   x, y, width, height
 *   a_fill   its colour, straight RGBA
 *   a_line   the colour of a line along its edge (an ink keyline), straight RGBA
 *   a_shape  corner radius, the line's width (centred on the edge; 0 for none), the kind,
 *            and a dash length along x (0 for solid)
 * Kinds: 0 a rounded rectangle; 1 only a ring, the line's width, in the fill colour;
 * 2 a circle as wide as the shape; 3 a tab, rounded at the top only, with no line along
 * its bottom, which sits on what is under it. The quad grows by the line, so nothing
 * drawn along an edge is cut off.
 */
export const markProgram: ShaderProgramSource = {
  name: 'timeline: marks',
  vertex: `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec4 a_rect;
layout(location = 2) in vec4 a_fill;
layout(location = 3) in vec4 a_line;
layout(location = 4) in vec4 a_shape;
uniform vec2 u_view;
uniform float u_dpr;
out vec2 v_local;
flat out vec2 v_size;
flat out vec4 v_fill;
flat out vec4 v_line;
flat out vec4 v_shape;
void main() {
  float grow = 0.5 * a_shape.y + 1.0 / u_dpr;
  bool tab = a_shape.z > 2.5;
  vec2 from = vec2(-grow);
  vec2 to = a_rect.zw + vec2(grow, tab ? 0.0 : grow);
  vec2 local = mix(from, to, a_corner);
  v_local = local;
  v_size = a_rect.zw;
  v_fill = a_fill;
  v_line = a_line;
  v_shape = a_shape;
  vec2 p = a_rect.xy + local;
  gl_Position = vec4(p.x / u_view.x * 2.0 - 1.0, 1.0 - p.y / u_view.y * 2.0, 0.0, 1.0);
}
`,
  fragment: `#version 300 es
precision highp float;
uniform float u_dpr;
in vec2 v_local;
flat in vec2 v_size;
flat in vec4 v_fill;
flat in vec4 v_line;
flat in vec4 v_shape;
out vec4 o_colour;
void main() {
  vec2 p = v_local;
  vec2 size = v_size;
  float kind = v_shape.z;
  float halfLine = 0.5 * v_shape.y;
  if (v_shape.w > 0.0 && mod(p.x, 2.0 * v_shape.w) >= v_shape.w) discard;
  float d;
  if (kind > 1.5 && kind < 2.5) {
    d = length(p - 0.5 * size) - 0.5 * min(size.x, size.y);
  } else {
    // A tab's box runs on below the quad, so its lower corners and edge are never seen.
    if (kind > 2.5) size.y += 2.0 * v_shape.x + v_shape.y + 2.0;
    float radius = min(v_shape.x, 0.5 * min(size.x, size.y));
    vec2 q = abs(p - 0.5 * size) - (0.5 * size - radius);
    d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;
  }
  float outer = clamp(0.5 - (d - halfLine) * u_dpr, 0.0, 1.0);
  float inner = clamp(0.5 - (d + halfLine) * u_dpr, 0.0, 1.0);
  vec4 colour;
  if (kind > 0.5 && kind < 1.5) {
    float a = (outer - inner) * v_fill.a;
    colour = vec4(v_fill.rgb * a, a);
  } else {
    float fill = inner * v_fill.a;
    float edge = (outer - inner) * v_line.a;
    colour = vec4(v_fill.rgb * fill + v_line.rgb * edge, fill + edge);
  }
  if (colour.a <= 0.0) discard;
  o_colour = colour;
}
`,
};

export const shaderPrograms: readonly ShaderProgramSource[] = [rectProgram, clipProgram, labelProgram, markProgram];
