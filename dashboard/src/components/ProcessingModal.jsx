import { useEffect, useRef, useState } from 'react';
import { X, ArrowDown, Check, ChevronRight, Copy, Loader2, RotateCcw, Youtube } from 'lucide-react';
import AiModelPicker from './AiModelPicker';
import BlurScrim from './BlurScrim';
import { stagesFromLogs, waitingNotice } from '../lib/projectHistory';

// Colorize a log line the way Opus does: highlight quoted strings, dim routine
// lines, green for success/progress, red for errors.
function logColor(line) {
  const l = line.toLowerCase();
  if (l.includes('error') || l.includes('failed') || l.includes('exception')) return 'text-red-400';
  if (l.includes('success') || l.includes('finished') || l.includes('done') || l.includes('completed') || l.includes('%')) return 'text-viral';
  if (l.startsWith('fetching') || l.includes('starting') || l.includes('job started')) return 'text-fg';
  return 'text-muted';
}

// What Try again keeps, by the stage it restarts from (app.py _retry_point).
const KEPT = {
  clips: 'The finished clips and your edits are kept. Only the missing clips are made.',
  analyze: 'Your video and its transcript are saved, so it goes on from there.',
  transcribe: 'Your video is saved, so it goes on from there.',
  download: 'Nothing was saved yet, so it starts from the beginning.',
};

// Only until the server's explanation arrives, or when an older one sends none.
const UNEXPLAINED = { title: 'This did not finish', text: 'The technical details are below.' };

const BUTTON = 'px-3 py-2 rounded-lg text-sm font-medium transition-all active:scale-[0.99] disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2';
const PRIMARY = `${BUTTON} bg-fg text-[#18181b] hover:bg-white`;
const SECONDARY = `${BUTTON} text-fg border border-edge hover:bg-white/5`;

export default function ProcessingModal({
  onClose,
  logs = [],
  status,
  duration,
  failure: explained = null, // { title, text, ai, key, ready }: failures.py explain_job
  onOpenSettings,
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
  // reads first, also after a failure: the top already says what went wrong.
  const [showDetails, setShowDetails] = useState(false);
  const [copied, setCopied] = useState(false);

  const pinToBottom = () => {
    pinnedRef.current = true;
    setPinned(true);
  };

  useEffect(() => {
    // Instant (not smooth): a smooth animation fires intermediate scroll events
    // that read as "not at bottom" and would unpin us mid-stream.
    if (showDetails && pinnedRef.current) endRef.current?.scrollIntoView({ block: 'end' });
  }, [logs, showDetails]);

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

  const copyDetails = async () => {
    await navigator.clipboard.writeText(logs.join('\n'));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const jumpToLatest = () => {
    pinToBottom();
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  };

  const done = status === 'complete';
  const failed = status === 'error';
  // Rows follow the backend's stage markers; steps a mode never runs (e.g.
  // finding moments in the captions tool) show as skipped, not done.
  const stages = stagesFromLogs(logs, status);
  const activeStage = stages.find((s) => s.state === 'active');
  const failure = explained || UNEXPLAINED;
  const signIn = youtubeAuthRequired && onYouTubeSignIn;
  // Signing in already starts the video again.
  const canRetry = retryFrom && onRetry && !(signIn && canRetryYouTube);
  const waiting = done || failed ? null : waitingNotice(logs);

  return (
    <BlurScrim tint="bg-black/55" className="z-50 p-4" onClick={onClose}>
      <div
        className="bg-surface border border-edge rounded-xl w-full max-w-xl max-h-[90vh] overflow-y-auto shadow-2xl animate-[fadeIn_0.2s_ease-out]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between p-5 pb-3">
          <div className="min-w-0">
            <h2 className="text-base font-medium text-fg">
              {done ? doneTitle : failed ? failure.title : 'Your video is processing'}
            </h2>
            <p className={failed ? 'text-sm text-fg/80 mt-1.5 leading-relaxed' : 'text-xs text-muted mt-1 truncate'} role={failed ? 'alert' : undefined}>
              {done
                ? `${doneText}${duration ? ` — finished in ${duration}` : ''}.`
                : failed
                  ? failure.text
                  : `You'll get a notification once it's done${duration ? ` — running ${duration}` : ''}.`}
            </p>
          </div>
          <button onClick={onClose} aria-label="Close" className="text-muted hover:text-fg transition-colors shrink-0 ml-3">
            <X size={18} />
          </button>
        </div>

        <div className="px-5">
          {failed && (canRetry || failure.key || failure.ai || signIn) && (
            <div className="mb-4" role="region" aria-label="What to do next">
              <div className="flex flex-wrap items-center gap-2">
                {signIn && (
                  <button type="button" onClick={onYouTubeSignIn} disabled={youtubeAuthBusy} className={PRIMARY}>
                    {youtubeAuthBusy ? <Loader2 size={15} className="animate-spin" /> : <Youtube size={15} />}
                    {youtubeAuthBusy ? 'YouTube sign-in in progress…' : canRetryYouTube ? 'Sign in & retry' : 'Sign in to YouTube'}
                  </button>
                )}
                {canRetry && (
                  <button type="button" onClick={onRetry} disabled={retryBusy} className={PRIMARY}>
                    {retryBusy ? <Loader2 size={15} className="animate-spin" /> : <RotateCcw size={15} />}
                    {retryBusy ? 'Starting…' : 'Try again'}
                  </button>
                )}
                {failure.key && onOpenSettings && (
                  <button type="button" onClick={onOpenSettings} className={SECONDARY}>
                    Open Settings
                  </button>
                )}
                {/* Try again uses the model chosen here. */}
                {failure.ai && !failure.key && <AiModelPicker onGoToSettings={onOpenSettings} compact />}
              </div>
              {canRetry && <p className="text-xs text-muted mt-2">{KEPT[retryFrom]}</p>}
              {(retryError || youtubeAuthError) && (
                <p className="text-xs text-red-400 mt-2" aria-live="polite">{retryError || youtubeAuthError}</p>
              )}
            </div>
          )}

          {waiting && (
            <div className="mb-4 p-3 rounded-lg border border-amber-500/30 bg-amber-500/10" role="status">
              <p className="text-sm text-fg leading-relaxed">{waiting}</p>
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

          {/* Raw log, collapsed by default. Keeps the exact streaming output for
              anyone who wants it, without making it the first thing you see. */}
          <div className="flex items-center justify-between mt-3">
          <button
            onClick={toggleDetails}
            className="flex items-center gap-1 text-xs text-muted hover:text-fg transition-colors"
          >
            <ChevronRight size={13} className={`transition-transform ${showDetails ? 'rotate-90' : ''}`} />
            {showDetails ? 'Hide technical details' : 'Show technical details'}
          </button>
          {failed && logs.length > 0 && (
            <button onClick={copyDetails} className="flex items-center gap-1 text-xs text-muted hover:text-fg transition-colors">
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied ? 'Copied' : 'Copy technical details'}
            </button>
          )}
          </div>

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
                    {activeStage?.label || 'Processing'}…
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
            {done || failed ? 'Close' : 'Run in background'}
          </button>
          {(done || (failed && failure.ready > 0)) && (
            <button
              onClick={onViewClips}
              className="px-4 py-2 rounded-lg text-sm font-medium bg-fg text-[#18181b] hover:bg-white active:scale-[0.99] transition-all"
            >
              {failed ? 'View finished clips' : viewLabel}
            </button>
          )}
        </div>
      </div>
    </BlurScrim>
  );
}
