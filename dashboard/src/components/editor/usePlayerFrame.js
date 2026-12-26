import { useEffect, useState } from 'react';

/**
 * The Remotion Player currently in the ref. Changing the aspect ratio mounts a
 * new Player into the same ref, so look for it after every render.
 */
export function usePlayer(playerRef) {
    const [player, setPlayer] = useState(null);
    useEffect(() => setPlayer(playerRef.current));
    return player;
}

/** That Player's current output frame, re-rendering on every change. */
export default function usePlayerFrame(playerRef) {
    const [frame, setFrame] = useState(0);
    const player = usePlayer(playerRef);
    useEffect(() => {
        if (!player) return undefined;
        // An overlay can mount after the user already seeked, so sync first.
        setFrame(player.getCurrentFrame());
        const onFrame = (e) => setFrame(e.detail.frame);
        player.addEventListener('frameupdate', onFrame);
        return () => player.removeEventListener('frameupdate', onFrame);
    }, [player]);
    return frame;
}
