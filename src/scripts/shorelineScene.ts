import {
  Mesh,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  Vector2,
  WebGLRenderer,
} from 'three';

const LOOP_DURATION_SEC = 16.0;
const MAX_SOURCE_DIM = 800;
const MAX_SOURCE_DPR = 1.15;

const SHORELINE_VERT = /* glsl */ `
  precision highp float;

  uniform float uPhase; // 0 .. 2*PI strictly periodic loop phase
  uniform float uTime01; // 0 .. 1 loop progress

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

    float waterLift = (w1 + w2 + w3) * seaMask;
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

  uniform float uPhase;          // 0 .. 2*PI strictly periodic
  uniform float uTime01;         // 0 .. 1 strictly periodic
  uniform float uTheme;          // 0.0 = light sunlit day, 1.0 = dark moonlit night
  uniform vec2 uPointerXZ;       // world XZ of pointer ripple
  uniform float uPointerStrength;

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

    // Subtle interactive cursor ripple on the open sea.
    float ptrRipple = 0.0;
    vec2 ptrGrad = vec2(0.0);
    if (uPointerStrength > 0.005 && shoreD > -0.3) {
      vec2 pd = xz - uPointerXZ;
      float pr2 = dot(pd, pd);
      float pr = sqrt(pr2 + 1e-4);
      float pEnv = exp(-pr2 * 0.38) * uPointerStrength * smoothstep(-0.3, 0.5, shoreD);
      float pArg = pr * 4.4 - 6.0 * uPhase;
      ptrRipple = sin(pArg) * 0.08 * pEnv;
      ptrGrad = (pd / pr) * (cos(pArg) * 0.35 * pEnv);
    }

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
      ptrRipple;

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

    vec2 worldGrad = nSea * gradAcross + tShore * gradAlong + ptrGrad;
    vec3 waterNormal = normalize(vec3(-worldGrad.x, 1.0, -worldGrad.y));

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
    float waterlineD = 0.22 - swashReach * 1.62 + scallop * 0.52;
    float waterDepth = shoreD - waterlineD;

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

    // Darken deep troughs & brighten sunlit/moonlit forward faces.
    water *= mix(0.76, 1.18, swellShade);

    // Translucent backlit turquoise subsurface glow inside steep shoaling crests.
    float sss = pow(clamp(waveH * 1.15 - 0.15, 0.0, 1.0), 1.8) * (0.45 + 0.55 * shoalEnv);
    water = mix(water, cCrestGlow, clamp(sss * mix(0.68, 0.56, uTheme), 0.0, 0.78));

    // Grazing sky reflection & crisp specular glints dancing along wave crests.
    water = mix(water, cSkyRefl, clamp(fresnel * mix(0.30, 0.34, uTheme), 0.0, 0.40));
    float spec = pow(ndh, mix(54.0, 68.0, uTheme)) * smoothstep(0.0, 1.1, waterDepth);
    water += cSpec * min(spec * mix(0.58, 0.64, uTheme), 0.55);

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

    float waterFoam = clamp(
      breakerLip * 0.94 +
      breakerTrail * 0.55 +
      openCaps +
      swashFrontBead * 0.96 +
      swashLace * 0.68,
      0.0,
      1.0
    );

    // Apply foam onto water surface with subtle shadow under the curling lip.
    float foamShadow = smoothstep(0.42, 0.75, breakerLip + swashFrontBead) * 0.12;
    water *= (1.0 - foamShadow);
    water = mix(water, cFoam, waterFoam * mix(0.95, 0.86, uTheme));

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

export interface ShorelineSceneController {
  readonly canvas: HTMLCanvasElement;
  setTheme(isDark: boolean, instant?: boolean): void;
  setReducedMotion(reduced: boolean): void;
  resize(): void;
  step(dtSeconds: number): void;
  render(): void;
  destroy(): void;
}

export function createShorelineScene(
  canvas: HTMLCanvasElement,
  initialDark: boolean,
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

  const uniforms = {
    uPhase: { value: 0 },
    uTime01: { value: 0 },
    uTheme: { value: initialDark ? 1.0 : 0.0 },
    uPointerXZ: { value: new Vector2(0, 0) },
    uPointerStrength: { value: 0 },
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

  let cssWidth = Math.max(1, window.innerWidth);
  let cssHeight = Math.max(1, window.innerHeight);

  // Subtle pointer wake state.
  let pointerTargetStrength = 0;
  let pointerCurrentStrength = 0;
  const pointerTargetXZ = new Vector2(0, 0);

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
  }

  function resize(): void {
    const rect = canvas.getBoundingClientRect();
    cssWidth = Math.max(1, rect.width || window.innerWidth);
    cssHeight = Math.max(1, rect.height || window.innerHeight);

    const dpr = Math.min(window.devicePixelRatio || 1, MAX_SOURCE_DPR);
    let targetW = Math.max(240, Math.round(cssWidth * dpr));
    let targetH = Math.max(180, Math.round(cssHeight * dpr));

    const longSide = Math.max(targetW, targetH);
    if (longSide > MAX_SOURCE_DIM) {
      const scale = MAX_SOURCE_DIM / longSide;
      targetW = Math.max(240, Math.round(targetW * scale));
      targetH = Math.max(180, Math.round(targetH * scale));
    }

    renderer.setPixelRatio(1);
    renderer.setSize(targetW, targetH, false);
    updateCameraForAspect(cssWidth / cssHeight);
  }

  function onPointerMove(e: PointerEvent): void {
    const nx = (e.clientX / Math.max(cssWidth, 1)) * 2 - 1;
    const ny = (e.clientY / Math.max(cssHeight, 1)) * 2 - 1;
    // Approximate ground-plane projection for lightweight ripple feedback.
    pointerTargetXZ.set(nx * 6.8, ny * 4.8);
    pointerTargetStrength = 0.85;
  }

  function onPointerLeave(): void {
    pointerTargetStrength = 0;
  }

  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('pointerleave', onPointerLeave, { passive: true });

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
    resize,
    step(dtSeconds: number): void {
      const dt = Math.min(Math.max(dtSeconds, 0), 0.05);
      simTime = (simTime + dt * (reducedMotion ? 0.25 : 1.0)) % LOOP_DURATION_SEC;

      const t01 = simTime / LOOP_DURATION_SEC;
      uniforms.uTime01.value = t01;
      uniforms.uPhase.value = t01 * Math.PI * 2;

      const themeRate = 1.0 - Math.exp(-dt * 6.5);
      themeCurrent += (themeTarget - themeCurrent) * themeRate;
      if (Math.abs(themeCurrent - themeTarget) < 0.0005) {
        themeCurrent = themeTarget;
      }
      uniforms.uTheme.value = themeCurrent;

      const ptrRate = 1.0 - Math.exp(-dt * 7.0);
      uniforms.uPointerXZ.value.lerp(pointerTargetXZ, ptrRate);
      pointerCurrentStrength += (pointerTargetStrength - pointerCurrentStrength) * (1.0 - Math.exp(-dt * 3.5));
      pointerTargetStrength *= Math.exp(-dt * 2.2);
      uniforms.uPointerStrength.value = pointerCurrentStrength;
    },
    render(): void {
      renderer.render(scene, camera);
    },
    destroy(): void {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerleave', onPointerLeave);
      geometry.dispose();
      material.dispose();
      renderer.dispose();
    },
  };
}
