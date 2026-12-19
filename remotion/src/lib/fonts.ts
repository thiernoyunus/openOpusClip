import { staticFile } from "remotion";

/**
 * CSS @font-face declaration for NotoSerif-Bold (bundled locally).
 * Use in components via: <style>{notoSerifFontFace}</style>
 */
export const NOTO_SERIF_FONT_FAMILY = "NotoSerif-Bold";

export const notoSerifFontFace = `
@font-face {
  font-family: '${NOTO_SERIF_FONT_FAMILY}';
  src: url('${staticFile("fonts/NotoSerif-Bold.ttf")}') format('truetype');
  font-weight: 700;
  font-style: normal;
}
`;

/**
 * Caption fonts bundled locally as variable TTFs. These render identically in
 * the in-browser preview/export and the headless render service. Variable axes
 * let one file cover every weight. The .ttf files live in remotion/public/fonts;
 * dashboard/public/fonts is a symlink to it, so there is a single copy.
 */
export const captionFontFaces = `
@font-face {
  font-family: 'Inter';
  src: url('${staticFile("fonts/Inter-Variable.ttf")}') format('truetype');
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'Space Grotesk';
  src: url('${staticFile("fonts/SpaceGrotesk-Variable.ttf")}') format('truetype');
  font-weight: 300 700;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'Outfit';
  src: url('${staticFile("fonts/Outfit-Variable.ttf")}') format('truetype');
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'Montserrat';
  src: url('${staticFile("fonts/Montserrat-Variable.ttf")}') format('truetype');
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'Gabarito';
  src: url('${staticFile("fonts/Gabarito-Variable.ttf")}') format('truetype');
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'Anton';
  src: url('${staticFile("fonts/Anton-Regular.ttf")}') format('truetype');
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'Poppins';
  src: url('${staticFile("fonts/Poppins-ExtraBold.ttf")}') format('truetype');
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'Instrument Serif';
  src: url('${staticFile("fonts/InstrumentSerif-Regular.ttf")}') format('truetype');
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
@font-face {
  /* Real italic for Instrument Serif (Luxe, Serif Mix) instead of a faked slant. */
  font-family: 'Instrument Serif';
  src: url('${staticFile("fonts/InstrumentSerif-Italic.ttf")}') format('truetype');
  font-weight: 100 900;
  font-style: italic;
  font-display: block;
}
@font-face {
  font-family: 'Playfair Display';
  src: url('${staticFile("fonts/PlayfairDisplay-Variable.ttf")}') format('truetype');
  font-weight: 400 900;
  font-style: normal;
  font-display: block;
}
@font-face {
  /* Pixel font for the Arcade style. */
  font-family: 'Press Start 2P';
  src: url('${staticFile("fonts/PressStart2P-Regular.ttf")}') format('truetype');
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'Fredoka';
  src: url('${staticFile("fonts/Fredoka-Variable.ttf")}') format('truetype');
  font-weight: 300 700;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'Bebas Neue';
  src: url('${staticFile("fonts/BebasNeue-Regular.ttf")}') format('truetype');
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'IM Fell English';
  src: url('${staticFile("fonts/IMFellEnglish-Regular.ttf")}') format('truetype');
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: 'Shantell Sans';
  src: url('${staticFile("fonts/ShantellSans-Variable.ttf")}') format('truetype');
  font-weight: 300 800;
  font-style: normal;
  font-display: block;
}
@font-face {
  /* Chunky comic caps for the MrBeast style (Apache 2.0, Google Fonts). */
  font-family: 'Luckiest Guy';
  src: url('${staticFile("fonts/LuckiestGuy-Regular.ttf")}') format('truetype');
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
@font-face {
  /* Arabic/RTL fallback. Bold static covers every requested weight (it's a
     fallback for non-Latin glyphs, not a primary weight-variable face). */
  font-family: 'Noto Sans Arabic';
  src: url('${staticFile("fonts/NotoSansArabic-Bold.ttf")}') format('truetype');
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
`;

/** Caption font families that need @font-face injection + a load wait before render. */
export const BUNDLED_CAPTION_FONTS = [
  "Inter",
  "Space Grotesk",
  "Outfit",
  "Montserrat",
  "Gabarito",
  "Anton",
  "Poppins",
  "Instrument Serif",
  "Luckiest Guy",
  "Playfair Display",
  "Press Start 2P",
  "Fredoka",
  "Bebas Neue",
  "IM Fell English",
  "Shantell Sans",
  // Not user-selectable; appended as the RTL fallback in getFontStack. Listed
  // here so the render service waits for it to load before rendering frames.
  "Noto Sans Arabic",
];

/**
 * Map of subtitle font families to their CSS-safe stacks. The first three are
 * bundled (see captionFontFaces); the rest are legacy system fonts kept for
 * back-compat with older saved projects.
 */
export const SUBTITLE_FONTS: Record<string, string> = {
  Inter: "'Inter', system-ui, -apple-system, sans-serif",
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
