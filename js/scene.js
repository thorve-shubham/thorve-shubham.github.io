/* ==========================================================================
   scene.js — the stream
   --------------------------------------------------------------------------
   A real-time WebGL 1 scene behind the page. Every particle is an event, and
   the vertex shader places it procedurally in one of six formations. Each
   formation is a system from the work described beside it:

     0  pipeline    six Kafka partitions feeding a consumer group
     1  migration   on-prem racks cutting over to a three-region cluster
     2  telemetry   per-API traffic drawn as live ridgelines
     3  log         the career as a topic, one bright record per offset
     4  field       loose events at rest
     5  inbox       all six partitions spiralling down into one point

   Nothing per-particle runs on the CPU. JavaScript moves the camera and sets
   a handful of uniforms; site.js turns scroll position into a "shot" value
   that decides which two formations are blended and where the camera sits.

   Light: particles are drawn additively, then drawn again at quarter
   resolution, blurred and added back on top: a cheap bloom that makes dense
   light radiate. Far particles cool toward blue (aerial perspective) against
   a deep blue night, so the warm tungsten events read as warm.

   Resilience, roughly in order of how often each case comes up:
     - no hardware GL  -> software GL at the lowest tier, still animated
     - no WebGL at all, shader failure            -> the CSS atmosphere stays
     - slow GPU        -> quality steps down on the median frame time of a
                          2 s window (load hitches don't count) and steps back
                          up when there's headroom; a failed step up locks
     - reduced motion  -> no ambient animation; shots crossfade, never fly
     - hidden tab      -> rendering stops
     - context loss    -> everything is rebuilt on restore

   Classic script, ES5, no dependencies, so it also runs from file://.
   Debug switches: ?gl=force (allow software GL), ?tier=high|medium|low|minimal,
   ?t=12 (freeze the clock at 12 s, for repeatable screenshots).
   ========================================================================== */

(function () {
  'use strict';

  var root = document.documentElement;
  var canvas = document.getElementById('scene');
  var ST = window.ST;
  if (!canvas) return;
  if (!ST || !ST.state) { root.classList.add('no-gl'); return; }
  var S = ST.state;

  /* ---------------------------------------------------------------- options */
  var opts = { force: false, time: null, tier: null };
  try {
    var q = new URLSearchParams(window.location.search);
    opts.force = q.get('gl') === 'force';
    if (q.has('t')) opts.time = parseFloat(q.get('t')) || 0;
    if (q.has('tier')) opts.tier = q.get('tier');
  } catch (e) { /* old browser: defaults */ }

  /* ------------------------------------------------------------ quality */
  /* The buffer is allocated once at the starting tier. Seeds are random and
     unordered, so drawing a prefix of the buffer is an unbiased subsample:
     stepping down a tier is just a smaller draw count. */
  var TIERS = [
    { name: 'high',    count: 64000, dpr: 2 },
    { name: 'medium',  count: 36000, dpr: 1.5 },
    { name: 'low',     count: 20000, dpr: 1 },
    { name: 'minimal', count: 11000, dpr: 0.75 }
  ];

  function startTier() {
    var i;
    if (opts.tier) {
      for (i = 0; i < TIERS.length; i++) if (TIERS[i].name === opts.tier) return i;
    }
    var coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    var mem = navigator.deviceMemory || 8;
    var cores = navigator.hardwareConcurrency || 8;
    if (mem <= 2 || cores <= 2) return 2;
    if (coarse || mem <= 4 || cores <= 4) return 1;
    return 0;
  }

  var tier = startTier();
  var ceiling = tier;          // best tier this device may climb back to
  var MAX = TIERS[tier].count;
  var NODES = 1200;            // indices [0, NODES) carry a node slot

  /* ------------------------------------------------------------- shaders */
  var VS_BG = [
    'attribute vec2 a_pos;',
    'void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }'
  ].join('\n');

  var FS_BG = [
    '#ifdef GL_FRAGMENT_PRECISION_HIGH',
    'precision highp float;',
    '#else',
    'precision mediump float;',
    '#endif',
    'uniform vec2 u_res;',
    'uniform vec3 u_top;',
    'uniform vec3 u_mid;',
    'uniform vec3 u_low;',
    'uniform vec3 u_glowCol;',
    'uniform vec3 u_glow;',      // xy: position in uv, z: strength
    'uniform float u_horizon;',
    'uniform float u_seed;',
    'uniform float u_grain;',
    'float hash(vec2 p) { p = fract(p * vec2(443.897, 441.423)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }',
    'void main() {',
    '  vec2 uv = gl_FragCoord.xy / u_res;',
    '  float h = u_horizon;',
    '  vec3 c = uv.y > h ? mix(u_mid, u_top, pow(smoothstep(h, 1.0, uv.y), 0.65))',
    '                    : mix(u_mid, u_low, smoothstep(h, 0.0, uv.y));',
    '  vec2 g = (uv - u_glow.xy) * vec2(u_res.x / u_res.y, 1.0);',
    '  c += u_glowCol * u_glow.z * exp(-dot(g, g) * 2.4);',
    '  vec2 v = uv - 0.5;',
    '  c *= 1.0 - dot(v, v) * 1.05;',
    // film grain, which doubles as dither so the dark gradient never bands
    '  c += (hash(gl_FragCoord.xy + u_seed) - 0.5) * u_grain;',
    '  gl_FragColor = vec4(max(c, 0.0), 1.0);',
    '}'
  ].join('\n');

  var VS_PT = [
    'precision highp float;',
    'attribute vec4 a_seed;',
    'attribute float a_node;',
    'uniform mat4 u_proj;',
    'uniform mat4 u_view;',
    'uniform float u_time;',
    'uniform float u_flow;',
    'uniform float u_jam;',
    'uniform float u_gate;',
    'uniform float u_migrate;',
    'uniform float u_cursor;',
    'uniform float u_fa;',
    'uniform float u_fb;',
    'uniform float u_mix;',
    'uniform float u_swirl;',
    'uniform float u_focus;',
    'uniform float u_aperture;',
    'uniform float u_size;',
    'uniform float u_maxSize;',
    'uniform vec3 u_ptr;',
    'uniform float u_aspect;',
    'uniform float u_gain;',
    'varying vec3 v_col;',
    'varying float v_blur;',

    'const float PI = 3.14159265;',
    'const float TAU = 6.2831853;',
    'const vec3 WARM = vec3(1.0, 0.68, 0.36);',
    'const vec3 LIME = vec3(0.74, 0.95, 0.30);',
    'const vec3 COOL = vec3(0.55, 0.72, 1.0);',

    /* ---- 0 pipeline: six partitions, a consumer group at x = 0 ---------- */
    'vec3 lane(float x, float l) {',
    '  return vec3(x, 0.32 * sin(x * 0.2 + l * 0.9) - 0.035 * x,',
    '              (l - 2.5) * 0.6 + 2.2 * sin(x * 0.1 + 0.5));',
    '}',
    'vec3 pipeline(vec4 s, float node, out vec4 col) {',
    '  float l = floor(s.x * 6.0);',
    '  if (node >= 0.0) {',
    '    float pod = mod(node, 6.0);',
    '    vec3 o = (s.yzw - 0.5) * vec3(0.12, 0.75, 0.12);',
    '    float busy = mix(1.0, pod < 1.5 ? 1.0 : 0.15, u_jam);',
    '    col = vec4(LIME * (0.3 + 1.5 * busy) * u_gate, 1.2);',
    '    return lane(0.0, pod) + o;',
    '  }',
    '  float speed = 0.034 * (0.85 + 0.3 * fract(l * 0.618 + 0.3));',
    '  float batch = floor(s.y * 96.0) / 96.0;',            // poll batches
    '  float u = fract(batch + s.z * 0.0045 + u_flow * speed);',
    // Backpressure: when consumers fall behind, 72% of in-flight events are
    // queued in front of the group (packed tightest at the gate) and the
    // rest trickle out the far side.
    '  float q = u < 0.72 ? 0.5 * (1.0 - pow(max(1.0 - u / 0.72, 0.0), 2.6))',
    '                     : 0.5 + (u - 0.72) / 0.28 * 0.5;',
    '  u = mix(u, q, u_jam);',
    '  float x = (u - 0.5) * 28.0;',
    '  vec3 p = lane(x, l);',
    '  float a = s.w * TAU;',
    '  float r = 0.08 * sqrt(fract(s.z * 7.31 + s.y * 3.7));',
    '  p.y += cos(a) * r;',
    '  p.z += sin(a) * r;',
    '  float done = smoothstep(-0.3, 1.2, x) * u_gate;',     // consumed events turn signal-lime
    '  float queued = u_jam * smoothstep(-4.0, -0.3, x) * step(x, 0.0);',
    '  vec3 c = mix(WARM, LIME, done * 0.8);',
    '  c *= (1.0 + queued * 0.7) * smoothstep(14.0, 10.5, abs(x));',
    '  col = vec4(c, 1.0);',
    '  return p;',
    '}',

    /* ---- 1 migration: four racks lift, one at a time, into three regions */
    'vec3 region(float k) {',
    '  return k < 0.5 ? vec3(3.0, 2.7, -0.6) : (k < 1.5 ? vec3(6.9, 2.1, 0.8) : vec3(5.3, 1.0, -2.0));',
    '}',
    'vec3 migration(vec4 s, float node, out vec4 col) {',
    '  float rack = floor(s.x * 4.0);',
    '  vec3 dims = vec3(3.0, 12.0, 2.0);',
    '  vec3 g = floor(s.yzw * dims);',
    '  vec3 f = fract(s.yzw * dims) - 0.5;',
    '  vec3 cell = (g + 0.5) / dims - 0.5;',
    '  vec3 onprem = vec3(2.2 + rack * 1.4, -1.6, 0.0) + cell * vec3(1.0, 2.2, 0.8) + f * vec3(0.28, 0.035, 0.3);',
    '  float k = floor(fract(s.x * 7.0 + s.z * 3.0) * 3.0);',
    '  float th = fract(s.y * 13.7) * TAU + u_time * (0.12 + 0.05 * k);',
    '  float cph = 2.0 * fract(s.z * 5.3) - 1.0;',
    '  float sph = sqrt(max(1.0 - cph * cph, 0.0));',
    '  float rad = (k < 0.5 ? 1.2 : 0.9) * (0.94 + 0.06 * s.w);',
    '  vec3 cloud = region(k) + vec3(sph * cos(th), cph, sph * sin(th)) * rad;',
    '  vec3 tone = k < 0.5 ? LIME : mix(WARM, LIME, 0.35);',
    '  if (node >= 0.0 && node < 600.0) {',                  // replica set members
    '    float m = mod(node, 3.0);',
    '    cloud = region(m) + (s.xyz - 0.5) * 0.3;',
    '    tone = LIME * 1.6;',
    '  } else if (s.w < 0.12) {',                            // replication between regions
    '    float e = floor(s.x * 3.0);',
    '    float t = fract(s.y * 5.0 + u_time * 0.1);',
    '    cloud = mix(region(e), region(mod(e + 1.0, 3.0)), t) + vec3(0.0, sin(t * PI) * 0.5, 0.0) + (s.zwx - 0.5) * 0.05;',
    '    tone = LIME;',
    '  }',
    // A planned cutover: rack by rack, each over its own slice of the scroll.
    '  float order = (rack + fract(s.y * 3.17 + s.z * 1.31) * 0.9) / 4.0;',
    '  float m = clamp((u_migrate * 1.12 - order * 0.92) / 0.2, 0.0, 1.0);',
    '  m = m * m * (3.0 - 2.0 * m);',
    '  vec3 p = mix(onprem, cloud, m);',
    '  p.y += sin(m * PI) * (0.9 + 0.35 * s.z);',             // every record arcs over; none are dropped
    '  col = vec4(mix(WARM * 0.85, tone, m) * (1.0 + sin(m * PI) * 0.6), 1.0);',
    '  return p;',
    '}',

    /* ---- 2 telemetry: per-API traffic as scrolling ridgelines ---------- */
    'vec3 telemetry(vec4 s, out vec4 col) {',
    '  float row = floor(s.x * 14.0);',
    '  float x = (s.y - 0.5) * 8.6;',
    '  float t = u_time * 0.7;',
    '  float xs = x * 0.8 - t + row * 3.1;',
    '  float w = 0.22 * sin(xs * 1.1) + 0.13 * sin(xs * 2.7 + row) + 0.06 * sin(xs * 6.1 + row * 2.0);',
    '  float c = mod(row * 2.37 + t * 0.9, 22.0) - 11.0;',
    '  float spike = exp(-(x - c) * (x - c) * 2.2) * (0.6 + 1.6 * fract(row * 0.618));',
    '  float env = exp(-x * x / 7.0);',
    '  float y = (0.22 + max(w, -0.15) + spike) * env * 1.5;',
    '  vec3 p = vec3(x, y - 0.6, (row - 6.5) * 0.46);',
    '  p.y += (s.z - 0.5) * 0.025;',
    '  p.z += (s.w - 0.5) * 0.025;',
    '  float hot = smoothstep(1.0, 1.8, y);',
    '  vec3 cc = mix(WARM * 0.9, LIME * 1.4, hot);',
    '  cc *= smoothstep(4.3, 3.0, abs(x)) * 0.85 + 0.15;',
    '  col = vec4(cc, 0.9);',
    '  return p;',
    '}',

    /* ---- 3 log: offsets 4 (newest) .. 0 laid along x ------------------- */
    'float offX(float k) { return 8.0 - 4.0 * k; }',
    'vec3 careerLog(vec4 s, float node, out vec4 col) {',
    '  if (node >= 0.0) {',
    '    float k = mod(node, 5.0);',
    '    float on = 1.0 - smoothstep(0.0, 0.9, abs(u_cursor - k));',
    '    vec3 d = normalize(s.xyz - 0.5 + 0.0001) * (0.1 + 0.16 * s.w) * (1.0 + on * 0.7);',
    '    col = vec4(mix(WARM * 1.1, LIME * 2.2, on), 1.2 + on * 0.6);',
    '    return vec3(offX(k), 0.0, 0.0) + d;',
    '  }',
    '  float x = (s.x - 0.5) * 36.0;',
    '  x = floor(x * 5.0) / 5.0 + (s.y - 0.5) * 0.1;',           // discrete records
    '  vec3 p = vec3(x, (s.z - 0.5) * 0.05, (s.w - 0.5) * 0.05);',
    '  float written = smoothstep(offX(4.0) - 1.5, offX(4.0), x) * smoothstep(offX(0.0) + 3.0, offX(0.0), x);',
    '  if (s.w > 0.88) {',
    '    p.y += (fract(s.z * 9.1) - 0.5) * 4.0;',
    '    p.z += (fract(s.y * 7.3) - 0.5) * 4.0 - 0.5;',
    '    written *= 0.4;',
    '  }',
    // records newer than the one being read are already consumed: they dim
    '  written *= mix(0.12, 1.0, smoothstep(offX(u_cursor) - 3.0, offX(u_cursor) - 0.6, x));',
    '  col = vec4(WARM * mix(0.03, 0.75, written), 1.0);',
    '  return p;',
    '}',

    /* ---- 4 field: loose events drifting ------------------------------- */
    'vec3 field(vec4 s, out vec4 col) {',
    '  vec3 p = (s.xyz - 0.5) * vec3(30.0, 17.0, 34.0) + vec3(0.0, 0.0, -9.0);',
    '  float t = u_time * 0.06;',
    '  p += vec3(sin(t + s.w * 40.0), sin(t * 1.3 + s.x * 30.0), cos(t * 0.9 + s.y * 20.0)) * 0.6;',
    '  float lamp = step(0.9, fract(s.w * 9.17));',            // one in ten is a light, the rest is haze
    '  float b = mix(0.16, 2.4, lamp) * (0.7 + 0.6 * fract(s.z * 5.7));',
    '  float k = fract(s.w * 31.7);',
    '  col = vec4((k > 0.92 ? LIME : (k > 0.62 ? COOL : WARM)) * b, mix(1.0, 3.2, lamp));',
    '  return p;',
    '}',

    /* ---- 5 inbox: six arms of events spiralling into one bright point -- */
    'vec3 inbox(vec4 s, float node, out vec4 col) {',
    '  vec3 center = vec3(0.0, 0.0, -16.0);',
    '  if (node >= 0.0) {',                                   // the point they drain into
    '    vec3 d = normalize(s.xyz - 0.5 + 0.0001) * s.w * s.w * 0.3;',
    '    col = vec4(LIME * 1.8, 1.2);',
    '    return center + d;',
    '  }',
    '  float arm = floor(s.x * 6.0);',                        // one arm per partition
    '  float p = fract(s.y + u_time * 0.045 * (0.7 + 0.6 * s.z));',  // 0 at the rim, 1 at the core
    '  float r = mix(3.6, 0.24, pow(p, 0.85));',
    '  float th = arm * TAU / 6.0 + 1.8 * log(3.6 / r) + (s.w - 0.5) * 0.32;',
    '  vec3 q = vec3(cos(th) * r, (s.z - 0.5) * 0.06 * (1.0 + r), sin(th) * r);',
    '  float ct = cos(0.42);',
    '  float st = sin(0.42);',
    '  q = vec3(q.x, q.y * ct - q.z * st, q.y * st + q.z * ct);',    // tilt the disc toward the camera
    '  float heat = 1.0 - r / 3.6;',
    '  vec3 c = mix(WARM * 0.75, LIME * 1.25, smoothstep(0.6, 0.95, heat)) * (0.4 + 1.0 * heat);',
    '  c *= smoothstep(0.0, 0.1, p) * smoothstep(1.0, 0.9, p);',
    '  col = vec4(c, 1.0);',
    '  return center + q;',
    '}',

    /* ---- ambient: 6% of events never join a formation. They hold still
       through every transition, which gives the camera something to
       parallax against. */
    'float isAmbient(vec4 s, float node) { return step(0.94, s.w) * step(node, -0.5); }',
    'vec3 ambient(vec4 s, out vec4 col) {',
    '  vec3 p = vec3((s.x - 0.5) * 50.0, (fract(s.y * 3.7) - 0.5) * 26.0, (fract(s.z * 5.3) - 0.5) * 52.0 - 6.0);',
    '  float t = u_time * 0.05;',
    '  p += vec3(sin(t + s.y * 20.0), cos(t * 1.1 + s.z * 17.0), sin(t * 0.9 + s.x * 13.0)) * 0.5;',
    '  col = vec4(mix(WARM, COOL, 0.6) * (0.18 + 0.38 * fract(s.y * 11.3)), 0.9);',
    '  return p;',
    '}',

    'vec3 formation(float f, vec4 s, float node, out vec4 col) {',
    '  if (isAmbient(s, node) > 0.5) return ambient(s, col);',
    '  if (f < 0.5) return pipeline(s, node, col);',
    '  if (f < 1.5) return migration(s, node, col);',
    '  if (f < 2.5) return telemetry(s, col);',
    '  if (f < 3.5) return careerLog(s, node, col);',
    '  if (f < 4.5) return field(s, col);',
    '  return inbox(s, node, col);',
    '}',

    'void main() {',
    '  vec4 s = a_seed;',
    '  vec4 ca;',
    '  vec3 pos = formation(u_fa, s, a_node, ca);',
    '  vec4 col = ca;',
    '  if (u_fb != u_fa) {',
    '    vec4 cb;',
    '    vec3 pb = formation(u_fb, s, a_node, cb);',
    '    float d = fract(s.w * 7.13) * 0.45;',                    // staggered departures
    '    float m = clamp((u_mix - d) / 0.55, 0.0, 1.0);',
    '    m = m * m * (3.0 - 2.0 * m);',
    '    vec3 dir = normalize(vec3(s.y, s.w, s.x) - 0.5 + 0.001);',
    '    pos = mix(pos, pb, m) + dir * sin(m * PI) * (0.8 + 2.2 * s.z) * u_swirl * (1.0 - isAmbient(s, a_node));',
    '    col = mix(ca, cb, m);',
    '  }',
    '  vec4 mv = u_view * vec4(pos, 1.0);',
    '  float depth = max(-mv.z, 0.01);',
    '  vec4 clip = u_proj * mv;',
    // the cursor parts the stream, in screen space
    '  if (u_ptr.z > 0.001) {',
    '    vec2 ndc = clip.xy / clip.w;',
    '    vec2 dd = (ndc - u_ptr.xy) * vec2(u_aspect, 1.0);',
    '    float dl = length(dd);',
    '    float push = u_ptr.z * smoothstep(0.3, 0.0, dl) * 0.06;',
    '    ndc += dd / max(dl, 0.001) * push / vec2(u_aspect, 1.0);',
    '    clip.xy = ndc * clip.w;',
    '  }',
    '  gl_Position = clip;',
    // depth of field: an in-focus core plus a circle of confusion, with the
    // same light spread across the larger disc
    '  float b = u_size * col.a * clamp(u_focus / depth, 0.25, 4.0);',
    '  float c = u_aperture * abs(depth - u_focus) / depth;',
    '  float size = sqrt(b * b + c * c);',
    '  float fs = clamp(size, 1.0, u_maxSize);',
    '  gl_PointSize = fs;',
    '  float energy = clamp((b * b) / (fs * fs) * 1.6, 0.035, 1.0);',
    '  float near = smoothstep(0.6, 2.5, depth);',
    '  float fog = exp(-depth * 0.02);',
    '  float air = 1.0 - exp(-depth * 0.04);',
    '  vec3 lit = mix(col.rgb, COOL * dot(col.rgb, vec3(0.3, 0.5, 0.2)), air * 0.55);',
    '  v_col = lit * u_gain * energy * near * fog;',
    '  v_blur = clamp(c / max(size, 0.001), 0.0, 1.0);',
    '}'
  ].join('\n');

  /* Separable 9-tap Gaussian (five linear samples). The last pass writes
     straight to the screen, upsampling as it goes, and adds itself on top. */
  var FS_BLUR = [
    'precision mediump float;',
    'uniform sampler2D u_tex;',
    'uniform vec2 u_texel;',
    'uniform vec2 u_res;',
    'uniform float u_gain;',
    'uniform float u_threshold;',
    'void main() {',
    '  vec2 uv = gl_FragCoord.xy / u_res;',
    '  vec3 c = texture2D(u_tex, uv).rgb * 0.2270270;',
    '  c += texture2D(u_tex, uv + u_texel * 1.3846154).rgb * 0.3162162;',
    '  c += texture2D(u_tex, uv - u_texel * 1.3846154).rgb * 0.3162162;',
    '  c += texture2D(u_tex, uv + u_texel * 3.2307692).rgb * 0.0702703;',
    '  c += texture2D(u_tex, uv - u_texel * 3.2307692).rgb * 0.0702703;',
    '  gl_FragColor = vec4(max(c - u_threshold, 0.0) * u_gain, 1.0);',
    '}'
  ].join('\n');

  var FS_PT = [
    'precision mediump float;',
    'varying vec3 v_col;',
    'varying float v_blur;',
    'void main() {',
    '  vec2 q = gl_PointCoord * 2.0 - 1.0;',
    '  float r2 = dot(q, q);',
    '  float r = sqrt(r2);',
    '  float core = exp(-r2 * 4.0);',
    '  float disc = (1.0 - smoothstep(0.72, 1.0, r)) * (0.65 + 0.35 * smoothstep(0.35, 0.9, r));',
    '  float shape = mix(core, disc * 0.8, v_blur) * step(r2, 1.0);',
    '  gl_FragColor = vec4(v_col * shape, 1.0);',
    '}'
  ].join('\n');

  /* --------------------------------------------------------------- shots */
  /* One entry per data-shot name in the HTML. pos/tgt are world space; shift
     is an off-axis lens shift in NDC, which moves the subject sideways in the
     frame without turning the camera (text sits left, so subjects sit right).
     mshift replaces it on tall screens, where text sits below. */
  var SHOTS = {
    hero:       { f: 0, pos: [-14.5, 4.5, -7.5], tgt: [4.0, -0.6, 1.5], fov: 40, ap: 12, gain: 1.0, gate: 0.0,
                  shift: [0.24, 0.0], mshift: [0.0, 0.42], mgain: 1.0, glow: [0.70, 0.58, 0.10] },
    impact:     { f: 0, pos: [-1.2, 2.4, 13.5], tgt: [1.2, 0.0, 0.0], fov: 34, ap: 8, gain: 1.0, gate: 1.0,
                  shift: [0.26, 0.02], mshift: [0.0, 0.62], mgain: 0.85, glow: [0.72, 0.50, 0.06] },
    numbers:    { f: 0, pos: [-3.0, 17.0, 6.0], tgt: [1.0, 0.0, 0.0], up: [-1, 0, 0], fov: 42, ap: 10, gain: 0.95, gate: 1.0,
                  shift: [0.42, 0.0], mshift: [0.0, 0.5], mgain: 0.45, glow: [0.76, 0.50, 0.06] },
    migration:  { f: 1, pos: [4.4, 0.9, 13.5], tgt: [4.6, 0.6, 0.0], fov: 36, ap: 9, gain: 0.95,
                  shift: [0.40, 0.0], mshift: [0.0, 0.5], mgain: 0.8, glow: [0.75, 0.70, 0.08] },
    observe:    { f: 2, pos: [0.0, 5.2, 12.5], tgt: [0.0, 0.4, 0.0], fov: 38, ap: 10, gain: 0.9,
                  shift: [0.46, 0.0], mshift: [0.0, 0.5], mgain: 0.8, glow: [0.72, 0.50, 0.06] },
    experience: { f: 3, log: true, logPos: [-5.0, 1.7, -5.4], logTgt: [2.6, 0.0, 0.3], fov: 40, ap: 14, gain: 0.75,
                  shift: [0.56, 0.0], mshift: [0.0, 0.5], mgain: 0.5, glow: [0.70, 0.50, 0.05] },
    projects:   { f: 4, pos: [-2.0, 0.6, 9.0], tgt: [1.0, 0.0, -8.0], fov: 46, ap: 22, focus: 5, gain: 0.8,
                  shift: [0.20, 0.0], mshift: [0.0, 0.2], mgain: 0.45, glow: [0.62, 0.60, 0.05] },
    skills:     { f: 4, pos: [2.5, -0.4, 2.0], tgt: [-1.0, 0.0, -12.0], fov: 46, ap: 22, focus: 5, gain: 0.75,
                  shift: [0.20, 0.0], mshift: [0.0, 0.2], mgain: 0.4, glow: [0.40, 0.50, 0.04] },
    education:  { f: 4, pos: [-1.0, 0.8, -4.0], tgt: [1.0, 0.0, -16.0], fov: 46, ap: 22, focus: 5, gain: 0.75,
                  shift: [0.20, 0.0], mshift: [0.0, 0.2], mgain: 0.4, glow: [0.60, 0.50, 0.04] },
    contact:    { f: 5, pos: [-1.5, 1.9, -6.2], tgt: [0.4, -0.2, -16.0], fov: 34, ap: 9, gain: 1.0,
                  shift: [0.42, 0.0], mshift: [0.0, 0.40], mgain: 0.9, glow: [0.72, 0.55, 0.08] }
  };
  var FALLBACK_SHOT = SHOTS.projects;

  function shotDef(name) { return SHOTS[name] || FALLBACK_SHOT; }

  /* --------------------------------------------------------------- maths */
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function lerp3(a, b, t, out) { out[0] = lerp(a[0], b[0], t); out[1] = lerp(a[1], b[1], t); out[2] = lerp(a[2], b[2], t); return out; }
  function damp(cur, target, rate, dt) { return cur + (target - cur) * (1 - Math.exp(-rate * dt)); }
  function smoother(t) { return t * t * t * (t * (t * 6 - 15) + 10); }

  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  function lookAt(out, e, c, up) {
    var zx = e[0] - c[0], zy = e[1] - c[1], zz = e[2] - c[2];
    var l = Math.hypot(zx, zy, zz) || 1; zx /= l; zy /= l; zz /= l;
    var xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx;
    l = Math.hypot(xx, xy, xz) || 1; xx /= l; xy /= l; xz /= l;
    var yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
    out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0;
    out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0;
    out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0;
    out[12] = -(xx * e[0] + xy * e[1] + xz * e[2]);
    out[13] = -(yx * e[0] + yy * e[1] + yz * e[2]);
    out[14] = -(zx * e[0] + zy * e[1] + zz * e[2]);
    out[15] = 1;
    return out;
  }

  /* Perspective with an off-axis lens shift: ndc.x += sx, ndc.y += sy. */
  function perspective(out, fovDeg, aspect, near, far, sx, sy) {
    var f = 1 / Math.tan(fovDeg * Math.PI / 360), nf = 1 / (near - far);
    for (var i = 0; i < 16; i++) out[i] = 0;
    out[0] = f / aspect; out[5] = f;
    out[8] = -sx; out[9] = -sy;
    out[10] = (far + near) * nf; out[11] = -1;
    out[14] = 2 * far * near * nf;
    return out;
  }

  /* ---------------------------------------------------------- particles */
  var seeds = new Float32Array(MAX * 4);
  var nodes = new Float32Array(MAX);
  (function fill() {
    var rnd = mulberry32(0x5eed1234);
    for (var i = 0; i < MAX; i++) {
      seeds[i * 4] = rnd(); seeds[i * 4 + 1] = rnd(); seeds[i * 4 + 2] = rnd(); seeds[i * 4 + 3] = rnd();
      nodes[i] = i < NODES ? i : -1;
    }
  })();

  /* ------------------------------------------------------------------ GL */
  var gl = null, bg = null, pt = null, bl = null, buf = {}, maxPoint = 64;
  var glow = { w: 0, h: 0, a: null, b: null }, glowOn = true;
  var software = false;
  var lost = false, dead = false, liveMarked = false;

  function fail(reason) {
    dead = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    root.classList.remove('gl-live');
    root.classList.add('no-gl');
    if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
    S.gl = 'off';
    if (ST.report) ST.report({ off: true, reason: reason });
    if (window.console && console.info) console.info('[scene] static fallback:', reason);
  }

  function compile(type, src) {
    var sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS) && !gl.isContextLost()) {
      throw new Error('shader: ' + gl.getShaderInfoLog(sh));
    }
    return sh;
  }

  function program(vs, fs, attribs) {
    var p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
    for (var name in attribs) gl.bindAttribLocation(p, attribs[name], name);
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) {
      throw new Error('link: ' + gl.getProgramInfoLog(p));
    }
    var u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (var i = 0; i < n; i++) {
      var info = gl.getActiveUniform(p, i);
      u[info.name] = gl.getUniformLocation(p, info.name);
    }
    return { p: p, u: u };
  }

  function makeBuffer(data) {
    var b = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    return b;
  }

  function build() {
    bg = program(VS_BG, FS_BG, { a_pos: 0 });
    pt = program(VS_PT, FS_PT, { a_seed: 0, a_node: 1 });
    bl = program(VS_BG, FS_BLUR, { a_pos: 0 });
    glow = { w: 0, h: 0, a: null, b: null };
    buf.tri = makeBuffer(new Float32Array([-1, -1, 3, -1, -1, 3]));
    buf.seed = makeBuffer(seeds);
    buf.node = makeBuffer(nodes);
    var range = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE);
    maxPoint = range && range[1] ? range[1] : 64;
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
  }

  function u1(prog, name, v) { var l = prog.u[name]; if (l) gl.uniform1f(l, v); }
  function u2(prog, name, a, b) { var l = prog.u[name]; if (l) gl.uniform2f(l, a, b); }
  function u3(prog, name, a, b, c) { var l = prog.u[name]; if (l) gl.uniform3f(l, a, b, c); }
  function um(prog, name, m) { var l = prog.u[name]; if (l) gl.uniformMatrix4fv(l, false, m); }

  /* --------------------------------------------------------------- state */
  var sm = {
    shot: S.shot, jam: S.jam, migrate: S.migrate, cursor: S.cursor,
    px: 0, py: 0, ps: 0, tx: 0, ty: 0, ts: 0
  };
  var time = 0, flow = 0, intro = S.motion && S.shot < 0.2 ? 0 : 1;
  var proj = new Float32Array(16), view = new Float32Array(16);
  var UP = [0, 1, 0];
  var camA = { pos: [0, 0, 0], tgt: [0, 0, 0] }, camB = { pos: [0, 0, 0], tgt: [0, 0, 0] };
  var cam = { pos: [0, 0, 0], tgt: [0, 0, 0] };
  var W = 1, H = 1, dpr = 1;

  function shotPose(def, out) {
    if (def.log) {
      var x = 8 - 4 * sm.cursor;          // the record being read
      out.pos[0] = x + def.logPos[0]; out.pos[1] = def.logPos[1]; out.pos[2] = def.logPos[2];
      out.tgt[0] = x + def.logTgt[0]; out.tgt[1] = def.logTgt[1]; out.tgt[2] = def.logTgt[2];
    } else {
      out.pos[0] = def.pos[0]; out.pos[1] = def.pos[1]; out.pos[2] = def.pos[2];
      out.tgt[0] = def.tgt[0]; out.tgt[1] = def.tgt[1]; out.tgt[2] = def.tgt[2];
    }
    return out;
  }

  /* Frame one shot (or a blend of two) for this viewport into `o`. */
  function frameShot(A, B, t, o) {
    shotPose(A, camA);
    shotPose(B, camB);
    lerp3(camA.pos, camB.pos, t, o.pos);
    lerp3(camA.tgt, camB.tgt, t, o.tgt);
    var aspect = W / H;
    var tall = aspect < 1;
    o.fov = lerp(A.fov, B.fov, t);
    if (tall) {
      // pull back along the view axis so subjects stay inside a narrow frame
      var k = 1 + (1 - aspect) * 1.15;
      for (var i = 0; i < 3; i++) o.pos[i] = o.tgt[i] + (o.pos[i] - o.tgt[i]) * k;
      o.fov += (1 - aspect) * 8;
    }
    var sa = tall ? A.mshift : A.shift, sb = tall ? B.mshift : B.shift;
    o.sx = lerp(sa[0], sb[0], t); o.sy = lerp(sa[1], sb[1], t);
    o.ap = lerp(A.ap, B.ap, t);
    var dA = Math.hypot(camA.pos[0] - camA.tgt[0], camA.pos[1] - camA.tgt[1], camA.pos[2] - camA.tgt[2]);
    var dB = Math.hypot(camB.pos[0] - camB.tgt[0], camB.pos[1] - camB.tgt[1], camB.pos[2] - camB.tgt[2]);
    o.focus = lerp(A.focus || dA, B.focus || dB, t);
    o.gain = tall ? lerp(A.mgain || A.gain, B.mgain || B.gain, t) : lerp(A.gain, B.gain, t);
    o.gate = lerp(A.gate || 0, B.gate || 0, t);
    o.glow = [lerp(A.glow[0], B.glow[0], t), lerp(A.glow[1], B.glow[1], t), lerp(A.glow[2], B.glow[2], t)];
    var ua = A.up || UP, ub = B.up || UP;
    var ux = lerp(ua[0], ub[0], t), uy = lerp(ua[1], ub[1], t), uz = lerp(ua[2], ub[2], t);
    var ul = Math.hypot(ux, uy, uz) || 1;
    o.up = [ux / ul, uy / ul, uz / ul];
    o.fa = A.f; o.fb = B.f; o.mix = t;
    return o;
  }

  var shotA = { pos: [0, 0, 0], tgt: [0, 0, 0] }, shotB = { pos: [0, 0, 0], tgt: [0, 0, 0] }, shotM = { pos: [0, 0, 0], tgt: [0, 0, 0] };

  function update(dt) {
    var motion = S.motion && !document.hidden;
    var r = motion ? 1 : 0;
    var settling = false;

    function follow(key, target, rate) {
      if (!r) { sm[key] = target; return; }
      sm[key] = damp(sm[key], target, rate, dt);
      if (Math.abs(sm[key] - target) > 0.0005) settling = true;
    }
    follow('shot', S.shot, 4.2);
    follow('jam', S.jam, 3.0);
    follow('migrate', S.migrate, 3.0);
    follow('cursor', S.cursor, 3.5);

    // pointer: only a mouse, only with motion on
    var ts = motion ? sm.ts : 0;
    sm.px = damp(sm.px, sm.tx, 4, dt); sm.py = damp(sm.py, sm.ty, 4, dt); sm.ps = damp(sm.ps, ts, 3, dt);
    if (Math.abs(sm.ps - ts) > 0.002 || Math.abs(sm.px - sm.tx) > 0.002) settling = settling || r === 1;

    if (motion) {
      flow += dt * (1 - 0.622 * sm.jam);             // 17/45 of full speed when fully jammed
      if (intro < 1) {
        if (S.shot > 0.25) intro = 1;
        else { intro = Math.min(1, intro + dt / 3.2); settling = true; }
      }
    } else {
      intro = 1;
    }
    return settling;
  }

  /* ------------------------------------------------------------- render */
  /* A blue-hour night: cool haze at the horizon, a warm sodium glow where
     the subject is, so the tungsten events sit warm against cool. */
  var BG = { top: [0.010, 0.016, 0.034], mid: [0.040, 0.062, 0.112], low: [0.006, 0.009, 0.018], glow: [1.0, 0.70, 0.42] };
  var GLOW = { scale: 0.25, source: 1.7, strength: 0.95, threshold: 0.02 };
  var grainSeed = 0;

  function resize() {
    var tierDpr = TIERS[tier].dpr;
    dpr = Math.min(window.devicePixelRatio || 1, tierDpr);
    var cssW = canvas.clientWidth || window.innerWidth;
    var cssH = canvas.clientHeight || window.innerHeight;
    var w = Math.max(1, Math.round(cssW * dpr)), h = Math.max(1, Math.round(cssH * dpr));
    if (w !== canvas.width || h !== canvas.height) { canvas.width = w; canvas.height = h; }
    W = w; H = h;
  }

  function bindParticles() {
    gl.bindBuffer(gl.ARRAY_BUFFER, buf.seed);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf.node);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 0, 0);
  }

  function setCamera(o) {
    var p = o.pos;
    // handheld drift and pointer parallax, both off when motion is off
    if (S.motion) {
      var dx = Math.sin(time * 0.31) * 0.07, dy = Math.sin(time * 0.23 + 1.3) * 0.05;
      var fx = o.tgt[0] - p[0], fz = o.tgt[2] - p[2], fl = Math.hypot(fx, fz) || 1;
      var rx = -fz / fl, rz = fx / fl;                 // camera right on the ground plane
      var px = dx + sm.px * 0.45, py = dy + sm.py * 0.3;
      p = [p[0] + rx * px, p[1] + py, p[2] + rz * px];
    }
    lookAt(view, p, o.tgt, o.up || UP);
    perspective(proj, o.fov, W / H, 0.1, 200, o.sx, o.sy);
    return o.focus;
  }

  function drawPoints(o, fa, fb, mix, gainMul, count, scale) {
    var focus = setCamera(o);
    var px = dpr * scale;
    var tierScale = Math.pow(TIERS[0].count / count, 0.25);
    gl.useProgram(pt.p);
    um(pt, 'u_proj', proj);
    um(pt, 'u_view', view);
    u1(pt, 'u_time', time);
    u1(pt, 'u_flow', flow);
    u1(pt, 'u_jam', sm.jam);
    u1(pt, 'u_gate', o.gate);
    u1(pt, 'u_migrate', sm.migrate);
    u1(pt, 'u_cursor', sm.cursor);
    u1(pt, 'u_fa', fa);
    u1(pt, 'u_fb', fb);
    u1(pt, 'u_mix', mix);
    u1(pt, 'u_swirl', 1.0);
    u1(pt, 'u_focus', focus);
    u1(pt, 'u_aperture', o.ap * px);
    u1(pt, 'u_size', 2.1 * px * tierScale);
    u1(pt, 'u_maxSize', Math.min(maxPoint, 72 * px));
    u3(pt, 'u_ptr', sm.px, sm.py, sm.ps);
    u1(pt, 'u_aspect', W / H);
    u1(pt, 'u_gain', o.gain * gainMul * Math.pow(TIERS[0].count / count, 0.4) * 0.44);
    gl.drawArrays(gl.POINTS, 0, count);
  }

  /* ---- glow targets: two quarter-resolution colour buffers ------------ */
  function makeTarget(w, h) {
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    var fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    var ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!ok) { gl.deleteFramebuffer(fb); gl.deleteTexture(tex); return null; }
    return { tex: tex, fb: fb };
  }

  function ensureGlow() {
    var w = Math.max(1, Math.ceil(W * GLOW.scale)), h = Math.max(1, Math.ceil(H * GLOW.scale));
    if (glow.a && glow.w === w && glow.h === h) return true;
    [glow.a, glow.b].forEach(function (t) { if (t) { gl.deleteFramebuffer(t.fb); gl.deleteTexture(t.tex); } });
    glow = { w: w, h: h, a: makeTarget(w, h), b: makeTarget(w, h) };
    if (!glow.a || !glow.b) { glowOn = false; return false; }   // no render targets: plain additive light
    return true;
  }

  function blur(src, dst, dx, dy, spread) {
    var toScreen = !dst;
    gl.bindFramebuffer(gl.FRAMEBUFFER, toScreen ? null : dst.fb);
    gl.viewport(0, 0, toScreen ? W : glow.w, toScreen ? H : glow.h);
    gl.useProgram(bl.p);
    gl.disableVertexAttribArray(1);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf.tri);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src.tex);
    if (bl.u.u_tex) gl.uniform1i(bl.u.u_tex, 0);
    u2(bl, 'u_texel', dx * spread / glow.w, dy * spread / glow.h);
    u2(bl, 'u_res', toScreen ? W : glow.w, toScreen ? H : glow.h);
    u1(bl, 'u_gain', toScreen ? GLOW.strength : 1);
    u1(bl, 'u_threshold', toScreen ? GLOW.threshold : 0);
    if (toScreen) { gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE); } else gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /* The particles for this frame: a morph between two formations, or, with
     reduced motion, two still shots dissolving into each other. */
  function drawParticles(A, B, t, i, crossfade, count, scale, gainMul) {
    if (crossfade) {
      drawPoints(frameShot(A, A, 0, shotA), A.f, A.f, 0, (1 - t) * gainMul, count, scale);
      if (t > 0.001) drawPoints(frameShot(B, B, 0, shotB), B.f, B.f, 0, t * gainMul, count, scale);
      return;
    }
    var fa = shotM.fa, fb = shotM.fb, mix = shotM.mix;
    if (intro < 1 && i === 0) { fa = 4; fb = A.f; mix = smoother(intro); }   // opening: loose events condense into the stream
    drawPoints(shotM, fa, fb, mix, (intro < 1 ? 0.35 + 0.65 * smoother(intro) : 1) * gainMul, count, scale);
  }

  function render() {
    var names = S.names || ['hero'], n = names.length;
    var s = clamp(sm.shot, 0, n - 1);
    var i = Math.min(Math.floor(s), n - 1), t = s - i;
    var A = shotDef(names[i]), B = shotDef(names[Math.min(i + 1, n - 1)]);
    var crossfade = S.reduced && !S.motion;
    var count = TIERS[tier].count;
    frameShot(A, B, crossfade ? 0 : smoother(t), shotM);

    // ---- 1. glow source: the same particles at quarter resolution, blurred twice
    var glowing = glowOn && tier < TIERS.length - 1 && ensureGlow();
    if (glowing) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, glow.a.fb);
      gl.viewport(0, 0, glow.w, glow.h);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      bindParticles();
      drawParticles(A, B, t, i, crossfade, count, GLOW.scale, GLOW.source);
      blur(glow.a, glow.b, 1, 0, 1.5);
      blur(glow.b, glow.a, 0, 1, 1.5);
      blur(glow.a, glow.b, 1, 0, 3.2);
    }

    // ---- 2. background, straight to the screen
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.disable(gl.BLEND);
    gl.useProgram(bg.p);
    gl.disableVertexAttribArray(1);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf.tri);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    var g = crossfade ? [lerp(A.glow[0], B.glow[0], t), lerp(A.glow[1], B.glow[1], t), lerp(A.glow[2], B.glow[2], t)] : shotM.glow;
    var lift = intro < 1 ? smoother(intro) : 1;
    if (S.motion) grainSeed = (grainSeed + 17.31) % 1000;
    u2(bg, 'u_res', W, H);
    u3(bg, 'u_top', BG.top[0], BG.top[1], BG.top[2]);
    u3(bg, 'u_mid', BG.mid[0] * (0.4 + 0.6 * lift), BG.mid[1] * (0.4 + 0.6 * lift), BG.mid[2] * (0.4 + 0.6 * lift));
    u3(bg, 'u_low', BG.low[0], BG.low[1], BG.low[2]);
    u3(bg, 'u_glowCol', BG.glow[0], BG.glow[1], BG.glow[2]);
    u3(bg, 'u_glow', g[0], g[1], g[2] * lift * 1.35);
    u1(bg, 'u_horizon', W / H < 1 ? 0.62 : 0.52);
    u1(bg, 'u_seed', grainSeed);
    u1(bg, 'u_grain', 0.026);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // ---- 3. particles
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    bindParticles();
    drawParticles(A, B, t, i, crossfade, count, 1, 1);

    // ---- 4. glow, upsampled by the last blur and added on top
    if (glowing) blur(glow.b, null, 0, 1, 3.2);
  }

  /* ------------------------------------------------------------- the loop */
  var raf = 0, last = 0;
  var perf = { fps: 60, reportAt: 0, settleUntil: 0, samples: [], windowStart: 0, slow: 0, fast: 0, probing: false, locked: false };

  /* Quality follows the median frame time of 2-second windows. Gaps over
     250 ms (a tab switch, a load hitch) are not frame rates and don't count;
     the first seconds after load, a tier change or a tab switch are skipped.
     Two slow windows in a row step down. Three smooth windows step back up,
     and if that step up doesn't hold, it reverts and stops trying. */
  function stepTier(d) {
    tier = clamp(tier + d, ceiling, TIERS.length - 1);
    perf.settleUntil = performance.now() + 1500;
    perf.samples.length = 0;
    resize();
  }

  function adapt(now, dtMs, animating) {
    perf.fps = perf.fps * 0.92 + (1000 / Math.max(dtMs, 1)) * 0.08;
    if (!animating || opts.tier || now < perf.settleUntil || dtMs > 250) return;
    if (!perf.samples.length) perf.windowStart = now;
    perf.samples.push(dtMs);
    if (now - perf.windowStart < 2000) return;
    var sorted = perf.samples.slice().sort(function (x, y) { return x - y; });
    var median = sorted[sorted.length >> 1];
    perf.samples.length = 0;
    if (median > 22) {
      perf.fast = 0;
      if (perf.probing) { perf.probing = false; perf.locked = true; stepTier(1); return; }
      if (++perf.slow < 2) return;
      perf.slow = 0;
      if (tier < TIERS.length - 1) stepTier(1);
      else if (median > 40) {
        // Even the smallest tier can't hold ~25 fps: stop the ambient
        // animation and only redraw on scroll, like the paused state.
        S.lowPower = true;
        if (ST.setMotion) ST.setMotion(false, false);
      }
    } else {
      perf.slow = 0;
      perf.probing = false;
      if (median < 18 && tier > ceiling && !perf.locked && ++perf.fast >= 3) {
        perf.fast = 0;
        perf.probing = true;
        stepTier(-1);
      }
    }
  }

  function report(now) {
    if (!ST.report || now < perf.reportAt) return;
    perf.reportAt = now + 500;
    ST.report({ fps: Math.round(perf.fps), points: TIERS[tier].count, tier: TIERS[tier].name + (software ? ' (software)' : ''), live: S.motion });
  }

  function loop(now) {
    raf = 0;
    if (lost || dead) return;
    var dtMs = last ? Math.min(now - last, 100) : 16.7;
    last = now;
    var dt = dtMs / 1000;
    var animating = S.motion && !document.hidden;
    if (animating) time += dt;
    if (opts.time !== null) time = opts.time;
    try {
      var settling = update(dt);
      render();
    } catch (err) {
      fail('render: ' + (err && err.message));
      return;
    }
    if (!liveMarked) { liveMarked = true; root.classList.add('gl-live'); S.gl = 'on'; }
    adapt(now, dtMs, animating);
    report(now);
    if (animating || settling) raf = requestAnimationFrame(loop);
    else last = 0;
  }

  function kick() {
    if (!raf && !lost && !dead && gl) raf = requestAnimationFrame(loop);
  }

  /* --------------------------------------------------------------- input */
  function onPointer(e) {
    if (e.pointerType && e.pointerType !== 'mouse') { sm.ts = 0; return; }
    sm.tx = (e.clientX / window.innerWidth) * 2 - 1;
    sm.ty = 1 - (e.clientY / window.innerHeight) * 2;
    sm.ts = 1;
    kick();
  }
  function onLeave(e) {
    if (!e.relatedTarget) { sm.ts = 0; kick(); }
  }

  /* ---------------------------------------------------------------- boot */
  function init() {
    var attrs = {
      alpha: false, antialias: false, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
      failIfMajorPerformanceCaveat: !opts.force
    };
    function context(a) {
      try { return canvas.getContext('webgl', a) || canvas.getContext('experimental-webgl', a); } catch (e) { return null; }
    }
    gl = context(attrs);
    if (!gl && !opts.force) {
      // No hardware acceleration (switched off, or a blocklisted GPU). The
      // software renderer can still carry the smallest tier, which beats a
      // page with no scene at all; if it can't, adapt() stops the motion.
      attrs.failIfMajorPerformanceCaveat = false;
      gl = context(attrs);
      if (gl) { software = true; tier = TIERS.length - 1; ceiling = TIERS.length - 2; }
    }
    if (!gl) return fail('no webgl');

    try { build(); } catch (err) { return fail(err && err.message); }

    canvas.addEventListener('webglcontextlost', function (e) {
      e.preventDefault();
      lost = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    }, false);
    canvas.addEventListener('webglcontextrestored', function () {
      lost = false;
      try { build(); resize(); kick(); } catch (err) { fail('restore: ' + (err && err.message)); }
    }, false);

    resize();
    window.addEventListener('resize', function () { resize(); kick(); }, { passive: true });
    window.addEventListener('pointermove', onPointer, { passive: true });
    document.addEventListener('pointerout', onLeave, { passive: true });
    document.addEventListener('visibilitychange', function () {
      last = 0;
      perf.settleUntil = performance.now() + 1000;
      kick();
    });
    perf.settleUntil = performance.now() + 2500;      // let fonts, layout and the first frames settle
    ST.subscribe(kick);
    ST.scene = { shots: SHOTS, redraw: kick };   // handle for tuning shots from the console
    kick();
  }

  init();
})();
