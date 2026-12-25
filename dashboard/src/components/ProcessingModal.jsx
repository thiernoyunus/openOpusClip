import { useEffect, useRef, useState } from 'react';
import { X, ArrowDown, Check, ChevronRight, Loader2, RotateCcw, Youtube } from 'lucide-react';
import { stagesFromLogs, friendlyFailureFromLogs } from '../lib/projectHistory';

// Colorize a log line the way Opus does: highlight quoted strings, dim routine
// lines, green for success/progress, red for errors.
function logColor(line) {
  const l = line.toLowerCase();
  if (l.includes('error') || l.includes('failed') || l.includes('exception')) return 'text-red-400';
  if (l.includes('success') || l.includes('finished') || l.includes('done') || l.includes('completed') || l.includes('%')) return 'text-viral';
  if (l.startsWith('fetching') || l.includes('starting') || l.includes('job started')) return 'text-fg';
  return 'text-muted';
}

// What Retry reuses, by the stage it restarts from (app.py _retry_point).
const RETRY_COPY = {
  analyze: {
    title: 'Retry from finding clips',
    body: 'The video and transcript are saved, so this skips the download and transcription.',
  },
  transcribe: {
    title: 'Retry from transcription',
    body: 'The video is saved, so this skips the download.',
  },
  download: {
    title: 'Try again',
    body: 'The video was not downloaded yet, so this starts from the beginning.',
  },
};

export default function ProcessingModal({
  open,
  onClose,
  logs = [],
  status,
  phase,
  duration,
  youtubeAuthRequired = false,
  canRetryYouTube = false,
  youtubeAuthBusy = false,
  youtubeAuthError = null,
  onYouTubeSignIn,
  retryFrom = null,
  retryBusy = false,
  retryError = null,
  onRetry,
  onViewClips,
  // Wording for tools whose result isn't clips (Translate).
  doneTitle = 'Your clips are ready',
  doneText = 'Open the project to review and edit your clips',
  viewLabel = 'View clips',
}) {
  const endRef = useRef(null);
  const scrollRef = useRef(null);
  // Stick to the newest line only while the user is already at the bottom.
  // Once they scroll up to read, leave them there until they come back down.
  // The parent mounts this only while open, so state resets fresh per run.
  const pinnedRef = useRef(true);
  const [pinned, setPinned] = useState(true);
  // Raw log is secondary: hidden behind a disclosure so the friendly checklist
  // reads first. Auto-opens on failure so the error is visible without a click.
  const [showDetails, setShowDetails] = useState(false);
  const autoOpenedRef = useRef(false);

  const pinToBottom = () => {
    pinnedRef.current = true;
    setPinned(true);
  };

  useEffect(() => {
    // Instant (not smooth): a smooth animation fires intermediate scroll events
    // that read as "not at bottom" and would unpin us mid-stream.
    if (open && showDetails && pinnedRef.current) endRef.current?.scrollIntoView({ block: 'end' });
  }, [logs, open, showDetails]);

  useEffect(() => {
    // Gate on `open`: TrailerPage keeps the modal mounted, so a job that fails
    // after "Run in background" must not flip these while closed — that would
    // undo the reset below and leak expanded details into the next run. When the
    // user reopens a failed job, open flips true here and the log auto-opens then.
    if (open && status === 'error' && !autoOpenedRef.current) {
      pinToBottom(); // land on the error line, not wherever a prior mount left off
      setShowDetails(true);
      autoOpenedRef.current = true;
    }
  }, [open, status]);

  // Reset per-open so state never leaks between jobs. App.jsx unmounts the modal
  // while closed, but TrailerPage keeps it mounted with open={showModal}, so
  // without this a hidden-details / unpinned state would carry into the next run.
  useEffect(() => {
    if (!open) {
      setShowDetails(false);
      autoOpenedRef.current = false;
      pinnedRef.current = true; // ref only — modal renders null while closed;
      // `pinned` state re-syncs when the log is reopened (toggleDetails pins).
    }
  }, [open]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (atBottom === pinnedRef.current) return; // no-op when the flag hasn't flipped
    pinnedRef.current = atBottom;
    setPinned(atBottom);
  };

  const toggleDetails = () => {
    // Reopening remounts the scroll box; start pinned at the latest line rather
    // than stuck at the top where the previous mount was scrolled.
    if (!showDetails) pinToBottom();
    setShowDetails((v) => !v);
  };

  const jumpToLatest = () => {
    pinToBottom();
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  };

  if (!open) return null;

  const done = status === 'complete';
  const failed = status === 'error';
  // Rows follow the backend's stage markers; steps a mode never runs (e.g.
  // finding moments in the captions tool) show as skipped, not done.
  const stages = stagesFromLogs(logs, status);
  const activeStage = stages.find((s) => s.state === 'active');
  const friendlyFailure = failed ? friendlyFailureFromLogs(logs) : null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-sm p-4" onClick={onClose}>
      <div
        className="bg-surface border border-edge rounded-xl w-full max-w-xl max-h-[90vh] overflow-y-auto shadow-2xl animate-[fadeIn_0.2s_ease-out]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between p-5 pb-3">
          <div className="min-w-0">
            <h2 className="text-base font-medium text-fg">
              {done ? doneTitle : failed ? (friendlyFailure ? 'Not enough disk space' : 'Processing failed') : 'Your video is processing'}
            </h2>
            <p className="text-xs text-muted mt-1 truncate">
              {done
                ? `${doneText}${duration ? ` — finished in ${duration}` : ''}.`
                : failed
                  ? (friendlyFailure ? 'The video could not be saved.' : 'See technical details below for the error.')
                  : `You'll get a notification once it's done${duration ? ` — running ${duration}` : ''}.`}
            </p>
          </div>
          <button onClick={onClose} aria-label="Close" className="text-muted hover:text-fg transition-colors shrink-0 ml-3">
            <X size={18} />
          </button>
        </div>

        <div className="px-5">
          {friendlyFailure && (
            <div className="mb-4 p-4 rounded-lg border border-amber-500/30 bg-amber-500/10" role="alert">
              <p className="text-sm text-fg leading-relaxed">{friendlyFailure}</p>
            </div>
          )}

          {/* Friendly stage checklist — the primary, plain-language view. */}
          <ul className="bg-canvas border border-edge rounded-lg p-4 space-y-0.5">
            {stages.map(({ key, label, state }) => {
              return (
                <li key={key} className="flex items-center gap-2.5 py-1">
                  <span className="shrink-0 w-4 h-4 flex items-center justify-center">
                    {state === 'done' && (
                      <span className="w-4 h-4 rounded-full bg-viral flex items-center justify-center">
                        <Check size={11} strokeWidth={3} className="text-[#18181b]" />
                      </span>
                    )}
                    {state === 'active' && <span className="w-2 h-2 rounded-full bg-viral animate-pulse" />}
                    {state === 'failed' && (
                      <span className="w-4 h-4 rounded-full bg-red-500 flex items-center justify-center">
                        <X size={11} strokeWidth={3} className="text-white" />
                      </span>
                    )}
                    {state === 'pending' && <span className="w-2 h-2 rounded-full border border-edge" />}
                    {state === 'skipped' && <span className="w-2 h-px bg-edge" />}
                  </span>
                  <span
                    className={
                      state === 'active'
                        ? 'text-sm text-fg font-medium'
                        : state === 'failed'
                          ? 'text-sm text-red-400'
                          : state === 'done'
                            ? 'text-sm text-muted'
                            : 'text-sm text-muted/50'
                    }
                  >
                    {label}
                    {state === 'skipped' && <span className="text-muted/50"> · skipped</span>}
                  </span>
                </li>
              );
            })}
          </ul>

          {failed && youtubeAuthRequired && (
            <div className="mt-4 p-4 rounded-lg border border-amber-500/30 bg-amber-500/10" role="alert">
              <div className="flex items-start gap-3">
                <Youtube size={18} className="text-red-400 shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm text-fg font-medium">YouTube requires sign-in</p>
                  <p className="text-xs text-muted mt-1 leading-relaxed">
                    This video needs a signed-in YouTube viewer. Your saved session stays on this computer.
                  </p>
                </div>
              </div>
              {youtubeAuthError && <p className="text-xs text-red-400 mt-3" aria-live="polite">{youtubeAuthError}</p>}
              <button
                type="button"
                onClick={onYouTubeSignIn}
                disabled={youtubeAuthBusy}
                className="mt-3 px-3 py-2 rounded-lg text-sm font-medium bg-fg text-[#18181b] hover:bg-white active:scale-[0.99] transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
              >
                {youtubeAuthBusy ? <Loader2 size={15} className="animate-spin" /> : <Youtube size={15} />}
                {youtubeAuthBusy ? 'YouTube sign-in in progress…' : canRetryYouTube ? 'Sign in & retry' : 'Sign in to YouTube'}
              </button>
            </div>
          )}

          {failed && retryFrom && onRetry && !(youtubeAuthRequired && canRetryYouTube) && (
            <div className="mt-4 p-4 rounded-lg border border-edge bg-canvas" role="region" aria-label="Retry">
              <div className="flex items-start gap-3">
                <RotateCcw size={18} className="text-fg shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm text-fg font-medium">{RETRY_COPY[retryFrom]?.title || 'Try again'}</p>
                  <p className="text-xs text-muted mt-1 leading-relaxed">
                    {RETRY_COPY[retryFrom]?.body}{' '}
                    {friendlyFailure ? 'Free up space before retrying.' : 'If the AI step failed, you can change your API key or model in Settings first.'}
                  </p>
                </div>
              </div>
              {retryError && <p className="text-xs text-red-400 mt-3" aria-live="polite">{retryError}</p>}
              <button
                type="button"
                onClick={onRetry}
                disabled={retryBusy}
                className="mt-3 px-3 py-2 rounded-lg text-sm font-medium bg-fg text-[#18181b] hover:bg-white active:scale-[0.99] transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
              >
                {retryBusy ? <Loader2 size={15} className="animate-spin" /> : <RotateCcw size={15} />}
                {retryBusy ? 'Starting…' : 'Retry'}
              </button>
            </div>
          )}

          {/* Raw log, collapsed by default. Keeps the exact streaming output for
              anyone who wants it, without making it the first thing you see. */}
          <button
            onClick={toggleDetails}
            className="flex items-center gap-1 mt-3 text-xs text-muted hover:text-fg transition-colors"
          >
            <ChevronRight size={13} className={`transition-transform ${showDetails ? 'rotate-90' : ''}`} />
            {showDetails ? 'Hide technical details' : 'Show technical details'}
          </button>

          {showDetails && (
            <div className="relative mt-2">
              <div
                ref={scrollRef}
                onScroll={handleScroll}
                className="bg-canvas border border-edge rounded-lg p-4 font-mono text-xs leading-relaxed max-h-[240px] overflow-y-auto custom-scrollbar"
              >
                {logs.length === 0 ? (
                  <div className="text-muted">Starting up…</div>
                ) : (
                  logs.map((line, i) => (
                    <div key={i} className={logColor(line)}>{line}</div>
                  ))
                )}
                {!done && !failed && (
                  <div className="flex items-center gap-2 text-viral mt-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-viral animate-pulse" />
                    {/* Use the monotonic active stage so this agrees with the
                        checklist above rather than the newest raw log line. */}
                    {(activeStage ? activeStage.label : phase) || 'Processing'}…
                  </div>
                )}
                <div ref={endRef} />
              </div>
              {!pinned && (
                <button
                  onClick={jumpToLatest}
                  className="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-fg text-[#18181b] shadow-lg hover:bg-white active:scale-[0.98] transition-all"
                >
                  <ArrowDown size={13} />
                  Jump to latest
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 p-5 pt-4">
          <button
            onClick={onClose}
            className="px-4 py-2 rounded-lg text-sm text-muted hover:text-fg border border-edge hover:bg-white/5 transition-colors"
          >
            {done ? 'Close' : 'Run in background'}
          </button>
          {done && (
            <button
              onClick={onViewClips}
              className="px-4 py-2 rounded-lg text-sm font-medium bg-fg text-[#18181b] hover:bg-white active:scale-[0.99] transition-all"
            >
              {viewLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
