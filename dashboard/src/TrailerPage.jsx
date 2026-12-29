import { useEffect, useState } from 'react';
import { Film } from 'lucide-react';
import AiKeyBanner from './components/AiKeyBanner';
import AiModelPicker from './components/AiModelPicker';
import ProcessingModal from './components/ProcessingModal';
import ToolProjectGrid from './components/ToolProjectGrid';
import TranscriptionPicker from './components/TranscriptionPicker';
import VideoSourcePicker from './components/VideoSourcePicker';
import { getApiUrl } from './config';
import { hasAiKey } from './lib/aiSettings';
import { ASPECT_RATIOS } from './lib/aspectRatios';
import { formatJobDuration, isTrailerProject, repairDarkThumbnails } from './lib/projectHistory';
import { readSecret } from './lib/secretBox';
import { DEFAULT_ENGINE } from './lib/transcriptionModels';
import { useToolJob } from './lib/useToolJob';
import { useVideoSource } from './lib/useVideoSource';

// Pace presets mirror main.TRAILER_PACE_PRESETS. Moments are finished
// thoughts (~2-8s); the preset scales how many the trailer holds.
const PACES = [
  { value: 'punchy', label: 'Punchy · ~35s, tightest' },
  { value: 'standard', label: 'Standard · ~60s (recommended)' },
  { value: 'extended', label: 'Extended · ~90s' },
];

// Open a finished trailer in the editor (main.jsx routes it).
const openTrailer = (id) => {
  window.location.search = new URLSearchParams({ editorJob: id, clip: '0' }).toString();
};
const openWhenReady = (id, data) => {
  if (data.result?.clips?.[0]) openTrailer(id);
};

// "3m 12s" once finished, "running 3m 12s" until then.
const durationText = (p, processing) => {
  const seconds = p.duration_seconds ?? p.durationSeconds ?? (processing && p.createdAt ? (Date.now() - p.createdAt) / 1000 : null);
  const text = formatJobDuration(seconds);
  return text && processing ? `running ${text}` : text;
};

// Rendered as a tab inside App (like SocialCalendar), not a standalone page.
export default function TrailerPage({ onGoToSettings }) {
  const sonioxKey = readSecret('soniox_key_v1');
  const video = useVideoSource();
  const job = useToolJob(isTrailerProject, openWhenReady);
  const { setProjects } = job;
  const [aspectRatio, setAspectRatio] = useState('16:9');
  const [pace, setPace] = useState('standard');
  const [smartPlacement, setSmartPlacement] = useState(true);
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [transcription, setTranscription] = useState({ engine: DEFAULT_ENGINE, whisperModel: 'base' });

  const sonioxBlocked = transcription.engine === 'soniox' && !sonioxKey;

  // Give uploads with a black (or no) cover a real frame from the video.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const repaired = await repairDarkThumbnails(getApiUrl, isTrailerProject);
      if (!cancelled && repaired) setProjects(repaired);
    })();
    return () => { cancelled = true; };
  }, [setProjects]);

  const submit = async () => {
    if (!hasAiKey()) {
      alert('Add your AI provider key in Settings to generate a trailer.');
      onGoToSettings();
      return;
    }
    if (sonioxBlocked || job.submitting || !video.source) return;
    await job.start(video.source, {
      mode: 'trailer',
      trailer_pace: pace,
      smart_placement: smartPlacement,
      trailer_title: title.trim(),
      moment_prompt: notes.trim(),
      acknowledged: true,
      whisper_model: transcription.whisperModel,
      transcription_engine: transcription.engine,
      aspect_ratio: aspectRatio,
    }, { sonioxKey, kind: 'trailer', titlePrefix: 'Trailer · ' });
  };

  return (
    <>
      <div className="max-w-lg mx-auto">
        <div className="mb-8">
          <h1 className="text-3xl font-black bg-gradient-to-b from-white to-white/60 bg-clip-text text-transparent">
            Podcast Trailer
          </h1>
          <p className="text-zinc-400 mt-2 leading-relaxed">
            Turn a full podcast episode into one gripping cold-open trailer. The AI scripts the best
            moments into a coherent Diary-of-a-CEO-style story that ends on a cliffhanger — then drops
            you into the editor to fine-tune.
          </p>
        </div>

        {!hasAiKey() && (
          <AiKeyBanner onGoToSettings={onGoToSettings}>The AI model in Settings picks the moments.</AiKeyBanner>
        )}

        <div className="bg-surface border border-edge rounded-xl p-5 animate-[fadeIn_0.6s_ease-out]">
          <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
            <VideoSourcePicker video={video} prompt="Click to upload a podcast or drag and drop" />

            {/* Options appear once there's a video to work with, same as the
                Clip Generator (MediaInput's hasInput reveal) — the screen
                starts simple and fills in as you go, instead of dumping every
                setting on you before you've even picked a video. */}
            {video.source && (
            <div className="animate-[optionsReveal_0.28s_ease-out]">
            <label className="block mt-5">
              <span className="block text-xs font-medium text-zinc-400 mb-2">Episode title (optional)</span>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={200}
                placeholder="The title the episode goes out under"
                className="input-field"
              />
              <span className="block text-[11px] text-zinc-500 mt-2">
                Sets the subject. The trailer builds up to it and leaves the answer for the episode.
              </span>
            </label>

            <label className="block mt-5">
              <span className="block text-xs font-medium text-zinc-400 mb-2">Trailer instructions (optional)</span>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                maxLength={500}
                rows={2}
                placeholder="e.g. Open on the story about losing the house. The guest is Sara."
                className="input-field resize-none"
              />
            </label>

            <label className="block mt-5">
              <span className="block text-xs font-medium text-zinc-400 mb-2">Aspect ratio</span>
              <select
                value={aspectRatio}
                onChange={(e) => setAspectRatio(e.target.value)}
                className="input-field cursor-pointer"
              >
                {ASPECT_RATIOS.map((a) => (
                  <option key={a.value} value={a.value}>
                    {a.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="block mt-5">
              <span className="block text-xs font-medium text-zinc-400 mb-2">Length &amp; pace</span>
              <select
                value={pace}
                onChange={(e) => setPace(e.target.value)}
                className="input-field cursor-pointer"
              >
                {PACES.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
              <span className="block text-[11px] text-zinc-500 mt-2">
                All follow the DOAC story arc — longer just holds more beats, not slower ones.
              </span>
            </label>

            <label className="flex items-start gap-2.5 mt-5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={smartPlacement}
                onChange={(e) => setSmartPlacement(e.target.checked)}
                className="mt-0.5 accent-primary cursor-pointer"
              />
              <span>
                <span className="block text-xs font-medium text-zinc-300">Keep captions off faces</span>
                <span className="block text-[11px] text-zinc-500 mt-0.5">
                  Place captions beside the speaker or at the bottom, shot by shot. Works on wide and
                  square formats; 9:16 stays at the bottom.
                </span>
              </span>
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
              <Film size={16} />
              Generate trailer
            </button>
            </div>
            )}
          </form>
        </div>
      </div>

      <ToolProjectGrid
        job={job}
        noun="trailer"
        icon={Film}
        emptyText="Your generated trailers will appear here."
        emptyHint="Drop a podcast link or upload an episode to get started."
        titleOf={(p) => (p.title || 'Trailer').replace(/^Trailer · /, '')}
        detailOf={durationText}
        onOpen={(p) => openTrailer(p.id)}
        onReopen={(p) => job.reopen(p.id)}
      />

      {job.showModal && (
        <ProcessingModal
          {...job.modal}
          onOpenSettings={onGoToSettings}
          canRetryYouTube={!!job.modal.retryFrom || video.mode === 'url'}
          onYouTubeSignIn={() => job.signInToYouTube(submit)}
          onViewClips={() => job.jobId && openTrailer(job.jobId)}
        />
      )}
    </>
  );
}
