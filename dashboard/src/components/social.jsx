import { Globe, Instagram, Video, Youtube } from 'lucide-react';

export function PlatformIcon({ platform, size = 14 }) {
    if (platform === 'tiktok') return <Video size={size} className="text-cyan-400" />;
    if (platform === 'instagram') return <Instagram size={size} className="text-pink-400" />;
    if (platform === 'youtube') return <Youtube size={size} className="text-red-400" />;
    return <Globe size={size} className="text-muted" />;
}

// The only three settings YouTube accepts for who can see an upload.
const YT_VISIBILITIES = ['public', 'unlisted', 'private'];

export function YoutubeVisibility({ value = 'public', onChange, disabled = false }) {
    return (
        <div className="flex gap-1 p-0.5 bg-black/40 border border-edge rounded-lg">
            {YT_VISIBILITIES.map((v) => (
                <button
                    key={v}
                    type="button"
                    onClick={() => onChange(v)}
                    disabled={disabled}
                    className={`flex-1 py-1.5 rounded-md text-xs font-medium capitalize transition-colors disabled:opacity-50 ${value === v ? 'bg-surface2 text-fg' : 'text-muted hover:text-fg'}`}
                >
                    {v}
                </button>
            ))}
        </div>
    );
}
