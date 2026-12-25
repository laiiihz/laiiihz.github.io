import {
  Mesh,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  Vector2,
  Vector3,
  Vector4,
  WebGLRenderer,
} from 'three';

const LOOP_DURATION_SEC = 16.0;
const MAX_SOURCE_DIM = 800;
const MAX_SOURCE_DPR = 1.15;
const MOBILE_MAX_SOURCE_DIM = 640;
const MOBILE_MAX_SOURCE_DPR = 1.0;

const MAX_RIPPLES = 10;
const MAX_TOUCHES = 4;
const RIPPLE_MAX_AGE_SEC = 3.4;

const SHORELINE_VERT = /* glsl */ `
  precision highp float;

  uniform float uPhase; // 0 .. 2*PI strictly periodic loop phase
  uniform float uTime01; // 0 .. 1 loop progress
  uniform vec4 uRipplesPosAge[${MAX_RIPPLES}];   // (x, z, ageSec, strength)
  uniform vec4 uRipplesVelKind[${MAX_RIPPLES}];  // (dirX, dirZ, speedNorm, kind)
  uniform vec4 uTouchPoints[${MAX_TOUCHES}];     // (x, z, strength, speedNorm)

  varying vec2 vWorldXZ;
  varying float vShoreD;
  varying float vAlong;
  varying float vWaveLift;

  // Compute organic curving shoreline signed distance (>0 seaward, <0 beach).
  void coastalCoords(vec2 xz, out float shoreD, out float along) {
    // Seaward normal pointing up-left; beach curves across lower & lower-right.
    vec2 nSea = vec2(-0.34, -0.94);
    vec2 tShore = vec2(0.94, -0.34);
    along = dot(xz, tShore);
    float across = dot(xz, nSea);

    float cove =
      0.72 * sin(along * 0.22 - 0.55) +
      0.30 * cos(along * 0.48 + 1.10) +
      0.14 * sin(along * 0.92 - 0.35);

    shoreD = across + 1.55 + cove;
  }

  void main() {
    // PlaneGeometry lies in XY by default; map to horizontal XZ ground plane.
    vec3 worldPos = vec3(position.x, 0.0, -position.y);

    float shoreD;
    float along;
    coastalCoords(worldPos.xz, shoreD, along);

    // Gently sloping coastal beach/seabed height profile.
    float bedH = clamp(-shoreD * 0.14, -0.85, 0.72);

    // Shoaling nonlinear phase coordinate compresses wave spacing near shore.
    float sPos = max(shoreD + 0.65, 0.0);
    float sPhase = shoreD + 1.22 * log(1.0 + sPos);

    // Slight organic refraction along the curving coastline.
    float frontBend =
      0.28 * sin(along * 0.38 + 0.45) +
      0.13 * cos(along * 0.82 - 1.15);

    // Strictly periodic wave trains (integer multiples of uPhase -> seamless 16s loop).
    float setMod = 0.76 + 0.24 * sin(sPhase * 0.34 + 1.0 * uPhase);
    float p1 = sPhase * 1.44 + frontBend + 4.0 * uPhase;
    float p2 = (sPhase * 1.28 + along * 0.26) * 1.72 + 6.0 * uPhase;
    float p3 = (sPhase * 1.15 - along * 0.32) * 2.25 + 8.0 * uPhase;

    // Shoaling swell height peaks in the surf break band (shoreD ~ 0.6..3.2).
    float seaMask = smoothstep(-0.25, 0.65, shoreD);
    float shoalBoost = 1.0 + 0.78 * exp(-pow((shoreD - 1.55) * 0.72, 2.0));

    // Asymmetric trochoidal crest displacement.
    float w1 = exp(sin(p1) - 1.0) * 0.38 * setMod * shoalBoost;
    float w2 = exp(sin(p2) - 1.0) * 0.15 * smoothstep(0.4, 2.6, shoreD);
    float w3 = exp(sin(p3) - 1.0) * 0.07 * smoothstep(0.8, 3.2, shoreD);

    // Interactive touch/pointer wave elevation on the mesh.
    float touchLift = 0.0;
    float interactMask = smoothstep(-1.4, 0.25, shoreD);
    if (interactMask > 0.005) {
      for (int i = 0; i < ${MAX_RIPPLES}; i++) {
        vec4 rp = uRipplesPosAge[i];
        if (rp.w <= 0.001 || rp.z < 0.0) continue;
        vec4 rv = uRipplesVelKind[i];
        vec2 d = worldPos.xz - rp.xy;
        float dist = length(d) + 1e-4;
        float radius = 0.20 + rp.z * (2.25 + rv.z * 0.75) / (1.0 + rp.z * 0.14);
        float band = 0.62 + rp.z * 0.30;
        float dr = dist - radius;
        if (abs(dr) > band * 3.0) continue;
        float env = smoothstep(0.0, 0.045, rp.z) * exp(-rp.z * 0.92) * exp(-(dr * dr) / (band * band));
        float kFreq = mix(5.6, 4.2, clamp(rp.z * 0.35, 0.0, 1.0));
        touchLift += cos(dr * kFreq - 0.65) * env * rp.w * 0.24;
      }
      for (int i = 0; i < ${MAX_TOUCHES}; i++) {
        vec4 tp = uTouchPoints[i];
        if (tp.z <= 0.005) continue;
        vec2 d = worldPos.xz - tp.xy;
        float r2 = dot(d, d);
        if (r2 > 6.0) continue;
        float r = sqrt(r2 + 1e-4);
        float dip = -exp(-r2 * 4.2) * 0.18 * tp.z;
        float collar = exp(-pow((r - 0.56) * 2.2, 2.0)) * 0.16 * tp.z;
        touchLift += dip + collar;
      }
      touchLift = clamp(touchLift, -0.35, 0.45) * interactMask;
    }

    float waterLift = (w1 + w2 + w3) * seaMask + touchLift;
    float surfaceY = max(bedH, waterLift * 0.92 - 0.05);

    // Slight horizontal Gerstner crest curl toward shore.
    float curl = cos(p1) * 0.12 * seaMask * smoothstep(4.2, 0.8, shoreD);
    worldPos.x += 0.34 * curl;
    worldPos.z += 0.94 * curl;
    worldPos.y = surfaceY;

    vWorldXZ = worldPos.xz;
    vShoreD = shoreD;
    vAlong = along;
    vWaveLift = waterLift;

    gl_Position = projectionMatrix * modelViewMatrix * vec4(worldPos, 1.0);
  }
`;

const SHORELINE_FRAG = /* glsl */ `
  precision highp float;

  uniform float uPhase;                          // 0 .. 2*PI strictly periodic
  uniform float uTime01;                         // 0 .. 1 strictly periodic
  uniform float uTheme;                          // 0.0 = light sunlit day, 1.0 = dark moonlit night
  uniform float uTouchClock;                     // continuous seconds for capillary shimmer
  uniform vec4 uRipplesPosAge[${MAX_RIPPLES}];   // (x, z, ageSec, strength)
  uniform vec4 uRipplesVelKind[${MAX_RIPPLES}];  // (dirX, dirZ, speedNorm, kind)
  uniform vec4 uTouchPoints[${MAX_TOUCHES}];     // (x, z, strength, speedNorm)

  varying vec2 vWorldXZ;
  varying float vShoreD;
  varying float vAlong;
  varying float vWaveLift;

  const float PI = 3.14159265359;
  const float TAU = 6.28318530718;

  // Deterministic multiply-fract hashes (fast, artifact-free across all GPUs).
  float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  float valueNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash12(i);
    float b = hash12(i + vec2(1.0, 0.0));
    float c = hash12(i + vec2(0.0, 1.0));
    float d = hash12(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  }

  float fbm2(vec2 p) {
    float v = valueNoise(p) * 0.65;
    p = mat2(0.80, 0.60, -0.60, 0.80) * p * 2.04 + vec2(17.3, 9.7);
    v += valueNoise(p) * 0.35;
    return v;
  }

  // Strictly seamless periodic flowing foam texture using dual half-cycle crossfade.
  float periodicFoamWeb(vec2 uv, vec2 flowDir, float cyclesPerLoop) {
    float p0 = fract(uTime01 * cyclesPerLoop);
    float p1 = fract(uTime01 * cyclesPerLoop + 0.5);

    float w0 = sin(p0 * PI);
    float w1 = sin(p1 * PI);
    float ww0 = w0 * w0;
    float ww1 = w1 * w1;

    float n0 = fbm2(uv - flowDir * (p0 * 1.9));
    float n1 = fbm2(uv - flowDir * (p1 * 1.9) + vec2(11.4, 5.2));
    float base = n0 * ww0 + n1 * ww1;

    // Fine lacy bubble web & foam filaments (sharp ridges where value crosses midtone).
    float fine0 = valueNoise(uv * 2.9 - flowDir * (p0 * 2.8) + vec2(3.1, 8.4));
    float fine1 = valueNoise(uv * 2.9 - flowDir * (p1 * 2.8) + vec2(14.7, 2.9));
    float fine = fine0 * ww0 + fine1 * ww1;
    float laceFilaments = 1.0 - abs(fine * 2.0 - 1.0);
    laceFilaments = laceFilaments * laceFilaments;

    return clamp(base * 0.56 + fine * 0.22 + laceFilaments * 0.30, 0.0, 1.0);
  }

  // Asymmetric swash run-up waveform: rapid surge up the beach, graceful pull-back.
  float swashWaveform(float phi) {
    // Warped phase gives brisk surge forward and elongated receding glide.
    float warped = phi - 0.42 * sin(phi);
    float s = 0.5 + 0.5 * sin(warped);
    return pow(s, 1.35);
  }

  void main() {
    vec2 xz = vWorldXZ;

    // Exact per-pixel coastal SDF (no vertex interpolation stepping at the waterline).
    vec2 nSea = vec2(-0.34, -0.94);
    vec2 tShore = vec2(0.94, -0.34);
    float along = dot(xz, tShore);
    float across = dot(xz, nSea);
    float cove =
      0.72 * sin(along * 0.22 - 0.55) +
      0.30 * cos(along * 0.48 + 1.10) +
      0.14 * sin(along * 0.92 - 0.35);
    float shoreD = across + 1.55 + cove;

    // Shoaling compressed wave coordinate.
    float sPos = max(shoreD + 0.65, 0.0);
    float sPhase = shoreD + 1.22 * log(1.0 + sPos);
    float frontBend =
      0.28 * sin(along * 0.38 + 0.45) +
      0.13 * cos(along * 0.82 - 1.15);

    // --- Interactive Touch & Pointer Ocean Waves (Multi-touch + Expanding Packets) ---
    float touchWaveH = 0.0;
    vec2 touchGrad = vec2(0.0);
    float touchFoamRaw = 0.0;
    float touchCrestGlow = 0.0;
    float touchSwashPush = 0.0;

    // Only evaluate near or seaward of the high-water beach line.
    if (shoreD > -2.6) {
      // 1. Expanding dispersive wave packets & directional drag wakes.
      for (int i = 0; i < ${MAX_RIPPLES}; i++) {
        vec4 rp = uRipplesPosAge[i];
        if (rp.w <= 0.001 || rp.z < 0.0) continue;

        vec4 rv = uRipplesVelKind[i];
        float age = rp.z;
        float strength = rp.w;
        float speedNorm = rv.z;
        float isWake = rv.w;

        vec2 d = xz - rp.xy;
        float dist2 = dot(d, d);
        float radius = 0.20 + age * (2.25 + speedNorm * 0.75) / (1.0 + age * 0.14);
        float band = 0.60 + age * 0.30;
        float maxReach = radius + band * 2.8;
        if (dist2 > maxReach * maxReach) continue;

        float dist = sqrt(dist2 + 1e-4);
        vec2 radDir = d / dist;
        float dr = dist - radius;

        // Directional bias for drag/swipe wakes: amplified bow wave & lateral shoulders.
        float dirBias = 1.0;
        if (speedNorm > 0.05) {
          float align = dot(radDir, rv.xy);
          float crossV = abs(radDir.x * rv.y - radDir.y * rv.x);
          dirBias = mix(
            0.72 + 0.48 * clamp(align * 0.65 + 0.5, 0.0, 1.0),
            0.55 + 0.55 * clamp(align * 0.75 + 0.35, 0.0, 1.0) + 0.35 * crossV,
            isWake
          );
        }

        float invBand2 = 1.0 / (band * band);
        float ringEnv = exp(-(dr * dr) * invBand2);
        float lifeEnv = smoothstep(0.0, 0.045, age) * exp(-age * 0.92);
        float amp = strength * lifeEnv * ringEnv * dirBias;

        // Dispersive concentric wave train inside the expanding packet.
        float kFreq = mix(5.8, 4.3, clamp(age * 0.35, 0.0, 1.0));
        float phase = dr * kFreq - 0.65;
        float cP = cos(phase);
        float sP = sin(phase);

        float h = cP * amp * 0.36;
        float dhdr = (-kFreq * sP - 2.0 * dr * invBand2 * cP) * amp * 0.32;

        touchWaveH += h;
        touchGrad += radDir * dhdr;

        // Backlit crest energy on raised ring ridges.
        touchCrestGlow += max(h, 0.0) * 1.45;

        // Aerated white splash lace on impact + frothy ring crest + lacy wake filaments.
        float splashCore = exp(-dist2 * 2.4) * exp(-age * 4.6) * strength * mix(0.46, 0.20, isWake);
        float ringCap = smoothstep(0.08, 0.30, h) * exp(-age * 0.72) * (0.58 + 0.24 * speedNorm);
        float wakeTrail = isWake * exp(-dist2 * 1.75) * exp(-age * 2.1) * strength * (0.22 + 0.24 * speedNorm);
        touchFoamRaw += splashCore + ringCap + wakeTrail;

        // Local swash surge push when tapping or swiping toward the shoreline.
        float shoreProx = exp(-dist2 * 0.22) * smoothstep(3.2, 0.0, shoreD);
        if (shoreProx > 0.01) {
          float shoreward = speedNorm > 0.05 ? dot(rv.xy, -nSea) * speedNorm : 0.35;
          touchSwashPush += shoreProx * strength * lifeEnv * (0.28 + 0.68 * shoreward);
        }
      }

      // 2. Live multi-touch finger contact meniscus & instant bow collar.
      for (int i = 0; i < ${MAX_TOUCHES}; i++) {
        vec4 tp = uTouchPoints[i];
        if (tp.z <= 0.005) continue;

        vec2 d = xz - tp.xy;
        float r2 = dot(d, d);
        if (r2 > 9.0) continue;

        float r = sqrt(r2 + 1e-4);
        vec2 radDir = d / r;

        float dipEnv = exp(-r2 * 4.2);
        float dip = -dipEnv * 0.26 * tp.z;

        float collarDelta = r - 0.56;
        float collarEnv = exp(-collarDelta * collarDelta * 5.2);
        float collar = collarEnv * (0.30 + 0.22 * tp.w) * tp.z;

        float shimEnv = exp(-r2 * 1.05);
        float shimArg = r * 7.2 - uTouchClock * 9.5;
        float shimmer = sin(shimArg) * shimEnv * 0.12 * tp.z;

        touchWaveH += dip + collar + shimmer;

        float dDip = 8.4 * r * dipEnv * 0.26 * tp.z;
        float dCollar = -10.4 * collarDelta * collar;
        float dShim = cos(shimArg) * 7.2 * shimEnv * 0.12 * tp.z;
        touchGrad += radDir * (dDip + dCollar + dShim);

        // Tactile frothy bow collar around the indented fingertip meniscus.
        float foamRing = exp(-pow((r - 0.46) * 3.1, 2.0)) * (0.30 + 0.28 * tp.w) * tp.z;
        touchFoamRaw += foamRing;
        touchCrestGlow += max(collar, 0.0) * 1.25;
        touchSwashPush += exp(-r2 * 0.42) * smoothstep(2.4, -0.4, shoreD) * tp.z * 0.36;
      }
    }

    // --- Swash Run-up & Backwash on the Curving Shoreline ---
    // Organic scalloped swash tongues along the beach.
    float scallop =
      0.24 * sin(along * 0.95 + 0.4) +
      0.13 * cos(along * 2.15 - 0.9) +
      0.06 * sin(along * 4.10 + 1.7);

    // Two overlapping swash pulses driven by the 4-wave cycle + big/small set rhythm.
    float swashPhaseA = 4.0 * uPhase + frontBend * 0.92 - 0.45;
    float swashReachA = (0.85 + 0.34 * sin(1.0 * uPhase + along * 0.18)) * swashWaveform(swashPhaseA);

    float swashPhaseB = 4.0 * uPhase + frontBend * 0.85 + 2.45;
    float swashReachB = (0.52 + 0.22 * cos(1.0 * uPhase - along * 0.22)) * swashWaveform(swashPhaseB);

    float swashReach = max(swashReachA, swashReachB * 0.88);
    // Waterline position in shoreD coordinates (negative = further up the beach!).
    float waterlineD = 0.22 - swashReach * 1.62 + scallop * 0.52 - clamp(touchSwashPush, -0.32, 0.92);
    float waterDepth = shoreD - waterlineD;

    // Mask interactive water response smoothly across open ocean, surf, and active swash!
    float touchWaterMask = smoothstep(-0.14, 0.22, waterDepth);
    touchWaveH = clamp(touchWaveH, -0.65, 0.75) * touchWaterMask;
    touchGrad *= touchWaterMask;
    touchCrestGlow = clamp(touchCrestGlow, 0.0, 1.0) * touchWaterMask;

    // --- 4 Periodic Directional Wave Trains ---
    float setMod = 0.74 + 0.26 * sin(sPhase * 0.34 + 1.0 * uPhase);
    float p1 = sPhase * 1.44 + frontBend + 4.0 * uPhase;
    float p2 = (sPhase * 1.28 + along * 0.26) * 1.72 + 6.0 * uPhase;
    float p3 = (sPhase * 1.15 - along * 0.32) * 2.25 + 8.0 * uPhase;
    float p4 = (sPhase * 0.90 + along * 0.55) * 3.15 + 10.0 * uPhase;

    // Skew primary wave forward (steeper shoreward face) as it shoals.
    float shoalEnv = exp(-pow((shoreD - 1.35) * 0.68, 2.0));
    float p1Skew = p1 + 0.46 * shoalEnv * cos(p1);

    float w1 = exp(sin(p1Skew) - 1.0);
    float dw1 = w1 * cos(p1Skew) * (1.0 - 0.46 * shoalEnv * sin(p1));

    float w2 = exp(sin(p2) - 1.0);
    float dw2 = w2 * cos(p2);

    float w3 = exp(sin(p3) - 1.0);
    float dw3 = w3 * cos(p3);

    float w4 = exp(sin(p4) - 1.0);
    float dw4 = w4 * cos(p4);

    float deepFade = smoothstep(0.0, 2.2, shoreD);
    float waveH =
      w1 * 0.54 * setMod * (1.0 + 0.45 * shoalEnv) +
      w2 * 0.21 * (0.35 + 0.65 * deepFade) +
      w3 * 0.14 * deepFade +
      w4 * 0.09 * deepFade +
      touchWaveH;

    // Analytical wave slope for crisp lighting & specular glints.
    float gradAcross =
      dw1 * 0.88 * setMod * (1.0 + 0.55 * shoalEnv) +
      dw2 * 0.38 * (0.35 + 0.65 * deepFade) +
      dw3 * 0.28 * deepFade +
      dw4 * 0.20 * deepFade;
    float gradAlong =
      dw1 * 0.14 * cos(along * 0.38 + 0.45) +
      dw2 * 0.18 -
      dw3 * 0.16 +
      dw4 * 0.14;

    vec2 worldGrad = nSea * gradAcross + tShore * gradAlong + touchGrad;
    vec3 waterNormal = normalize(vec3(-worldGrad.x, 1.0, -worldGrad.y));

    // High-water wet sand envelope (persists slightly above active waterline).
    float maxReachD = 0.22 - 1.32 * 1.62 + scallop * 0.42;
    float wetSandMask = smoothstep(maxReachD - 0.42, maxReachD + 0.55, shoreD);

    // Flowing organic sea-foam lace texture.
    vec2 foamUv = vec2(along * 0.85, shoreD * 1.35) + worldGrad * 0.18;
    float foamWeb = periodicFoamWeb(foamUv, vec2(0.0, -1.0), 4.0);
    float fineSandNoise = fbm2(vec2(along * 3.8, shoreD * 4.4));

    // --- Curated Light & Dark Coastal Palettes ---
    // Light Mode: Sunlit Aegean/Pacific coast (deep sapphire -> turquoise -> ivory foam -> warm champagne sand)
    vec3 lDeep      = vec3(0.028, 0.155, 0.345);
    vec3 lMid       = vec3(0.070, 0.395, 0.600);
    vec3 lShallow   = vec3(0.195, 0.675, 0.745);
    vec3 lCrestGlow = vec3(0.560, 0.875, 0.895);
    vec3 lFoam      = vec3(0.968, 0.988, 0.996);
    vec3 lDrySand   = vec3(0.875, 0.812, 0.708);
    vec3 lWetSand   = vec3(0.525, 0.468, 0.402);
    vec3 lSkyRefl   = vec3(0.760, 0.895, 0.965);
    vec3 lSpec      = vec3(1.000, 0.975, 0.910);

    // Dark Mode: Moonlit silver coast (abyssal indigo -> nocturnal teal -> cyan glow -> obsidian wet sand)
    vec3 dDeep      = vec3(0.012, 0.032, 0.078);
    vec3 dMid       = vec3(0.032, 0.125, 0.245);
    vec3 dShallow   = vec3(0.088, 0.315, 0.440);
    vec3 dCrestGlow = vec3(0.285, 0.595, 0.725);
    vec3 dFoam      = vec3(0.845, 0.935, 0.985);
    vec3 dDrySand   = vec3(0.220, 0.258, 0.308);
    vec3 dWetSand   = vec3(0.082, 0.120, 0.175);
    vec3 dSkyRefl   = vec3(0.165, 0.305, 0.445);
    vec3 dSpec      = vec3(0.880, 0.955, 1.000);

    vec3 cDeep      = mix(lDeep,      dDeep,      uTheme);
    vec3 cMid       = mix(lMid,       dMid,       uTheme);
    vec3 cShallow   = mix(lShallow,   dShallow,   uTheme);
    vec3 cCrestGlow = mix(lCrestGlow, dCrestGlow, uTheme);
    vec3 cFoam      = mix(lFoam,      dFoam,      uTheme);
    vec3 cDrySand   = mix(lDrySand,   dDrySand,   uTheme);
    vec3 cWetSand   = mix(lWetSand,   dWetSand,   uTheme);
    vec3 cSkyRefl   = mix(lSkyRefl,   dSkyRefl,   uTheme);
    vec3 cSpec      = mix(lSpec,      dSpec,      uTheme);

    // Key sun / moon lighting vectors.
    vec3 lightDir = normalize(mix(
      vec3(-0.38, 0.76, -0.52),
      vec3(-0.30, 0.72, -0.62),
      uTheme
    ));
    vec3 viewDir = normalize(vec3(0.0, 0.85, 0.52));
    vec3 halfDir = normalize(lightDir + viewDir);

    // --- 1. Sculpted Sandy Beach & Wet Glistening Sand ---
    float sandRipple = sin(shoreD * 15.0 + along * 0.9 + fineSandNoise * 2.4) * 0.5 + 0.5;
    float drySandGrain = 0.93 + 0.08 * fineSandNoise + 0.035 * sandRipple;
    vec3 drySand = cDrySand * drySandGrain;

    // Wet glistening sand near the swash zone reflects sky and catches bright specular sheen.
    vec3 wetSandBase = mix(drySand, cWetSand * (0.90 + 0.14 * fineSandNoise), wetSandMask * 0.90);
    float wetSheen = wetSandMask * pow(clamp(1.0 - max(dot(vec3(0.0, 1.0, 0.0), viewDir), 0.0), 0.0, 1.0), 1.35);
    wetSandBase = mix(wetSandBase, cSkyRefl, wetSheen * mix(0.36, 0.30, uTheme));

    // Subtle sunlit/moonlit tidal strand line right at the high-water wet boundary.
    float strandLine = exp(-pow((shoreD - maxReachD) * 4.5, 2.0)) * (0.45 + 0.55 * fineSandNoise);
    vec3 beachColor = wetSandBase * (1.0 - strandLine * 0.08);

    // --- 2. Ocean Body Shading (Bathymetry + Subsurface Scattering + Specular) ---
    float ndotl = clamp(dot(waterNormal, lightDir), 0.0, 1.0);
    float ndh = max(dot(waterNormal, halfDir), 0.0);
    float fresnel = pow(1.0 - max(dot(waterNormal, viewDir), 0.0), 3.4);

    // Depth-driven bathymetry color transition: shallow turquoise -> mid azure -> deep cobalt.
    float depthT = smoothstep(-0.15, 5.2, shoreD);
    float swellShade = clamp(waveH * 0.65 + ndotl * 0.42 - 0.10, 0.0, 1.0);

    vec3 water = mix(cShallow, cMid, smoothstep(0.08, 0.52, depthT));
    water = mix(water, cDeep, smoothstep(0.42, 0.95, depthT));

    // Darken deep troughs (and interactive wave troughs for crisp light-mode ASCII contrast).
    float troughShade = clamp(-touchWaveH * 0.72, 0.0, 0.38);
    water *= mix(0.76, 1.18, swellShade) * (1.0 - troughShade);

    // Translucent backlit turquoise subsurface glow inside steep shoaling & interactive crests.
    float sss = pow(clamp(waveH * 1.15 - 0.15, 0.0, 1.0), 1.8) * (0.45 + 0.55 * shoalEnv);
    float combinedGlow = clamp(
      sss * mix(0.68, 0.56, uTheme) + touchCrestGlow * mix(0.46, 0.64, uTheme),
      0.0,
      0.86
    );
    water = mix(water, cCrestGlow, combinedGlow);

    // Grazing sky reflection & crisp specular glints dancing along wave crests & touch ripples.
    water = mix(water, cSkyRefl, clamp(fresnel * mix(0.30, 0.34, uTheme), 0.0, 0.40));
    float spec = pow(ndh, mix(54.0, 68.0, uTheme)) * smoothstep(0.0, 1.1, waterDepth);
    float touchSpec = pow(ndh, mix(24.0, 28.0, uTheme)) * clamp(length(touchGrad) * 0.85, 0.0, 1.0);
    water += cSpec * min(spec * mix(0.58, 0.64, uTheme) + touchSpec * mix(0.32, 0.56, uTheme), 0.75);

    // --- 3. Breaking Surf Rollers + Advancing Foam Lip + Receding Lacy Backwash ---
    // (a) Breaking wave whitecaps in the shoaling zone (shoreD ~ 0.4..3.0).
    float breakZone = smoothstep(-0.1, 0.75, shoreD) * smoothstep(4.6, 1.4, shoreD);
    float breakerSignal = w1 * setMod * (0.72 + 0.52 * shoalEnv) + (foamWeb - 0.46) * 0.34;
    float breakerLip = smoothstep(0.56, 0.74, breakerSignal) * breakZone;
    float breakerTrail = smoothstep(0.36, 0.68, breakerSignal) * smoothstep(0.42, 0.76, foamWeb) * breakZone;

    // (b) Distant open-ocean wind whitecaps.
    float openCaps = smoothstep(0.66, 0.86, waveH + (foamWeb - 0.5) * 0.25) * smoothstep(2.4, 5.2, shoreD) * 0.55;

    // (c) Crisp curving white foam bead right on the leading edge of the swash tongue.
    float swashEdge = exp(-pow((waterDepth - 0.06) * 8.2, 2.0)) * smoothstep(-0.03, 0.04, waterDepth);
    float swashFrontBead = swashEdge * (0.76 + 0.32 * foamWeb);

    // (d) Translucent frothy lace trailing behind the swash front & retreating backwash.
    float swashBody = smoothstep(0.0, 0.14, waterDepth) * smoothstep(2.05, 0.16, waterDepth);
    float swashLace = swashBody * smoothstep(0.38, 0.74, foamWeb + (0.24 - waterDepth * 0.13));

    // (e) Secondary retreating foam ribbon left behind on wet sand by the previous surge.
    float prevWaveD = waterlineD - 0.48;
    float retreatingLace =
      exp(-pow((shoreD - prevWaveD) * 3.2, 2.0)) *
      smoothstep(0.46, 0.78, foamWeb) *
      wetSandMask *
      (1.0 - smoothstep(-0.02, 0.12, waterDepth)) *
      0.42;

    // (f) Interactive splash & churning wake foam sculpted with natural bubble lace.
    // Soft exponential compression prevents overlapping rapid drags from clipping into flat white.
    float compressedFoam = 1.0 - exp(-max(touchFoamRaw, 0.0) * 1.15);
    float touchFoam =
      compressedFoam *
      (0.32 + 0.68 * smoothstep(0.26, 0.78, foamWeb)) *
      touchWaterMask;

    float waterFoam = clamp(
      breakerLip * 0.94 +
      breakerTrail * 0.55 +
      openCaps +
      swashFrontBead * 0.96 +
      swashLace * 0.68 +
      touchFoam * 0.92,
      0.0,
      1.0
    );

    // Apply foam onto water surface with subtle shadow under the curling lip.
    float foamShadow = smoothstep(0.42, 0.75, breakerLip + swashFrontBead + touchFoam * 0.45) * 0.12;
    water *= (1.0 - foamShadow);
    water = mix(water, cFoam, waterFoam * mix(0.95, 0.88, uTheme));

    // --- 4. Composite Translucent Shallow Water & Swash Sheet Over Beach ---
    // Thin swash water becomes semi-transparent right near the edge so wet sand shows through!
    float waterCoverage = smoothstep(-0.03, 0.06, waterDepth);
    float waterOpacity = clamp(smoothstep(0.0, 0.65, waterDepth) * 0.82 + waterFoam * 0.88 + 0.18, 0.0, 1.0) * waterCoverage;
    vec3 color = mix(beachColor, water, waterOpacity);

    // Add delicate lingering backwash foam lace on damp sand behind retreating waves.
    color = mix(color, cFoam, retreatingLace * mix(0.85, 0.72, uTheme));

    // Gentle sunlit/moonlit atmospheric horizon haze at far top edge.
    float farHaze = smoothstep(4.2, 10.5, shoreD);
    color = mix(color, cSkyRefl, farHaze * farHaze * mix(0.36, 0.28, uTheme));

    gl_FragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
  }
`;

export interface ShorelineSceneOptions {
  /** Called whenever a user touch/pointer interaction emits or updates a wave. */
  onInteraction?: () => void;
}

export interface ShorelineSceneController {
  readonly canvas: HTMLCanvasElement;
  setTheme(isDark: boolean, instant?: boolean): void;
  setReducedMotion(reduced: boolean): void;
  hasActiveInteraction(): boolean;
  resize(): void;
  step(dtSeconds: number): void;
  render(): void;
  destroy(): void;
}

interface RippleSlot {
  active: boolean;
  x: number;
  z: number;
  age: number;
  strength: number;
  dirX: number;
  dirZ: number;
  speedNorm: number;
  kind: number; // 0 = radial splash, 1 = directional wake
}

interface ActivePointer {
  id: number;
  pointerType: string;
  x: number;
  z: number;
  smoothX: number;
  smoothZ: number;
  vx: number;
  vz: number;
  speedNorm: number;
  strength: number;
  distSinceEmit: number;
  lastMoveMs: number;
  lastEmitMs: number;
  lastHoldPulseMs: number;
}

export function createShorelineScene(
  canvas: HTMLCanvasElement,
  initialDark: boolean,
  options?: ShorelineSceneOptions,
): ShorelineSceneController | null {
  let renderer: WebGLRenderer;
  try {
    renderer = new WebGLRenderer({
      canvas,
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });
  } catch (err) {
    console.error('[ShorelineScene] WebGL initialization failed:', err);
    return null;
  }

  const scene = new Scene();
  const camera = new PerspectiveCamera(42, 16 / 9, 0.5, 100);
  camera.position.set(0, 11.4, 6.2);
  camera.lookAt(0, 0, -0.45);
  camera.updateMatrixWorld();

  const ripplesPosAgeUniform: Vector4[] = [];
  const ripplesVelKindUniform: Vector4[] = [];
  const rippleSlots: RippleSlot[] = [];
  for (let i = 0; i < MAX_RIPPLES; i++) {
    ripplesPosAgeUniform.push(new Vector4(0, 0, -1, 0));
    ripplesVelKindUniform.push(new Vector4(0, 0, 0, 0));
    rippleSlots.push({
      active: false,
      x: 0,
      z: 0,
      age: -1,
      strength: 0,
      dirX: 0,
      dirZ: 0,
      speedNorm: 0,
      kind: 0,
    });
  }

  const touchPointsUniform: Vector4[] = [];
  for (let i = 0; i < MAX_TOUCHES; i++) {
    touchPointsUniform.push(new Vector4(0, 0, 0, 0));
  }

  const uniforms = {
    uPhase: { value: 0 },
    uTime01: { value: 0 },
    uTheme: { value: initialDark ? 1.0 : 0.0 },
    uTouchClock: { value: 0 },
    uRipplesPosAge: { value: ripplesPosAgeUniform },
    uRipplesVelKind: { value: ripplesVelKindUniform },
    uTouchPoints: { value: touchPointsUniform },
  };

  // Single unified coastal ocean + beach plane (96x72 -> ~7k vertices, 1 draw call).
  const geometry = new PlaneGeometry(46, 32, 96, 72);
  const material = new ShaderMaterial({
    vertexShader: SHORELINE_VERT,
    fragmentShader: SHORELINE_FRAG,
    uniforms,
    depthTest: false,
    depthWrite: false,
  });

  const mesh = new Mesh(geometry, material);
  scene.add(mesh);

  let themeTarget = initialDark ? 1.0 : 0.0;
  let themeCurrent = themeTarget;
  let reducedMotion = false;
  let simTime = 2.4; // Start mid-wave-break for an immediately compelling first frame.
  let touchClock = 0;

  let cssWidth = Math.max(1, window.innerWidth);
  let cssHeight = Math.max(1, window.innerHeight);

  // Reusable projection scratch vectors (zero per-event allocations).
  const rayOrigin = new Vector3();
  const rayDir = new Vector3();
  const projectedXZ = new Vector2();

  // Multi-touch active contact map + hover wake state for desktop mouse.
  const activePointers = new Map<number, ActivePointer>();
  let nextRippleCursor = 0;
  let hoverLastX = 0;
  let hoverLastZ = 0;
  let hoverInitialized = false;
  let hoverDistAccum = 0;
  let hoverLastEmitMs = 0;
  let hoverStrength = 0;
  const hoverXZ = new Vector2(0, 0);

  function notifyInteraction(): void {
    options?.onInteraction?.();
  }

  function updateCameraForAspect(aspect: number): void {
    camera.aspect = aspect;
    // Frame the diagonal shoreline well across both ultrawide desktop and tall mobile screens.
    if (aspect < 0.85) {
      camera.fov = 50;
      camera.position.set(-0.6, 12.6, 6.8);
      camera.lookAt(-0.4, 0, -0.2);
    } else {
      camera.fov = 42;
      camera.position.set(0.35, 11.2, 6.1);
      camera.lookAt(0.2, 0, -0.45);
    }
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  }

  function resize(): void {
    const rect = canvas.getBoundingClientRect();
    cssWidth = Math.max(1, rect.width || window.innerWidth);
    cssHeight = Math.max(1, rect.height || window.innerHeight);

    const isCoarse = window.matchMedia('(pointer: coarse)').matches;
    const dprCap = isCoarse ? MOBILE_MAX_SOURCE_DPR : MAX_SOURCE_DPR;
    const dimCap = isCoarse ? MOBILE_MAX_SOURCE_DIM : MAX_SOURCE_DIM;

    const dpr = Math.min(window.devicePixelRatio || 1, dprCap);
    let targetW = Math.max(240, Math.round(cssWidth * dpr));
    let targetH = Math.max(180, Math.round(cssHeight * dpr));

    const longSide = Math.max(targetW, targetH);
    if (longSide > dimCap) {
      const scale = dimCap / longSide;
      targetW = Math.max(240, Math.round(targetW * scale));
      targetH = Math.max(180, Math.round(targetH * scale));
    }

    renderer.setPixelRatio(1);
    renderer.setSize(targetW, targetH, false);
    updateCameraForAspect(cssWidth / cssHeight);
  }

  function projectClientToWaterXZ(clientX: number, clientY: number, out: Vector2): boolean {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(rect.width || cssWidth, 1);
    const h = Math.max(rect.height || cssHeight, 1);
    const ndcX = ((clientX - rect.left) / w) * 2 - 1;
    const ndcY = -((clientY - rect.top) / h) * 2 + 1;

    rayOrigin.setFromMatrixPosition(camera.matrixWorld);
    rayDir.set(ndcX, ndcY, 0.5).unproject(camera).sub(rayOrigin).normalize();

    if (Math.abs(rayDir.y) < 1e-4) return false;
    const t = (0.05 - rayOrigin.y) / rayDir.y;
    if (t <= 0 || t > 90) return false;

    out.set(rayOrigin.x + rayDir.x * t, rayOrigin.z + rayDir.z * t);
    return true;
  }

  function isOnGlassPanel(target: EventTarget | null): boolean {
    return target instanceof Element && target.closest('.glass-panel') !== null;
  }

  function spawnRipple(
    x: number,
    z: number,
    dirX: number,
    dirZ: number,
    speedNorm: number,
    strength: number,
    kind: number,
  ): void {
    const gain = reducedMotion ? 0.45 : 1.0;
    const finalStrength = Math.min(1.45, Math.max(0, strength * gain));
    if (finalStrength <= 0.01) return;

    // Prefer an inactive slot first, else recycle the oldest active slot.
    let slotIdx = -1;
    let oldestIdx = nextRippleCursor;
    let oldestAge = -1;
    for (let i = 0; i < MAX_RIPPLES; i++) {
      const idx = (nextRippleCursor + i) % MAX_RIPPLES;
      const s = rippleSlots[idx];
      if (!s.active) {
        slotIdx = idx;
        break;
      }
      if (s.age > oldestAge) {
        oldestAge = s.age;
        oldestIdx = idx;
      }
    }
    if (slotIdx < 0) slotIdx = oldestIdx;
    nextRippleCursor = (slotIdx + 1) % MAX_RIPPLES;

    const slot = rippleSlots[slotIdx];
    slot.active = true;
    slot.x = x;
    slot.z = z;
    slot.age = 0.012; // Non-zero initial age so the very first rendered frame shows crisp onset.
    slot.strength = finalStrength;
    slot.dirX = dirX;
    slot.dirZ = dirZ;
    slot.speedNorm = Math.min(1, Math.max(0, speedNorm));
    slot.kind = kind;
  }

  function onPointerDown(e: PointerEvent): void {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (isOnGlassPanel(e.target)) return;
    if (!projectClientToWaterXZ(e.clientX, e.clientY, projectedXZ)) return;

    const now = performance.now();
    const isTouch = e.pointerType === 'touch' || e.pointerType === 'pen';
    const strength = isTouch ? 1.18 : 1.0;

    activePointers.set(e.pointerId, {
      id: e.pointerId,
      pointerType: e.pointerType,
      x: projectedXZ.x,
      z: projectedXZ.y,
      smoothX: projectedXZ.x,
      smoothZ: projectedXZ.y,
      vx: 0,
      vz: 0,
      speedNorm: 0,
      strength: isTouch ? 1.0 : 0.85,
      distSinceEmit: 0,
      lastMoveMs: now,
      lastEmitMs: now,
      lastHoldPulseMs: now,
    });

    spawnRipple(projectedXZ.x, projectedXZ.y, 0, 0, 0, strength, 0);
    notifyInteraction();
  }

  function onPointerMove(e: PointerEvent): void {
    const active = activePointers.get(e.pointerId);
    const now = performance.now();

    if (active) {
      if (!projectClientToWaterXZ(e.clientX, e.clientY, projectedXZ)) return;

      const dx = projectedXZ.x - active.x;
      const dz = projectedXZ.y - active.z;
      const dist = Math.hypot(dx, dz);
      const dtSec = Math.max((now - active.lastMoveMs) * 0.001, 0.008);

      active.x = projectedXZ.x;
      active.z = projectedXZ.y;
      active.lastMoveMs = now;

      if (dist > 0.01) {
        const instVx = dx / dtSec;
        const instVz = dz / dtSec;
        active.vx = active.vx * 0.45 + instVx * 0.55;
        active.vz = active.vz * 0.45 + instVz * 0.55;
        const speed = Math.hypot(active.vx, active.vz);
        active.speedNorm = Math.min(1, speed / 9.0);
        active.distSinceEmit += dist;

        const dirX = dx / dist;
        const dirZ = dz / dist;
        if (
          active.distSinceEmit >= 0.72 ||
          (now - active.lastEmitMs >= 85 && dist >= 0.18)
        ) {
          const wakeStrength = 0.72 + active.speedNorm * 0.38;
          spawnRipple(
            projectedXZ.x,
            projectedXZ.y,
            dirX,
            dirZ,
            active.speedNorm,
            wakeStrength,
            1,
          );
          active.distSinceEmit = 0;
          active.lastEmitMs = now;
          active.lastHoldPulseMs = now;
        }
      }
      notifyInteraction();
      return;
    }

    // Subtle open-water wake for desktop mouse hover (never triggered for touch).
    if (e.pointerType !== 'mouse') return;
    if (isOnGlassPanel(e.target)) {
      hoverStrength = 0;
      hoverInitialized = false;
      return;
    }
    if (!projectClientToWaterXZ(e.clientX, e.clientY, projectedXZ)) return;

    hoverXZ.copy(projectedXZ);
    hoverStrength = 0.55;

    if (!hoverInitialized) {
      hoverInitialized = true;
      hoverLastX = projectedXZ.x;
      hoverLastZ = projectedXZ.y;
      hoverDistAccum = 0;
      hoverLastEmitMs = now;
      return;
    }

    const dx = projectedXZ.x - hoverLastX;
    const dz = projectedXZ.y - hoverLastZ;
    const dist = Math.hypot(dx, dz);
    hoverLastX = projectedXZ.x;
    hoverLastZ = projectedXZ.y;
    hoverDistAccum += dist;

    if (dist > 0.02 && (hoverDistAccum >= 0.95 || now - hoverLastEmitMs >= 140)) {
      const dirX = dx / dist;
      const dirZ = dz / dist;
      spawnRipple(projectedXZ.x, projectedXZ.y, dirX, dirZ, 0.45, 0.58, 1);
      hoverDistAccum = 0;
      hoverLastEmitMs = now;
      notifyInteraction();
    }
  }

  function onPointerUp(e: PointerEvent): void {
    const active = activePointers.get(e.pointerId);
    if (!active) return;

    // Emit a lively trailing flick wave when lifting a fast-moving finger.
    const speed = Math.hypot(active.vx, active.vz);
    if (speed > 3.2 && performance.now() - active.lastMoveMs < 110) {
      const dirX = active.vx / speed;
      const dirZ = active.vz / speed;
      spawnRipple(
        active.x,
        active.z,
        dirX,
        dirZ,
        Math.min(1, speed / 9.0),
        0.95,
        1,
      );
      notifyInteraction();
    }

    activePointers.delete(e.pointerId);
  }

  function onPointerLeave(): void {
    hoverStrength = 0;
    hoverInitialized = false;
  }

  function clearActivePointers(): void {
    activePointers.clear();
    hoverStrength = 0;
    hoverInitialized = false;
  }

  function onVisibilityChange(): void {
    if (document.hidden) {
      clearActivePointers();
    }
  }

  function onContextLost(e: Event): void {
    e.preventDefault();
  }

  function hasActiveInteraction(): boolean {
    if (activePointers.size > 0 || hoverStrength > 0.02) return true;
    for (let i = 0; i < MAX_RIPPLES; i++) {
      if (rippleSlots[i].active) return true;
    }
    return false;
  }

  window.addEventListener('pointerdown', onPointerDown, { passive: true });
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('pointerup', onPointerUp, { passive: true });
  window.addEventListener('pointercancel', onPointerUp, { passive: true });
  window.addEventListener('pointerleave', onPointerLeave, { passive: true });
  window.addEventListener('blur', clearActivePointers);
  document.addEventListener('visibilitychange', onVisibilityChange);
  canvas.addEventListener('webglcontextlost', onContextLost);

  resize();

  return {
    canvas,
    setTheme(isDark: boolean, instant = false): void {
      themeTarget = isDark ? 1.0 : 0.0;
      if (instant) {
        themeCurrent = themeTarget;
        uniforms.uTheme.value = themeCurrent;
      }
    },
    setReducedMotion(reduced: boolean): void {
      reducedMotion = reduced;
    },
    hasActiveInteraction,
    resize,
    step(dtSeconds: number): void {
      const dt = Math.min(Math.max(dtSeconds, 0), 0.12);
      const motionScale = reducedMotion ? 0.25 : 1.0;
      simTime = (simTime + dt * motionScale) % LOOP_DURATION_SEC;
      touchClock = (touchClock + dt * (reducedMotion ? 0.45 : 1.0)) % (Math.PI * 2000);

      const t01 = simTime / LOOP_DURATION_SEC;
      uniforms.uTime01.value = t01;
      uniforms.uPhase.value = t01 * Math.PI * 2;
      uniforms.uTouchClock.value = touchClock;

      const themeRate = 1.0 - Math.exp(-dt * 6.5);
      themeCurrent += (themeTarget - themeCurrent) * themeRate;
      if (Math.abs(themeCurrent - themeTarget) < 0.0005) {
        themeCurrent = themeTarget;
      }
      uniforms.uTheme.value = themeCurrent;

      // Step active ripples and sync GPU uniform arrays.
      const rippleDt = dt * (reducedMotion ? 0.75 : 1.0);
      for (let i = 0; i < MAX_RIPPLES; i++) {
        const s = rippleSlots[i];
        if (!s.active) {
          ripplesPosAgeUniform[i].set(0, 0, -1, 0);
          continue;
        }
        s.age += rippleDt;
        if (s.age >= RIPPLE_MAX_AGE_SEC) {
          s.active = false;
          s.age = -1;
          s.strength = 0;
          ripplesPosAgeUniform[i].set(0, 0, -1, 0);
          continue;
        }
        ripplesPosAgeUniform[i].set(s.x, s.z, s.age, s.strength);
        ripplesVelKindUniform[i].set(s.dirX, s.dirZ, s.speedNorm, s.kind);
      }

      // Update live multi-touch finger contacts + gentle stationary hold rings.
      const now = performance.now();
      const followRate = 1.0 - Math.exp(-dt * 18.0);
      const speedDecay = Math.exp(-dt * 7.5);
      let touchIdx = 0;

      for (const ptr of activePointers.values()) {
        ptr.smoothX += (ptr.x - ptr.smoothX) * followRate;
        ptr.smoothZ += (ptr.z - ptr.smoothZ) * followRate;
        ptr.vx *= speedDecay;
        ptr.vz *= speedDecay;
        ptr.speedNorm *= speedDecay;

        // While holding a finger submerged in the water, emit gentle radiating ripples.
        if (
          !reducedMotion &&
          now - ptr.lastMoveMs > 280 &&
          now - ptr.lastHoldPulseMs >= 580
        ) {
          spawnRipple(ptr.smoothX, ptr.smoothZ, 0, 0, 0, 0.72, 0);
          ptr.lastHoldPulseMs = now;
        }

        if (touchIdx < MAX_TOUCHES) {
          const gain = reducedMotion ? 0.45 : 1.0;
          touchPointsUniform[touchIdx].set(
            ptr.smoothX,
            ptr.smoothZ,
            ptr.strength * gain,
            ptr.speedNorm,
          );
          touchIdx++;
        }
      }

      // If no active touch occupies the last slot, feed gentle desktop hover contact.
      hoverStrength *= Math.exp(-dt * 3.8);
      if (hoverStrength < 0.005) hoverStrength = 0;
      if (touchIdx < MAX_TOUCHES && hoverStrength > 0.005) {
        const gain = reducedMotion ? 0.4 : 1.0;
        touchPointsUniform[touchIdx].set(
          hoverXZ.x,
          hoverXZ.y,
          hoverStrength * gain,
          0.25,
        );
        touchIdx++;
      }

      for (let i = touchIdx; i < MAX_TOUCHES; i++) {
        touchPointsUniform[i].set(0, 0, 0, 0);
      }
    },
    render(): void {
      renderer.render(scene, camera);
    },
    destroy(): void {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('pointerleave', onPointerLeave);
      window.removeEventListener('blur', clearActivePointers);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      activePointers.clear();
      geometry.dispose();
      material.dispose();
      renderer.dispose();
    },
  };
}
