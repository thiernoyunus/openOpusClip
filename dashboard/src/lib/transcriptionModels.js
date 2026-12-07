// Transcription choices shared by the main upload form and the Trailer page.
// One <select> value per option: 'whisper:<size>' for Whisper, otherwise the
// engine id the backend takes as `transcription_engine`.

export const TRANSCRIPTION_GROUPS = [
  {
    label: 'Whisper · built-in · free',
    options: [
      { value: 'whisper:tiny', label: 'Whisper Tiny', help: 'Fastest, lowest accuracy' },
      { value: 'whisper:base', label: 'Whisper Base', help: 'Fast, the default' },
      { value: 'whisper:small', label: 'Whisper Small', help: 'Better accuracy, slower' },
      { value: 'whisper:medium', label: 'Whisper Medium', help: 'Strong accuracy, much slower' },
      { value: 'whisper:large-v3-turbo', label: 'Whisper Large v3 Turbo', help: 'Best Whisper accuracy, slow' },
    ],
  },
  {
    label: 'Cohere Transcribe 2 · built-in · free · 14 languages',
    options: [
      { value: 'cohere-nano', label: 'Cohere Transcribe 2 Nano', help: 'Fast and very accurate, about 1 GB download on first use' },
      { value: 'cohere', label: 'Cohere Transcribe 2', help: 'Most accurate, slower, about 4 GB download on first use' },
    ],
  },
  {
    label: 'Soniox · best for mixed-language speech · needs API key',
    options: [
      { value: 'soniox', label: 'Soniox v5', help: 'Best when speakers switch between languages' },
    ],
  },
];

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
