import { useEffect, useState } from 'react';

/** The Remotion Player's current output frame, re-rendering on every change. */
export default function usePlayerFrame(playerRef) {
    const [frame, setFrame] = useState(0);
    // Changing the aspect ratio mounts a new Player into the same ref, so look
    // for it after every render and follow whichever one is there.
    const [player, setPlayer] = useState(null);
    useEffect(() => setPlayer(playerRef.current));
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
