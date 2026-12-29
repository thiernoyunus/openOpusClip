import { useState } from 'react';
import { Languages } from 'lucide-react';
import AiKeyBanner from './components/AiKeyBanner';
import AiModelPicker from './components/AiModelPicker';
import ProcessingModal from './components/ProcessingModal';
import ToolProjectGrid from './components/ToolProjectGrid';
import TranscriptionPicker from './components/TranscriptionPicker';
import VideoSourcePicker from './components/VideoSourcePicker';
import { hasAiKey } from './lib/aiSettings';
import { isTranslateProject } from './lib/projectHistory';
import { readSecret } from './lib/secretBox';
import { DEFAULT_ENGINE } from './lib/transcriptionModels';
import { SOURCE_LANGUAGES, TARGET_LANGUAGES } from './lib/translateLanguages';
import { useToolJob } from './lib/useToolJob';
import { useVideoSource } from './lib/useVideoSource';

const OTHER = '__other__';

// Open a finished translation in the subtitle editor (main.jsx routes it).
const openTranslation = (id) => {
  window.location.search = new URLSearchParams({ translateJob: id }).toString();
};

// The Translate tab: a whole lecture in, translated TV-style subtitles out.
// No moment finding and no reframing, unlike the Clip Generator and Trailer.
export default function TranslatePage({ onGoToSettings }) {
  const sonioxKey = readSecret('soniox_key_v1');
  const video = useVideoSource();
  const job = useToolJob(isTranslateProject);
  const [source, setSource] = useState('Auto-detect');
  const [target, setTarget] = useState('English');
  const [otherTarget, setOtherTarget] = useState('');
  const [notes, setNotes] = useState('');
  const [transcription, setTranscription] = useState({ engine: DEFAULT_ENGINE, whisperModel: 'base' });

  const sonioxBlocked = transcription.engine === 'soniox' && !sonioxKey;
  const targetLanguage = target === OTHER ? otherTarget.trim() : target;

  const submit = async () => {
    if (!hasAiKey()) {
      alert('Add your AI provider key in Settings to translate.');
      onGoToSettings();
      return;
    }
    if (sonioxBlocked || job.submitting || !targetLanguage || !video.source) return;
    await job.start(video.source, {
      mode: 'translate',
      acknowledged: true,
      whisper_model: transcription.whisperModel,
      transcription_engine: transcription.engine,
      source_language: source === 'Auto-detect' ? 'auto' : source,
      target_language: targetLanguage,
      translate_notes: notes,
    }, {
      sonioxKey,
      kind: 'translate',
      card: {
        targetLanguage,
        // Kept so reopening the card can retry with the same options.
        options: { source, target, otherTarget, notes, transcriptionEngine: transcription.engine, whisperModel: transcription.whisperModel },
      },
    });
  };

  // Show an unfinished or failed translation again, with its link and options
  // back in the form so "Sign in & retry" can resend it.
  const reopen = (p) => {
    if (p.type === 'url' && p.src) {
      video.setMode('url');
      video.setUrl(p.src);
    }
    const o = p.options;
    if (o) {
      if (o.source) setSource(o.source);
      if (o.target) setTarget(o.target);
      setOtherTarget(o.otherTarget || '');
      setNotes(o.notes || '');
      setTranscription((t) => ({ engine: o.transcriptionEngine || t.engine, whisperModel: o.whisperModel || t.whisperModel }));
    }
    job.reopen(p.id);
  };

  return (
    <>
      <div className="max-w-lg mx-auto">
        <div className="mb-8">
          <h1 className="text-3xl font-black bg-gradient-to-b from-white to-white/60 bg-clip-text text-transparent">
            Translate
          </h1>
          <p className="text-zinc-400 mt-2 leading-relaxed">
            Translate a whole lecture or talk into subtitles, the way TV and Netflix do them. Paste a
            YouTube link or upload a video, then fix any line and its timing in the subtitle editor and
            export the video, the SRT file, or both.
          </p>
        </div>

        {!hasAiKey() && (
          <AiKeyBanner onGoToSettings={onGoToSettings}>The AI model in Settings does the translating.</AiKeyBanner>
        )}

        <div className="bg-surface border border-edge rounded-xl p-5 animate-[fadeIn_0.6s_ease-out]">
          <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
            <VideoSourcePicker video={video} prompt="Click to upload a lecture or drag and drop" />

            {video.source && (
              <div className="animate-[optionsReveal_0.28s_ease-out]">
                <div className="grid grid-cols-2 gap-3 mt-5">
                  <label className="block">
                    <span className="block text-xs font-medium text-zinc-400 mb-2">Spoken language</span>
                    <select value={source} onChange={(e) => setSource(e.target.value)} className="input-field cursor-pointer">
                      {SOURCE_LANGUAGES.map((l) => <option key={l} value={l}>{l}</option>)}
                    </select>
                  </label>
                  <label className="block">
                    <span className="block text-xs font-medium text-zinc-400 mb-2">Translate into</span>
                    <select value={target} onChange={(e) => setTarget(e.target.value)} className="input-field cursor-pointer">
                      {TARGET_LANGUAGES.map((l) => <option key={l} value={l}>{l}</option>)}
                      <option value={OTHER}>Other…</option>
                    </select>
                  </label>
                </div>
                {target === OTHER && (
                  <input
                    value={otherTarget}
                    onChange={(e) => setOtherTarget(e.target.value)}
                    placeholder="Type a language, e.g. Wolof"
                    maxLength={40}
                    className="input-field mt-3"
                  />
                )}

                <label className="block mt-5">
                  <span className="block text-xs font-medium text-zinc-400 mb-2">Notes for the translator (optional)</span>
                  <textarea
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    rows={3}
                    maxLength={2000}
                    placeholder={"Who is speaking, terms to keep, how to spell names.\ne.g. The speaker is Shaykh Ahmad. Keep \"tawhid\" and \"sunnah\" as they are."}
                    className="input-field resize-y"
                  />
                </label>

                <div className="block mt-5">
                  <span className="block text-xs font-medium text-zinc-400 mb-2">Transcription</span>
                  <TranscriptionPicker {...transcription} hasSonioxKey={!!sonioxKey} onChange={setTranscription} />
                </div>

                <button
                  type="submit"
                  disabled={sonioxBlocked || job.submitting || !targetLanguage}
                  className="w-full mt-5 py-3 rounded-lg bg-fg text-[#18181b] font-medium text-sm hover:bg-white active:scale-[0.99] transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                >
                  <Languages size={16} />
                  Translate video
                </button>
                <AiModelPicker onGoToSettings={onGoToSettings} className="mx-auto mt-3" />
              </div>
            )}
          </form>
        </div>
      </div>

      <ToolProjectGrid
        job={job}
        noun="translation"
        icon={Languages}
        emptyText="Your translated videos will appear here."
        detailOf={(p) => p.targetLanguage}
        onOpen={(p) => openTranslation(p.id)}
        onReopen={reopen}
      />

      {job.showModal && (
        <ProcessingModal
          {...job.modal}
          onOpenSettings={onGoToSettings}
          canRetryYouTube={!!job.modal.retryFrom || video.mode === 'url'}
          onYouTubeSignIn={() => job.signInToYouTube(submit)}
          doneTitle="Your subtitles are ready"
          doneText="Open the subtitle editor to check the translation"
          viewLabel="Open editor"
          onViewClips={() => job.jobId && openTranslation(job.jobId)}
        />
      )}
    </>
  );
}
