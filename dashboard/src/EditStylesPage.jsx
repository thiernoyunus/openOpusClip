import { useState } from 'react';
import { Wand2 } from 'lucide-react';
import amberStudioPreview from './assets/style-amber-studio.mp4';
import crimsonNoirPreview from './assets/style-crimson-noir.mp4';
import editorialGridPreview from './assets/style-editorial-grid.mp4';
import marigoldPreview from './assets/style-marigold.mp4';
import tealDuskPreview from './assets/style-teal-dusk.mp4';
import AiKeyBanner from './components/AiKeyBanner';
import AiModelPicker from './components/AiModelPicker';
import ProcessingModal from './components/ProcessingModal';
import ToolProjectGrid from './components/ToolProjectGrid';
import TranscriptionPicker from './components/TranscriptionPicker';
import VideoSourcePicker from './components/VideoSourcePicker';
import { hasAiKey } from './lib/aiSettings';
import { formatJobDuration, isStyleProject } from './lib/projectHistory';
import { readSecret } from './lib/secretBox';
import { DEFAULT_ENGINE } from './lib/transcriptionModels';
import { useToolJob } from './lib/useToolJob';
import { useVideoSource } from './lib/useVideoSource';

// Keep the ids in sync with edit_style.STYLES.
const STYLES = [
  {
    id: 'editorial-grid',
    label: 'Editorial Grid',
    text: 'Dark set, giant words behind your head, lime for the key word.',
    preview: editorialGridPreview,
  },
  {
    id: 'amber-studio',
    label: 'Amber Studio',
    text: 'Warm lamp light, one glowing orange word on your chest. Coaching and advice.',
    preview: amberStudioPreview,
  },
  {
    id: 'teal-dusk',
    label: 'Teal Dusk',
    text: 'Your own bright room, calm cream cards. Selling, health and services.',
    preview: tealDuskPreview,
  },
  {
    id: 'crimson-noir',
    label: 'Crimson Noir',
    text: 'Dark cinema, heavy white words, red captions. Personal stories.',
    preview: crimsonNoirPreview,
  },
  {
    id: 'marigold',
    label: 'Marigold',
    text: 'Big yellow words behind your head, handwriting on top. Online shops and results.',
    preview: marigoldPreview,
  },
];

const openEditor = (id) => window.location.assign(`${window.location.pathname}?editorJob=${encodeURIComponent(id)}&clip=0#styles`);

// Upload a raw recording, pick a look, get the finished edit in the editor.
export default function EditStylesPage({ onGoToSettings }) {
  const sonioxKey = readSecret('soniox_key_v1');
  const video = useVideoSource('file'); // a raw recording is on this computer, not on YouTube
  const job = useToolJob(isStyleProject, openEditor);
  const [style, setStyle] = useState(STYLES[0].id);
  const [notes, setNotes] = useState('');
  const [transcription, setTranscription] = useState({ engine: DEFAULT_ENGINE, whisperModel: 'base' });
  const sonioxBlocked = transcription.engine === 'soniox' && !sonioxKey;

  const submit = async () => {
    if (!hasAiKey()) {
      alert('Add your AI provider key in Settings to edit a video.');
      onGoToSettings();
      return;
    }
    if (sonioxBlocked || job.submitting || !video.source) return;
    await job.start(video.source, {
      mode: 'style',
      editing_style: style,
      moment_prompt: notes.trim(),
      acknowledged: true,
      whisper_model: transcription.whisperModel,
      transcription_engine: transcription.engine,
      aspect_ratio: '9:16',
    }, { sonioxKey, kind: 'style' });
  };

  return (
    <>
      <div className="max-w-lg mx-auto">
        <div className="mb-8">
          <h1 className="text-3xl font-black bg-gradient-to-b from-white to-white/60 bg-clip-text text-transparent">Edit Styles</h1>
          <p className="text-zinc-400 mt-2 leading-relaxed">
            Upload a video of yourself talking and pick a style. The AI cuts the pauses and retakes, adds graphics
            that match what you say, and gives you a vertical video you can still change.
          </p>
        </div>

        {!hasAiKey() && <AiKeyBanner onGoToSettings={onGoToSettings}>The AI model in Settings plans the edit.</AiKeyBanner>}

        <div className="bg-surface border border-edge rounded-xl p-5 animate-[fadeIn_0.6s_ease-out]">
          <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
            <div role="group" aria-label="Editing style" className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-5">
              {STYLES.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  aria-pressed={style === s.id}
                  onClick={() => setStyle(s.id)}
                  className={`text-left rounded-xl border overflow-hidden transition-colors ${style === s.id ? 'border-viral/70' : 'border-edge hover:border-white/30'}`}
                >
                  <video src={s.preview} autoPlay loop muted playsInline aria-hidden="true" className="w-full aspect-[9/16] object-cover bg-black" />
                  <span className="block p-2.5">
                    <span className="block text-xs font-medium text-fg">{s.label}</span>
                    <span className="block text-[11px] text-muted mt-0.5 leading-snug">{s.text}</span>
                  </span>
                </button>
              ))}
            </div>

            <VideoSourcePicker video={video} prompt="Click to upload your raw video or drag and drop" />

            {video.source && (
              <div className="animate-[optionsReveal_0.28s_ease-out]">
                <p className="text-[11px] text-zinc-500 mt-3">Works best with one person facing the camera, up to 20 minutes.</p>
                <label className="block mt-5">
                  <span className="block text-xs font-medium text-zinc-400 mb-2">Instructions (optional)</span>
                  <textarea
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    maxLength={500}
                    rows={2}
                    placeholder="e.g. Show the three tools as a list. Spell my brand as NovaKit."
                    className="input-field resize-none"
                  />
                </label>
                <div className="block mt-5">
                  <span className="block text-xs font-medium text-zinc-400 mb-2">Transcription</span>
                  <TranscriptionPicker {...transcription} hasSonioxKey={!!sonioxKey} onChange={setTranscription} />
                </div>
                <AiModelPicker onGoToSettings={onGoToSettings} />
                <button
                  type="submit"
                  disabled={sonioxBlocked || job.submitting}
                  className="w-full mt-4 py-3 rounded-lg bg-fg text-[#18181b] font-medium text-sm hover:bg-white active:scale-[0.99] transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                >
                  <Wand2 size={16} /> Edit my video
                </button>
              </div>
            )}
          </form>
        </div>
      </div>

      <ToolProjectGrid
        job={job}
        noun="edit"
        icon={Wand2}
        emptyText="Your edited videos will appear here."
        detailOf={(p) => formatJobDuration(p.duration_seconds ?? p.durationSeconds)}
        onOpen={(p) => openEditor(p.id)}
        onReopen={(p) => job.reopen(p.id)}
      />

      {job.showModal && (
        <ProcessingModal
          {...job.modal}
          onOpenSettings={onGoToSettings}
          canRetryYouTube={!!job.modal.retryFrom || video.mode === 'url'}
          onYouTubeSignIn={() => job.signInToYouTube(submit)}
          doneTitle="Your edit is ready"
          doneText="Watch it, change what you like, then export"
          viewLabel="Open in the editor"
          onViewClips={() => job.jobId && openEditor(job.jobId)}
        />
      )}
    </>
  );
}
