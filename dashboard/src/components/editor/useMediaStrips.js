import { useEffect, useState } from 'react';
import { getApiUrl } from '../../config';

/**
 * Client-generated thumbnail filmstrip: seeks an offscreen <video> through
 * `count` evenly spaced positions and captures small JPEG frames. Thumbnails
 * stream into state as they're captured so the strip fills progressively.
 */
export function useFilmstrip(sourceUrl, count = 14) {
    const [thumbs, setThumbs] = useState([]);

    useEffect(() => {
        if (!sourceUrl) return undefined;
        let cancelled = false;
        const video = document.createElement('video');
        video.src = sourceUrl;
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        video.crossOrigin = 'anonymous';
        const canvas = document.createElement('canvas');

        const capture = async () => {
            // Captured wide enough to stay sharp when a thumb is stretched across
            // its timeline slot (esp. when zoomed in). 96px looked blurry/blocky;
            // 192px @ q0.75 is crisp for a negligible payload bump.
            const W = 192;
            const ratio = W * (video.videoHeight / video.videoWidth);
            const H = Number.isFinite(ratio) && ratio > 0 ? Math.max(1, Math.round(ratio)) : 108;
            canvas.width = W;
            canvas.height = H;
            const ctx = canvas.getContext('2d');
            const captured = [];
            for (let i = 0; i < count; i++) {
                if (cancelled) return;
                const t = ((i + 0.5) / count) * video.duration;
                await new Promise((resolve) => {
                    const onSeeked = () => {
                        video.removeEventListener('seeked', onSeeked);
                        resolve();
                    };
                    video.addEventListener('seeked', onSeeked);
                    video.currentTime = t;
                });
                if (cancelled) return;
                ctx.drawImage(video, 0, 0, W, H);
                captured.push(canvas.toDataURL('image/jpeg', 0.75));
                setThumbs([...captured]);
            }
        };

        video.addEventListener('loadedmetadata', capture, { once: true });

        return () => {
            cancelled = true;
            video.removeAttribute('src');
            video.load();
        };
    }, [sourceUrl, count]);

    return thumbs;
}

// The server reads the sound of a project's file piece by piece.
async function serverPeaks(sourceUrl, buckets) {
    const { pathname } = new URL(sourceUrl, window.location.href);
    const query = new URLSearchParams({ url: pathname, buckets });
    const res = await fetch(getApiUrl(`/api/waveform?${query}`));
    if (!res.ok) throw new Error(`Waveform failed (${res.status})`);
    return (await res.json()).peaks;
}

// Loads the whole file into memory, which fails for long videos: only for
// files the server can't read.
async function browserPeaks(sourceUrl, buckets) {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    try {
        const file = await fetch(sourceUrl).then((res) => res.arrayBuffer());
        const wave = (await ctx.decodeAudioData(file)).getChannelData(0);
        const per = Math.max(1, Math.floor(wave.length / buckets));
        const out = new Array(buckets).fill(0);
        for (let b = 0; b < buckets; b++) {
            let max = 0;
            const start = b * per;
            const end = Math.min(start + per, wave.length);
            for (let i = start; i < end; i += 16) {
                const v = Math.abs(wave[i]);
                if (v > max) max = v;
            }
            out[b] = max;
        }
        return out;
    } finally {
        ctx.close?.();
    }
}

/**
 * Audio waveform peaks (0..1) for the timeline strip. Returns null until
 * ready, [] when the source has no decodable audio.
 */
export function useWaveform(sourceUrl, buckets = 240) {
    const [peaks, setPeaks] = useState(null);

    useEffect(() => {
        if (!sourceUrl) return undefined;
        let cancelled = false;
        serverPeaks(sourceUrl, buckets)
            .catch(() => (cancelled ? [] : browserPeaks(sourceUrl, buckets)))
            .catch(() => [])
            .then((out) => {
                if (cancelled) return;
                // Normalize so quiet clips still show structure
                const top = Math.max(0.001, ...out);
                setPeaks(out.map((v) => v / top));
            });
        return () => {
            cancelled = true;
        };
    }, [sourceUrl, buckets]);

    return peaks;
}
