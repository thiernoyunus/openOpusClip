import { AlertTriangle, Trash2 } from 'lucide-react';
import { getApiUrl } from '../config';
import { coverFromString, deleteProject, MISSING_FOLDER_PROMPT, phaseFromLogs, progressFromLogs } from '../lib/projectHistory';
import ProjectThumb from './ProjectThumb';

// The "Recent ..." cards of a tool page (Trailer, Translate). `job` comes from
// useToolJob. `onReopen` shows an unfinished or failed one again. `partial`: a
// project opens as soon as one of its videos is ready.
export default function ToolProjectGrid({ job, noun, icon: Icon, emptyText, emptyHint, titleOf = (p) => p.title, detailOf, onOpen, onReopen, partial = false }) {
  const { projects, jobId, logs, status } = job;

  const remove = async (id) => {
    if (!window.confirm(`Delete this ${noun}? This permanently deletes the project and its files.`)) return;
    try {
      const remaining = await deleteProject(getApiUrl, id, { onMissing: () => window.confirm(MISSING_FOLDER_PROMPT) });
      if (remaining) job.handleDeleted(id, remaining);
    } catch (error) {
      window.alert(error.status === 409
        ? `This ${noun} is still processing. You can delete it once it finishes.`
        : `Could not confirm this ${noun} was deleted. Its card has been kept. Check the project folder and try again.`);
    }
  };

  return (
    <div className="max-w-5xl mx-auto mt-10">
      <div className="text-sm text-fg mb-3">
        Recent {noun}s {projects.length > 0 && <span className="text-muted">({projects.length})</span>}
      </div>
      {projects.length === 0 ? (
        <div className="border border-edge rounded-lg py-12 text-center">
          <p className="text-sm text-muted">{emptyText}</p>
          {emptyHint && <p className="text-xs text-muted/60 mt-1">{emptyHint}</p>}
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
          {projects.map((p) => {
            const done = p.status === 'completed' || p.status === 'complete';
            const failed = p.status === 'error' || p.status === 'expired';
            const processing = !done && !failed;
            const inFront = p.id === jobId;
            const open = done || (partial && p.readyClips > 0) ? onOpen : onReopen;
            const detail = detailOf(p, processing);
            return (
              <div key={p.id} className="text-left group relative">
                <button
                  type="button"
                  onClick={open && (() => open(p))}
                  className={`text-left w-full block ${open ? '' : 'cursor-default'}`}
                >
                  <ProjectThumb
                    cover={p.thumb || coverFromString(p.src || p.title)}
                    processing={processing}
                    progress={inFront ? progressFromLogs(logs, status) : (p.progress ?? 0.03)}
                    fallback={<Icon size={20} className="text-zinc-700" />}
                  >
                    {done && p.readyClips > 1 && (
                      <span className="absolute right-2 bottom-2 bg-black/80 text-[11px] font-medium px-2 py-0.5 rounded-md">{p.readyClips} {noun}s</span>
                    )}
                    {processing && (
                      <div className="absolute inset-0 flex items-center justify-center p-2">
                        <span className="flex items-center gap-2 max-w-full min-w-0 bg-black/70 border border-viral/50 text-viral text-xs px-2.5 py-1.5 rounded-lg">
                          <span className="w-3 h-3 shrink-0 rounded-full border-2 border-viral/30 border-t-viral animate-spin" />
                          <span className="truncate">{partial && p.readyClips > 0 ? `${p.readyClips} of ${p.clipCount} ready` : (inFront ? phaseFromLogs(logs) : (p.phase || 'Processing'))}…</span>
                        </span>
                      </div>
                    )}
                    {failed && (
                      <div className="absolute inset-0 bg-black/55 flex items-center justify-center">
                        <span className={`flex items-center gap-1.5 text-xs ${partial && p.readyClips ? 'text-amber-300' : 'text-red-400'}`}>
                          <AlertTriangle size={13} /> {partial && p.readyClips ? 'Partly done' : 'Failed'}
                        </span>
                      </div>
                    )}
                  </ProjectThumb>
                  <div className="mt-2">
                    <div className="ph-mask text-xs text-fg truncate group-hover:text-white transition-colors">{titleOf(p)}</div>
                    <div className="text-[11px] text-muted mt-1 truncate" title={failed ? p.failureTitle : undefined}>
                      {done ? 'Ready' : failed ? (p.failureTitle || 'Failed') : 'Processing'}
                      {detail ? ` · ${detail}` : ''}
                    </div>
                  </div>
                </button>
                <button
                  type="button"
                  title={`Delete ${noun}`}
                  aria-label={`Delete ${noun}`}
                  onClick={() => remove(p.id)}
                  className="absolute top-2 right-2 p-1.5 rounded-lg bg-black/60 border border-edge text-muted opacity-0 group-hover:opacity-100 hover:text-red-400 hover:border-red-400/50 transition-all"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
