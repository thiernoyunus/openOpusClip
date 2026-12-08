import React, { useState, useEffect, useRef } from 'react';
import { Upload, FileVideo, Scissors, Youtube, Instagram, Share2, LogOut, ChevronDown, Check, Activity, LayoutDashboard, Settings, ArrowLeft, History, Menu, X, Terminal, Shield, LayoutGrid, Image, Globe, RotateCcw, Calendar, AlertTriangle, KeyRound, ExternalLink, Copy, CheckCircle2, Trash2, Film, Captions, Compass } from 'lucide-react';
import KeyInput from './components/KeyInput';
import MediaInput from './components/MediaInput';
import ResultCard from './components/ResultCard';
import { GhostClipCard, SkeletonClipCard } from './components/GenerateMoreCards';
import ScheduleWeekModal from './components/ScheduleWeekModal';
import SocialCalendar from './components/SocialCalendar';
import TrailerPage from './TrailerPage';
import ProcessingModal from './components/ProcessingModal';
import YouTubeAccess from './components/YouTubeAccess';
import EditorView from './components/editor/EditorView';
import { getProjects, addProject, updateProject, removeProject, phaseFromLogs, titleFromPayload, thumbFromPayload, coverFromString, fetchVideoTitle, captureVideoFrame, isTrailerProject, progressFromLogs, pruneMissingProjects, repairDarkThumbnails } from './lib/projectHistory';
import ProjectThumb from './components/ProjectThumb';
import { getClipList, setClipList, addToClipList } from './lib/clipState';
import { GEMINI_MODEL_STORAGE_KEY, getStoredGeminiModel } from './lib/geminiModels';
import { encrypt, decrypt } from './lib/secretBox';
import { AI_SETTINGS_EVENT, aiHeaders, getAiProvider, hasAiKey } from './lib/aiSettings';
import { getApiUrl } from './config';
import { captureError, track, trackPageview } from './analytics';
import { getPhase, setPhase, armNext, runTourPhase, stopTour, startTourFromHome, APP_SUPPORT_INDEX } from './lib/platformTour.js';
import { readZernioError, parseZernioError } from './lib/zernioError';

// Sidebar pieces live at module scope (not inside App) so React re-renders
// don't remount them. A remount would orphan the tour's highlighted element
// mid-step, which made the spotlight invisible on the sidebar items.
const RailItem = ({ icon: Icon, label, active, onClick }) => (
  <button
    onClick={onClick}
    aria-label={label}
    className={`relative group w-10 h-10 mx-auto rounded-lg flex items-center justify-center transition-colors ${active ? 'bg-white/10 text-fg' : 'text-muted hover:text-fg hover:bg-white/5'}`}
  >
    <Icon size={20} />
    <span className="pointer-events-none absolute left-full ml-3 px-2 py-1 rounded-md bg-surface2 border border-edge text-fg text-xs whitespace-nowrap opacity-0 -translate-x-1 group-hover:opacity-100 group-hover:translate-x-0 transition-all duration-150 z-50 shadow-lg">
      {label}
    </span>
  </button>
);

const Sidebar = ({ activeTab, onNavigate, onOpenSettings }) => (
  <div className="w-[60px] bg-background border-r border-edge flex flex-col items-center py-4 shrink-0">
    <div className="w-9 h-9 rounded-lg overflow-hidden border border-edge mb-5 shrink-0">
      <img src="/logo-openshorts.png" alt="OpenShorts" className="w-full h-full object-cover" />
    </div>

    <nav className="flex-1 flex flex-col gap-1.5 w-full">
      <RailItem icon={Scissors} label="Clip Generator" active={activeTab === 'dashboard'} onClick={() => onNavigate('dashboard')} />
      <RailItem icon={Film} label="Podcast Trailer" active={activeTab === 'trailer'} onClick={() => onNavigate('trailer')} />
      <RailItem icon={Calendar} label="Calendar" active={activeTab === 'calendar'} onClick={() => onNavigate('calendar')} />
    </nav>

    <div className="flex flex-col gap-1.5 w-full">
      <RailItem icon={Settings} label="Settings" active={activeTab === 'settings'} onClick={onOpenSettings} />
    </div>
  </div>
);

const ShortcutItem = ({ icon: Icon, color, label, onClick, active = false, ...rest }) => (
  <button onClick={onClick} {...rest} className={`group flex flex-col items-center gap-2.5 transition-colors ${active ? 'text-fg' : 'text-muted hover:text-fg'}`}>
    <span className={`relative w-14 h-14 rounded-full bg-surface border flex items-center justify-center ${color} transition-colors ${active ? 'border-white/40' : 'border-edge group-hover:border-white/20'}`}>
      <Icon size={22} />
    </span>
    <span className="text-xs">{label}</span>
  </button>
);

const isYouTubeAuthFailure = (data) => {
  if (data?.failure_category === 'youtube_auth_required') return true;
  const text = [...(data?.logs || []), data?.error || ''].join('\n').toLowerCase();
  return text.includes('youtube_auth_required') || text.includes('sign in to confirm') || text.includes('http error 403');
};

// Simple TikTok icon sine Lucide might not have it or it varies
const TikTokIcon = ({ size = 16, className = "" }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={className}>
    <path d="M19.589 6.686a4.793 4.793 0 0 1-3.77-4.245V2h-3.445v13.672a2.896 2.896 0 0 1-5.201 1.743l-.002-.001.002.001a2.895 2.895 0 0 1 3.183-4.51v-3.5a6.329 6.329 0 0 0-5.394 10.692 6.33 6.33 0 0 0 10.857-4.424V8.687a8.182 8.182 0 0 0 4.773 1.526V6.79a4.831 4.831 0 0 1-1.003-.104z" />
  </svg>
);

const SESSION_KEY = 'openshorts_session';
const LEGACY_SESSION_KEY = 'openshorts_session_v1';
// Remembers the last recovered jobId we greeted, so the "session recovered"
// banner shows at most once per job instead of on every in-app navigation that
// remounts the App view. localStorage (not sessionStorage) so it survives the
// app's page reloads.
const RECOVERY_GREETED_KEY = 'openshorts_recovery_greeted';
// Sanity backstop for a genuinely ancient localStorage blob (e.g. months-old
// browser tab) — NOT a job-expiry timer. The server is the source of truth for
// whether a job still exists (see pollJob's 404/410 -> JobExpiredError below);
// projects are kept until you delete them, so this no longer mirrors any
// server-side retention window.
const SESSION_MAX_AGE = 30 * 24 * 3600000; // 30 days
const MAX_POLL_FAILURES = 5;

const formatJobDuration = (seconds) => {
  if (seconds == null || Number.isNaN(Number(seconds))) return null;
  const total = Math.max(0, Math.round(Number(seconds)));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
};

class JobExpiredError extends Error {
  constructor(message = 'Job expired') {
    super(message);
    this.name = 'JobExpiredError';
  }
}

const pollJob = async (jobId) => {
  const res = await fetch(getApiUrl(`/api/status/${jobId}`));
  if (res.status === 404 || res.status === 410) {
    throw new JobExpiredError('Job expired or server restarted');
  }
  if (!res.ok) throw new Error(`Status check failed (${res.status})`);
  return res.json();
};

function App() {
  const [apiKey, setApiKey] = useState(localStorage.getItem('gemini_key') || '');
  const [geminiModel, setGeminiModel] = useState(getStoredGeminiModel);
  // Re-render when the AI provider/key changes in Settings (stored outside React).
  const [, setAiSettingsVersion] = useState(0);
  useEffect(() => {
    const bump = () => setAiSettingsVersion((v) => v + 1);
    window.addEventListener(AI_SETTINGS_EVENT, bump);
    return () => window.removeEventListener(AI_SETTINGS_EVENT, bump);
  }, []);
  const aiReady = getAiProvider() === 'gemini' ? !!apiKey : hasAiKey();
  // Social API State (Zernio) - Load encrypted or plain
  const [zernioKey, setZernioKey] = useState(() => {
    const stored = localStorage.getItem('zernioKey_v1');
    if (stored) return decrypt(stored);
    return '';
  });
  // Soniox API State - Load encrypted (multilingual transcription engine)
  const [sonioxKey, setSonioxKey] = useState(() => {
    const stored = localStorage.getItem('soniox_key_v1');
    if (stored) return decrypt(stored);
    return '';
  });

  const [socialAccounts, setSocialAccounts] = useState([]); // [{id, platform, username, displayName}]
  const [socialError, setSocialError] = useState(null); // {message, link, linkLabel}
  // Text size preference. `zoom` scales hardcoded px sizes too, which rem would miss.
  const [uiScale, setUiScale] = useState(() => Number(localStorage.getItem('ui_scale_v1')) || 1);
  const [showKeyModal, setShowKeyModal] = useState(false);
  const [jobId, setJobId] = useState(null);
  // Latest open project, for async handlers that finish after a switch.
  const currentJobIdRef = useRef(null);
  currentJobIdRef.current = jobId;
  const [status, setStatus] = useState('idle'); // idle, processing, complete, error
  const [results, setResults] = useState(null);
  // Per-clip notes for the open project: already sent to the scheduler,
  // removed from the list, and ticked ready for the scheduler.
  const [scheduledClips, setScheduledClips] = useState([]);
  const [pickedClips, setPickedClips] = useState([]);
  const [clipNotice, setClipNotice] = useState(null);
  useEffect(() => {
    setScheduledClips(getClipList(jobId, 'scheduled'));
    setPickedClips(getClipList(jobId, 'picked'));
    setClipNotice(null);
  }, [jobId]);

  const togglePickedClip = (i) => setPickedClips((cur) =>
    setClipList(jobId, 'picked', cur.includes(i) ? cur.filter((x) => x !== i) : [...cur, i]));

  // Once a clip is booked it stops being a pick, so the toolbar count and the
  // scheduler agree on what is still waiting to go out.
  const markScheduled = (indexes) => {
    setScheduledClips(addToClipList(jobId, 'scheduled', indexes));
    setPickedClips(setClipList(jobId, 'picked', getClipList(jobId, 'picked').filter((x) => !indexes.includes(x))));
  };

  // Deleting is real: the clip's files go from the server (and from the S3
  // backup when one is configured). The clip keeps its slot, so the clips
  // after it are not renumbered.
  const deleteClip = async (i) => {
    try {
      const res = await fetch(getApiUrl(`/api/jobs/${jobId}/clips/${i}`), { method: 'DELETE' });
      if (!res.ok) throw new Error(await res.text());
      const data = await res.json();
      setResults((r) => ({ ...r, clips: r.clips.map((c, idx) => (idx === i ? { deleted: true } : c)) }));
      setPickedClips(setClipList(jobId, 'picked', getClipList(jobId, 'picked').filter((x) => x !== i)));
      // The backup copy is part of "deleted" — say so when it did not go.
      setClipNotice(data.s3_failed > 0
        ? `Clip ${i + 1} deleted here, but ${data.s3_failed} backup file${data.s3_failed === 1 ? '' : 's'} could not be removed from S3.`
        : null);
    } catch (e) {
      setClipNotice(`Could not delete clip ${i + 1}: ${e.message}`);
      captureError(e, { area: 'clip_delete' });
    }
  };
  const [logs, setLogs] = useState([]);
  const [processingMedia, setProcessingMedia] = useState(null);
  const [youtubeSignedIn, setYoutubeSignedIn] = useState(null);
  const [youtubeAuthBusy, setYoutubeAuthBusy] = useState(false);
  const [youtubeAuthError, setYoutubeAuthError] = useState(null);
  const [youtubeAuthRequired, setYoutubeAuthRequired] = useState(false);
  // Stage a failed job can resume from ('analyze' | 'transcribe' | 'download'),
  // or null when it can't be retried (see /api/jobs/{id}/retry).
  const [retryFrom, setRetryFrom] = useState(null);
  const [retryBusy, setRetryBusy] = useState(false);
  const [retryError, setRetryError] = useState(null);
  const youtubeBridgeAvailable = Boolean(window.openOpusYouTube?.signIn);
  // dashboard, settings, trailer.
  // #trailer is a legacy deep link from when the trailer tool was its own page.
  const [activeTab, setActiveTab] = useState(() => (window.location.hash === '#trailer' ? 'trailer' : 'dashboard'));

  const [sessionRecovered, setSessionRecovered] = useState(false);
  const [showScheduleWeek, setShowScheduleWeek] = useState(false);
  const [projects, setProjects] = useState(() => getProjects());
  const [showProcessingModal, setShowProcessingModal] = useState(false);
  const [viewingResults, setViewingResults] = useState(false);
  const [generatingMore, setGeneratingMore] = useState(false);
  const [moreClipsNotice, setMoreClipsNotice] = useState('');
  // Auto-dismiss the inline notice, with cleanup so a fast unmount or a new
  // notice can't leave a stray timer that clears the wrong message.
  useEffect(() => {
    if (!moreClipsNotice) return;
    const timer = setTimeout(() => setMoreClipsNotice(''), 6000);
    return () => clearTimeout(timer);
  }, [moreClipsNotice]);
  const [openClip, setOpenClip] = useState(null);
  const [editingClip, setEditingClip] = useState(null); // clip index being edited in EditorView
  const [framingVersion, setFramingVersion] = useState(0); // bumped on editor close so cards refetch framing
  // Homescreen quick tools: focus the submit card on one job (captions / editor)
  // instead of full AI clipping. quickToolJobId remembers which job to auto-open
  // in the editor when it finishes (session-scoped — recovered jobs won't auto-open).
  const [quickTool, setQuickTool] = useState(null); // null | 'captions' | 'editor'
  const [quickToolJobId, setQuickToolJobId] = useState(null);
  const [processingJobIds, setProcessingJobIds] = useState(() => (
    getProjects().filter((p) => p.status === 'processing').map((p) => p.id)
  ));
  const pollFailureCounts = useRef({});
  const trackedProcessOutcomes = useRef(new Set());
  const processingOperations = useRef(new Map());
  const generateMoreRun = useRef(0);
  const fallbackDurationSeconds = (id) => {
    const project = getProjects().find((p) => p.id === id);
    return project?.createdAt ? (Date.now() - project.createdAt) / 1000 : null;
  };

  useEffect(() => {
    let cancelled = false;
    const loadYouTubeAuth = async () => {
      if (!window.openOpusYouTube?.getStatus) {
        setYoutubeSignedIn(false);
        return;
      }
      try {
        const result = await window.openOpusYouTube.getStatus();
        if (!cancelled) setYoutubeSignedIn(Boolean(result?.signedIn));
      } catch (e) {
        if (!cancelled) setYoutubeAuthError('Could not check YouTube access.');
        captureError(e, { area: 'youtube_auth_status' });
      }
    };
    loadYouTubeAuth();
    return () => { cancelled = true; };
  }, []);

  // Platform tour: each phase runs when its screen is on stage. Ending a
  // phase's tour arms the next one; closing it early stops the flow.
  useEffect(() => {
    if (getPhase() !== 'app') return;
    // A recovered session can land straight on results — skip the dashboard
    // tour and hand off to the results phase instead.
    if (viewingResults && results) {
      armNext('app');
      stopTour();
      return;
    }
    // The last step points at Settings; finishing it (or clicking the gear)
    // hands the flow to the Gemini-key leg there.
    runTourPhase('app', {
      onDone: () => {
        stopTour();
        setPhase('settings');
        setActiveTab('settings');
      },
    });
    return () => stopTour();
  }, [viewingResults, results]);

  useEffect(() => {
    if (getPhase() !== 'results' || !(viewingResults && results) || editingClip !== null) return;
    runTourPhase('results');
    return () => stopTour();
  }, [viewingResults, results, editingClip]);

  // Settings (Gemini key) leg of the tour, reached from the gear in the
  // dashboard leg or via the settings tab itself.
  useEffect(() => {
    if (getPhase() !== 'settings' || activeTab !== 'settings') return;
    runTourPhase('settings', {
      onDone: () => {
        armNext('settings');
        stopTour();
        setActiveTab('dashboard');
      },
    });
    return () => stopTour();
  }, [activeTab]);

  // Calendar leg: entered from the calendar step of the dashboard tour, then
  // the tour resumes on the dashboard at the Support step.
  useEffect(() => {
    if (getPhase() !== 'calendar' || activeTab !== 'calendar') return;
    runTourPhase('calendar', {
      onDone: () => {
        armNext('calendar'); // -> 'app'
        setActiveTab('dashboard');
        // Resume the app tour at the Support step once the calendar view
        // has unmounted (the deferred call outlives this effect's cleanup).
        setTimeout(() => runTourPhase('app', {
          startIndex: APP_SUPPORT_INDEX,
          onDone: () => {
            stopTour();
            setPhase('settings');
            setActiveTab('settings');
          },
        }), 80);
      },
    });
    return () => stopTour();
  }, [activeTab]);

  // Legacy #trailer deep link: react to hash changes so navigating to the
  // trailer tab mid-session actually opens it.
  useEffect(() => {
    const applyHash = () => {
      const h = window.location.hash;
      if (h === '#trailer') setActiveTab('trailer');
      else if (!h || h === '#app') setActiveTab('dashboard');
    };
    applyHash();
    window.addEventListener('hashchange', applyHash);
    return () => window.removeEventListener('hashchange', applyHash);
  }, []);

  // Sidebar navigation. During the dashboard tour, opening Calendar hands the
  // flow to the calendar leg instead of just switching tabs.
  const handleNavigate = (tab) => {
    if (getPhase() === 'app' && tab === 'calendar') {
      setPhase('calendar');
      stopTour();
    }
    setActiveTab(tab);
  };

  // Opening Settings from the sidebar ends the dashboard leg of the tour and
  // hands off to the Gemini-key leg.
  const handleOpenSettings = () => {
    if (getPhase() === 'app') {
      setPhase('settings');
      stopTour();
    }
    setActiveTab('settings');
  };

  // Sync state for original video playback
  const [_syncedTime, setSyncedTime] = useState(0);
  const [_isSyncedPlaying, setIsSyncedPlaying] = useState(false);
  const [_syncTrigger, setSyncTrigger] = useState(0);

  const handleClipPlay = (startTime) => {
    setSyncedTime(startTime);
    setIsSyncedPlaying(true);
    setSyncTrigger(prev => prev + 1);
  };

  const handleClipPause = () => {
    setIsSyncedPlaying(false);
  };

  useEffect(() => {
    track('view_changed', { view: activeTab });
    trackPageview(activeTab);
  }, [activeTab]);

  // Session Recovery: Restore on mount
  useEffect(() => {
    localStorage.removeItem(LEGACY_SESSION_KEY);

    let cancelled = false;
    try {
      const saved = localStorage.getItem(SESSION_KEY);
      if (!saved) return;
      const session = JSON.parse(saved);
      if (Date.now() - session.timestamp > SESSION_MAX_AGE) {
        localStorage.removeItem(SESSION_KEY);
        return;
      }
      if (session.jobId && session.status && session.status !== 'idle') {
        pollJob(session.jobId)
          .then((data) => {
            if (cancelled) return;
            setJobId(session.jobId);
            setResults(data.result || session.results || null);
            if (data.logs) setLogs(data.logs);
            if (session.processingMedia) setProcessingMedia(session.processingMedia);
            if (session.activeTab) setActiveTab(session.activeTab);
            setStatus(data.status === 'completed' ? 'complete' : data.status === 'failed' ? 'error' : 'processing');
            setYoutubeAuthRequired(data.status === 'failed' && isYouTubeAuthFailure(data));
            setRetryFrom(data.status === 'failed' ? (data.retry_from || null) : null);
            const recoveredDone = data.status === 'completed' || data.status === 'failed';
            setProjects(updateProject(session.jobId, {
              durationSeconds: data.duration_seconds ?? (recoveredDone ? fallbackDurationSeconds(session.jobId) : null),
              elapsedSeconds: data.elapsed_seconds ?? null,
            }));
            // Greet with the "recovered" banner at most once per recovered
            // job. The App view remounts on every in-app navigation (switching
            // pages, closing the editor) and re-runs this restore, so without a
            // guard the banner flashes each time even though nothing was lost.
            // We track the greeted job in localStorage (which reliably persists
            // across this app's reloads/navigations — sessionStorage did not).
            // Guard the storage calls so a throw can't fall through to the
            // .catch below and wrongly delete the saved session.
            try {
              if (localStorage.getItem(RECOVERY_GREETED_KEY) !== session.jobId) {
                localStorage.setItem(RECOVERY_GREETED_KEY, session.jobId);
                setSessionRecovered(true);
                setTimeout(() => setSessionRecovered(false), 5000);
              }
            } catch {
              // storage unavailable — skip the banner rather than risk the session
            }
          })
          .catch((e) => {
            if (cancelled) return;
            localStorage.removeItem(SESSION_KEY);
            if (e instanceof JobExpiredError) {
              setProjects(updateProject(session.jobId, { status: 'expired' }));
              setProcessingJobIds((ids) => ids.filter((id) => id !== session.jobId));
            }
          });
      }
    } catch (e) {
      localStorage.removeItem(SESSION_KEY);
    }
    return () => {
      cancelled = true;
    };
  }, []);

  // Session Recovery: Save state changes
  useEffect(() => {
    if (status === 'idle') {
      localStorage.removeItem(SESSION_KEY);
      return;
    }
    try {
      const sessionData = {
        jobId,
        status,
        results,
        processingMedia: processingMedia?.type === 'url' ? processingMedia : null,
        activeTab,
        timestamp: Date.now()
      };
      localStorage.setItem(SESSION_KEY, JSON.stringify(sessionData));
    } catch (e) {
      // localStorage full or serialization error - ignore
    }
  }, [jobId, status, results, activeTab]);

  // Tidy the Recent projects grid once at start: drop projects whose folder
  // was deleted outside the app, and give uploads with a black (or no) cover
  // a real frame from the video.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const pruned = await pruneMissingProjects(getApiUrl);
      if (cancelled) return;
      if (pruned) setProjects(pruned);
      const repaired = await repairDarkThumbnails(getApiUrl, (p) => !isTrailerProject(p));
      if (!cancelled && repaired) setProjects(repaired);
    })();
    return () => { cancelled = true; };
  }, []);

  // Revalidate cards that were marked expired by an older client or a
  // temporary backend restart. A real 404 stays expired; a successful status
  // response restores the card without touching the project files.
  useEffect(() => {
    let cancelled = false;
    const refreshExpiredProjects = async () => {
      // Trailer projects own their own status vocabulary and already resume
      // polling themselves on TrailerPage (done: completed/complete, failed:
      // error/expired) -- writing this effect's generic 'failed' there would
      // match neither, leaving a failed trailer stuck looking like it's still
      // processing.
      const candidates = getProjects().filter((p) => p.status === 'expired' && !isTrailerProject(p));
      if (candidates.length === 0) return;

      const patches = await Promise.all(candidates.map(async (p) => {
        try {
          const data = await pollJob(p.id);
          if (data.status === 'completed') {
            return {
              id: p.id,
              patch: {
                status: 'complete',
                clipCount: data.result?.clips?.length || p.clipCount || 0,
                cost: data.result?.cost_analysis?.total_cost ?? p.cost ?? null,
                durationSeconds: data.duration_seconds ?? p.durationSeconds ?? fallbackDurationSeconds(p.id),
                elapsedSeconds: data.elapsed_seconds ?? p.elapsedSeconds ?? null,
              },
            };
          }
          if (data.status === 'failed') {
            return {
              id: p.id,
              patch: {
                status: 'failed',
                durationSeconds: data.duration_seconds ?? p.durationSeconds ?? fallbackDurationSeconds(p.id),
                elapsedSeconds: data.elapsed_seconds ?? p.elapsedSeconds ?? null,
              },
            };
          }
          if (data.status === 'processing' || data.status === 'queued') {
            return {
              id: p.id,
              patch: { status: 'processing', elapsedSeconds: data.elapsed_seconds ?? p.elapsedSeconds ?? null },
            };
          }
        } catch (error) {
          // Keep the existing label on a real 404 or a temporary connection
          // problem; neither should delete or alter the saved project.
          if (!(error instanceof JobExpiredError)) {
            console.warn('Could not refresh expired project', p.id, error);
          }
        }
        return null;
      }));

      if (cancelled) return;
      let nextProjects = getProjects();
      for (const result of patches) {
        if (result) nextProjects = updateProject(result.id, result.patch);
      }
      if (patches.some(Boolean)) setProjects(nextProjects);

      // A card restored to "processing" needs to join the poll loop too,
      // or it sits at "processing" forever instead of "expired" forever —
      // the polling effect only iterates processingJobIds, which was seeded
      // once at mount, before this recheck had a chance to run.
      const restoredProcessingIds = patches
        .filter((r) => r?.patch.status === 'processing')
        .map((r) => r.id);
      if (restoredProcessingIds.length > 0) {
        setProcessingJobIds((ids) => [...new Set([...ids, ...restoredProcessingIds])]);
      }
    };

    refreshExpiredProjects();
    return () => {
      cancelled = true;
    };
  }, []);

  // Backfill real video titles for projects whose title is still a raw URL
  // (e.g. created before title-resolution existed, or the active job).
  useEffect(() => {
    getProjects().forEach((p) => {
      const looksLikeUrl = /youtu\.?be|\/watch|\/shorts\//.test(p.title || '') || p.src;
      if (!looksLikeUrl) return;
      fetchVideoTitle({ type: 'url', payload: p.src || p.title }).then((t) => {
        if (t && t !== p.title) setProjects(updateProject(p.id, { title: t }));
      });
    });
  }, []);

  useEffect(() => {
    // Encrypt Gemini Key too for consistency if desired, but user asked specifically about Social integration not saving well.
    // For now keeping gemini plain for compatibility unless requested.
    if (!apiKey) return;
    localStorage.setItem('gemini_key', apiKey);
    fetch(getApiUrl('/api/mcp/credentials'), {
      method: 'PUT',
      headers: { 'X-Gemini-Key': apiKey },
    }).catch(() => {});
  }, [apiKey]);

  useEffect(() => {
    localStorage.setItem(GEMINI_MODEL_STORAGE_KEY, geminiModel);
  }, [geminiModel]);

  useEffect(() => {
    if (zernioKey) {
      localStorage.setItem('zernioKey_v1', encrypt(zernioKey));
    }
  }, [zernioKey]);

  useEffect(() => {
    document.documentElement.style.zoom = uiScale === 1 ? '' : String(uiScale);
    localStorage.setItem('ui_scale_v1', String(uiScale));
  }, [uiScale]);

  // Authorising happens in the system browser, so pick up the new account when
  // the user comes back instead of making them hit Refresh.
  useEffect(() => {
    if (!zernioKey) return;
    const onFocus = () => fetchSocialAccounts();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [zernioKey]);

  useEffect(() => {
    if (sonioxKey) {
      localStorage.setItem('soniox_key_v1', encrypt(sonioxKey));
    } else {
      localStorage.removeItem('soniox_key_v1');
    }
  }, [sonioxKey]);

  useEffect(() => {
    // Refetch on every key change so a swapped key never leaves stale account IDs.
    if (zernioKey) {
      fetchSocialAccounts();
    } else {
      setSocialAccounts([]);
    }
  }, [zernioKey]);

  useEffect(() => {
    if (status === 'processing' && jobId) {
      setProcessingJobIds((ids) => ids.includes(jobId) ? ids : [...ids, jobId]);
    }
  }, [status, jobId]);

  useEffect(() => {
    if (processingJobIds.length === 0) return;

    let cancelled = false;
    const pollProcessingJobs = async () => {
      const nextIds = [];

      for (const id of processingJobIds) {
        try {
          const data = await pollJob(id);
          if (cancelled) return;
          console.log("Job status:", id, data);

          if (id === jobId) {
            if (data.result) setResults(data.result);
            if (data.logs) setLogs(data.logs);
          }

          if (data.status === 'completed') {
            const operation = processingOperations.current.get(id) || { type: 'initial', run: id };
            const isGenerateMore = operation.type === 'generate_more';
            const outcomeKey = `completed:${id}:${operation.type}:${operation.run}`;
            if (!trackedProcessOutcomes.current.has(outcomeKey)) {
              trackedProcessOutcomes.current.add(outcomeKey);
              const clips = data.result?.clips;
              const scores = (clips || []).map(c => c?.virality_score).filter(s => typeof s === 'number');
              const cost = data.result?.cost_analysis;
              track('process_completed', {
                result_category: isGenerateMore ? 'additional_clips' : 'clips_ready',
                clip_count: clips?.length || 0,
                elapsed_seconds: data.elapsed_seconds,
                total_cost: cost?.total_cost,
                input_tokens: cost?.input_tokens,
                output_tokens: cost?.output_tokens,
                gemini_latency_ms: cost?.latency_ms,
                gemini_attempts_used: cost?.attempts_used,
                gemini_max_retries: cost?.max_retries,
                avg_virality_score: scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : undefined,
                min_virality_score: scores.length ? Math.min(...scores) : undefined,
              });
            }
            setProjects(updateProject(id, {
              status: 'complete',
              clipCount: data.result?.clips?.length || 0,
              cost: data.result?.cost_analysis?.total_cost ?? null,
              durationSeconds: data.duration_seconds ?? fallbackDurationSeconds(id),
              elapsedSeconds: data.elapsed_seconds ?? null,
            }));
            if (id === jobId) {
              setStatus('complete');
              if (data.result) setResults(data.result);
              setGeneratingMore(false);
              // Quick-tool jobs land straight in the editor on the one clip.
              if (id === quickToolJobId && data.result?.clips?.length) {
                setShowProcessingModal(false);
                setViewingResults(true);
                setEditingClip(0);
                setQuickToolJobId(null);
              }
            }
          } else if (data.status === 'failed') {
            const operation = processingOperations.current.get(id) || { type: 'initial', run: id };
            const failureKey = `failed:${id}:${operation.type}:${operation.run}`;
            if (!trackedProcessOutcomes.current.has(failureKey)) {
              trackedProcessOutcomes.current.add(failureKey);
              track('process_failed', {
                failure_category: isYouTubeAuthFailure(data) ? 'youtube_auth_required' : 'processing',
                failure_stage: data.failure_stage,
                failure_code: data.failure_code,
                failure_provider: data.failure_provider,
                failure_model: data.failure_model,
                failure_exit_code: data.failure_exit_code,
                elapsed_seconds: data.elapsed_seconds,
              });
            }
            setProjects(updateProject(id, {
              status: 'failed',
              durationSeconds: data.duration_seconds ?? fallbackDurationSeconds(id),
              elapsedSeconds: data.elapsed_seconds ?? null,
            }));
            if (id === jobId) {
              setStatus('error');
              setYoutubeAuthRequired(isYouTubeAuthFailure(data));
              setRetryFrom(data.retry_from || null);
              setGeneratingMore(false);
              const errorMsg = data.error || (data.logs && data.logs.length > 0 ? data.logs[data.logs.length - 1] : "Process failed");
              setLogs(prev => [...prev, "Error: " + errorMsg]);
            }
          } else {
            setProjects(updateProject(id, {
              elapsedSeconds: data.elapsed_seconds ?? null,
              progress: progressFromLogs(data.logs, data.status),
              phase: data.logs?.length ? phaseFromLogs(data.logs) : undefined,
            }));
            nextIds.push(id);
          }
        } catch (e) {
          if (e instanceof JobExpiredError) {
            console.warn("Dropping expired job", id);
            setProjects(updateProject(id, { status: 'expired' }));
            delete pollFailureCounts.current[id];
            if (id === jobId) {
              setStatus('idle');
              setJobId(null);
              setResults(null);
              setLogs(["This recovered job expired or the backend restarted. Start a new job when you're ready."]);
              setProcessingMedia(null);
              localStorage.removeItem(SESSION_KEY);
            }
          } else {
            const failures = (pollFailureCounts.current[id] || 0) + 1;
            pollFailureCounts.current[id] = failures;
            console.warn("Polling temporarily failed", id, e);
            if (failures < MAX_POLL_FAILURES) {
              nextIds.push(id);
            } else {
              captureError(e, { area: 'process_poll' });
              setProjects(updateProject(id, { status: 'expired' }));
              delete pollFailureCounts.current[id];
              if (id === jobId) {
                setStatus('error');
                setLogs(prev => [...prev, "Backend is not reachable. Polling paused so the app does not spam requests."]);
                localStorage.removeItem(SESSION_KEY);
              }
            }
          }
        }
      }

      // Keep the SAME array reference when the active job set is unchanged.
      // Returning a new array every poll would re-trigger this effect (whose
      // deps include processingJobIds), which immediately re-polls — a storm
      // that re-renders the whole app as fast as fetches resolve and wedges
      // the tab. Only churn the reference when the set actually changes.
      if (!cancelled) {
        setProcessingJobIds((prev) =>
          prev.length === nextIds.length && prev.every((v, i) => v === nextIds[i])
            ? prev
            : nextIds
        );
      }
    };

    pollProcessingJobs();
    const interval = setInterval(pollProcessingJobs, 2000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [processingJobIds, jobId, quickToolJobId]);


  const fetchSocialAccounts = async () => {
    if (!zernioKey) return;
    try {
      const res = await fetch(getApiUrl('/api/social/accounts'), {
        headers: { 'X-Zernio-Key': zernioKey }
      });
      if (!res.ok) throw new Error("Failed to fetch");
      const data = await res.json();
      setSocialAccounts(data.accounts || []);
    } catch (e) {
      console.warn("Zernio account fetch failed. Posting will stay disabled until the key is fixed.", e);
      captureError(e, { area: 'social_accounts' });
      setSocialAccounts([]);
    }
  };

  const connectSocialAccount = async (platform) => {
    if (!zernioKey) return;
    setSocialError(null);
    try {
      const res = await fetch(getApiUrl(`/api/social/connect/${platform}`), {
        headers: { 'X-Zernio-Key': zernioKey }
      });
      const data = await res.json();
      if (!res.ok || !data.authUrl) {
        setSocialError(readZernioError(data.detail, platform));
        const zernio = parseZernioError(data.detail);
        if (zernio?.code === 'PAYMENT_REQUIRED') {
          // The free-plan account limit is an expected product state, not a
          // fault: record it as analytics instead of an exception.
          track('social_connect_blocked', { platform, code: zernio.code, reason: zernio.reason });
        } else {
          captureError(new Error(`social_connect_${platform}`), {
            area: 'social_connect',
            fingerprint: ['social_connect', platform, zernio?.code, zernio?.reason],
            code: zernio?.code,
            reason: zernio?.reason,
          });
        }
        return;
      }
      window.open(data.authUrl, '_blank', 'noopener');
    } catch (e) {
      captureError(e, { area: 'social_connect' });
      setSocialError({ message: `Could not reach the server to start the ${platform} connection.`, link: null });
    }
  };

  const startProcessJob = async (data, { makeActive = true } = {}) => {
    let body;
    const authHeaders = { ...aiHeaders(), 'X-Gemini-Key': apiKey, 'X-Gemini-Model': geminiModel };
    const headers = { ...authHeaders };
    // Soniox is bring-your-own key: only sent when that engine is selected.
    if (data.transcriptionEngine === 'soniox' && sonioxKey) {
      headers['X-Soniox-Key'] = sonioxKey;
    }

    // Optional clip controls (omit when unset so the backend keeps its defaults).
    const clip = {};
    if (data.minClipLength != null) clip.min_clip_length = data.minClipLength;
    if (data.maxClipLength != null) clip.max_clip_length = data.maxClipLength;
    if (data.momentPrompt) clip.moment_prompt = data.momentPrompt;
    if (data.skipAnalysis) clip.skip_analysis = true;
    if (data.trimStart != null) clip.trim_start = data.trimStart;
    if (data.trimEnd != null) clip.trim_end = data.trimEnd;
    if (data.aspectRatio) clip.aspect_ratio = data.aspectRatio;

    if (data.type === 'url') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({ url: data.payload, acknowledged: !!data.acknowledged, whisper_model: data.whisperModel, transcription_engine: data.transcriptionEngine, ...clip });
    } else {
      const formData = new FormData();
      formData.append('file', data.payload);
      formData.append('acknowledged', data.acknowledged ? 'true' : 'false');
      formData.append('whisper_model', data.whisperModel);
      formData.append('transcription_engine', data.transcriptionEngine || 'whisper');
      Object.entries(clip).forEach(([k, v]) => formData.append(k, String(v)));
      body = formData;
    }

    const res = await fetch(getApiUrl('/api/process'), {
      method: 'POST',
      // For file uploads the browser sets Content-Type (multipart boundary), so
      // only forward the auth headers — including X-Soniox-Key when present.
      headers: data.type === 'url' ? headers : { ...authHeaders, ...(headers['X-Soniox-Key'] ? { 'X-Soniox-Key': headers['X-Soniox-Key'] } : {}) },
      body
    });

    if (!res.ok) throw new Error(await res.text());
    const resData = await res.json();
    const newId = resData.job_id;
    processingOperations.current.set(newId, { type: 'initial', run: newId });
    track('process_queued', {
      source_category: data.type === 'url' ? 'remote_video' : 'local_file',
      operation_category: data.tool || 'clip_generation',
    });

    setProjects(addProject({
      id: newId,
      title: titleFromPayload(data),
      type: data.type,
      model: data.transcriptionEngine && data.transcriptionEngine !== 'whisper' ? data.transcriptionEngine : data.whisperModel,
      thumb: thumbFromPayload(data),
      startedAt: Date.now(),
      src: data.type === 'url' ? data.payload : null,
    }));
    setProcessingJobIds((ids) => ids.includes(newId) ? ids : [...ids, newId]);

    if (makeActive) {
      setJobId(newId);
      setStatus('processing');
      setLogs([`Queued ${titleFromPayload(data)}...`]);
      setResults(null);
      setProcessingMedia(data);
    }

    // Enrich asynchronously: real video title + (for files) a cover frame.
    fetchVideoTitle(data).then((t) => { if (t) setProjects(updateProject(newId, { title: t })); });
    if (data.type === 'file') {
      captureVideoFrame(data.payload).then((th) => { if (th) setProjects(updateProject(newId, { thumb: th })); });
    }

    return newId;
  };

  // Generate more clips for the currently-open, completed project. The backend
  // re-runs viral detection on the saved transcript and appends new clips; the
  // existing poll loop then grows the grid (we stay on the results view — no
  // global 'processing' status swap).
  const handleGenerateMore = async () => {
    if (!aiReady) {
      setShowKeyModal(true);
      return;
    }
    if (!jobId || generatingMore) return;
    setMoreClipsNotice('');
    setGeneratingMore(true);
    track('generate_more_started', { operation_category: 'additional_clips' });
    try {
      const res = await fetch(getApiUrl(`/api/jobs/${jobId}/more-clips`), {
        method: 'POST',
        headers: { ...aiHeaders(), 'X-Gemini-Key': apiKey, 'X-Gemini-Model': geminiModel, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        let detail = 'Could not generate more clips.';
        try { detail = (await res.json()).detail || detail; } catch { /* non-JSON body */ }
        // A 409 means a run is already in flight — a benign race (e.g. the
        // grid was reopened mid-run). Show a small inline notice rather than
        // an interrupting alert; the poll loop will pick the run back up.
        if (res.status === 409) {
          setGeneratingMore(false);
          setMoreClipsNotice(detail); // auto-dismissed by the effect above
          setProcessingJobIds((ids) => (ids.includes(jobId) ? ids : [...ids, jobId]));
          return;
        }
        throw new Error(detail);
      }
      const run = ++generateMoreRun.current;
      processingOperations.current.set(jobId, { type: 'generate_more', run });
      setProjects(updateProject(jobId, { status: 'processing' }));
      setProcessingJobIds((ids) => (ids.includes(jobId) ? ids : [...ids, jobId]));
    } catch (e) {
      setGeneratingMore(false);
      captureError(e, { area: 'generate_more' });
      alert(e.message || 'Could not generate more clips.');
    }
  };

  const handleProcess = async (data) => {
    if (!aiReady) {
      setShowKeyModal(true);
      return;
    }
    setYoutubeAuthRequired(false);
    setRetryFrom(null);
    setRetryError(null);
    track('process_started', {
      source_category: data.type === 'url' ? 'remote_video' : data.type === 'files' ? 'local_files' : 'local_file',
      operation_category: data.tool || 'clip_generation',
    });
    setStatus('processing');
    setLogs(data.type === 'files' ? [`Starting ${data.payload.length} video jobs...`] : ["Starting process..."]);
    setResults(null);
    setProcessingMedia(data);
    setViewingResults(false);
    setShowProcessingModal(true);

    // Quick-tool jobs (captions / editor) skip the results grid and drop the
    // user straight into the editor when they finish. Remember the active job id.
    setQuickToolJobId(null);
    try {
      let activeJobId = null;
      if (data.type === 'files') {
        const fileJobs = data.payload.map((file) => ({
          type: 'file',
          payload: file,
          acknowledged: data.acknowledged,
          whisperModel: data.whisperModel,
          transcriptionEngine: data.transcriptionEngine,
          minClipLength: data.minClipLength,
          maxClipLength: data.maxClipLength,
          momentPrompt: data.momentPrompt,
          skipAnalysis: data.skipAnalysis,
          trimStart: data.trimStart,
          trimEnd: data.trimEnd,
          aspectRatio: data.aspectRatio,
        }));
        for (let i = 0; i < fileJobs.length; i++) {
          const id = await startProcessJob(fileJobs[i], { makeActive: i === 0 });
          if (i === 0) activeJobId = id;
        }
        setLogs([`Queued ${fileJobs.length} videos. They will process in parallel up to the server limit.`]);
      } else {
        activeJobId = await startProcessJob(data, { makeActive: true });
      }
      if (data.tool && activeJobId) setQuickToolJobId(activeJobId);
      setShowProcessingModal(true);
      return true;
    } catch (e) {
      setStatus('error');
      track('process_failed', {
        failure_category: 'queueing',
        failure_stage: 'queueing',
        failure_code: 'queueing_error',
      });
      captureError(e, { area: 'process_start' });
      setLogs(l => [...l, `Error starting job: ${e.message}`]);
      return false;
    }
  };

  // Rerun a failed job from where it stopped, with the AI key/model currently
  // in Settings — so a fixed key or a different model applies to the retry.
  const handleRetryJob = async (id = jobId) => {
    if (!id || retryBusy) return;
    if (!aiReady) {
      setShowKeyModal(true);
      return;
    }
    setRetryBusy(true);
    setRetryError(null);
    try {
      const headers = { ...aiHeaders(), 'X-Gemini-Key': apiKey, 'X-Gemini-Model': geminiModel };
      if (sonioxKey) headers['X-Soniox-Key'] = sonioxKey;
      const res = await fetch(getApiUrl(`/api/jobs/${id}/retry`), { method: 'POST', headers });
      if (!res.ok) {
        let detail = 'Could not retry this job.';
        try { detail = (await res.json()).detail || detail; } catch { /* non-JSON body */ }
        throw new Error(detail);
      }
      const data = await res.json();
      track('process_retried', { failure_stage: data.retry_from });
      processingOperations.current.set(id, { type: 'retry', run: `${id}:${Date.now()}` });
      setProjects(updateProject(id, { status: 'processing', durationSeconds: null, elapsedSeconds: null }));
      setProcessingJobIds((ids) => (ids.includes(id) ? ids : [...ids, id]));
      if (id === currentJobIdRef.current) {
        setStatus('processing');
        setResults(null);
        setLogs(['Retrying...']);
        setYoutubeAuthRequired(false);
        setRetryFrom(null);
      }
    } catch (e) {
      captureError(e, { area: 'process_retry' });
      setRetryError(e.message || 'Could not retry this job.');
    } finally {
      setRetryBusy(false);
    }
  };

  const handleYouTubeSignIn = async ({ retry = false } = {}) => {
    if (!window.openOpusYouTube?.signIn) {
      setYoutubeAuthError('YouTube sign-in is available in the desktop app.');
      setActiveTab('settings');
      return false;
    }
    setYoutubeAuthBusy(true);
    setYoutubeAuthError(null);
    try {
      const result = await window.openOpusYouTube.signIn();
      const signedIn = Boolean(result?.signedIn);
      setYoutubeSignedIn(signedIn);
      if (!signedIn) {
        throw new Error('No signed-in YouTube session was saved. Sign in, close the window, and try again.');
      }
      if (retry && processingMedia?.type === 'url') {
        setYoutubeAuthRequired(false);
        await handleProcess(processingMedia);
      }
      return true;
    } catch (e) {
      setYoutubeAuthError(e.message || 'YouTube sign-in did not finish.');
      captureError(e, { area: 'youtube_auth_sign_in' });
      return false;
    } finally {
      setYoutubeAuthBusy(false);
    }
  };

  const handleYouTubeSignOut = async () => {
    if (!window.openOpusYouTube?.signOut) return;
    setYoutubeAuthBusy(true);
    setYoutubeAuthError(null);
    try {
      await window.openOpusYouTube.signOut();
      setYoutubeSignedIn(false);
    } catch (e) {
      setYoutubeAuthError('Could not sign out of YouTube.');
      captureError(e, { area: 'youtube_auth_sign_out' });
    } finally {
      setYoutubeAuthBusy(false);
    }
  };

  const handleReset = () => {
    setStatus('idle');
    setJobId(null);
    setResults(null);
    setLogs([]);
    setProcessingMedia(null);
    setYoutubeAuthRequired(false);
    setViewingResults(false);
    setShowProcessingModal(false);
    setOpenClip(null);
    setGeneratingMore(false);
    setMoreClipsNotice('');
    localStorage.removeItem(SESSION_KEY);
  };

  // Open a project from the grid: resume the active job, or restore a past one
  // from the backend (jobs live ~1h server-side).
  const openProject = async (p) => {
    track('project_opened', {
      state_category: ['processing', 'failed', 'expired', 'complete'].includes(p.status) ? p.status : 'saved',
    });
    if (p.id === jobId) {
      if (status === 'complete') { setViewingResults(true); setShowProcessingModal(false); }
      else {
        try {
          const data = await pollJob(p.id);
          if (data.result) setResults(data.result);
          if (data.logs) setLogs(data.logs);
          if (data.status === 'completed') {
            setStatus('complete');
            setProjects(updateProject(p.id, {
              status: 'complete',
              clipCount: data.result?.clips?.length || 0,
              cost: data.result?.cost_analysis?.total_cost ?? null,
              durationSeconds: data.duration_seconds ?? (p.createdAt ? (Date.now() - p.createdAt) / 1000 : null),
              elapsedSeconds: data.elapsed_seconds ?? null,
            }));
          } else if (data.status === 'failed') {
            setStatus('error');
            setYoutubeAuthRequired(isYouTubeAuthFailure(data));
            setRetryFrom(data.retry_from || null);
            setProjects(updateProject(p.id, {
              status: 'failed',
              durationSeconds: data.duration_seconds ?? (p.createdAt ? (Date.now() - p.createdAt) / 1000 : null),
              elapsedSeconds: data.elapsed_seconds ?? null,
            }));
          } else {
            setStatus('processing');
            if (data.result?.clips?.length > 0) {
              // Still running but has baked clips: show the grid, not the log
              // modal (mirrors the restore-a-past-job path below).
              setResults(data.result);
              setViewingResults(true);
              setShowProcessingModal(false);
              setGeneratingMore((p.clipCount || 0) > 0);
              return;
            }
          }
        } catch (e) {
          console.warn('Could not refresh active project logs before opening modal', e);
          captureError(e, { area: 'project_refresh' });
        }
        setShowProcessingModal(true);
      }
      return;
    }
    try {
      const data = await pollJob(p.id);
      setJobId(p.id);
      // Switching projects clears any leftover skeleton state; the more-clips
      // partial branch below re-arms it when this project is itself mid-run.
      setGeneratingMore(false);
      setMoreClipsNotice('');
      if (data.status === 'completed' && data.result) {
        setResults(data.result);
        setStatus('complete');
        setProcessingMedia(null);
        setViewingResults(true);
        setShowProcessingModal(false);
        setProjects(updateProject(p.id, {
          status: 'complete',
          clipCount: data.result.clips?.length || p.clipCount || 0,
          cost: data.result.cost_analysis?.total_cost ?? p.cost ?? null,
          durationSeconds: data.duration_seconds ?? p.durationSeconds ?? fallbackDurationSeconds(p.id),
          elapsedSeconds: data.elapsed_seconds ?? p.elapsedSeconds ?? null,
        }));
      } else if (data.status === 'failed') {
        // Show the failure (and Retry, when the job can resume) instead of an
        // empty results grid.
        setResults(null);
        setStatus('error');
        setLogs(data.logs?.length ? data.logs : ['This job failed.']);
        setYoutubeAuthRequired(isYouTubeAuthFailure(data));
        setRetryFrom(data.retry_from || null);
        setRetryError(null);
        setProcessingMedia(null);
        setViewingResults(false);
        setShowProcessingModal(true);
        setProjects(updateProject(p.id, { status: 'failed' }));
      } else if (data.status === 'processing' || data.status === 'queued') {
        setStatus('processing');
        setLogs(data.logs || []);
        setProcessingJobIds((ids) => ids.includes(p.id) ? ids : [...ids, p.id]);
        if (data.result?.clips?.length > 0) {
          // The job is still working but already has baked clips — either a
          // "generate more" run appending to a finished project, or an
          // original run that's partway done. Either way, DON'T trap the user
          // in the processing/log view: land them on the grid with the clips
          // they already have (fully interactive) and let polling grow it.
          setResults(data.result);
          setViewingResults(true);
          setShowProcessingModal(false);
          // A prior completion (clipCount recorded) means this is a more-clips
          // run → show skeletons. A never-completed job is an original partial
          // → the grid just shows a "still processing" hint, no skeletons.
          setGeneratingMore((p.clipCount || 0) > 0);
        } else {
          // Nothing baked yet — the classic processing view is correct.
          setResults(data.result || null);
          setViewingResults(false);
          setShowProcessingModal(true);
        }
      } else {
        setResults(data.result || null);
        setStatus('complete');
        setViewingResults(true);
      }
    } catch (e) {
      captureError(e, { area: 'project_open' });
      if (e instanceof JobExpiredError) {
        setProjects(removeProject(p.id));
        setProcessingJobIds((ids) => ids.filter((id) => id !== p.id));
        alert("This project's files are gone (its folder was deleted, or the server restarted before it finished), so it was removed from Recent projects.");
      } else {
        // Network blip / 500 / etc — not evidence the project is gone, don't
        // mislabel it as expired.
        alert(`Could not open this project: ${e.message || 'unknown error'}. Check your connection and try again.`);
      }
    }
  };

  const ProjectCard = ({ p }) => {
    const isActive = p.id === jobId;
    const proc = p.status === 'processing';
    const failed = p.status === 'failed';
    const expired = p.status === 'expired';
    const phase = isActive ? phaseFromLogs(logs) : (p.phase || 'Processing');
    const durationLabel = formatJobDuration(
      p.durationSeconds ?? p.elapsedSeconds ?? (proc && p.createdAt ? (Date.now() - p.createdAt) / 1000 : null)
    );
    const cover = p.thumb || coverFromString(p.src || p.title);
    const handleDelete = async (e) => {
      e.stopPropagation();
      const confirmMessage = proc
        ? `Cancel "${p.title}"? It stops processing and the project is discarded.`
        : `Delete "${p.title}"? This permanently deletes the project and its files.`;
      if (!window.confirm(confirmMessage)) return;
      let res;
      try {
        res = await fetch(getApiUrl(`/api/jobs/${p.id}`), { method: 'DELETE' });
      } catch (error) {
        captureError(error, { area: 'project_delete' });
        window.alert(`Could not ${proc ? 'cancel' : 'delete'} this project. Check your connection and try again.`);
        return;
      }
      if (!res.ok && res.status !== 404) {
        const error = new Error(`Project deletion failed with status ${res.status}`);
        captureError(error, { area: 'project_delete' });
        window.alert(`Could not ${proc ? 'cancel' : 'delete'} this project. Try again.`);
        return;
      }
      setProjects(removeProject(p.id));
      track('project_deleted', { result_category: proc ? 'cancelled' : 'deleted' });
    };
    return (
      <div className="text-left group relative">
        <button onClick={() => openProject(p)} className="text-left w-full block">
        <ProjectThumb
          cover={cover}
          processing={proc}
          progress={isActive ? progressFromLogs(logs, status) : (p.progress ?? 0.03)}
          fallback={<Scissors size={20} className="text-zinc-700" />}
        >
          {proc && (
            <div className="absolute left-2 bottom-2 max-w-[calc(100%-1rem)]">
              <span className="flex items-center gap-2 bg-black/70 border border-viral/50 text-viral text-xs px-2.5 py-1.5 rounded-lg">
                <span className="w-3 h-3 shrink-0 rounded-full border-2 border-viral/30 border-t-viral animate-spin" />
                <span className="truncate">{phase}…</span>
              </span>
            </div>
          )}
          {failed && (
            <div className="absolute inset-0 bg-black/55 flex items-center justify-center">
              <span className="flex items-center gap-1.5 text-red-400 text-xs"><AlertTriangle size={13} /> Failed</span>
            </div>
          )}
          {expired && (
            <div className="absolute inset-0 bg-black/55 flex items-center justify-center">
              <span className="flex items-center gap-1.5 text-zinc-300 text-xs"><AlertTriangle size={13} /> Expired</span>
            </div>
          )}
        </ProjectThumb>
        <div className="mt-2">
          <div className="ph-mask text-xs text-fg truncate group-hover:text-white transition-colors">{p.title}</div>
          <div className="flex items-center justify-between mt-1">
            <span className="text-[11px] text-muted">
              {proc ? 'Processing' : failed ? 'Failed' : expired ? 'Expired' : `${p.clipCount} clip${p.clipCount === 1 ? '' : 's'}`}
              {durationLabel ? ` · ${proc ? 'running ' : ''}${durationLabel}` : ''}
            </span>
            {p.cost != null && (
              <span className="text-[10px] text-muted bg-surface2 px-1.5 py-0.5 rounded" title="Paid-tier estimate; your Google Free Tier may charge $0">~${p.cost.toFixed(3)} est.</span>
            )}
          </div>
        </div>
        </button>
        <button
          onClick={handleDelete}
          title={proc ? 'Cancel project' : 'Delete project'}
          aria-label={proc ? 'Cancel project' : 'Delete project'}
          className={`absolute top-2 right-2 p-1.5 rounded-lg bg-black/60 border border-edge text-muted hover:text-red-400 hover:border-red-400/50 transition-all ${
            proc ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          }`}
        >
          {proc ? <X size={14} /> : <Trash2 size={14} />}
        </button>
      </div>
    );
  };

  // Deleted clips keep their slot in results.clips, so "how many are left"
  // is a count of the living ones.
  const liveClipCount = (results?.clips || []).filter((c) => !c.deleted).length;

  const activeProject = projects.find((p) => p.id === jobId);
  const activeDuration = formatJobDuration(
    activeProject?.durationSeconds ??
    activeProject?.elapsedSeconds ??
    (activeProject?.createdAt ? (Date.now() - activeProject.createdAt) / 1000 : null)
  );

  // Is the currently-open job still doing work in the background (an original
  // run finishing, or a "generate more" pass)? Drives the grid's ghost/skeleton
  // tiles and the "still processing" hint without hijacking the whole view.
  const openJobBusy = !!jobId && processingJobIds.includes(jobId);

  return (
    <div className="flex h-screen bg-background overflow-hidden selection:bg-primary/30">
      <Sidebar activeTab={activeTab} onNavigate={handleNavigate} onOpenSettings={handleOpenSettings} />

      <main className="flex-1 flex flex-col h-full overflow-hidden relative">
        {/* Top Header */}
        <header className="h-14 border-b border-edge bg-background flex items-center justify-between px-6 shrink-0 z-10">
          <div className="flex items-center gap-4">
            {/* "New project" lives in the results toolbar below — one entry point only. */}
          </div>

          <div className="flex items-center gap-4">
            <button
              onClick={startTourFromHome}
              className="flex items-center gap-2 bg-surface border border-white/10 rounded-lg px-3 py-2 text-xs text-zinc-300 hover:bg-white/5 transition-colors"
              title="Start the guided tour"
            >
              <Compass size={14} className="text-primary" />
              Take the tour
            </button>

            {!aiReady && (
              <button
                onClick={() => setActiveTab('settings')}
                className="text-xs text-amber-400 bg-amber-500/10 hover:bg-amber-500/20 px-3 py-1 rounded-full border border-amber-500/30 transition-colors flex items-center gap-1.5"
                title="Click to configure your API keys"
              >
                <AlertTriangle size={12} />
                AI Key Missing
              </button>
            )}
          </div>
        </header>

        {/* Persistent Missing Keys Banner — visible on every screen */}
        {!aiReady && activeTab !== 'settings' && (
          <div className="mx-6 mt-3 p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl flex items-center justify-between gap-4 shrink-0 animate-[fadeIn_0.3s_ease-out]">
            <div className="flex items-center gap-3 text-sm text-amber-200">
              <KeyRound size={16} className="shrink-0 text-amber-400" />
              <div>
                <span className="font-semibold">AI key required.</span>{' '}
                <span className="text-amber-200/80">
                  Add a key for your AI provider to generate clips (a free Gemini key works). Zernio is only needed for social publishing.
                </span>
              </div>
            </div>
            <button
              onClick={() => setActiveTab('settings')}
              className="shrink-0 text-xs font-medium px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black transition-colors"
            >
              Go to Settings
            </button>
          </div>
        )}

        {/* Session Recovery Banner */}
        {sessionRecovered && (
          <div className="mx-6 mt-2 p-3 bg-primary/10 border border-primary/20 rounded-xl flex items-center justify-between animate-[fadeIn_0.3s_ease-out] shrink-0">
            <div className="flex items-center gap-2 text-sm text-primary">
              <RotateCcw size={16} />
              <span className="font-medium">Session recovered</span>
              <span className="text-zinc-400 text-xs">Your previous work has been restored.</span>
            </div>
            <button onClick={() => setSessionRecovered(false)} className="text-zinc-500 hover:text-white transition-colors">
              <X size={14} />
            </button>
          </div>
        )}

        {/* Main Workspace */}
        <div className="flex-1 overflow-hidden relative">

          {/* View: Settings */}
          {activeTab === 'settings' && (
            <div className="h-full overflow-y-auto custom-scrollbar p-8 max-w-2xl mx-auto animate-[fadeIn_0.3s_ease-out]">
              <div className="flex items-center justify-between mb-8">
                <h1 className="text-2xl font-bold">Settings</h1>
                <div className="px-3 py-1 bg-green-500/10 border border-green-500/20 rounded-full text-[10px] text-green-400 font-medium flex items-center gap-2">
                  <Shield size={12} /> Privacy: keys only live in your browser (sent to backend just to process)
                </div>
              </div>
              <div className="glass-panel p-6 mb-8">
                <h2 className="text-lg font-semibold mb-1">Text size</h2>
                <p className="text-sm text-zinc-400 mb-4">Make everything in the app bigger if the default is hard to read.</p>
                <div className="flex gap-2">
                  {[['Default', 1], ['Large', 1.15], ['Extra large', 1.3]].map(([label, scale]) => (
                    <button
                      key={label}
                      onClick={() => setUiScale(scale)}
                      className={`px-4 py-2 rounded-lg border text-sm transition-colors ${
                        uiScale === scale
                          ? 'border-primary bg-primary/15 text-white'
                          : 'border-white/10 text-zinc-400 hover:bg-white/5'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <KeyInput
                onKeySet={setApiKey}
                savedKey={apiKey}
                savedModel={geminiModel}
                onModelChange={setGeminiModel}
              />

              <YouTubeAccess
                available={youtubeBridgeAvailable}
                signedIn={youtubeSignedIn}
                busy={youtubeAuthBusy}
                error={youtubeAuthError}
                onSignIn={() => handleYouTubeSignIn()}
                onSignOut={handleYouTubeSignOut}
              />

              <div data-tour="zernio-section" className="glass-panel p-6 mt-8">
                <div className="flex items-center justify-between mb-4">
                  <h2 className="text-lg font-semibold">Social Integration</h2>
                  <span className="text-[10px] bg-zinc-500/10 border border-white/10 px-2 py-0.5 rounded text-zinc-400 uppercase tracking-wider">Optional</span>
                </div>
                <p className="text-sm text-zinc-400 mb-6 leading-relaxed">
                  Add a <strong>Zernio</strong> key only if you want to publish or schedule clips to TikTok, Instagram Reels, YouTube Shorts and more directly from OpenShorts.
                  Clip generation works without it.
                </p>
                <div className="space-y-4">
                  <label className="block text-sm text-zinc-400">Zernio API Key</label>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      data-posthog-sensitive="true"
                      value={zernioKey}
                      onChange={(e) => setZernioKey(e.target.value)}
                      className="input-field"
                      placeholder="zern_..."
                    />
                    <button onClick={fetchSocialAccounts} className="btn-primary py-2 px-4 text-sm">
                      Connect
                    </button>
                  </div>

                  {zernioKey && (
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="text-sm text-zinc-400">Connected accounts</span>
                        <button onClick={fetchSocialAccounts} className="text-xs text-zinc-500 hover:text-white transition-colors flex items-center gap-1">
                          <RotateCcw size={11} /> Refresh
                        </button>
                      </div>
                      {socialAccounts.length === 0 ? (
                        <p className="text-sm text-zinc-400">No accounts connected yet. Use the buttons below — your browser opens so you can authorize the platform, then come back here and the account shows up.</p>
                      ) : (
                        <div className="space-y-1.5">
                          {socialAccounts.map((acc) => (
                            <div key={acc.id} className="flex items-center gap-2.5 p-2 border border-white/5 rounded-lg text-xs">
                              {acc.platform === 'tiktok' ? <TikTokIcon size={13} className="text-zinc-300" /> :
                               acc.platform === 'instagram' ? <Instagram size={13} className="text-pink-400" /> :
                               acc.platform === 'youtube' ? <Youtube size={13} className="text-red-400" /> :
                               <Globe size={13} className="text-zinc-400" />}
                              <span className="ph-mask text-zinc-200 font-medium">{acc.displayName || acc.username}</span>
                              <span className="text-zinc-600 capitalize">{acc.platform}</span>
                              {acc.isActive && <Check size={12} className="text-green-400 ml-auto" />}
                            </div>
                          ))}
                        </div>
                      )}
                      {socialError && (
                        <div className="p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-sm text-amber-200">
                          <p className="leading-relaxed">{socialError.message}</p>
                          {socialError.link && (
                            <a
                              href={socialError.link}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-block mt-2 underline text-amber-100"
                            >
                              {socialError.linkLabel || 'Open Zernio'} →
                            </a>
                          )}
                        </div>
                      )}
                      <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
                        {/* Pinterest omitted: Zernio needs a per-post board id we don't collect yet */}
                        {['tiktok', 'instagram', 'youtube', 'facebook', 'twitter', 'linkedin', 'threads'].map((p) => (
                          <button
                            key={p}
                            onClick={() => connectSocialAccount(p)}
                            className="p-2 border border-white/5 rounded-lg hover:bg-white/5 transition-colors text-[11px] text-zinc-400 capitalize"
                          >
                            + {p === 'twitter' ? 'X / Twitter' : p}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <p className="text-sm text-zinc-400 leading-relaxed">
                    Get your key at <a href="https://zernio.com" target="_blank" rel="noopener noreferrer" className="text-primary underline">zernio.com</a>.
                    <br />
                    <span className="text-zinc-400 italic">
                      Keys are only stored in your browser. They are sent to the backend only to process your request, never stored server-side.
                    </span>
                  </p>
                </div>
              </div>

              <div data-tour="soniox-section" className="glass-panel p-6 mt-8">
                <div className="flex items-center justify-between mb-4">
                  <h2 className="text-lg font-semibold">Transcription (Soniox)</h2>
                  <span className="text-[10px] bg-white/5 border border-white/5 px-2 py-0.5 rounded text-zinc-500 uppercase tracking-wider">Optional</span>
                </div>
                <p className="text-sm text-zinc-400 mb-6 leading-relaxed">
                  Use <strong>Soniox</strong> for transcription instead of the built-in Whisper.
                  It's especially good for <strong>mixed-language</strong> audio, when a speaker
                  switches between languages such as Arabic and English in the same video.
                  Select it under "Transcription" when you start a clip.
                </p>
                <div className="space-y-4">
                  <label className="block text-sm text-zinc-400">Soniox API Key</label>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      data-posthog-sensitive="true"
                      value={sonioxKey}
                      onChange={(e) => setSonioxKey(e.target.value)}
                      className="input-field"
                      placeholder="soniox API key..."
                    />
                    <button
                      onClick={() => {
                        if (sonioxKey) {
                          localStorage.setItem('soniox_key_v1', encrypt(sonioxKey));
                          alert('Soniox API Key saved!');
                        }
                      }}
                      className="btn-primary py-2 px-4 text-sm"
                    >
                      Save
                    </button>
                  </div>
                  <p className="text-sm text-zinc-400 leading-relaxed">
                    Get your API key from Soniox to enable multilingual transcription.
                    <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <a href="https://console.soniox.com/" target="_blank" rel="noopener noreferrer" className="p-2 border border-white/5 rounded-lg hover:bg-white/5 transition-colors flex flex-col gap-1">
                        <span className="text-zinc-400 font-medium">1. Sign Up</span>
                        <span className="text-[10px] text-zinc-600">Create account</span>
                      </a>
                      <a href="https://console.soniox.com/api-keys" target="_blank" rel="noopener noreferrer" className="p-2 border border-white/5 rounded-lg hover:bg-white/5 transition-colors flex flex-col gap-1">
                        <span className="text-zinc-400 font-medium">2. API Key</span>
                        <span className="text-[10px] text-zinc-600">Generate key</span>
                      </a>
                    </div>
                    <br />
                    <span className="text-zinc-400 italic">
                      Keys are only stored in your browser. They are sent to the backend only to process your request, never stored server-side.
                    </span>
                  </p>
                </div>
              </div>

            </div>
          )}

          {/* View: Podcast Trailer */}
          {activeTab === 'trailer' && (
            <div className="h-full overflow-y-auto custom-scrollbar p-6 md:p-10 animate-[fadeIn_0.3s_ease-out]">
              <TrailerPage geminiModel={geminiModel} onGoToSettings={() => setActiveTab('settings')} />
            </div>
          )}

          {/* View: Social Calendar & Analytics */}
          {activeTab === 'calendar' && (
            <SocialCalendar
              zernioKey={zernioKey}
              accounts={socialAccounts}
              onGoToSettings={() => setActiveTab('settings')}
            />
          )}

          {/* View: Dashboard homepage (idle / processing / error) — Opus-style */}
          {activeTab === 'dashboard' && !(viewingResults && results) && (
            <div className="h-full overflow-y-auto custom-scrollbar animate-[fadeIn_0.3s_ease-out]">
              {/* Hero: submit card over faint wordmark */}
              <div className="relative px-6 pt-20 pb-10">
                <div className="pointer-events-none absolute inset-x-0 top-12 flex justify-center overflow-hidden">
                  <span className="font-display font-semibold text-[120px] leading-none text-white/[0.035] tracking-tighter select-none whitespace-nowrap">
                    OpenShorts
                  </span>
                </div>

                <div data-tour="media-input" className="relative max-w-lg mx-auto">
                  <MediaInput
                    onProcess={handleProcess}
                    isProcessing={status === 'processing'}
                    hasSonioxKey={!!sonioxKey}
                    tool={quickTool}
                    onExitTool={() => setQuickTool(null)}
                  />
                </div>

                {/* Quick-tool shortcut row */}
                <div data-tour="quick-tools" className="relative flex items-center justify-center gap-10 mt-12">
                  <ShortcutItem icon={Captions} color="text-sky-300" label="AI Captions" data-tour="shortcut-captions" active={quickTool === 'captions'} onClick={() => setQuickTool((t) => t === 'captions' ? null : 'captions')} />
                  <ShortcutItem icon={Film} color="text-violet-300" label="Video Editor" data-tour="shortcut-editor" active={quickTool === 'editor'} onClick={() => setQuickTool((t) => t === 'editor' ? null : 'editor')} />
                </div>
              </div>

              {/* Recent projects (clip jobs only — trailers live on the Podcast Trailer tab) */}
              {(() => {
                const clipProjects = projects.filter((p) => !isTrailerProject(p));
                return (
              <div data-tour="recent-projects" className="max-w-5xl mx-auto px-6 pb-14">
                <div className="flex items-center gap-4 mb-3">
                  <span className="text-sm text-fg">Recent projects {clipProjects.length > 0 && <span className="text-muted">({clipProjects.length})</span>}</span>
                </div>
                {clipProjects.length === 0 ? (
                  <div className="border border-edge rounded-lg py-12 text-center">
                    <p className="text-sm text-muted">Your generated clips will appear here.</p>
                    <p className="text-xs text-muted/60 mt-1">Drop a YouTube link or upload a video to get started.</p>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
                    {clipProjects.map((p) => <ProjectCard key={p.id} p={p} />)}
                  </div>
                )}
              </div>
                );
              })()}
            </div>
          )}

          {/* View: Results (clips) — shown when a completed project is opened */}
          {activeTab === 'dashboard' && viewingResults && results && (
            <div className="h-full flex flex-col animate-[fadeIn_0.3s_ease-out]">
              <div className="flex items-center gap-3 px-6 py-3.5 border-b border-edge shrink-0">
                <button onClick={handleReset} className="flex items-center gap-1.5 text-sm text-muted hover:text-fg transition-colors">
                  <ArrowLeft size={16} /> Go back
                </button>
                <span className="w-px h-4 bg-edge" />
                <h2 data-tour="results-header" className="text-sm font-medium text-fg flex items-center gap-2">
                  <Film size={16} className="text-viral" /> Generated shorts
                </h2>
                {liveClipCount > 0 && (
                  <span className="text-xs bg-surface2 text-muted px-2 py-0.5 rounded-full">{liveClipCount}</span>
                )}
                {results?.cost_analysis?.total_cost != null && (
                  <span className="text-xs bg-viral/10 border border-viral/20 text-viral px-2 py-0.5 rounded-full" title={`Paid-tier estimate · Input: ${results.cost_analysis.input_tokens} | Output: ${results.cost_analysis.output_tokens}. Free Tier may charge $0`}>
                    ~${results.cost_analysis.total_cost.toFixed(4)} est.
                  </span>
                )}
                {openJobBusy && (
                  <span className="flex items-center gap-1.5 text-xs bg-surface2 border border-edge text-muted px-2 py-0.5 rounded-full">
                    <RotateCcw size={11} className="animate-spin" />
                    {generatingMore ? 'Finding more clips…' : 'Still processing…'}
                  </span>
                )}
                {clipNotice && (
                  <span className="flex items-center gap-1.5 text-xs bg-amber-500/10 border border-amber-500/30 text-amber-300 px-2 py-0.5 rounded-full">
                    {clipNotice}
                    <button onClick={() => setClipNotice(null)} className="text-amber-200 hover:text-fg" aria-label="Dismiss">
                      <X size={11} />
                    </button>
                  </span>
                )}
                {moreClipsNotice && (
                  <span className="text-xs bg-amber-500/10 border border-amber-500/30 text-amber-300 px-2 py-0.5 rounded-full">
                    {moreClipsNotice}
                  </span>
                )}
                <div className="ml-auto flex items-center gap-2">
                  <button
                    onClick={() => setShowProcessingModal(true)}
                    className="flex items-center gap-1.5 text-xs text-muted hover:text-fg border border-edge hover:bg-white/5 px-2.5 py-1.5 rounded-lg transition-colors"
                  >
                    <Terminal size={14} /> Logs
                  </button>
                  {liveClipCount > 1 && (
                    <button
                      onClick={() => setShowScheduleWeek(true)}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 bg-viral/15 hover:bg-viral/25 border border-viral/40 text-viral rounded-lg text-xs font-medium transition-colors"
                    >
                      <Calendar size={14} />
                      {pickedClips.length > 0 ? `Schedule ${pickedClips.length} picked` : 'Schedule week'}
                    </button>
                  )}
                </div>
              </div>

              <div className="flex-1 overflow-y-auto custom-scrollbar p-6">
                {results.clips && results.clips.length > 0 ? (
                  <div className="grid gap-x-4 gap-y-6 pb-10 grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5">
                    {results.clips
                      .map((clip, i) => ({ clip, i }))
                      .filter(({ clip }) => !clip.deleted)
                      .sort((a, b) => (Number(b.clip.virality_score) || 0) - (Number(a.clip.virality_score) || 0))
                      .map(({ clip, i }, pos, arr) => (
                      <ResultCard
                        key={i}
                        clip={clip}
                        index={i}
                        prevIndex={pos > 0 ? arr[pos - 1].i : null}
                        nextIndex={pos < arr.length - 1 ? arr[pos + 1].i : null}
                        jobId={jobId}
                        zernioKey={zernioKey}
                        socialAccounts={socialAccounts}
                        geminiApiKey={apiKey}
                        scheduled={scheduledClips.includes(i)}
                        onScheduled={() => markScheduled([i])}
                        picked={pickedClips.includes(i)}
                        onTogglePick={() => togglePickedClip(i)}
                        onDelete={() => deleteClip(i)}
                        onPlay={(time) => handleClipPlay(time)}
                        onPause={handleClipPause}
                        openIndex={openClip}
                        setOpenIndex={setOpenClip}
                        totalClips={results.clips.length}
                        onEdit={(clipIndex) => {
                          // Opening the editor hands the tour to the editor phase.
                          if (getPhase() === 'results') {
                            armNext('results');
                            stopTour();
                          }
                          setEditingClip(clipIndex);
                        }}
                        framingVersion={framingVersion}
                      />
                    ))}
                    {/* Trailing tiles — rendered AFTER the sorted real cards and
                        outside the sort so they never reorder the clips. */}
                    {generatingMore ? (
                      <>
                        <SkeletonClipCard caption="Finding new moments…" />
                        <SkeletonClipCard />
                        <SkeletonClipCard />
                      </>
                    ) : !openJobBusy ? (
                      <GhostClipCard onClick={handleGenerateMore} />
                    ) : null}
                  </div>
                ) : (
                  <div className="h-full flex flex-col items-center justify-center text-muted">
                    <p className="text-sm">No clips were generated for this project.</p>
                  </div>
                )}
              </div>
            </div>
          )}

        </div>

      </main>

      {/* Missing API Key Modal */}
      {showKeyModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm" onClick={() => setShowKeyModal(false)}>
          <div className="bg-[#18181b] border border-white/10 rounded-2xl p-6 max-w-md w-full mx-4 space-y-4 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-lg font-bold text-white">Gemini API Key Required</h2>
            <p className="text-sm text-zinc-400">
              OpenShorts needs a <strong className="text-zinc-200">Gemini</strong> API key to generate clips. Zernio is optional and only used for social publishing & scheduling.
            </p>

            {/* Gemini block */}
            <div className={`rounded-lg p-4 space-y-2 border ${!apiKey ? 'bg-blue-500/5 border-blue-500/30' : 'bg-white/5 border-white/10 opacity-70'}`}>
              <p className="text-xs font-semibold text-zinc-200 flex items-center gap-2">
                {apiKey ? <Check size={12} className="text-green-400" /> : <AlertTriangle size={12} className="text-amber-400" />}
                Gemini API Key {apiKey && <span className="text-green-400">— set</span>}
              </p>
              {!apiKey && (
                <>
                  <ol className="text-xs text-zinc-400 space-y-1 list-decimal list-inside">
                    <li>Go to <a href="https://aistudio.google.com/app/apikey" target="_blank" rel="noopener noreferrer" className="text-blue-400 underline">aistudio.google.com/app/apikey</a></li>
                    <li>Sign in with your Google account</li>
                    <li>Click "Create API Key"</li>
                    <li>Copy the key and paste it below</li>
                  </ol>
                  <input
                    type="text"
                    data-posthog-sensitive="true"
                    placeholder="Paste your Gemini API key here..."
                    className="w-full bg-black/50 border border-white/20 rounded-lg px-4 py-2.5 text-sm text-white placeholder-zinc-600 focus:outline-none focus:border-blue-500"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && e.target.value.trim()) {
                        setApiKey(e.target.value.trim());
                      }
                    }}
                  />
                </>
              )}
            </div>

            {/* Zernio block */}
            <div className={`rounded-lg p-4 space-y-2 border ${!zernioKey ? 'bg-violet-500/5 border-violet-500/30' : 'bg-white/5 border-white/10 opacity-70'}`}>
              <p className="text-xs font-semibold text-zinc-200 flex items-center gap-2">
                {zernioKey ? <Check size={12} className="text-green-400" /> : <AlertTriangle size={12} className="text-amber-400" />}
                Zernio API Key <span className="text-zinc-500">— optional</span>{zernioKey && <span className="text-green-400">— set</span>}
              </p>
              {!zernioKey && (
                <>
                  <p className="text-xs text-zinc-400">
                    Only needed to publish or schedule your clips to TikTok, Instagram Reels, YouTube Shorts and more from this app.
                  </p>
                  <ol className="text-xs text-zinc-400 space-y-1 list-decimal list-inside">
                    <li>Register at <a href="https://zernio.com" target="_blank" rel="noopener noreferrer" className="text-violet-400 underline">zernio.com</a> and generate an API key</li>
                    <li>Paste it below, then connect your social accounts in Settings</li>
                  </ol>
                  <input
                    type="text"
                    data-posthog-sensitive="true"
                    placeholder="Paste your Zernio API key here..."
                    className="w-full bg-black/50 border border-white/20 rounded-lg px-4 py-2.5 text-sm text-white placeholder-zinc-600 focus:outline-none focus:border-violet-500"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && e.target.value.trim()) {
                        setZernioKey(e.target.value.trim());
                      }
                    }}
                  />
                </>
              )}
            </div>

            <div className="flex gap-3">
              <button
                onClick={() => setShowKeyModal(false)}
                className="flex-1 text-sm text-zinc-400 py-2 rounded-lg border border-white/10 hover:bg-white/5 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={() => { setShowKeyModal(false); setActiveTab('settings'); }}
                className="flex-1 text-sm text-white py-2 rounded-lg bg-blue-600 hover:bg-blue-500 transition-colors font-medium"
              >
                Go to Settings
              </button>
            </div>
          </div>
        </div>
      )}

      <ScheduleWeekModal
        isOpen={showScheduleWeek}
        onClose={() => setShowScheduleWeek(false)}
        clips={results?.clips || []}
        jobId={jobId}
        zernioKey={zernioKey}
        socialAccounts={socialAccounts}
        onViewCalendar={() => setActiveTab('calendar')}
        scheduledIndexes={scheduledClips}
        preselected={pickedClips}
        onScheduled={markScheduled}
      />

      {showProcessingModal && (
        <ProcessingModal
          open={showProcessingModal}
          onClose={() => setShowProcessingModal(false)}
          title={processingMedia ? titleFromPayload(processingMedia) : 'Processing'}
          logs={logs}
          status={status}
          phase={phaseFromLogs(logs)}
          duration={activeDuration}
          youtubeAuthRequired={youtubeAuthRequired}
          canRetryYouTube={processingMedia?.type === 'url'}
          youtubeAuthBusy={youtubeAuthBusy}
          youtubeAuthError={youtubeAuthError}
          onYouTubeSignIn={() => handleYouTubeSignIn({ retry: processingMedia?.type === 'url' })}
          retryFrom={retryFrom}
          retryBusy={retryBusy}
          retryError={retryError}
          onRetry={() => handleRetryJob(jobId)}
          onViewClips={() => { setShowProcessingModal(false); setViewingResults(true); }}
        />
      )}

      {editingClip !== null && results?.clips?.[editingClip] && (
        <EditorView
          clip={results.clips[editingClip]}
          index={editingClip}
          jobId={jobId}
          onClose={() => { setEditingClip(null); setFramingVersion((v) => v + 1); }}
          onExported={(newVideoUrl, renderedEditedAt) => {
            setResults((prev) => {
              if (!prev?.clips?.[editingClip]) return prev;
              const clips = prev.clips.map((c, i) =>
                i === editingClip
                  ? {
                      ...c,
                      video_url: newVideoUrl,
                      ...(renderedEditedAt ? { rendered_edited_at: renderedEditedAt } : {}),
                    }
                  : c
              );
              return { ...prev, clips };
            });
          }}
        />
      )}
    </div>
  );
}

export default App;
