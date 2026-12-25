export type FilterMode = 'ascii' | 'dither';

export type PaletteId =
  | 'original'
  | 'meadow'
  | 'blue'
  | 'amber'
  | 'lavender'
  | 'mono';

export type InkTone = 'shadows' | 'highlights';

export interface FilterParamValues {
  mask: number;
  palette: PaletteId;
  inkTone: InkTone;
  strength: number;
  size: number;
  spacing: number;
}

export interface EffectSettings extends FilterParamValues {
  filter: FilterMode;
}

export interface PaletteDefinition {
  id: Exclude<PaletteId, 'original'>;
  label: string;
  stops: readonly [string, string, string, string];
  swatchGradient: string;
  lut: Uint8Array; // 256 * 3 RGB bytes
}

export const ASCII_CHARS = '  .,:;-=+xX08S#&@';

export const BAYER_4X4: readonly (readonly number[])[] = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

export const RECOMMENDED_BY_FILTER: Record<FilterMode, FilterParamValues> = {
  ascii: {
    mask: 90,
    palette: 'original',
    inkTone: 'shadows',
    strength: 100,
    size: 37,
    spacing: 0,
  },
  dither: {
    mask: 88,
    palette: 'original',
    inkTone: 'shadows',
    strength: 100,
    size: 15,
    spacing: 0,
  },
};

export function createInitialSettings(filter: FilterMode = 'ascii'): EffectSettings {
  return {
    filter,
    ...RECOMMENDED_BY_FILTER[filter],
  };
}

export function range(v: number, a: number, b: number): number {
  return a + ((b - a) * v) / 100;
}

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function smoothstep01(x: number): number {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
}

export function luminance(r: number, g: number, b: number): number {
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

/**
 * Compute the three vertical mask stop opacities (0..1) for top, 42%, bottom.
 */
export function computeMaskStops(
  maskValue: number,
  isDarkPage: boolean,
): [number, number, number] {
  const v = clamp(maskValue, 0, 100);
  const bases: readonly [number, number, number] = isDarkPage
    ? [44, 20, 50]
    : [54, 20, 38];

  const calc = (base: number): number => {
    const stopPct =
      v <= 50
        ? base * Math.pow(v / 50, 1.08)
        : base + (100 - base) * Math.pow((v - 50) / 50, 1.08);
    return clamp(stopPct / 100, 0, 1);
  };

  return [calc(bases[0]), calc(bases[1]), calc(bases[2])];
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const PALETTE_STOP_POSITIONS = [0, 0.4, 0.74, 1] as const;

function buildPaletteLut(stops: readonly [string, string, string, string]): Uint8Array {
  const rgbs = stops.map(parseHexRgb);
  const lut = new Uint8Array(256 * 3);

  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let seg = 0;
    if (t >= PALETTE_STOP_POSITIONS[2]) {
      seg = 2;
    } else if (t >= PALETTE_STOP_POSITIONS[1]) {
      seg = 1;
    }

    const p0 = PALETTE_STOP_POSITIONS[seg];
    const p1 = PALETTE_STOP_POSITIONS[seg + 1];
    const localT = clamp((t - p0) / (p1 - p0), 0, 1);
    const c0 = rgbs[seg];
    const c1 = rgbs[seg + 1];

    const o = i * 3;
    lut[o] = Math.round(c0[0] + (c1[0] - c0[0]) * localT);
    lut[o + 1] = Math.round(c0[1] + (c1[1] - c0[1]) * localT);
    lut[o + 2] = Math.round(c0[2] + (c1[2] - c0[2]) * localT);
  }

  return lut;
}

function makePalette(
  id: Exclude<PaletteId, 'original'>,
  label: string,
  stops: readonly [string, string, string, string],
): PaletteDefinition {
  return {
    id,
    label,
    stops,
    swatchGradient: `linear-gradient(135deg, ${stops[1]}, ${stops[2]})`,
    lut: buildPaletteLut(stops),
  };
}

export const PALETTES: readonly PaletteDefinition[] = [
  makePalette('meadow', 'Meadow', ['#2B361F', '#677D45', '#AEBA78', '#E5E1BD']),
  makePalette('blue', 'Blue', ['#192A4D', '#326AC5', '#A2C2F1', '#EDF3FC']),
  makePalette('amber', 'Amber', ['#3C200F', '#A74C15', '#EF9A46', '#F7E7CA']),
  makePalette('lavender', 'Lavender', ['#292144', '#6552AB', '#B3A5E4', '#F0ECFB']),
  makePalette('mono', 'Mono', ['#151515', '#575757', '#A6A6A6', '#ECECEC']),
];

export const PALETTE_MAP: Record<Exclude<PaletteId, 'original'>, PaletteDefinition> = {
  meadow: PALETTES[0],
  blue: PALETTES[1],
  amber: PALETTES[2],
  lavender: PALETTES[3],
  mono: PALETTES[4],
};
