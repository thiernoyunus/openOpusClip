import { useEffect, useMemo, useRef } from 'react';
import { Player } from '@remotion/player';
import { ShortVideo } from '@remotion-src/compositions/ShortVideo';

/**
 * Wraps Remotion's Player component for real-time preview in modals.
 * Accepts the same ShortVideoProps interface as the Remotion composition.
 *
 * @param {object} props
 * @param {string} props.videoUrl - URL to the base clip video
 * @param {number} props.durationInSeconds - Video duration in seconds
 * @param {object|null} props.subtitles - SubtitleConfig or null
 * @param {object|null} [props.framing] - Full framing/EDL config (edited clips)
 * @param {string|null} [props.sourceVideoUrl] - Source video URL when framing is set
 * @param {string} [props.className] - Additional CSS classes
 * @param {object} [props.style] - Additional CSS
 * @param {boolean} [props.autoPlay] - Start playback on mount (default true)
 * @param {function} [props.onPlay] - Called when playback starts
 * @param {function} [props.onPause] - Called when playback pauses
 * @param {function} [props.onEnded] - Called when playback reaches the end
 * @param {boolean} [props.controls] - Show the player's own controls and click-to-play (default true)
 * @param {object} [props.playerRef] - Ref that receives the player, for callers that play/pause it or read its time
 */
export default function RemotionPreview({
    videoUrl,
    durationInSeconds = 30,
    subtitles = null,
    framing = null,
    sourceVideoUrl = null,
    className = '',
    style = undefined,
    autoPlay = true,
    onPlay = null,
    onPause = null,
    onEnded = null,
    controls = true,
    playerRef: externalPlayerRef = null,
}) {
    const fps = 30;
    const durationInFrames = Math.max(1, Math.round(durationInSeconds * fps));
    const compositionWidth = framing?.outputWidth ?? 1080;
    const compositionHeight = framing?.outputHeight ?? 1920;
    const ownPlayerRef = useRef(null);
    const playerRef = externalPlayerRef || ownPlayerRef;

    // Keep the latest callbacks in a ref so the listener effect can run once on
    // mount instead of re-subscribing every render (callers pass inline fns).
    const callbacksRef = useRef({ onPlay, onPause, onEnded });
    callbacksRef.current = { onPlay, onPause, onEnded };

    useEffect(() => {
        const player = playerRef.current;
        if (!player) return;
        const handlePlay = () => callbacksRef.current.onPlay && callbacksRef.current.onPlay();
        const handlePause = () => callbacksRef.current.onPause && callbacksRef.current.onPause();
        const handleEnded = () => callbacksRef.current.onEnded && callbacksRef.current.onEnded();
        player.addEventListener('play', handlePlay);
        player.addEventListener('pause', handlePause);
        player.addEventListener('ended', handleEnded);
        // autoPlay fires 'play' from the player's own mount, before we listen.
        if (player.isPlaying()) handlePlay();
        return () => {
            player.removeEventListener('play', handlePlay);
            player.removeEventListener('pause', handlePause);
            player.removeEventListener('ended', handleEnded);
        };
    }, [playerRef]);

    const inputProps = useMemo(
        () => ({
            videoUrl,
            sourceVideoUrl,
            framing,
            durationInFrames,
            fps,
            width: compositionWidth,
            height: compositionHeight,
            subtitles,
        }),
        [videoUrl, sourceVideoUrl, framing, durationInFrames, compositionWidth, compositionHeight, subtitles]
    );

    return (
        <div className={`w-full h-full ${className}`} style={style}>
            <Player
                ref={playerRef}
                component={ShortVideo}
                inputProps={inputProps}
                durationInFrames={durationInFrames}
                fps={fps}
                compositionWidth={compositionWidth}
                compositionHeight={compositionHeight}
                style={{
                    width: '100%',
                    height: '100%',
                }}
                controls={controls}
                clickToPlay={controls}
                autoPlay={autoPlay}
                loop={false}
            />
        </div>
    );
}
