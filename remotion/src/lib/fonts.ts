import { staticFile } from "remotion";

/**
 * Caption fonts bundled locally as variable TTFs. These render identically in
 * the in-browser preview/export and the headless render service. Variable axes
 * let one file cover every weight. The .ttf files live in remotion/public/fonts;
 * dashboard/public/fonts is a symlink to it, so there is a single copy.
 */
const FONT_FILES: [family: string, file: string, weight: string, style?: string][] = [
  ["Inter", "Inter-Variable.ttf", "100 900"],
  ["Inter Tight", "InterTight-latin.woff2", "100 900"], // the Editorial Grid editing style
  ["Space Grotesk", "SpaceGrotesk-Variable.ttf", "300 700"],
  ["Outfit", "Outfit-Variable.ttf", "100 900"],
  ["Montserrat", "Montserrat-Variable.ttf", "100 900"],
  ["Gabarito", "Gabarito-Variable.ttf", "100 900"],
  ["Anton", "Anton-Regular.ttf", "100 900"],
  ["Poppins", "Poppins-ExtraBold.ttf", "100 900"],
  ["Instrument Serif", "InstrumentSerif-Regular.ttf", "100 900"],
  ["Instrument Serif", "InstrumentSerif-Italic.ttf", "100 900", "italic"], // a real italic instead of a faked slant
  ["Playfair Display", "PlayfairDisplay-Variable.ttf", "400 900"],
  ["Playfair Display", "PlayfairDisplay-Italic-latin.woff2", "400 900", "italic"], // the DOAC style's last words
  ["Press Start 2P", "PressStart2P-Regular.ttf", "100 900"], // pixel font for the Arcade style
  ["Fredoka", "Fredoka-Variable.ttf", "300 700"],
  ["Bebas Neue", "BebasNeue-Regular.ttf", "100 900"],
  ["IM Fell English", "IMFellEnglish-Regular.ttf", "100 900"],
  ["Shantell Sans", "ShantellSans-Variable.ttf", "300 800"],
  ["Luckiest Guy", "LuckiestGuy-Regular.ttf", "100 900"], // comic caps for the MrBeast style
  ["Permanent Marker", "PermanentMarker-Regular.ttf", "100 900"],
  ["Bowlby One", "BowlbyOne-Regular.ttf", "100 900"],
  ["Barlow Condensed", "BarlowCondensed-Bold.ttf", "100 900"],
  ["Pinyon Script", "PinyonScript-Regular.ttf", "100 900"],
  // Not user-selectable: getFontStack appends it as the RTL fallback. The bold
  // static file stands in for every weight.
  ["Noto Sans Arabic", "NotoSansArabic-Bold.ttf", "100 900"],
];

export const captionFontFaces = FONT_FILES.map(
  ([family, file, weight, style = "normal"]) => `
@font-face {
  font-family: '${family}';
  src: url('${staticFile(`fonts/${file}`)}') format('${file.endsWith("woff2") ? "woff2" : "truetype"}');
  font-weight: ${weight};
  font-style: ${style};
  font-display: block;
}`
).join("");

/** Caption font families that need a load wait before render. */
export const BUNDLED_CAPTION_FONTS = [...new Set(FONT_FILES.map(([family]) => family))];

/** document.fonts.load() specs that make the render wait for every bundled face. */
export const CAPTION_FONT_LOAD_SPECS = FONT_FILES.map(([family, , , style = "normal"]) => `${style} 700 64px "${family}"`);

/**
 * Map of subtitle font families to their CSS-safe stacks. The last six are
 * system fonts that aren't bundled: they still work for saved projects, but the
 * font menu leaves them out because the Docker renderer doesn't have them.
 */
export const SUBTITLE_FONTS: Record<string, string> = {
  Inter: "'Inter', system-ui, -apple-system, sans-serif",
  "Inter Tight": "'Inter Tight', 'Inter', system-ui, sans-serif",
  "Space Grotesk": "'Space Grotesk', system-ui, sans-serif",
  Outfit: "'Outfit', system-ui, sans-serif",
  Montserrat: "'Montserrat', system-ui, sans-serif",
  Gabarito: "'Gabarito', system-ui, sans-serif",
  Anton: "'Anton', Impact, sans-serif",
  Poppins: "'Poppins', system-ui, sans-serif",
  "Instrument Serif": "'Instrument Serif', Georgia, serif",
  "Luckiest Guy": "'Luckiest Guy', Impact, sans-serif",
  "Playfair Display": "'Playfair Display', Georgia, serif",
  "Press Start 2P": "'Press Start 2P', 'Courier New', monospace",
  Fredoka: "'Fredoka', system-ui, sans-serif",
  "Bebas Neue": "'Bebas Neue', Impact, sans-serif",
  "IM Fell English": "'IM Fell English', Georgia, serif",
  "Shantell Sans": "'Shantell Sans', 'Comic Sans MS', sans-serif",
  "Permanent Marker": "'Permanent Marker', 'Comic Sans MS', cursive",
  "Bowlby One": "'Bowlby One', Impact, sans-serif",
  "Barlow Condensed": "'Barlow Condensed', Impact, sans-serif",
  "Pinyon Script": "'Pinyon Script', 'Snell Roundhand', cursive",
  Verdana: "Verdana, Geneva, sans-serif",
  Arial: "Arial, Helvetica, sans-serif",
  Impact: "Impact, Haettenschweiler, sans-serif",
  Helvetica: "Helvetica, Arial, sans-serif",
  Georgia: "Georgia, 'Times New Roman', serif",
  "Courier New": "'Courier New', Courier, monospace",
};

export function getFontStack(fontFamily: string): string {
  // Append the Arabic/RTL fallback to every stack so non-Latin glyphs (Arabic,
  // Persian, Urdu) render instead of tofu boxes, while Latin keeps the chosen
  // font. The render service preloads 'Noto Sans Arabic' (see BUNDLED_CAPTION_FONTS).
  const base = SUBTITLE_FONTS[fontFamily] ?? fontFamily;
  return `${base}, 'Noto Sans Arabic'`;
}
