// Languages for the Translate page. The AI translator takes any language
// name, so "Other" lets people type one that isn't listed.

export const SOURCE_LANGUAGES = [
  'Auto-detect', 'Arabic', 'English', 'Urdu', 'Turkish', 'Persian', 'Indonesian', 'Malay',
  'Bengali', 'French', 'Somali', 'Swahili', 'Hausa', 'Spanish', 'German', 'Hindi',
];

export const TARGET_LANGUAGES = [
  'English', 'Arabic', 'French', 'Spanish', 'Urdu', 'Turkish', 'Indonesian', 'Malay', 'Bengali',
  'Somali', 'Swahili', 'Hausa', 'German', 'Italian', 'Portuguese', 'Dutch', 'Russian',
  'Persian', 'Hindi', 'Chinese', 'Japanese', 'Korean', 'Bosnian', 'Albanian', 'Pashto',
];

// Right-to-left scripts, so the editor shows these lines the right way round.
const RTL = new Set(['arabic', 'urdu', 'persian', 'pashto', 'hebrew', 'sindhi', 'kurdish', 'ar', 'ur', 'fa', 'ps', 'he']);
export function isRtl(language) {
  return RTL.has(String(language || '').trim().toLowerCase());
}
