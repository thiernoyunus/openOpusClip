import { outputDurationFrames } from '@remotion-src/lib/edl';
import { getApiUrl } from '../config';
import { captureError, track } from '../analytics';
import { loadDefaultCaptionStyle } from '../components/editor/useEditorState';
import { pollTask } from './pollTask';

const FPS = 30;

/**
 * Kick off a server-side Remotion render and poll until it finishes.
 * @param {object} opts
 * @param {string} opts.jobId
 * @param {number} opts.clipIndex
 * @param {object} opts.props - ShortVideo input props for the renderer
 * @param {(progress: number) => void} [opts.onProgress] - 0–100
 * @returns {Promise<{ filename: string }>}
 */
export async function renderClipOnServer({ jobId, clipIndex, props, onProgress }) {
    const res = await fetch(getApiUrl('/api/render'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            jobId,
            clipIndex,
            props,
        }),
    });
    if (!res.ok) throw new Error(`Render service error (${res.status}). Is the renderer running?`);
    const { renderId } = await res.json();
    const { outputUrl } = await pollTask(getApiUrl(`/api/render/${renderId}`), {
        lostMessage: 'Lost contact with the render service.',
        onStatus: (status) => status && onProgress?.(status.progress ?? 0),
    });
    return { filename: outputUrl.split('/').pop() };
}

/**
 * Promote a rendered file to be the clip's video_url (metadata + job + result.json).
 * `editedAt` is the save stamp of the edits that were rendered (null = never edited).
 * @returns {Promise<{ success: boolean, new_video_url: string }>}
 */
export async function applyRender({ jobId, clipIndex, filename, editedAt }) {
    const applyRes = await fetch(getApiUrl('/api/clips/apply-render'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job_id: jobId, clip_index: clipIndex, filename, edited_at: editedAt }),
    });
    if (!applyRes.ok) throw new Error('Render finished but could not be applied to the clip.');
    return applyRes.json();
}

/** Render props for a clip with its editor settings (cuts, layout, captions) applied. */
export const editedClipProps = (clip, framing) => ({
    videoUrl: clip.video_url || '',
    sourceVideoUrl: clip.source_url,
    framing,
    durationInFrames: outputDurationFrames(framing, FPS),
    fps: FPS,
    width: framing.outputWidth ?? 1080,
    height: framing.outputHeight ?? 1920,
    subtitles: framing.subtitles ?? null,
});

/**
 * Captions drawn over a clip that has no edits: the clip's own caption settings
 * with the transcript's timings, else the user's default style. Null = none.
 */
export function overlayCaptions(framing, captions, defaults) {
    if (captions.length === 0) return null;
    if (framing?.subtitles) return { ...framing.subtitles, captions };
    if (framing?.captionsInitialized) return null; // turned off in the editor
    if (defaults?.enabled !== true) return null;
    return { captions, position: defaults.position, style: defaults.style };
}

// Latest captions-only render of each clip, so asking again doesn't render again.
/**
 * The app makes a clip's finished video when it is first needed, not up front.
 * Asking the server for the file makes it; an existing one is answered at once.
 */
export async function finishClip(clip) {
    if (!clip.unmade) return;
    const res = await fetch(getApiUrl(clip.video_url), { headers: { Range: 'bytes=0-0' } });
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.detail || "The clip's video could not be made. Please try again.");
    await res.arrayBuffer();
}

const captionRenders = new Map(); // clip.video_url -> { key, filename }

/**
 * Make sure a file matching what the clip's card shows (edits + captions) exists.
 * Reads the saved edits and transcript fresh, and throws when they can't be
 * read, so an edited clip never goes out unedited.
 * `filename` is set only for a captions-only render: that one is not promoted to
 * video_url (the card draws captions live over the plain clip), so posting must name it.
 * @param {(clip: object, videoUrl: string, editedAt: string) => void} opts.onRendered - an edited render became the clip's video
 * @returns {Promise<{ downloadUrl: string, filename: string|null }>}
 */
export async function prepareClipFile({ clip, jobId, clipIndex, onProgress, onRendered }) {
    let framing = null;
    if (clip.framing_url) {
        const res = await fetch(getApiUrl(clip.framing_url), { cache: 'no-store' });
        if (!res.ok) throw new Error("Could not load this clip's saved edits. Please try again.");
        framing = await res.json();
    }
    const isEdited = !!framing?.editedAt;
    const current = { downloadUrl: getApiUrl(clip.video_url), filename: null };
    if (isEdited && clip.rendered_edited_at === framing.editedAt) return current;
    if (!isEdited) await finishClip(clip);

    let props;
    if (isEdited) {
        props = editedClipProps(clip, framing);
    } else {
        const res = await fetch(getApiUrl(`/api/clip/${jobId}/${clipIndex}/transcript`));
        // 4xx means the project has no transcript, so the card shows no captions either.
        if (res.status >= 500) throw new Error("Could not load this clip's captions. Please try again.");
        const { captions = [], durationSec } = res.ok ? await res.json() : {};
        const subtitles = overlayCaptions(framing, captions, loadDefaultCaptionStyle());
        if (!subtitles) return current;
        props = {
            videoUrl: getApiUrl(clip.video_url),
            sourceVideoUrl: clip.source_url,
            framing: null,
            durationInFrames: Math.round((durationSec || clip.end - clip.start || 30) * FPS),
            fps: FPS,
            width: framing?.outputWidth ?? 1080,
            height: framing?.outputHeight ?? 1920,
            subtitles,
        };
    }

    // The render service's outputUrl is a path on its own disk; the file is served here.
    const captioned = (filename) => ({ downloadUrl: getApiUrl(`/videos/${jobId}/${encodeURIComponent(filename)}`), filename });
    const key = JSON.stringify(props);
    const known = captionRenders.get(clip.video_url);
    if (known?.key === key) return captioned(known.filename);

    track('clip_render_started', { operation_category: isEdited ? 'edit_burn' : 'captions_burn' });
    try {
        const { filename } = await renderClipOnServer({ jobId, clipIndex, props, onProgress });
        if (!isEdited) {
            captionRenders.set(clip.video_url, { key, filename });
            track('clip_render_completed', { result_category: 'captioned_clip' });
            return captioned(filename);
        }
        const { new_video_url: videoUrl } = await applyRender({ jobId, clipIndex, filename, editedAt: framing.editedAt });
        onRendered(clip, videoUrl, framing.editedAt);
        track('clip_render_completed', { result_category: 'edited_clip' });
        return { downloadUrl: getApiUrl(videoUrl), filename: null };
    } catch (error) {
        track('clip_render_failed', { failure_category: 'render' });
        captureError(error, { area: 'clip_render' });
        throw error;
    }
}
