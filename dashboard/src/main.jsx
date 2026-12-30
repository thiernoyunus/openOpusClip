import { Component, StrictMode, useState, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { PostHogProvider } from '@posthog/react'
import './index.css'
import App from './App.jsx'
import EditorView from './components/editor/EditorView.jsx'
import TranslateEditor from './components/translate/TranslateEditor.jsx'
import { analyticsClient, analyticsRuntime, captureError, initAnalytics, track } from './analytics.js'
import { getApiUrl } from './config'

/** Loads a real processed clip from the status API and opens the editor on it.
 *  With `onSwitch` the editor offers the project's other videos (trailers). */
function EditorJobLoader({ jobId, clipIndex, onClose, onSwitch }) {
  const [clip, setClip] = useState(null);
  const [siblings, setSiblings] = useState([]);
  const [error, setError] = useState(null);
  useEffect(() => {
    fetch(getApiUrl(`/api/status/${jobId}`))
      .then((r) => {
        if (r.status === 404 || r.status === 410) {
          throw Object.assign(new Error('missing'), { missing: true });
        }
        return r.ok ? r.json() : Promise.reject(new Error(`status ${r.status}`));
      })
      .then((d) => {
        const clips = d?.result?.clips || [];
        if (!clips[clipIndex]) throw new Error('clip not found in job');
        setClip(clips[clipIndex]);
        setSiblings(clips.map((c, index) => ({ ...c, index })).filter((c) => !c.deleted && !c.pending)
          .map((c) => ({ index: c.index, name: c.video_title_for_youtube_short })));
      })
      .catch((e) => setError(e));
  }, [jobId, clipIndex]);
  if (error) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-950 px-6 text-center text-white">
        <div className="max-w-sm">
          <h1 className="text-lg font-semibold">
            {error.missing ? "Couldn't find this project" : "Couldn't open this project"}
          </h1>
          <p className="mt-2 text-sm text-zinc-400">
            {error.missing
              ? 'Check the project folder and try again. Its card is still in your recent projects.'
              : `Something went wrong while loading it (${error.message}). Go back and try again.`}
          </p>
          <button
            type="button"
            onClick={onClose}
            className="mt-5 rounded-lg bg-primary px-4 py-2 text-sm font-medium"
          >
            Back to projects
          </button>
        </div>
      </div>
    );
  }
  if (!clip) return <div style={{ color: '#fff', padding: 24 }}>Loading clip…</div>;
  return <EditorView clip={clip} index={clipIndex} jobId={jobId} onClose={onClose} siblings={onSwitch && siblings} onSwitch={onSwitch} />;
}

function Root() {
  const params = new URLSearchParams(window.location.search);
  // Subtitle editor for a Translate project: /?translateJob=<jobId>
  const translateJob = params.get('translateJob');
  if (translateJob) {
    return (
      <TranslateEditor
        jobId={translateJob}
        onClose={() => window.location.assign(`${window.location.pathname}#translate`)}
      />
    );
  }
  // Open the editor on a real processed clip: /?editorJob=<jobId>&clip=<index>
  const editorJob = params.get('editorJob');
  if (editorJob) {
    const fromTrailers = params.has('trailers');
    return (
      <EditorJobLoader
        jobId={editorJob}
        clipIndex={Number(params.get('clip') || 0)}
        onClose={() => window.location.assign(window.location.pathname
          + (fromTrailers ? `?trailerJob=${encodeURIComponent(editorJob)}#trailer` : window.location.hash))}
        onSwitch={fromTrailers ? (index) => {
          params.set('clip', index);
          window.location.assign(`${window.location.pathname}?${params}#trailer`);
        } : undefined}
      />
    );
  }
  return <App />;
}

class AppErrorBoundary extends Component {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error) {
    captureError(error, { area: 'react_boundary' });
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-zinc-950 px-6 text-center text-white">
          <div>
            <h1 className="text-lg font-semibold">Something went wrong</h1>
            <p className="mt-2 text-sm text-zinc-400">Refresh the app and try again.</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-5 rounded-lg bg-primary px-4 py-2 text-sm font-medium"
            >
              Refresh app
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

async function renderApp() {
  await initAnalytics();
  track('app_opened', { runtime: analyticsRuntime() });

  createRoot(document.getElementById('root')).render(
    <StrictMode>
      <PostHogProvider client={analyticsClient}>
        <AppErrorBoundary>
          <Root />
        </AppErrorBoundary>
      </PostHogProvider>
    </StrictMode>,
  );
}

renderApp();
