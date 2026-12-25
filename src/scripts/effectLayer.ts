import {
  ASCII_CHARS,
  BAYER_4X4,
  PALETTE_MAP,
  clamp,
  computeMaskStops,
  createInitialSettings,
  luminance,
  range,
  smoothstep01,
  type EffectSettings,
  type FilterMode,
  type PaletteId,
} from './effectTypes';
import {
  FROSTED_GLASS_FRAG,
  FROSTED_GLASS_VERT,
  resolveGlassPanelOptics,
} from './frostedGlassShader';

export type EffectSourceElement =
  | HTMLImageElement
  | HTMLVideoElement
  | HTMLCanvasElement;

export interface EffectLayerOptions {
  /** Target <img>, <video>, or <canvas> asset to stylize in place. */
  source: EffectSourceElement;
  /** Optional pre-existing overlay canvas; created automatically if omitted. */
  overlayCanvas?: HTMLCanvasElement;
  /** Optional glass panel element to render with the live WebGL2 frosted + refraction pass. */
  glassPanel?: HTMLElement | null;
  /** Shared settings object mutated/read by both layer and panel. */
  settings?: EffectSettings;
  /** Initial page dark-mode flag (affects vertical mask color & stops). */
  isDarkPage?: boolean;
  /**
   * When true and source is a <canvas>, caller drives `renderFrame()` manually
   * (e.g. synchronized right after Three.js renders) instead of spawning a second RAF loop.
   */
  externalLoop?: boolean;
  /** Optional callback receiving the live un-recolored sampling canvas for Original swatch crops. */
  onThumbnailFrame?: (samplingCanvas: HTMLCanvasElement) => void;
}

const SAMPLE_LONG_SIDE = 480;
const MOBILE_SAMPLE_LONG_SIDE = 360;
const MAX_DPR = 2.0;
const MOBILE_MAX_DPR = 1.5;
const MAX_CANVAS_DIM = 2880;
const MOBILE_MAX_CANVAS_DIM = 1920;
const CROSSFADE_MS = 150;
const IMAGE_DEBOUNCE_MS = 72;
const MONO_FONT_FAMILY =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';

interface GlyphAtlasMetrics {
  fontSize: number;
  dpr: number;
  widestGlyph: number;
  atHeight: number;
  slotCssW: number;
  slotCssH: number;
  atlasCanvas: HTMLCanvasElement;
}

const FULLSCREEN_VERT = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  float x = -1.0 + float((gl_VertexID & 1) << 2);
  float y = -1.0 + float((gl_VertexID & 2) << 1);
  vUv = vec2(x, y) * 0.5 + 0.5;
  gl_Position = vec4(x, y, 0.0, 1.0);
}
`;

const ASCII_BASE_FRAG = `#version 300 es
precision highp float;

uniform sampler2D uBaseTex;
uniform vec2 uUvOffset;
uniform vec2 uUvScale;
uniform vec3 uMaskColor;
uniform vec3 uMaskStops; // top, 42%, bottom (0..1)

in vec2 vUv;
out vec4 fragColor;

float evalMask(float y, vec3 stops) {
  if (y <= 0.42) {
    return mix(stops.x, stops.y, y / 0.42);
  }
  return mix(stops.y, stops.z, (y - 0.42) / 0.58);
}

void main() {
  vec2 uvTop = vec2(vUv.x, 1.0 - vUv.y);
  vec2 sampleUv = uUvOffset + uvTop * uUvScale;
  vec4 src = texture(uBaseTex, sampleUv);
  // Composite over white in case source has alpha
  vec3 pic = mix(vec3(1.0), src.rgb, src.a);
  float maskA = evalMask(uvTop.y, uMaskStops);
  vec3 outCol = mix(pic, uMaskColor, maskA);
  fragColor = vec4(outCol, 1.0);
}
`;

const ASCII_GLYPH_VERT = `#version 300 es
precision highp float;

uniform sampler2D uSampleTex;
uniform vec2 uSampleSize;
uniform vec2 uBoxSize;
uniform vec2 uStep;      // stepX, lineHeight in CSS px
uniform vec2 uSlotSize;  // slotCssW, slotCssH
uniform int uCols;
uniform float uLow;
uniform float uHigh;
uniform float uStrength; // 0..1
uniform float uDarkInk;  // 1.0 = shadows, 0.0 = highlights

out vec2 vAtlasUv;
out vec4 vInkColor;

const vec2 QUAD_OFFSETS[6] = vec2[6](
  vec2(-0.5, -0.5),
  vec2( 0.5, -0.5),
  vec2(-0.5,  0.5),
  vec2(-0.5,  0.5),
  vec2( 0.5, -0.5),
  vec2( 0.5,  0.5)
);

const vec2 QUAD_UVS[6] = vec2[6](
  vec2(0.0, 0.0),
  vec2(1.0, 0.0),
  vec2(0.0, 1.0),
  vec2(0.0, 1.0),
  vec2(1.0, 0.0),
  vec2(1.0, 1.0)
);

vec3 rgb2hsv(vec3 c) {
  float cMax = max(c.r, max(c.g, c.b));
  float cMin = min(c.r, min(c.g, c.b));
  float d = cMax - cMin;
  float h = 0.0;
  if (d > 1e-6) {
    if (cMax == c.r) {
      h = mod((c.g - c.b) / d, 6.0);
    } else if (cMax == c.g) {
      h = (c.b - c.r) / d + 2.0;
    } else {
      h = (c.r - c.g) / d + 4.0;
    }
    h /= 6.0;
    if (h < 0.0) h += 1.0;
  }
  float s = cMax > 1e-6 ? d / cMax : 0.0;
  return vec3(h, s, cMax);
}

vec3 hsv2rgb(vec3 c) {
  vec3 p = abs(fract(c.xxx + vec3(1.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0);
  return c.z * mix(vec3(1.0), clamp(p - 1.0, 0.0, 1.0), c.y);
}

void main() {
  int idx = gl_InstanceID;
  int col = idx % uCols;
  int row = idx / uCols;

  // First cell sits half a step in from the edge.
  vec2 centerCss = vec2((float(col) + 0.5) * uStep.x, (float(row) + 0.5) * uStep.y);

  // Sample pixel at cell center from sampling texture.
  ivec2 px = clamp(
    ivec2(floor((centerCss / uBoxSize) * uSampleSize)),
    ivec2(0),
    ivec2(uSampleSize) - 1
  );
  vec3 rgb = texelFetch(uSampleTex, px, 0).rgb;
  float L = 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b;

  float s = uStrength;
  float raw = uDarkInk > 0.5 ? (1.0 - L) : L;
  float span = uHigh - uLow;
  float t = raw;
  if (span >= 0.025) {
    float norm = clamp(
      uDarkInk > 0.5 ? (uHigh - L) / span : (L - uLow) / span,
      0.0,
      1.0
    );
    float mixAmt = 0.72 + 0.14 * s;
    t = raw * (1.0 - mixAmt) + norm * mixAmt;
  }

  float blackPt = 0.22 * s;
  float whitePt = 1.0 - 0.08 * s;
  float lev = clamp((t - blackPt) / max(whitePt - blackPt, 1e-5), 0.0, 1.0);
  float smoothLev = lev * lev * (3.0 - 2.0 * lev);
  float tone = lev * (1.0 - s) + smoothLev * s;

  int charIdx = clamp(int(floor(tone * 16.0 + 0.5)), 0, 16);
  // Skip tone <= 0.02 and the two leading space characters (indices 0, 1).
  if (tone <= 0.02 || charIdx < 2) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vAtlasUv = vec2(0.0);
    vInkColor = vec4(0.0);
    return;
  }

  vec3 hsv = rgb2hsv(rgb);
  hsv.z = clamp(hsv.z + (1.0 - hsv.z) * (0.24 + 0.18 * s + 0.24 * tone), 0.0, 1.0);
  hsv.y = clamp(hsv.y * (1.0 + 0.16 + 0.20 * s), 0.0, 1.0);
  vec3 inkRgb = hsv2rgb(hsv);
  float alpha = clamp((0.12 + 0.70 * tone) * (0.72 + 0.28 * s), 0.06, 0.94);

  vec2 corner = QUAD_OFFSETS[gl_VertexID];
  vec2 posCss = centerCss + corner * uSlotSize;
  vec2 posUvTop = posCss / uBoxSize;
  vec2 ndc = vec2(posUvTop.x * 2.0 - 1.0, 1.0 - posUvTop.y * 2.0);

  vec2 localUv = QUAD_UVS[gl_VertexID];
  float slotCount = 17.0;
  vAtlasUv = vec2((float(charIdx) + localUv.x) / slotCount, localUv.y);
  vInkColor = vec4(inkRgb, alpha);

  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const ASCII_GLYPH_FRAG = `#version 300 es
precision highp float;

uniform sampler2D uGlyphAtlas;

in vec2 vAtlasUv;
in vec4 vInkColor;
out vec4 fragColor;

void main() {
  float cov = texture(uGlyphAtlas, vAtlasUv).a;
  if (cov <= 0.004) discard;
  fragColor = vec4(vInkColor.rgb, vInkColor.a * cov);
}
`;

const DITHER_FRAG = `#version 300 es
precision highp float;

uniform sampler2D uSampleTex;
uniform vec2 uSampleSize;
uniform vec2 uBlocksSize;  // box / pixelSize
uniform float uPatternScale;
uniform float uLevels;
uniform float uBlend;
uniform float uStrength;   // 0..1
uniform vec3 uMaskColor;
uniform vec3 uMaskStops;   // top, 42%, bottom

in vec2 vUv;
out vec4 fragColor;

int bayer4x4(int x, int y) {
  int idx = (y & 3) * 4 + (x & 3);
  if (idx == 0) return 0;
  if (idx == 1) return 8;
  if (idx == 2) return 2;
  if (idx == 3) return 10;
  if (idx == 4) return 12;
  if (idx == 5) return 4;
  if (idx == 6) return 14;
  if (idx == 7) return 6;
  if (idx == 8) return 3;
  if (idx == 9) return 11;
  if (idx == 10) return 1;
  if (idx == 11) return 9;
  if (idx == 12) return 15;
  if (idx == 13) return 7;
  if (idx == 14) return 13;
  return 5;
}

float evalMask(float y, vec3 stops) {
  if (y <= 0.42) {
    return mix(stops.x, stops.y, y / 0.42);
  }
  return mix(stops.y, stops.z, (y - 0.42) / 0.58);
}

void main() {
  vec2 uvTop = vec2(vUv.x, 1.0 - vUv.y);
  vec2 blockCoord = clamp(floor(uvTop * uBlocksSize), vec2(0.0), uBlocksSize - 1.0);
  vec2 blockCenterUv = (blockCoord + 0.5) / uBlocksSize;

  ivec2 px = clamp(
    ivec2(floor(blockCenterUv * uSampleSize)),
    ivec2(0),
    ivec2(uSampleSize) - 1
  );
  vec3 rgb = texelFetch(uSampleTex, px, 0).rgb;

  // Push saturation away from luma by 1 + 0.06 + 0.18 s
  float luma = 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b;
  float satPush = 1.0 + 0.06 + 0.18 * uStrength;
  vec3 c = clamp(vec3(luma) + (rgb - vec3(luma)) * satPush, 0.0, 1.0);

  ivec2 pat = ivec2(floor(blockCoord / uPatternScale));
  float threshold = (float(bayer4x4(pat.x, pat.y)) + 0.5) / 16.0;

  float lm1 = max(uLevels - 1.0, 1.0);
  vec3 scaled = c * lm1;
  vec3 baseQ = floor(scaled);
  vec3 fracQ = scaled - baseQ;
  vec3 addQ = vec3(
    fracQ.r > threshold ? 1.0 : 0.0,
    fracQ.g > threshold ? 1.0 : 0.0,
    fracQ.b > threshold ? 1.0 : 0.0
  );
  vec3 q = min(vec3(lm1), baseQ + addQ);
  vec3 quantized = q / lm1;
  vec3 dithered = clamp(c + (quantized - c) * uBlend, 0.0, 1.0);

  // Dither layering: draw dithered picture, then vertical mask on top.
  float maskA = evalMask(uvTop.y, uMaskStops);
  vec3 outCol = mix(dithered, uMaskColor, maskA);
  fragColor = vec4(outCol, 1.0);
}
`;

const COMPOSITE_FRAG = `#version 300 es
precision highp float;

uniform sampler2D uCurrTex;
uniform sampler2D uPrevTex;
uniform float uMix;

in vec2 vUv;
out vec4 fragColor;

void main() {
  vec4 curr = texture(uCurrTex, vUv);
  if (uMix >= 0.999) {
    fragColor = curr;
    return;
  }
  vec4 prev = texture(uPrevTex, vUv);
  fragColor = mix(prev, curr, uMix);
}
`;

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Unable to create WebGL2 shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const msg = gl.getShaderInfoLog(shader) || 'Shader compile error';
    gl.deleteShader(shader);
    throw new Error(msg);
  }
  return shader;
}

function createProgram(
  gl: WebGL2RenderingContext,
  vertSrc: string,
  fragSrc: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error('Unable to create WebGL2 program');
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const msg = gl.getProgramInfoLog(prog) || 'Program link error';
    gl.deleteProgram(prog);
    throw new Error(msg);
  }
  return prog;
}

function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === rn) {
      h = ((gn - bn) / d) % 6;
    } else if (max === gn) {
      h = (bn - rn) / d + 2;
    } else {
      h = (rn - gn) / d + 4;
    }
    h /= 6;
    if (h < 0) h += 1;
  }
  const s = max > 1e-6 ? d / max : 0;
  return [h, s, max];
}

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const i = Math.floor(h * 6);
  const f = h * 6 - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  let r = 0;
  let g = 0;
  let b = 0;
  switch (i % 6) {
    case 0:
      r = v;
      g = t;
      b = p;
      break;
    case 1:
      r = q;
      g = v;
      b = p;
      break;
    case 2:
      r = p;
      g = v;
      b = t;
      break;
    case 3:
      r = p;
      g = q;
      b = v;
      break;
    case 4:
      r = t;
      g = p;
      b = v;
      break;
    default:
      r = v;
      g = p;
      b = q;
      break;
  }
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

function getSourceDimensions(source: EffectSourceElement): [number, number] {
  if (source instanceof HTMLImageElement) {
    return [source.naturalWidth || source.width, source.naturalHeight || source.height];
  }
  if (source instanceof HTMLVideoElement) {
    return [source.videoWidth || source.clientWidth, source.videoHeight || source.clientHeight];
  }
  return [source.width || source.clientWidth, source.height || source.clientHeight];
}

function computeCoverCrop(
  srcW: number,
  srcH: number,
  boxW: number,
  boxH: number,
): { sx: number; sy: number; sw: number; sh: number; uvOffsetX: number; uvOffsetY: number; uvScaleX: number; uvScaleY: number } {
  const srcAspect = srcW / Math.max(srcH, 1);
  const boxAspect = boxW / Math.max(boxH, 1);
  let sx = 0;
  let sy = 0;
  let sw = srcW;
  let sh = srcH;
  if (srcAspect > boxAspect) {
    sw = srcH * boxAspect;
    sx = (srcW - sw) * 0.5;
  } else {
    sh = srcW / boxAspect;
    sy = (srcH - sh) * 0.5;
  }
  return {
    sx,
    sy,
    sw,
    sh,
    uvOffsetX: sx / Math.max(srcW, 1),
    uvOffsetY: sy / Math.max(srcH, 1),
    uvScaleX: sw / Math.max(srcW, 1),
    uvScaleY: sh / Math.max(srcH, 1),
  };
}

interface WebGLBackend {
  gl: WebGL2RenderingContext;
  vao: WebGLVertexArrayObject;
  asciiBaseProg: WebGLProgram;
  asciiGlyphProg: WebGLProgram;
  ditherProg: WebGLProgram;
  compositeProg: WebGLProgram;
  frostedGlassProg: WebGLProgram;
  sampleTex: WebGLTexture;
  origTex: WebGLTexture;
  glyphAtlasTex: WebGLTexture;
  fboA: WebGLFramebuffer;
  texA: WebGLTexture;
  fboB: WebGLFramebuffer;
  texB: WebGLTexture;
  useAAsCurr: boolean;
  sampleW: number;
  sampleH: number;
  fboW: number;
  fboH: number;
  uAsciiBase: {
    baseTex: WebGLUniformLocation | null;
    uvOffset: WebGLUniformLocation | null;
    uvScale: WebGLUniformLocation | null;
    maskColor: WebGLUniformLocation | null;
    maskStops: WebGLUniformLocation | null;
  };
  uAsciiGlyph: {
    sampleTex: WebGLUniformLocation | null;
    sampleSize: WebGLUniformLocation | null;
    boxSize: WebGLUniformLocation | null;
    step: WebGLUniformLocation | null;
    slotSize: WebGLUniformLocation | null;
    cols: WebGLUniformLocation | null;
    low: WebGLUniformLocation | null;
    high: WebGLUniformLocation | null;
    strength: WebGLUniformLocation | null;
    darkInk: WebGLUniformLocation | null;
    glyphAtlas: WebGLUniformLocation | null;
  };
  uDither: {
    sampleTex: WebGLUniformLocation | null;
    sampleSize: WebGLUniformLocation | null;
    blocksSize: WebGLUniformLocation | null;
    patternScale: WebGLUniformLocation | null;
    levels: WebGLUniformLocation | null;
    blend: WebGLUniformLocation | null;
    strength: WebGLUniformLocation | null;
    maskColor: WebGLUniformLocation | null;
    maskStops: WebGLUniformLocation | null;
  };
  uComposite: {
    currTex: WebGLUniformLocation | null;
    prevTex: WebGLUniformLocation | null;
    mixAmt: WebGLUniformLocation | null;
  };
  uFrostedGlass: {
    size: WebGLUniformLocation | null;
    regionOriginPx: WebGLUniformLocation | null;
    regionSizePx: WebGLUniformLocation | null;
    cornerRadiusPx: WebGLUniformLocation | null;
    dpr: WebGLUniformLocation | null;
    blurRadiusPx: WebGLUniformLocation | null;
    refractPx: WebGLUniformLocation | null;
    bevelPx: WebGLUniformLocation | null;
    grainStrength: WebGLUniformLocation | null;
    dispersion: WebGLUniformLocation | null;
    tintColor: WebGLUniformLocation | null;
    rimColor: WebGLUniformLocation | null;
    texture: WebGLUniformLocation | null;
  };
}

export class EffectLayer {
  readonly source: EffectSourceElement;
  readonly canvas: HTMLCanvasElement;
  readonly settings: EffectSettings;

  private readonly ownsCanvas: boolean;
  private readonly externalLoop: boolean;
  private readonly glassPanel: HTMLElement | null;
  private readonly onThumbnailFrame?: (canvas: HTMLCanvasElement) => void;

  private isDarkPage: boolean;
  private glassThemeTarget: number;
  private glassThemeCurrent: number;
  private boxWidth = 1;
  private boxHeight = 1;
  private canvasWidth = 1;
  private canvasHeight = 1;
  private effectiveDpr = 1;

  // Tracked glass panel geometry in canvas physical pixels (top-left origin)
  private panelOriginX = 0;
  private panelOriginY = 0;
  private panelWidthPx = 0;
  private panelHeightPx = 0;
  private panelRadiusPx = 0;

  // Offscreen sampling canvas (~480px on the long side)
  private readonly samplingCanvas: HTMLCanvasElement;
  private readonly samplingCtx: CanvasRenderingContext2D;
  private readonly histogram = new Uint32Array(1024);

  // Thumbnail canvas (un-recolored snapshot for the Original swatch)
  private readonly thumbCanvas: HTMLCanvasElement;
  private readonly thumbCtx: CanvasRenderingContext2D;
  private lastThumbUpdateMs = -1000;

  // Font measurement & glyph atlas cache
  private readonly measureCanvas: HTMLCanvasElement;
  private readonly measureCtx: CanvasRenderingContext2D;
  private glyphAtlas: GlyphAtlasMetrics | null = null;
  private glyphAtlasUploadedKey = '';

  // WebGL2 accelerated backend or Canvas2D fallback
  private glBackend: WebGLBackend | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private fallbackCurrCanvas: HTMLCanvasElement | null = null;
  private fallbackPrevCanvas: HTMLCanvasElement | null = null;
  private fallbackDitherCanvas: HTMLCanvasElement | null = null;

  // Cross-fade tracking for filter or palette changes (150ms)
  private lastFilter: FilterMode;
  private lastPalette: PaletteId;
  private hasRenderedOnce = false;
  private crossFadeStartMs = -1000;
  private crossFadeRafId = 0;

  // Debounce & playback loop handles
  private imageDebounceId = 0;
  private loopRafId = 0;
  private videoFrameCbId = 0;
  private isVisible = true;
  private destroyed = false;

  private resizeObserver: ResizeObserver | null = null;
  private intersectionObserver: IntersectionObserver | null = null;

  constructor(options: EffectLayerOptions) {
    this.source = options.source;
    this.settings = options.settings ?? createInitialSettings('ascii');
    this.isDarkPage = options.isDarkPage ?? false;
    this.glassThemeTarget = this.isDarkPage ? 1.0 : 0.0;
    this.glassThemeCurrent = this.glassThemeTarget;
    this.externalLoop = options.externalLoop ?? false;
    this.glassPanel = options.glassPanel ?? null;
    this.onThumbnailFrame = options.onThumbnailFrame;
    this.lastFilter = this.settings.filter;
    this.lastPalette = this.settings.palette;

    if (options.overlayCanvas) {
      this.canvas = options.overlayCanvas;
      this.ownsCanvas = false;
    } else {
      this.canvas = document.createElement('canvas');
      this.canvas.className = 'effect-layer-canvas';
      this.canvas.setAttribute('aria-hidden', 'true');
      this.canvas.style.pointerEvents = 'none';
      this.ownsCanvas = true;
      this.mountOverlayCanvas();
    }

    this.samplingCanvas = document.createElement('canvas');
    const sCtx = this.samplingCanvas.getContext('2d', { willReadFrequently: true });
    if (!sCtx) throw new Error('Unable to initialize EffectLayer sampling 2D context');
    this.samplingCtx = sCtx;

    this.thumbCanvas = document.createElement('canvas');
    this.thumbCanvas.width = 48;
    this.thumbCanvas.height = 48;
    const tCtx = this.thumbCanvas.getContext('2d');
    if (!tCtx) throw new Error('Unable to initialize EffectLayer thumbnail context');
    this.thumbCtx = tCtx;

    this.measureCanvas = document.createElement('canvas');
    const mCtx = this.measureCanvas.getContext('2d');
    if (!mCtx) throw new Error('Unable to initialize EffectLayer measurement context');
    this.measureCtx = mCtx;

    this.initRenderer();
    this.canvas.addEventListener('webglcontextlost', this.handleContextLost);
    this.syncLayout();
    this.bindObservers();

    if (this.source instanceof HTMLImageElement) {
      if (this.source.complete && this.source.naturalWidth > 0) {
        this.renderFrame();
      } else {
        this.source.addEventListener('load', this.handleSourceLoaded);
      }
    } else if (this.source instanceof HTMLVideoElement) {
      this.source.addEventListener('play', this.startVideoLoop);
      this.source.addEventListener('loadeddata', this.handleSourceLoaded);
      if (!this.source.paused && this.source.readyState >= 2) {
        this.startVideoLoop();
      } else if (this.source.readyState >= 2) {
        this.renderFrame();
      }
    } else if (!this.externalLoop) {
      this.startCanvasLoop();
    }
  }

  private mountOverlayCanvas(): void {
    const parent = this.source.parentElement;
    if (!parent) return;
    const computed = window.getComputedStyle(this.source);
    if (computed.position === 'fixed') {
      this.canvas.style.position = 'fixed';
      this.canvas.style.zIndex = computed.zIndex;
    } else {
      const parentPos = window.getComputedStyle(parent).position;
      if (parentPos === 'static') {
        parent.style.position = 'relative';
      }
      this.canvas.style.position = 'absolute';
    }
    this.source.insertAdjacentElement('afterend', this.canvas);
  }

  private initRenderer(): void {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });

    if (gl) {
      try {
        const vao = gl.createVertexArray();
        const asciiBaseProg = createProgram(gl, FULLSCREEN_VERT, ASCII_BASE_FRAG);
        const asciiGlyphProg = createProgram(gl, ASCII_GLYPH_VERT, ASCII_GLYPH_FRAG);
        const ditherProg = createProgram(gl, FULLSCREEN_VERT, DITHER_FRAG);
        const compositeProg = createProgram(gl, FULLSCREEN_VERT, COMPOSITE_FRAG);
        const frostedGlassProg = createProgram(gl, FROSTED_GLASS_VERT, FROSTED_GLASS_FRAG);

        const sampleTex = gl.createTexture();
        const origTex = gl.createTexture();
        const glyphAtlasTex = gl.createTexture();
        const fboA = gl.createFramebuffer();
        const texA = gl.createTexture();
        const fboB = gl.createFramebuffer();
        const texB = gl.createTexture();

        if (
          !vao ||
          !sampleTex ||
          !origTex ||
          !glyphAtlasTex ||
          !fboA ||
          !texA ||
          !fboB ||
          !texB
        ) {
          throw new Error('Failed to allocate WebGL2 resources');
        }

        const setupLinearTex = (tex: WebGLTexture): void => {
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        };

        setupLinearTex(sampleTex);
        setupLinearTex(origTex);
        setupLinearTex(glyphAtlasTex);
        setupLinearTex(texA);
        setupLinearTex(texB);

        this.glBackend = {
          gl,
          vao,
          asciiBaseProg,
          asciiGlyphProg,
          ditherProg,
          compositeProg,
          frostedGlassProg,
          sampleTex,
          origTex,
          glyphAtlasTex,
          fboA,
          texA,
          fboB,
          texB,
          useAAsCurr: true,
          sampleW: 0,
          sampleH: 0,
          fboW: 0,
          fboH: 0,
          uAsciiBase: {
            baseTex: gl.getUniformLocation(asciiBaseProg, 'uBaseTex'),
            uvOffset: gl.getUniformLocation(asciiBaseProg, 'uUvOffset'),
            uvScale: gl.getUniformLocation(asciiBaseProg, 'uUvScale'),
            maskColor: gl.getUniformLocation(asciiBaseProg, 'uMaskColor'),
            maskStops: gl.getUniformLocation(asciiBaseProg, 'uMaskStops'),
          },
          uAsciiGlyph: {
            sampleTex: gl.getUniformLocation(asciiGlyphProg, 'uSampleTex'),
            sampleSize: gl.getUniformLocation(asciiGlyphProg, 'uSampleSize'),
            boxSize: gl.getUniformLocation(asciiGlyphProg, 'uBoxSize'),
            step: gl.getUniformLocation(asciiGlyphProg, 'uStep'),
            slotSize: gl.getUniformLocation(asciiGlyphProg, 'uSlotSize'),
            cols: gl.getUniformLocation(asciiGlyphProg, 'uCols'),
            low: gl.getUniformLocation(asciiGlyphProg, 'uLow'),
            high: gl.getUniformLocation(asciiGlyphProg, 'uHigh'),
            strength: gl.getUniformLocation(asciiGlyphProg, 'uStrength'),
            darkInk: gl.getUniformLocation(asciiGlyphProg, 'uDarkInk'),
            glyphAtlas: gl.getUniformLocation(asciiGlyphProg, 'uGlyphAtlas'),
          },
          uDither: {
            sampleTex: gl.getUniformLocation(ditherProg, 'uSampleTex'),
            sampleSize: gl.getUniformLocation(ditherProg, 'uSampleSize'),
            blocksSize: gl.getUniformLocation(ditherProg, 'uBlocksSize'),
            patternScale: gl.getUniformLocation(ditherProg, 'uPatternScale'),
            levels: gl.getUniformLocation(ditherProg, 'uLevels'),
            blend: gl.getUniformLocation(ditherProg, 'uBlend'),
            strength: gl.getUniformLocation(ditherProg, 'uStrength'),
            maskColor: gl.getUniformLocation(ditherProg, 'uMaskColor'),
            maskStops: gl.getUniformLocation(ditherProg, 'uMaskStops'),
          },
          uComposite: {
            currTex: gl.getUniformLocation(compositeProg, 'uCurrTex'),
            prevTex: gl.getUniformLocation(compositeProg, 'uPrevTex'),
            mixAmt: gl.getUniformLocation(compositeProg, 'uMix'),
          },
          uFrostedGlass: {
            size: gl.getUniformLocation(frostedGlassProg, 'uSize'),
            regionOriginPx: gl.getUniformLocation(frostedGlassProg, 'uRegionOriginPx'),
            regionSizePx: gl.getUniformLocation(frostedGlassProg, 'uRegionSizePx'),
            cornerRadiusPx: gl.getUniformLocation(frostedGlassProg, 'uCornerRadiusPx'),
            dpr: gl.getUniformLocation(frostedGlassProg, 'uDpr'),
            blurRadiusPx: gl.getUniformLocation(frostedGlassProg, 'uBlurRadiusPx'),
            refractPx: gl.getUniformLocation(frostedGlassProg, 'uRefractPx'),
            bevelPx: gl.getUniformLocation(frostedGlassProg, 'uBevelPx'),
            grainStrength: gl.getUniformLocation(frostedGlassProg, 'uGrainStrength'),
            dispersion: gl.getUniformLocation(frostedGlassProg, 'uDispersion'),
            tintColor: gl.getUniformLocation(frostedGlassProg, 'uTintColor'),
            rimColor: gl.getUniformLocation(frostedGlassProg, 'uRimColor'),
            texture: gl.getUniformLocation(frostedGlassProg, 'uTexture'),
          },
        };
        return;
      } catch (err) {
        console.warn('[EffectLayer] WebGL2 init failed, using Canvas2D fallback:', err);
      }
    }

    // Automatic Canvas2D fallback
    this.ctx2d = this.canvas.getContext('2d');
    this.fallbackCurrCanvas = document.createElement('canvas');
    this.fallbackPrevCanvas = document.createElement('canvas');
    this.fallbackDitherCanvas = document.createElement('canvas');
  }

  private bindObservers(): void {
    this.resizeObserver = new ResizeObserver(() => {
      this.syncLayout();
      if (this.source instanceof HTMLImageElement) {
        this.renderFrame();
      }
    });
    this.resizeObserver.observe(this.source);
    if (this.glassPanel) {
      this.resizeObserver.observe(this.glassPanel);
    }

    this.intersectionObserver = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        this.isVisible = entry ? entry.isIntersecting : true;
        if (this.isVisible && this.source instanceof HTMLVideoElement && !this.source.paused) {
          this.startVideoLoop();
        }
      },
      { threshold: 0.01 },
    );
    this.intersectionObserver.observe(this.source);
  }

  private handleSourceLoaded = (): void => {
    this.syncLayout();
    this.renderFrame();
  };

  private isCoarsePointer(): boolean {
    return window.matchMedia('(pointer: coarse)').matches;
  }

  private handleContextLost = (e: Event): void => {
    e.preventDefault();
  };

  syncLayout(): void {
    const rect = this.source.getBoundingClientRect();
    const style = window.getComputedStyle(this.source);

    this.boxWidth = Math.max(1, rect.width || window.innerWidth);
    this.boxHeight = Math.max(1, rect.height || window.innerHeight);

    if (this.ownsCanvas) {
      if (style.position === 'fixed') {
        this.canvas.style.left = `${rect.left}px`;
        this.canvas.style.top = `${rect.top}px`;
      } else {
        this.canvas.style.left = `${this.source.offsetLeft}px`;
        this.canvas.style.top = `${this.source.offsetTop}px`;
      }
      this.canvas.style.width = `${this.boxWidth}px`;
      this.canvas.style.height = `${this.boxHeight}px`;
      this.canvas.style.borderRadius = style.borderRadius;
    }

    const isMobile = this.isCoarsePointer();
    const dprCap = isMobile ? MOBILE_MAX_DPR : MAX_DPR;
    const dimCap = isMobile ? MOBILE_MAX_CANVAS_DIM : MAX_CANVAS_DIM;

    const baseDpr = Math.min(window.devicePixelRatio || 1, dprCap);
    let w = Math.max(1, Math.round(this.boxWidth * baseDpr));
    let h = Math.max(1, Math.round(this.boxHeight * baseDpr));
    let effDpr = baseDpr;
    const maxDim = Math.max(w, h);
    if (maxDim > dimCap) {
      const s = dimCap / maxDim;
      w = Math.max(1, Math.round(w * s));
      h = Math.max(1, Math.round(h * s));
      effDpr = baseDpr * s;
    }

    this.effectiveDpr = effDpr;
    if (this.canvasWidth !== w || this.canvasHeight !== h) {
      this.canvasWidth = w;
      this.canvasHeight = h;
      this.canvas.width = w;
      this.canvas.height = h;
      if (this.glBackend) {
        this.allocateFbos(this.glBackend, w, h);
      } else if (this.fallbackCurrCanvas && this.fallbackPrevCanvas) {
        this.fallbackCurrCanvas.width = w;
        this.fallbackCurrCanvas.height = h;
        this.fallbackPrevCanvas.width = w;
        this.fallbackPrevCanvas.height = h;
      }
    }

    this.syncGlassPanelGeometry();
  }

  get hasGlassShader(): boolean {
    return Boolean(this.glBackend && this.glassPanel);
  }

  private syncGlassPanelGeometry(): void {
    if (!this.glassPanel) {
      this.panelWidthPx = 0;
      this.panelHeightPx = 0;
      return;
    }

    const canvasRect = this.canvas.getBoundingClientRect();
    const panelRect = this.glassPanel.getBoundingClientRect();
    if (canvasRect.width <= 0 || canvasRect.height <= 0) return;

    const scaleX = this.canvasWidth / canvasRect.width;
    const scaleY = this.canvasHeight / canvasRect.height;
    const style = window.getComputedStyle(this.glassPanel);
    const cornerRadiusCss = parseFloat(style.borderTopLeftRadius) || 0;

    this.panelOriginX = (panelRect.left - canvasRect.left) * scaleX;
    this.panelOriginY = (panelRect.top - canvasRect.top) * scaleY;
    this.panelWidthPx = panelRect.width * scaleX;
    this.panelHeightPx = panelRect.height * scaleY;
    this.panelRadiusPx = cornerRadiusCss * Math.min(scaleX, scaleY);
  }

  step(dtSeconds: number): void {
    const dt = clamp(dtSeconds, 0, 0.12);
    const rate = 1 - Math.exp(-dt * 6.8);
    this.glassThemeCurrent += (this.glassThemeTarget - this.glassThemeCurrent) * rate;
    if (Math.abs(this.glassThemeCurrent - this.glassThemeTarget) < 0.0005) {
      this.glassThemeCurrent = this.glassThemeTarget;
    }
  }

  private allocateFbos(b: WebGLBackend, w: number, h: number): void {
    if (b.fboW === w && b.fboH === h) return;
    b.fboW = w;
    b.fboH = h;
    const { gl } = b;

    const alloc = (fbo: WebGLFramebuffer, tex: WebGLTexture): void => {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    };

    alloc(b.fboA, b.texA);
    alloc(b.fboB, b.texB);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  setTheme(isDarkPage: boolean): void {
    this.glassThemeTarget = isDarkPage ? 1.0 : 0.0;
    if (this.isDarkPage === isDarkPage) return;
    this.isDarkPage = isDarkPage;
    this.notifySettingsChanged(false);
  }

  /**
   * Call whenever any field of `this.settings` has been updated.
   * Automatically triggers a 150ms cross-fade if filter or palette changed,
   * and debounces static image redraws by 72ms.
   */
  notifySettingsChanged(allowDebounce = true): void {
    const filterChanged = this.settings.filter !== this.lastFilter;
    const paletteChanged = this.settings.palette !== this.lastPalette;

    if ((filterChanged || paletteChanged) && this.hasRenderedOnce) {
      this.triggerCrossFade();
    }
    this.lastFilter = this.settings.filter;
    this.lastPalette = this.settings.palette;

    if (this.source instanceof HTMLImageElement) {
      if (allowDebounce && !filterChanged && !paletteChanged) {
        if (this.imageDebounceId) window.clearTimeout(this.imageDebounceId);
        this.imageDebounceId = window.setTimeout(() => {
          this.imageDebounceId = 0;
          this.renderFrame();
        }, IMAGE_DEBOUNCE_MS);
      } else {
        if (this.imageDebounceId) {
          window.clearTimeout(this.imageDebounceId);
          this.imageDebounceId = 0;
        }
        this.renderFrame();
      }
    } else if (this.source instanceof HTMLVideoElement && this.source.paused) {
      this.renderFrame();
    }
    // Live animated canvas sources pick up changes immediately on the next frame.
  }

  private triggerCrossFade(): void {
    if (this.glBackend) {
      // Swap current & previous FBO buffers in O(1) — zero GPU copy!
      this.glBackend.useAAsCurr = !this.glBackend.useAAsCurr;
    } else if (this.fallbackCurrCanvas && this.fallbackPrevCanvas) {
      const pCtx = this.fallbackPrevCanvas.getContext('2d');
      pCtx?.drawImage(this.fallbackCurrCanvas, 0, 0);
    }
    this.crossFadeStartMs = performance.now();

    // Ensure static sources animate the 150ms cross-fade smoothly.
    if (
      this.source instanceof HTMLImageElement ||
      (this.source instanceof HTMLVideoElement && this.source.paused)
    ) {
      if (this.crossFadeRafId) window.cancelAnimationFrame(this.crossFadeRafId);
      const tick = (): void => {
        if (this.destroyed) return;
        const elapsed = performance.now() - this.crossFadeStartMs;
        this.compositeToScreen();
        if (elapsed < CROSSFADE_MS) {
          this.crossFadeRafId = window.requestAnimationFrame(tick);
        } else {
          this.crossFadeRafId = 0;
        }
      };
      this.crossFadeRafId = window.requestAnimationFrame(tick);
    }
  }

  private ensureGlyphAtlas(fontSize: number): GlyphAtlasMetrics {
    const quantizedDpr = Math.round(this.effectiveDpr * 100) / 100;
    if (
      this.glyphAtlas &&
      this.glyphAtlas.fontSize === fontSize &&
      this.glyphAtlas.dpr === quantizedDpr
    ) {
      return this.glyphAtlas;
    }

    const fontStr = `${fontSize}px ${MONO_FONT_FAMILY}`;
    this.measureCtx.font = fontStr;

    let widestGlyph = fontSize * 0.6;
    for (let i = 2; i < ASCII_CHARS.length; i++) {
      const w = this.measureCtx.measureText(ASCII_CHARS[i]).width;
      if (w > widestGlyph) widestGlyph = w;
    }

    const atMetrics = this.measureCtx.measureText('@');
    const measuredAtH =
      (atMetrics.actualBoundingBoxAscent || 0) +
      (atMetrics.actualBoundingBoxDescent || 0);
    const atHeight = measuredAtH > 0 ? measuredAtH : fontSize;

    const slotCssW = Math.ceil(Math.max(widestGlyph, fontSize) * 1.55) + 4;
    const slotCssH = Math.ceil(Math.max(atHeight, fontSize) * 1.65) + 4;

    const atlasCanvas = document.createElement('canvas');
    atlasCanvas.width = Math.ceil(slotCssW * ASCII_CHARS.length * quantizedDpr);
    atlasCanvas.height = Math.ceil(slotCssH * quantizedDpr);

    const aCtx = atlasCanvas.getContext('2d');
    if (aCtx) {
      aCtx.scale(quantizedDpr, quantizedDpr);
      aCtx.clearRect(0, 0, slotCssW * ASCII_CHARS.length, slotCssH);
      aCtx.font = fontStr;
      aCtx.fillStyle = '#ffffff';
      aCtx.textAlign = 'center';
      aCtx.textBaseline = 'middle';

      for (let i = 2; i < ASCII_CHARS.length; i++) {
        aCtx.fillText(ASCII_CHARS[i], (i + 0.5) * slotCssW, 0.5 * slotCssH);
      }
    }

    this.glyphAtlas = {
      fontSize,
      dpr: quantizedDpr,
      widestGlyph,
      atHeight,
      slotCssW,
      slotCssH,
      atlasCanvas,
    };
    return this.glyphAtlas;
  }

  private sampleSource(): {
    imageData: ImageData;
    sw: number;
    sh: number;
    low: number;
    high: number;
    crop: ReturnType<typeof computeCoverCrop>;
  } | null {
    const [srcW, srcH] = getSourceDimensions(this.source);
    if (srcW <= 0 || srcH <= 0 || this.boxWidth <= 0 || this.boxHeight <= 0) {
      return null;
    }

    const longBox = Math.max(this.boxWidth, this.boxHeight, 1);
    const sampleLongSide = this.isCoarsePointer()
      ? MOBILE_SAMPLE_LONG_SIDE
      : SAMPLE_LONG_SIDE;
    const sw = Math.max(16, Math.round((this.boxWidth / longBox) * sampleLongSide));
    const sh = Math.max(16, Math.round((this.boxHeight / longBox) * sampleLongSide));

    if (this.samplingCanvas.width !== sw || this.samplingCanvas.height !== sh) {
      this.samplingCanvas.width = sw;
      this.samplingCanvas.height = sh;
    }

    const crop = computeCoverCrop(srcW, srcH, this.boxWidth, this.boxHeight);

    // Cover-fit over white background into the ~480px sampling canvas.
    this.samplingCtx.globalCompositeOperation = 'source-over';
    this.samplingCtx.fillStyle = '#ffffff';
    this.samplingCtx.fillRect(0, 0, sw, sh);
    this.samplingCtx.drawImage(
      this.source,
      crop.sx,
      crop.sy,
      crop.sw,
      crop.sh,
      0,
      0,
      sw,
      sh,
    );

    // Refresh Original swatch thumbnail periodically (~5fps) BEFORE palette recoloring.
    const now = performance.now();
    if (this.onThumbnailFrame && now - this.lastThumbUpdateMs > 200) {
      this.lastThumbUpdateMs = now;
      const side = Math.min(sw, sh);
      const tx = (sw - side) * 0.5;
      const ty = (sh - side) * 0.5;
      this.thumbCtx.drawImage(this.samplingCanvas, tx, ty, side, side, 0, 0, 48, 48);
      this.onThumbnailFrame(this.thumbCanvas);
    }

    const imageData = this.samplingCtx.getImageData(0, 0, sw, sh);
    const data = imageData.data;

    // Palette recoloring (256-entry LUT built from the palette's four stops).
    if (this.settings.palette !== 'original') {
      const lut = PALETTE_MAP[this.settings.palette].lut;
      for (let i = 0; i < data.length; i += 4) {
        const L = luminance(data[i], data[i + 1], data[i + 2]);
        const idx = (clamp(Math.round(L * 255), 0, 255)) * 3;
        data[i] = lut[idx];
        data[i + 1] = lut[idx + 1];
        data[i + 2] = lut[idx + 2];
        data[i + 3] = 255;
      }
    }

    // ~12,000 evenly spaced samples -> exact 8th & 92nd percentiles of L.
    const hist = this.histogram;
    hist.fill(0);
    const cols = Math.max(1, Math.round(Math.sqrt(12000 * (sw / sh))));
    const rows = Math.max(1, Math.round(12000 / cols));
    const total = cols * rows;

    for (let r = 0; r < rows; r++) {
      const py = Math.min(sh - 1, Math.floor(((r + 0.5) / rows) * sh));
      const rowOff = py * sw;
      for (let c = 0; c < cols; c++) {
        const px = Math.min(sw - 1, Math.floor(((c + 0.5) / cols) * sw));
        const off = (rowOff + px) * 4;
        const L = luminance(data[off], data[off + 1], data[off + 2]);
        const bin = Math.min(1023, Math.max(0, (L * 1023 + 0.5) | 0));
        hist[bin]++;
      }
    }

    const targetLow = total * 0.08;
    const targetHigh = total * 0.92;
    let accum = 0;
    let lowBin = 0;
    let highBin = 1023;
    let foundLow = false;

    for (let i = 0; i < 1024; i++) {
      accum += hist[i];
      if (!foundLow && accum >= targetLow) {
        lowBin = i;
        foundLow = true;
      }
      if (accum >= targetHigh) {
        highBin = i;
        break;
      }
    }

    return {
      imageData,
      sw,
      sh,
      low: lowBin / 1023,
      high: highBin / 1023,
      crop,
    };
  }

  renderFrame(): void {
    if (this.destroyed) return;
    const sampled = this.sampleSource();
    if (!sampled) return;

    if (this.glBackend) {
      this.renderWebGL(this.glBackend, sampled);
    } else {
      this.renderCanvas2DFallback(sampled);
    }
    this.hasRenderedOnce = true;
    this.compositeToScreen();
  }

  private renderWebGL(
    b: WebGLBackend,
    sampled: NonNullable<ReturnType<EffectLayer['sampleSource']>>,
  ): void {
    const { gl } = b;
    const { imageData, sw, sh, low, high, crop } = sampled;
    const { filter, mask, palette, inkTone, strength, size, spacing } = this.settings;

    const s = clamp(strength, 0, 100) / 100;
    const maskStops = computeMaskStops(mask, this.isDarkPage);
    const maskCol = this.isDarkPage ? 0.0 : 1.0;

    // Upload (recolored) sampling ImageData to uSampleTex.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, b.sampleTex);
    if (b.sampleW !== sw || b.sampleH !== sh) {
      b.sampleW = sw;
      b.sampleH = sh;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, sw, sh, 0, gl.RGBA, gl.UNSIGNED_BYTE, imageData.data);
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, sw, sh, gl.RGBA, gl.UNSIGNED_BYTE, imageData.data);
    }

    const currFbo = b.useAAsCurr ? b.fboA : b.fboB;
    gl.bindFramebuffer(gl.FRAMEBUFFER, currFbo);
    gl.viewport(0, 0, this.canvasWidth, this.canvasHeight);
    gl.bindVertexArray(b.vao);

    if (filter === 'ascii') {
      // --- PASS 1: Draw (recolored) picture + vertical mask ---
      gl.disable(gl.BLEND);
      gl.useProgram(b.asciiBaseProg);

      if (palette === 'original' && mask < 55) {
        // Upload full-res source directly on GPU for ultra-crisp picture when mask is low.
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, b.origTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.source);
        gl.uniform1i(b.uAsciiBase.baseTex, 1);
        gl.uniform2f(b.uAsciiBase.uvOffset, crop.uvOffsetX, crop.uvOffsetY);
        gl.uniform2f(b.uAsciiBase.uvScale, crop.uvScaleX, crop.uvScaleY);
      } else {
        gl.uniform1i(b.uAsciiBase.baseTex, 0);
        gl.uniform2f(b.uAsciiBase.uvOffset, 0, 0);
        gl.uniform2f(b.uAsciiBase.uvScale, 1, 1);
      }

      gl.uniform3f(b.uAsciiBase.maskColor, maskCol, maskCol, maskCol);
      gl.uniform3f(b.uAsciiBase.maskStops, maskStops[0], maskStops[1], maskStops[2]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // --- PASS 2: Draw instanced ASCII characters on top ---
      const maxFont = this.boxWidth < 720 ? 22 : 24;
      const fontSize = Math.max(7, Math.round(range(size, 7, maxFont)));
      const atlas = this.ensureGlyphAtlas(fontSize);

      const atlasKey = `${atlas.fontSize}@${atlas.dpr}`;
      if (this.glyphAtlasUploadedKey !== atlasKey) {
        this.glyphAtlasUploadedKey = atlasKey;
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, b.glyphAtlasTex);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          atlas.atlasCanvas,
        );
      } else {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, b.glyphAtlasTex);
      }

      const stepX = Math.max(range(spacing, 8, 24), atlas.widestGlyph * 1.08);
      const lineHeight = Math.max(
        range(spacing, 9, 26),
        atlas.atHeight * 1.12,
        fontSize * 1.04,
      );

      // Cells centered at (0.5 + col) * stepX < boxWidth.
      const cols = Math.max(1, Math.ceil(this.boxWidth / stepX - 0.5));
      const rows = Math.max(1, Math.ceil(this.boxHeight / lineHeight - 0.5));

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(b.asciiGlyphProg);

      gl.uniform1i(b.uAsciiGlyph.sampleTex, 0);
      gl.uniform1i(b.uAsciiGlyph.glyphAtlas, 2);
      gl.uniform2f(b.uAsciiGlyph.sampleSize, sw, sh);
      gl.uniform2f(b.uAsciiGlyph.boxSize, this.boxWidth, this.boxHeight);
      gl.uniform2f(b.uAsciiGlyph.step, stepX, lineHeight);
      gl.uniform2f(b.uAsciiGlyph.slotSize, atlas.slotCssW, atlas.slotCssH);
      gl.uniform1i(b.uAsciiGlyph.cols, cols);
      gl.uniform1f(b.uAsciiGlyph.low, low);
      gl.uniform1f(b.uAsciiGlyph.high, high);
      gl.uniform1f(b.uAsciiGlyph.strength, s);
      gl.uniform1f(b.uAsciiGlyph.darkInk, inkTone === 'shadows' ? 1.0 : 0.0);

      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, cols * rows);
      gl.disable(gl.BLEND);
    } else {
      // --- DITHER (Ordered Bayer 4x4 + vertical mask on top) ---
      const maxPx = this.boxWidth < 720 ? 7 : 9;
      const pixelSize = Math.max(2, Math.round(range(size, 2, maxPx)));
      const patternScale = Math.max(1, Math.round(range(spacing, 1, 4)));
      const levels = Math.max(2, Math.round(range(strength, 8, 2)));
      const blend = range(strength, 0.32, 1);

      const blocksW = Math.max(1, Math.round(this.boxWidth / pixelSize));
      const blocksH = Math.max(1, Math.round(this.boxHeight / pixelSize));

      gl.disable(gl.BLEND);
      gl.useProgram(b.ditherProg);
      gl.uniform1i(b.uDither.sampleTex, 0);
      gl.uniform2f(b.uDither.sampleSize, sw, sh);
      gl.uniform2f(b.uDither.blocksSize, blocksW, blocksH);
      gl.uniform1f(b.uDither.patternScale, patternScale);
      gl.uniform1f(b.uDither.levels, levels);
      gl.uniform1f(b.uDither.blend, blend);
      gl.uniform1f(b.uDither.strength, s);
      gl.uniform3f(b.uDither.maskColor, maskCol, maskCol, maskCol);
      gl.uniform3f(b.uDither.maskStops, maskStops[0], maskStops[1], maskStops[2]);

      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
  }

  private renderCanvas2DFallback(
    sampled: NonNullable<ReturnType<EffectLayer['sampleSource']>>,
  ): void {
    if (!this.fallbackCurrCanvas || !this.fallbackDitherCanvas) return;
    const ctx = this.fallbackCurrCanvas.getContext('2d');
    if (!ctx) return;

    const { imageData, sw, sh, low, high, crop } = sampled;
    const { filter, mask, palette, inkTone, strength, size, spacing } = this.settings;
    const s = clamp(strength, 0, 100) / 100;
    const maskStops = computeMaskStops(mask, this.isDarkPage);
    const maskRgb = this.isDarkPage ? '0, 0, 0' : '255, 255, 255';

    ctx.save();
    ctx.setTransform(this.effectiveDpr, 0, 0, this.effectiveDpr, 0, 0);

    const drawMask = (): void => {
      const grad = ctx.createLinearGradient(0, 0, 0, this.boxHeight);
      grad.addColorStop(0, `rgba(${maskRgb}, ${maskStops[0]})`);
      grad.addColorStop(0.42, `rgba(${maskRgb}, ${maskStops[1]})`);
      grad.addColorStop(1, `rgba(${maskRgb}, ${maskStops[2]})`);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, this.boxWidth, this.boxHeight);
    };

    if (filter === 'ascii') {
      ctx.imageSmoothingEnabled = true;
      if (palette === 'original') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, this.boxWidth, this.boxHeight);
        ctx.drawImage(
          this.source,
          crop.sx,
          crop.sy,
          crop.sw,
          crop.sh,
          0,
          0,
          this.boxWidth,
          this.boxHeight,
        );
      } else {
        this.samplingCtx.putImageData(imageData, 0, 0);
        ctx.drawImage(this.samplingCanvas, 0, 0, this.boxWidth, this.boxHeight);
      }

      drawMask();

      const maxFont = this.boxWidth < 720 ? 22 : 24;
      const fontSize = Math.max(7, Math.round(range(size, 7, maxFont)));
      const atlas = this.ensureGlyphAtlas(fontSize);
      const stepX = Math.max(range(spacing, 8, 24), atlas.widestGlyph * 1.08);
      const lineHeight = Math.max(
        range(spacing, 9, 26),
        atlas.atHeight * 1.12,
        fontSize * 1.04,
      );

      ctx.font = `${fontSize}px ${MONO_FONT_FAMILY}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      const darkInk = inkTone === 'shadows';
      const span = high - low;
      const mixAmt = 0.72 + 0.14 * s;
      const blackPt = 0.22 * s;
      const whitePt = 1 - 0.08 * s;
      const data = imageData.data;

      for (let y = lineHeight * 0.5; y < this.boxHeight; y += lineHeight) {
        const sy = Math.min(sh - 1, Math.floor((y / this.boxHeight) * sh));
        const rowOff = sy * sw;
        for (let x = stepX * 0.5; x < this.boxWidth; x += stepX) {
          const sx = Math.min(sw - 1, Math.floor((x / this.boxWidth) * sw));
          const off = (rowOff + sx) * 4;
          const r = data[off];
          const g = data[off + 1];
          const b = data[off + 2];
          const L = luminance(r, g, b);

          const raw = darkInk ? 1 - L : L;
          let t = raw;
          if (span >= 0.025) {
            const norm = clamp(darkInk ? (high - L) / span : (L - low) / span, 0, 1);
            t = raw * (1 - mixAmt) + norm * mixAmt;
          }

          const lev = clamp((t - blackPt) / Math.max(whitePt - blackPt, 1e-5), 0, 1);
          const tone = lev * (1 - s) + smoothstep01(lev) * s;
          if (tone <= 0.02) continue;

          const ch = ASCII_CHARS[Math.round(tone * 16)];
          if (!ch || ch === ' ') continue;

          let [h, sat, val] = rgbToHsv(r, g, b);
          val = clamp(val + (1 - val) * (0.24 + 0.18 * s + 0.24 * tone), 0, 1);
          sat = clamp(sat * (1 + 0.16 + 0.2 * s), 0, 1);
          const [ir, ig, ib] = hsvToRgb(h, sat, val);
          const alpha = clamp((0.12 + 0.7 * tone) * (0.72 + 0.28 * s), 0.06, 0.94);

          ctx.fillStyle = `rgba(${ir}, ${ig}, ${ib}, ${alpha.toFixed(3)})`;
          ctx.fillText(ch, x, y);
        }
      }
    } else {
      const maxPx = this.boxWidth < 720 ? 7 : 9;
      const pixelSize = Math.max(2, Math.round(range(size, 2, maxPx)));
      const patternScale = Math.max(1, Math.round(range(spacing, 1, 4)));
      const levels = Math.max(2, Math.round(range(strength, 8, 2)));
      const blend = range(strength, 0.32, 1);
      const satPush = 1 + 0.06 + 0.18 * s;

      const blocksW = Math.max(1, Math.round(this.boxWidth / pixelSize));
      const blocksH = Math.max(1, Math.round(this.boxHeight / pixelSize));

      this.fallbackDitherCanvas.width = blocksW;
      this.fallbackDitherCanvas.height = blocksH;
      const dCtx = this.fallbackDitherCanvas.getContext('2d');
      if (dCtx) {
        const outImg = dCtx.createImageData(blocksW, blocksH);
        const outData = outImg.data;
        const srcData = imageData.data;
        const lm1 = Math.max(levels - 1, 1);

        for (let by = 0; by < blocksH; by++) {
          const sy = Math.min(sh - 1, Math.floor(((by + 0.5) / blocksH) * sh));
          const my = Math.floor(by / patternScale) & 3;
          const bayerRow = BAYER_4X4[my];
          const srcRow = sy * sw;
          const outRow = by * blocksW;

          for (let bx = 0; bx < blocksW; bx++) {
            const sx = Math.min(sw - 1, Math.floor(((bx + 0.5) / blocksW) * sw));
            const sOff = (srcRow + sx) * 4;
            const r = srcData[sOff];
            const g = srcData[sOff + 1];
            const b = srcData[sOff + 2];

            const luma = 0.299 * r + 0.587 * g + 0.114 * b;
            const cr = clamp(luma + (r - luma) * satPush, 0, 255);
            const cg = clamp(luma + (g - luma) * satPush, 0, 255);
            const cb = clamp(luma + (b - luma) * satPush, 0, 255);

            const mx = Math.floor(bx / patternScale) & 3;
            const threshold = (bayerRow[mx] + 0.5) / 16;

            const quant = (c: number): number => {
              const scaled = (c / 255) * lm1;
              const base = Math.floor(scaled);
              const q = Math.min(lm1, base + (scaled - base > threshold ? 1 : 0));
              return Math.round(clamp(c + ((q / lm1) * 255 - c) * blend, 0, 255));
            };

            const oOff = (outRow + bx) * 4;
            outData[oOff] = quant(cr);
            outData[oOff + 1] = quant(cg);
            outData[oOff + 2] = quant(cb);
            outData[oOff + 3] = 255;
          }
        }

        dCtx.putImageData(outImg, 0, 0);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(this.fallbackDitherCanvas, 0, 0, this.boxWidth, this.boxHeight);
      }

      drawMask();
    }

    ctx.restore();
  }

  private compositeToScreen(): void {
    const elapsed = performance.now() - this.crossFadeStartMs;
    const mixAmt = elapsed >= CROSSFADE_MS ? 1.0 : clamp(elapsed / CROSSFADE_MS, 0, 1);

    if (this.glBackend) {
      const b = this.glBackend;
      const { gl } = b;
      const currTex = b.useAAsCurr ? b.texA : b.texB;
      const prevTex = b.useAAsCurr ? b.texB : b.texA;

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvasWidth, this.canvasHeight);
      gl.disable(gl.BLEND);
      gl.bindVertexArray(b.vao);
      gl.useProgram(b.compositeProg);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, currTex);
      gl.uniform1i(b.uComposite.currTex, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, prevTex);
      gl.uniform1i(b.uComposite.prevTex, 1);

      gl.uniform1f(b.uComposite.mixAmt, mixAmt);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // Single-pass cast pebbled frosted glass + optical refraction over the glass panel.
      if (this.glassPanel && this.panelWidthPx > 1 && this.panelHeightPx > 1) {
        const optics = resolveGlassPanelOptics(this.glassThemeCurrent);
        const dpr = Math.max(this.effectiveDpr, 1);

        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.useProgram(b.frostedGlassProg);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, currTex);
        gl.uniform1i(b.uFrostedGlass.texture, 0);

        gl.uniform2f(b.uFrostedGlass.size, this.canvasWidth, this.canvasHeight);
        gl.uniform2f(b.uFrostedGlass.regionOriginPx, this.panelOriginX, this.panelOriginY);
        gl.uniform2f(b.uFrostedGlass.regionSizePx, this.panelWidthPx, this.panelHeightPx);
        gl.uniform1f(b.uFrostedGlass.cornerRadiusPx, this.panelRadiusPx);
        gl.uniform1f(b.uFrostedGlass.dpr, dpr);
        gl.uniform1f(b.uFrostedGlass.blurRadiusPx, optics.blurRadiusCss * dpr);
        gl.uniform1f(b.uFrostedGlass.refractPx, optics.refractCss * dpr);
        gl.uniform1f(b.uFrostedGlass.bevelPx, optics.bevelCss * dpr);
        gl.uniform1f(b.uFrostedGlass.grainStrength, optics.grainStrength);
        gl.uniform1f(b.uFrostedGlass.dispersion, optics.dispersionScale);
        gl.uniform4f(
          b.uFrostedGlass.tintColor,
          optics.tintRgba[0],
          optics.tintRgba[1],
          optics.tintRgba[2],
          optics.tintRgba[3],
        );
        gl.uniform4f(
          b.uFrostedGlass.rimColor,
          optics.rimRgb[0],
          optics.rimRgb[1],
          optics.rimRgb[2],
          optics.isDark,
        );

        gl.drawArrays(gl.TRIANGLES, 0, 6);
        gl.disable(gl.BLEND);
      }
      return;
    }

    if (this.ctx2d && this.fallbackCurrCanvas) {
      this.ctx2d.globalAlpha = 1;
      if (mixAmt < 1 && this.fallbackPrevCanvas) {
        this.ctx2d.drawImage(this.fallbackPrevCanvas, 0, 0);
        this.ctx2d.globalAlpha = mixAmt;
        this.ctx2d.drawImage(this.fallbackCurrCanvas, 0, 0);
        this.ctx2d.globalAlpha = 1;
      } else {
        this.ctx2d.drawImage(this.fallbackCurrCanvas, 0, 0);
      }
    }
  }

  private startVideoLoop = (): void => {
    if (this.destroyed || !(this.source instanceof HTMLVideoElement)) return;
    const video = this.source;

    if (typeof video.requestVideoFrameCallback === 'function') {
      if (this.videoFrameCbId) return;
      const onFrame = (): void => {
        this.videoFrameCbId = 0;
        if (this.destroyed || video.paused || !this.isVisible) return;
        this.renderFrame();
        this.videoFrameCbId = video.requestVideoFrameCallback(onFrame);
      };
      this.videoFrameCbId = video.requestVideoFrameCallback(onFrame);
    } else {
      if (this.loopRafId) return;
      const onRaf = (): void => {
        this.loopRafId = 0;
        if (this.destroyed || video.paused || !this.isVisible) return;
        this.renderFrame();
        this.loopRafId = window.requestAnimationFrame(onRaf);
      };
      this.loopRafId = window.requestAnimationFrame(onRaf);
    }
  };

  private startCanvasLoop(): void {
    const tick = (): void => {
      if (this.destroyed) return;
      if (this.isVisible && !document.hidden) {
        this.renderFrame();
      }
      this.loopRafId = window.requestAnimationFrame(tick);
    };
    this.loopRafId = window.requestAnimationFrame(tick);
  }

  destroy(): void {
    this.destroyed = true;
    if (this.imageDebounceId) window.clearTimeout(this.imageDebounceId);
    if (this.crossFadeRafId) window.cancelAnimationFrame(this.crossFadeRafId);
    if (this.loopRafId) window.cancelAnimationFrame(this.loopRafId);

    if (
      this.videoFrameCbId &&
      this.source instanceof HTMLVideoElement &&
      typeof this.source.cancelVideoFrameCallback === 'function'
    ) {
      this.source.cancelVideoFrameCallback(this.videoFrameCbId);
    }

    this.source.removeEventListener('load', this.handleSourceLoaded);
    if (this.source instanceof HTMLVideoElement) {
      this.source.removeEventListener('play', this.startVideoLoop);
      this.source.removeEventListener('loadeddata', this.handleSourceLoaded);
    }

    this.resizeObserver?.disconnect();
    this.intersectionObserver?.disconnect();
    this.canvas.removeEventListener('webglcontextlost', this.handleContextLost);

    if (this.glBackend) {
      const b = this.glBackend;
      const { gl } = b;
      gl.deleteFramebuffer(b.fboA);
      gl.deleteFramebuffer(b.fboB);
      gl.deleteTexture(b.texA);
      gl.deleteTexture(b.texB);
      gl.deleteTexture(b.sampleTex);
      gl.deleteTexture(b.origTex);
      gl.deleteTexture(b.glyphAtlasTex);
      gl.deleteVertexArray(b.vao);
      gl.deleteProgram(b.asciiBaseProg);
      gl.deleteProgram(b.asciiGlyphProg);
      gl.deleteProgram(b.ditherProg);
      gl.deleteProgram(b.compositeProg);
      gl.deleteProgram(b.frostedGlassProg);
      this.glBackend = null;
    }

    if (this.ownsCanvas && this.canvas.parentNode) {
      this.canvas.parentNode.removeChild(this.canvas);
    }
  }
}
