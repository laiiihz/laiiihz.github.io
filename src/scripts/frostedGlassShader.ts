// Single-pass cast pebbled frosted glass + optical refraction WebGL2 shader.
// Adapted from fallo/shaders/frosted_glass.frag & refraction_lens.frag:
//   - Analytical rounded-box SDF & C1-continuous bevel normal
//   - Multi-scale domain-warped cast pebbled/hammered glass heightfield with exact
//     analytical derivatives (Nyquist-safe organic pressed dimples & rolled glass wave)
//   - Snell-inspired optical refraction: local pebble micro-lens breakup + curved outer
//     bevel lens bending + subtle macro dome refraction + bevel chromatic dispersion
//   - Two-lobe physical transmission BSDF in 14 taps (tight refracted core + satin frost cone)
//   - Crystalline crescent specular arcs, micro-relief shadows, and cut-glass bevel catchlights

export interface GlassPanelOptics {
  blurRadiusCss: number;
  refractCss: number;
  bevelCss: number;
  grainStrength: number;
  dispersionScale: number;
  tintRgba: readonly [number, number, number, number];
  rimRgb: readonly [number, number, number];
  isDark: number;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Resolve theme-blended optical parameters (CSS logical pixels) for the glass panel.
 * `themeT`: 0 = sunlit coastal light theme, 1 = moonlit nocturnal dark theme.
 */
export function resolveGlassPanelOptics(themeT: number): GlassPanelOptics {
  const t = themeT < 0 ? 0 : themeT > 1 ? 1 : themeT;
  return {
    // Satin frost diffusion disk radius (two-lobe BSDF preserves crisp refracted flecks)
    blurRadiusCss: lerp(9.4, 10.0, t),
    // Strong curved outer-bevel optical lens refraction displacement
    refractCss: lerp(38.0, 38.0, t),
    // Thick cut-glass beveled edge band width
    bevelCss: lerp(26.0, 26.0, t),
    // Expressive cast pebbled relief & micro-lens refraction intensity
    grainStrength: lerp(0.068, 0.064, t),
    // Prismatic RGB chromatic dispersion along the curved bevel rim
    dispersionScale: lerp(0.28, 0.30, t),
    // Translucent glass body absorption tint (r, g, b, frostAlpha)
    tintRgba: [
      lerp(0.955, 0.048, t),
      lerp(0.980, 0.098, t),
      lerp(0.996, 0.168, t),
      lerp(0.32, 0.38, t),
    ],
    // Specular rim & crystalline catchlight tint
    rimRgb: [
      lerp(0.98, 0.78, t),
      lerp(0.995, 0.91, t),
      lerp(1.0, 1.0, t),
    ],
    isDark: t,
  };
}

export const FROSTED_GLASS_VERT = `#version 300 es
precision highp float;

uniform vec2 uSize;           // canvas physical size (w, h)
uniform vec2 uRegionOriginPx; // glass panel top-left in physical px (top-left origin)
uniform vec2 uRegionSizePx;   // glass panel size in physical px

const vec2 QUAD_CORNERS[6] = vec2[6](
  vec2(0.0, 0.0),
  vec2(1.0, 0.0),
  vec2(0.0, 1.0),
  vec2(0.0, 1.0),
  vec2(1.0, 0.0),
  vec2(1.0, 1.0)
);

void main() {
  // Small AA pad around the rounded panel boundary so SDF edge anti-aliasing never clips.
  vec2 pad = vec2(4.0);
  vec2 minPx = uRegionOriginPx - pad;
  vec2 maxPx = uRegionOriginPx + uRegionSizePx + pad;
  vec2 posTopLeftPx = mix(minPx, maxPx, QUAD_CORNERS[gl_VertexID]);
  vec2 uvTop = posTopLeftPx / max(uSize, vec2(1.0));
  vec2 ndc = vec2(uvTop.x * 2.0 - 1.0, 1.0 - uvTop.y * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

export const FROSTED_GLASS_FRAG = `#version 300 es
precision highp float;

uniform vec2 uSize;            // full backdrop texture size, physical px
uniform vec2 uRegionOriginPx;  // glass panel top-left in physical px (top-left origin)
uniform vec2 uRegionSizePx;    // glass panel size in physical px
uniform float uCornerRadiusPx; // corner radius in physical px
uniform float uDpr;            // effective canvas pixel ratio
uniform float uBlurRadiusPx;   // frosted diffusion disk radius in physical px
uniform float uRefractPx;      // peak bevel refraction displacement in physical px
uniform float uBevelPx;        // curved glass bevel rim width in physical px
uniform float uGrainStrength;  // pebbled frosted relief & specular intensity
uniform float uDispersion;     // bevel chromatic dispersion strength
uniform vec4 uTintColor;       // glass body tint (r, g, b, frostAlpha)
uniform vec4 uRimColor;        // specular rim tint (r, g, b, isDark 0..1)
uniform sampler2D uTexture;    // live rendered ASCII ocean backdrop (WebGL Y-up)

out vec4 fragColor;

// Pure multiply-fract hashes (deterministic across Metal, Vulkan, GLES, WebGL2).
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec3 hash32(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yxz + 33.33);
  return fract((p3.xxy + p3.yzz) * p3.zyx);
}

// Interleaved Gradient Noise (Jimenez, SIGGRAPH 2014): blue-noise per-pixel rotation.
float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

// Fast C2 quintic value noise (used for organic domain warp).
float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// C2-continuous quintic value noise returning vec3(value, dVal/dx, dVal/dy).
vec3 valueNoiseD(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);

  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));

  float k1 = b - a;
  float k2 = c - a;
  float k3 = a - b - c + d;

  float val = a + k1 * u.x + k2 * u.y + k3 * u.x * u.y;
  vec2 grad = du * vec2(k1 + k3 * u.y, k2 + k3 * u.x);
  return vec3(val, grad);
}

// Non-axis-aligned octave rotation matrix & its exact transpose.
const mat2 kOctaveRot = mat2(
   0.80,  0.60,
  -0.60,  0.80
);

const mat2 kOctaveRotT = mat2(
   0.80, -0.60,
   0.60,  0.80
);

// 72 deg rotation matrix for 5-tap inner ring.
const mat2 kRot5 = mat2(
   0.30901699,  0.95105652,
  -0.95105652,  0.30901699
);

// 45 deg rotation matrix for 8-tap outer ring.
const mat2 kRot8 = mat2(
   0.70710678,  0.70710678,
  -0.70710678,  0.70710678
);

// Sample the live WebGL2 backdrop texture using top-left-origin normalized UVs.
vec3 sampleBackdrop(vec2 topLeftUv) {
  return texture(uTexture, vec2(topLeftUv.x, 1.0 - topLeftUv.y)).rgb;
}

// Domain-warped cast-pebbled frosted glass heightfield & analytical slope.
// Models a satin-frosted cast glass sheet with organic pressed dimples/pebbles and
// smooth continuous contour shoulders (Nashiji / hammered frosted glass).
// Returns vec4(gradX, gradY, dimpleMask01, crispRimMask01).
vec4 castPebbleSurface(vec2 lp) {
  // Primary organic pressed-glass pitch (~5.4 x 6.4 logical px) with subtle vertical
  // rolled-glass anisotropy matching cast textured glass sheets.
  vec2 q0 = lp * vec2(0.185, 0.155);

  // Smooth two-axis domain warp deforms circular droplets into irregular organic pebbles.
  float wA = valueNoise(q0 * 0.72 + vec2(17.3, 9.1));
  float wB = valueNoise(q0 * 0.72 + vec2(43.7, 28.4));
  vec2 warp = (vec2(wA, wB) - 0.5) * 0.98;
  vec2 q = q0 + warp;

  // Primary layer: smooth 3x3 metaball/droplet sum on warped coordinates.
  vec2 cell = floor(q);
  vec2 frac = fract(q);
  float sumH = 0.0;
  vec2 sumG = vec2(0.0);

  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      vec2 nb = vec2(float(dx), float(dy));
      vec3 rnd = hash32(cell + nb);
      vec2 center = nb + 0.13 + 0.74 * rnd.xy;
      vec2 diff = frac - center;
      float r2 = dot(diff, diff);
      float rad = 0.34 + 0.34 * rnd.z;
      float invRad2 = 1.0 / (rad * rad);
      float t = max(1.0 - r2 * invRad2, 0.0);
      float t2 = t * t;
      sumH += t2 * t;
      sumG += (-6.0 * t2 * invRad2) * diff;
    }
  }

  // Sculpt crisp, continuous, Nyquist-safe contour shoulders around every pebble island.
  float lo = 0.14;
  float hi = 0.46;
  float u = clamp((sumH - lo) / (hi - lo), 0.0, 1.0);
  float primaryH = u * u * (3.0 - 2.0 * u);
  float dPrimary = (6.0 * u * (1.0 - u)) / (hi - lo);
  vec2 primaryG = sumG * (0.24 + 0.50 * dPrimary);

  // Secondary layer: finer rotated organic micro-dimples (~3.2 logical px).
  vec2 qFine = kOctaveRot * (lp * 0.31) + warp * 1.25;
  vec3 f1 = valueNoiseD(qFine);
  vec2 fineRawG = kOctaveRotT * f1.yz;

  float uF = clamp((f1.x - 0.48) / 0.24, 0.0, 1.0);
  float fineH = uF * uF * (3.0 - 2.0 * uF);
  float dFine = (6.0 * uF * (1.0 - uF)) / 0.24;
  vec2 fineG = fineRawG * (0.18 + 0.34 * dFine);

  // Medium rolled-glass sheet wave (~11.5 logical px) organically warps straight lines.
  vec3 sheetW = valueNoiseD(kOctaveRot * (lp * 0.085) + vec2(5.2, 13.8));
  vec2 sheetG = kOctaveRotT * sheetW.yz;

  vec2 totalGrad = primaryG * 0.56 + fineG * 0.36 + sheetG * 0.48;
  float dimpleMask = clamp(primaryH * 0.72 + fineH * 0.28, 0.0, 1.0);
  float rimPeak = clamp(max(dPrimary * 0.24, dFine * 0.15), 0.0, 1.0);
  return vec4(totalGrad, dimpleMask, rimPeak);
}

void main() {
  vec2 texSize = max(uSize, vec2(1.0));
  vec2 invTexSize = 1.0 / texSize;
  // Convert WebGL bottom-left gl_FragCoord to top-left pixel space matching fallo/shaders.
  vec2 fragCoord = vec2(gl_FragCoord.x, texSize.y - gl_FragCoord.y);

  vec2 regionSize = max(uRegionSizePx, vec2(1.0));
  vec2 halfSize = regionSize * 0.5;
  float dpr = max(uDpr, 1.0);
  float isDark = clamp(uRimColor.a, 0.0, 1.0);

  vec2 centerPx = uRegionOriginPx + halfSize;
  vec2 p = fragCoord - centerPx;
  vec2 lp = p / dpr;

  // Exact rounded-box SDF in physical pixels.
  float minHalf = min(halfSize.x, halfSize.y);
  float radius = clamp(uCornerRadiusPx, 0.0, minHalf);
  vec2 boxInner = max(halfSize - vec2(radius), vec2(0.0));
  vec2 q = abs(p) - boxInner;
  float sd = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - radius;

  // Smooth analytical subpixel anti-aliasing along the rounded glass silhouette.
  float shapeAlpha = smoothstep(0.75, -0.75, sd);
  if (shapeAlpha <= 0.001) {
    discard;
  }

  // Analytical outward unit normal (C1 continuous around the curved bevel).
  vec2 sgn = mix(vec2(-1.0), vec2(1.0), step(vec2(0.0), p));
  vec2 nAbs;
  if (q.x > 0.0 && q.y > 0.0) {
    nAbs = q / max(length(q), 0.0001);
  } else if (q.x > q.y) {
    nAbs = vec2(1.0, 0.0);
  } else {
    nAbs = vec2(0.0, 1.0);
  }
  vec2 normal = nAbs * sgn;

  // Bevel rim coordinates: edgeT = 0 in flat interior, 1 at outer glass boundary.
  float distIn = max(-sd, 0.0);
  float bevelPx = clamp(uBevelPx, 1.0, minHalf * 0.72);
  float insideMask = 1.0 - smoothstep(0.0, 1.5 * dpr, sd);
  float edgeT = clamp(1.0 - distIn / bevelPx, 0.0, 1.0) * insideMask;
  float rimProfile = edgeT * edgeT;
  float rimSteep = rimProfile * edgeT;
  float rimUltra = rimSteep * edgeT;

  // Evaluate cast pebbled frosted surface relief & analytical gradient in logical px.
  vec4 pebble = castPebbleSurface(lp);
  vec2 pebbleGrad = pebble.xy;
  float dimpleMask = pebble.z;
  float rimPeak = pebble.w;

  // Normalize relief intensity relative to regular glass (0.052 baseline).
  float reliefScale = clamp(uGrainStrength / 0.052, 0.45, 1.65);

  float compactScale = clamp(minHalf / (14.0 * dpr), 0.45, 1.0);
  // Calm pebbled roughness across the polished curved outer bevel so optical lens
  // bending & chromatic dispersion read with crystal clarity along the rim.
  float pebbleEdgeAtten = (1.0 - 0.62 * rimProfile) * compactScale;

  // Smooth bounded slope & 3D surface normal.
  float gradMag = length(pebbleGrad);
  vec2 clampedGrad = pebbleGrad / (1.0 + 0.44 * gradMag);
  vec3 surfNormal = normalize(vec3(-clampedGrad * (0.88 * reliefScale), 1.0));

  // Snell-inspired optical refraction:
  //   1. Strong local pebble micro-lens displacement shatters background ASCII & waves
  //      into organic dappled flecks across the frosted surface.
  //   2. Curved cut-glass bevel lens refraction + subtle macro convex dome bending.
  float refractScale = clamp(minHalf / max(uBevelPx, 1.0), 0.40, 1.0);
  float effectiveRefractPx = uRefractPx * refractScale;
  vec2 normP = p / max(halfSize, vec2(1.0));
  vec2 bevelRefractPx = -normal * (effectiveRefractPx * (0.26 * rimProfile + 0.74 * rimSteep));
  vec2 domeRefractPx = -normP * (effectiveRefractPx * 0.085);
  vec2 pebbleRefractPx = -clampedGrad * (dpr * 13.8 * reliefScale * pebbleEdgeAtten);

  vec2 uvMin = invTexSize * 0.5;
  vec2 uvMax = vec2(1.0) - uvMin;
  vec2 crispUv = clamp(
    (fragCoord + bevelRefractPx + domeRefractPx + pebbleRefractPx) * invTexSize,
    uvMin,
    uvMax
  );
  vec2 softUv = clamp(
    (fragCoord + bevelRefractPx + domeRefractPx + pebbleRefractPx * 0.52) * invTexSize,
    uvMin,
    uvMax
  );

  // Two-lobe physical frosted patterned glass transmission in 14 taps:
  //   - Core refracted lobe (1 center + 5 tight inner taps around crispUv)
  //   - Wide satin frost lobe (8 outer taps around softUv)
  // Tighten blur smoothly into the polished curved bevel so refracted lines bend crisply.
  float blurPx = max(uBlurRadiusPx * (1.0 - 0.80 * rimProfile), dpr * 0.55);
  vec2 coreBlurUv = vec2(max(blurPx * 0.13, dpr * 0.55)) * invTexSize;
  vec2 wideBlurUv = vec2(blurPx * 0.96) * invTexSize;

  float noiseRot = ign(floor(p + vec2(1024.0)));
  float phi = 6.2831853 * noiseRot;
  float radialJitter = 0.88 + 0.24 * fract(noiseRot * 7.31);
  vec2 dirInner = vec2(cos(phi), sin(phi)) * radialJitter;
  vec2 dirOuter = vec2(cos(phi + 0.3926991), sin(phi + 0.3926991)) * radialJitter;

  vec3 coreLobe = sampleBackdrop(crispUv) * 0.25;
  for (int i = 0; i < 5; i++) {
    vec2 sp = clamp(crispUv + dirInner * coreBlurUv, uvMin, uvMax);
    coreLobe += sampleBackdrop(sp) * 0.15;
    dirInner = kRot5 * dirInner;
  }

  vec3 wideLobe = vec3(0.0);
  for (int i = 0; i < 8; i++) {
    vec2 sp = clamp(softUv + dirOuter * wideBlurUv, uvMin, uvMax);
    wideLobe += sampleBackdrop(sp) * 0.125;
    dirOuter = kRot8 * dirOuter;
  }

  // Calm satin frost fills flat valleys while crisp refracted dappled patches gleam
  // through each pressed dimple, shoulder, and curved optical bevel.
  float blurCalm = clamp(1.16 - 0.024 * (uBlurRadiusPx / dpr), 0.64, 1.0);
  float baseCrisp = mix(0.44, 0.41, isDark) * blurCalm;
  float interiorCrisp = clamp(
    baseCrisp + 0.28 * dimpleMask + 0.24 * rimPeak,
    0.30,
    0.88
  );
  float crispWeight = mix(interiorCrisp, 0.96, rimProfile * 0.82);
  vec3 frosted = mix(wideLobe, coreLobe, crispWeight);

  // Prismatic RGB chromatic dispersion confined to the curved bevel rim (0 extra taps in interior).
  if (rimProfile > 0.02 && effectiveRefractPx > 0.5) {
    float dispPx = effectiveRefractPx * uDispersion * (0.25 * rimProfile + 0.75 * rimSteep);
    vec2 dispUv = normal * (dispPx * invTexSize);
    float rSample = sampleBackdrop(clamp(crispUv + dispUv, uvMin, uvMax)).r;
    float bSample = sampleBackdrop(clamp(crispUv - dispUv, uvMin, uvMax)).b;
    float dispMix = clamp(rimProfile * mix(0.72, 0.66, isDark), 0.0, 0.72);
    frosted.r = mix(frosted.r, rSample, dispMix);
    frosted.b = mix(frosted.b, bSample, dispMix);
  }

  // Natural optical vibrance so refracted ocean & coastal colors keep glass clarity.
  float luma = dot(frosted, vec3(0.2126, 0.7152, 0.0722));
  vec3 vibrant = mix(vec3(luma), frosted, mix(1.20, 1.18, isDark));

  // Glass body satin frost absorption: clearer through refracting micro-lens facets and
  // polished curved bevel, frostier in flat valleys for effortless foreground readability.
  float frostMod = 1.0 - 0.17 * dimpleMask - 0.18 * rimPeak - 0.52 * rimProfile;
  float frostAlpha = clamp(uTintColor.a * frostMod, 0.0, 0.86);
  vec3 glass = mix(vibrant, uTintColor.rgb, frostAlpha);

  // Crystalline cast-glass surface lighting:
  //   - Smooth unbroken gleaming white crescent specular arcs along dimple shoulders
  //   - Delicate opposing internal-reflection glint forming partial crystalline rings
  //   - Restrained opposing micro-etch shadow along the back flank of each dimple rim
  vec3 keyLight = normalize(vec3(-0.44, -0.68, 0.59));
  vec3 bounceLight = normalize(vec3(0.50, 0.48, 0.72));
  vec3 viewDir = vec3(0.0, 0.0, 1.0);
  vec3 halfKey = normalize(keyLight + viewDir);
  vec3 halfBounce = normalize(bounceLight + viewDir);

  float ndhKey = max(dot(surfNormal, halfKey), 0.0001);
  float ndhBounce = max(dot(surfNormal, halfBounce), 0.0001);
  float grazing = max(1.0 - surfNormal.z, 0.0001);

  float rimBand = smoothstep(0.14, 0.68, rimPeak);
  float glintPrimary = pow(ndhKey, 30.0) * rimBand;
  float glintSecondary = pow(ndhBounce, 24.0) * smoothstep(0.20, 0.74, rimPeak);
  float rimSparkle = smoothstep(0.28, 0.84, rimPeak) * pow(grazing, 1.6);

  vec2 lightDir2D = normalize(vec2(-0.55, -0.835));
  float slopeLit = dot(-clampedGrad, lightDir2D);
  float microShadow = clamp(-slopeLit, 0.0, 1.2) * (0.20 + 0.80 * rimPeak);

  float reliefMask = (1.0 - 0.58 * rimProfile) * reliefScale;
  vec3 glintColor = mix(vec3(1.0), uRimColor.rgb, mix(0.08, 0.26, isDark));

  float totalGlint = min(
    (glintPrimary * mix(0.48, 0.28, isDark) +
      glintSecondary * mix(0.22, 0.14, isDark) +
      rimSparkle * mix(0.16, 0.10, isDark)) * reliefMask,
    mix(0.48, 0.28, isDark)
  );
  glass -= vec3(microShadow * mix(0.072, 0.048, isDark) * reliefMask);
  glass += glintColor * totalGlint;

  // Refined cut-glass outer bevel lighting:
  //   - Crisp top-left glass edge catchlight
  //   - Delicate bottom-right internal reflection
  //   - Subtle inner bevel refraction band & grazing Fresnel rim glow
  float keyAlign = max(dot(normal, lightDir2D), 0.0001);
  float bounceAlign = max(dot(-normal, lightDir2D), 0.0001);

  float crispEdge = smoothstep(max(1.0 - (1.8 * dpr) / bevelPx, 0.76), 0.995, edgeT);
  float softBevel = smoothstep(0.36, 0.94, edgeT);
  float innerBevelGlow = smoothstep(0.22, 0.62, edgeT) * (1.0 - smoothstep(0.68, 0.96, edgeT));
  float fresnel = rimUltra;

  float specKey = pow(keyAlign, 2.0) * (0.78 * crispEdge + 0.22 * softBevel);
  float specBounce = pow(bounceAlign, 2.4) * (0.70 * crispEdge + 0.30 * softBevel);

  float bevelShadow = (0.35 + 0.65 * bounceAlign) * softBevel * (1.0 - crispEdge) *
      mix(0.056, 0.046, isDark);
  glass -= vec3(bevelShadow);

  vec3 rimTint = uRimColor.rgb;
  glass += rimTint * (
    specKey * mix(0.50, 0.38, isDark) +
    specBounce * mix(0.24, 0.18, isDark) +
    innerBevelGlow * (0.45 + 0.55 * keyAlign) * mix(0.075, 0.055, isDark) +
    fresnel * mix(0.14, 0.10, isDark)
  );

  // Subtle vertical ambient sheen across the glass sheet.
  float verticalSheen = clamp(-normP.y, -1.0, 1.0) * mix(0.016, 0.012, isDark);
  glass += vec3(verticalSheen);

  fragColor = vec4(clamp(glass, 0.0, 1.0), shapeAlpha);
}
`;
