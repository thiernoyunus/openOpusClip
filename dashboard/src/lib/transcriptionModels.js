// Transcription choices shared by the main upload form and the Trailer page.
// One picker value per option: 'whisper:<size>' for Whisper, otherwise the
// engine id the backend takes as `transcription_engine`.

// Cohere Transcribe 2 Nano is the default: fast, very accurate, free, local.
export const DEFAULT_ENGINE = 'cohere-nano';

// Grouped for the picker. Each group shows its languages in full (the old
// <select> cut long lists off). `recommended` puts a badge on the group.
export const TRANSCRIPTION_GROUPS = [
  {
    id: 'cohere',
    name: 'Cohere Transcribe 2',
    tags: ['Free', 'Runs on your computer'],
    recommended: true,
    languages: [
      'English', 'French', 'German', 'Italian', 'Spanish', 'Portuguese', 'Greek', 'Dutch',
      'Polish', 'Chinese (Mandarin)', 'Japanese', 'Korean', 'Vietnamese', 'Arabic',
    ],
    options: [
      { value: 'cohere-nano', label: 'Cohere Transcribe 2 Nano', help: 'Very accurate and very fast', isDefault: true },
      { value: 'cohere', label: 'Cohere Transcribe 2', help: 'Most accurate, still fast' },
    ],
  },
  {
    id: 'whisper',
    name: 'Whisper',
    tags: ['Free', 'Runs on your computer'],
    languages: [
      'English', 'Chinese', 'German', 'Spanish', 'Russian', 'Korean', 'French', 'Japanese',
      'Portuguese', 'Turkish', 'Polish', 'Catalan', 'Dutch', 'Arabic', 'Swedish', 'Italian',
      'Indonesian', 'Hindi', 'Finnish', 'Vietnamese', 'Hebrew', 'Ukrainian', 'Greek', 'Malay',
      'Czech', 'Romanian', 'Danish', 'Hungarian', 'Tamil', 'Norwegian', 'Thai', 'Urdu', 'Croatian',
      'Bulgarian', 'Lithuanian', 'Latin', 'Maori', 'Malayalam', 'Welsh', 'Slovak', 'Telugu',
      'Persian', 'Latvian', 'Bengali', 'Serbian', 'Azerbaijani', 'Slovenian', 'Kannada',
      'Estonian', 'Macedonian', 'Breton', 'Basque', 'Icelandic', 'Armenian', 'Nepali', 'Mongolian',
      'Bosnian', 'Kazakh', 'Albanian', 'Swahili', 'Galician', 'Marathi', 'Punjabi', 'Sinhala',
      'Khmer', 'Shona', 'Yoruba', 'Somali', 'Afrikaans', 'Occitan', 'Georgian', 'Belarusian',
      'Tajik', 'Sindhi', 'Gujarati', 'Amharic', 'Yiddish', 'Lao', 'Uzbek', 'Faroese',
      'Haitian Creole', 'Pashto', 'Turkmen', 'Nynorsk', 'Maltese', 'Sanskrit', 'Luxembourgish',
      'Myanmar', 'Tibetan', 'Tagalog', 'Malagasy', 'Assamese', 'Tatar', 'Hawaiian', 'Lingala',
      'Hausa', 'Bashkir', 'Javanese', 'Sundanese',
    ],
    options: [
      { value: 'whisper:tiny', label: 'Whisper Tiny', help: 'Fastest, lowest accuracy' },
      { value: 'whisper:base', label: 'Whisper Base', help: 'Fast, basic accuracy' },
      { value: 'whisper:small', label: 'Whisper Small', help: 'Better accuracy, slower' },
      { value: 'whisper:medium', label: 'Whisper Medium', help: 'Strong accuracy, much slower' },
      { value: 'whisper:large-v3-turbo', label: 'Whisper Large v3 Turbo', help: 'Best Whisper accuracy, slow' },
    ],
  },
  {
    id: 'soniox',
    name: 'Soniox',
    tags: ['Needs API key'],
    note: 'Best when speakers switch between languages in one video.',
    options: [
      { value: 'soniox', label: 'Soniox v5', help: 'Best for mixed-language speech' },
    ],
  },
];

// <select> value -> { group, option } (falls back to the default).
export function findTranscriptionOption(value) {
  for (const group of TRANSCRIPTION_GROUPS) {
    const option = group.options.find((o) => o.value === value);
    if (option) return { group, option };
  }
  return findTranscriptionOption(DEFAULT_ENGINE);
}

// Engine + Whisper size -> the <select> value.
export function transcriptionValue(engine, whisperModel) {
  return engine === 'whisper' || !engine ? `whisper:${whisperModel || 'base'}` : engine;
}

// <select> value -> { engine, whisperModel }. Non-Whisper engines keep the
// previous Whisper size so switching back restores it.
export function parseTranscriptionValue(value, currentWhisperModel = 'base') {
  if (value.startsWith('whisper:')) {
    return { engine: 'whisper', whisperModel: value.split(':')[1] };
  }
  return { engine: value, whisperModel: currentWhisperModel };
}
