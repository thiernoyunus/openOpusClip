import { getApiUrl } from '../config';
import { captureError, track } from '../analytics';
import { parseZernioError } from './zernioError';

/**
 * Render a clip as its card shows it, then publish it, or book it when
 * `scheduledDate` is set. Throws with a readable reason; nothing is posted
 * when `prepare` fails.
 * @param {() => Promise<{filename: string|null}>} opts.prepare - see prepareClipFile
 * @param {string} opts.source - where the post was started from, for analytics
 * @param {object} opts.ytVisibility - { [accountId]: 'public' | 'unlisted' | 'private' }
 * @param {object} [opts.thumbOffsets] - { [accountId]: ms into the clip } for Reel covers
 */
export async function postClip({
    prepare, source, jobId, clipIndex, zernioKey, accounts, ytVisibility, thumbOffsets = {},
    title, description, scheduledDate, timezone,
}) {
    const platforms = [...new Set(accounts.map((a) => a.platform))].sort();
    const info = { mode: scheduledDate ? 'schedule' : 'post', source, platform_count: platforms.length, platforms: platforms.join('-') };
    track('social_post_started', info);
    try {
        const { filename } = await prepare();
        const res = await fetch(getApiUrl('/api/social/post'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                job_id: jobId,
                clip_index: clipIndex,
                api_key: zernioKey,
                accounts: accounts.map((a) => ({
                    accountId: a.id,
                    platform: a.platform,
                    ...(a.platform === 'youtube' ? { visibility: ytVisibility[a.id] || 'public' } : {}),
                    ...(a.platform === 'instagram' && thumbOffsets[a.id] ? { thumbOffset: thumbOffsets[a.id] } : {}),
                })),
                title,
                description,
                ...(filename ? { filename } : {}),
                ...(scheduledDate ? { scheduled_date: scheduledDate, timezone } : {}),
            }),
        });
        if (!res.ok) {
            const text = await res.text();
            let detail = text;
            try { detail = JSON.parse(text).detail || text; } catch { /* plain text */ }
            if (typeof detail !== 'string') detail = JSON.stringify(detail);
            throw new Error(parseZernioError(detail)?.error || detail);
        }
        track('social_post_completed', info);
    } catch (e) {
        track('social_post_failed', { ...info, error_category: 'client' });
        captureError(e, { area: 'social_post' });
        throw e;
    }
}
