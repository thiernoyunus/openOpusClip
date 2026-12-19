/**
 * Geometry for the "preview on social media" phone view in the editor.
 *
 * Everything is in iOS points on an iPhone 15 / 16 screen (393 x 852 pt,
 * 1179 x 2556 px at 3x). Positions were measured from real screenshots, not
 * from safe-zone guides:
 *   - TikTok: Mobbin capture of the iOS For You feed (1180 x 2556).
 *   - Instagram Reels: Meta's own Reels screens from about.fb.com (Aug and
 *     Sep 2025 redesign posts), scaled to 393 pt wide.
 *   - YouTube Shorts: YouTube's June 2026 "Simplifying the Shorts player"
 *     post (heart instead of thumbs up, no dislike), measured relative to the
 *     top of the tab bar so it carries over to the iPhone tab bar height.
 *
 * Why the old attempt never looked right: it drew the buttons in fixed CSS
 * pixels on top of a box that grows and shrinks, so the proportions drifted
 * with the window size. Here the whole app layer is laid out on a fixed
 * 393 x 852 canvas and scaled as one piece, so it is right at every size.
 *
 * All three apps show a 9:16 video the same way on a modern iPhone: it fills
 * the area above the tab bar (393 x 769 pt), which is a little narrower than
 * 9:16, so about 20 pt (~50 px of a 1080-wide export) is cut off each side.
 * Wider videos (square, 4:5, 16:9) are shown whole, centred, with black
 * around them.
 * ponytail: one reference phone (iPhone 15/16). Pro Max and most Androids
 * are a touch taller, which crops the sides a few pt more.
 */

export const PHONE = { width: 393, height: 852, cornerRadius: 55 };

// Top of the bottom tab bar (49 pt bar + 34 pt home-indicator area). The
// video area ends here on all three apps.
export const TAB_BAR_TOP = 769;

export const SOCIAL_PLATFORMS = [
    { id: 'tiktok', label: 'TikTok' },
    { id: 'shorts', label: 'YouTube Shorts' },
    { id: 'reels', label: 'Instagram Reels' },
];

export const isSocialPlatform = (id) => SOCIAL_PLATFORMS.some((p) => p.id === id);

// Taller-than-this videos fill the area (cropping the sides); wider ones are
// letterboxed. 0.6 sits between 9:16 (0.5625) and 4:5 (0.8).
const FILL_MAX_ASPECT = 0.6;

/** Where the exported video sits on the phone screen, in points. */
export function phoneVideoRect(outW, outH) {
    const aspect = outW / outH;
    const areaW = PHONE.width;
    const areaH = TAB_BAR_TOP;
    if (aspect <= FILL_MAX_ASPECT) {
        // Aspect-fill: match the area's height, crop the sides evenly.
        const height = areaH;
        const width = height * aspect;
        if (width >= areaW) return { left: (areaW - width) / 2, top: 0, width, height };
        // Even taller than the area (rare): match width, crop top/bottom.
        const w = areaW;
        const h = w / aspect;
        return { left: 0, top: (areaH - h) / 2, width: w, height: h };
    }
    // Aspect-fit: full width, centred in the area above the tab bar.
    const width = areaW;
    const height = width / aspect;
    return { left: 0, top: (areaH - height) / 2, width, height };
}

/** A rect in points as CSS percentages of the phone screen. */
export function rectToPercent(r) {
    return {
        left: `${(r.left / PHONE.width) * 100}%`,
        top: `${(r.top / PHONE.height) * 100}%`,
        width: `${(r.width / PHONE.width) * 100}%`,
        height: `${(r.height / PHONE.height) * 100}%`,
    };
}

// The area each app leaves clear of its own buttons and text, in points on
// the phone screen. Bottom edges sit just above the username / channel row
// (with a typical 2-line description), right edges just left of the action
// rail, tops just under the header row.
const CLEAR_AREA = {
    tiktok: { left: 12, right: 334, top: 104, bottom: 686 },
    reels: { left: 12, right: 338, top: 92, bottom: 680 },
    shorts: { left: 12, right: 336, top: 104, bottom: 650 },
};

/**
 * The platform's clear area as fractions of the exported video frame (the
 * same space caption x/y use), so the caption drag guide can show it.
 * Returns null for an unknown platform.
 */
export function platformSafeZone(platform, outW, outH) {
    const area = CLEAR_AREA[platform];
    if (!area) return null;
    const v = phoneVideoRect(outW, outH);
    const fx = (x) => Math.min(1, Math.max(0, (x - v.left) / v.width));
    const fy = (y) => Math.min(1, Math.max(0, (y - v.top) / v.height));
    return { left: fx(area.left), right: fx(area.right), top: fy(area.top), bottom: fy(area.bottom) };
}
