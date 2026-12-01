export const THEME = {
  background: "#0b0d10",
  surface: "#14181d",
  text: "#e6edf3",
  muted: "#9aa7b4",
  accent: "#7ee787",
  warn: "#f2cc60",
  danger: "#ff7b72",
} as const;

export type ThemeToken = keyof typeof THEME;

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function channelLinear(channel: number): number {
  const srgb = channel / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.x relative luminance of a #rrggbb color. */
export function relativeLuminance(hex: string): number {
  if (!HEX_COLOR.test(hex)) {
    throw new RangeError(`expected a #rrggbb color, got ${hex}`);
  }
  const r = channelLinear(parseInt(hex.slice(1, 3), 16));
  const g = channelLinear(parseInt(hex.slice(3, 5), 16));
  const b = channelLinear(parseInt(hex.slice(5, 7), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.x contrast ratio between two #rrggbb colors, from 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Copies every theme token into a CSS custom property (--background, --surface, ...). */
export function applyThemeVariables(root: HTMLElement): void {
  for (const [token, value] of Object.entries(THEME)) {
    root.style.setProperty(`--${token}`, value);
  }
}
