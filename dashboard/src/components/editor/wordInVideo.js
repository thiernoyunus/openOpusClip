import { wordSourceToOutput } from '@remotion-src/lib/edl';

/** False once a transcript word's part of the video has been cut. */
export default function wordInVideo(framing, word) {
    const { fps } = framing.source;
    const origin = framing.captionsOriginFrame ?? 0;
    const toSrc = (ms) => origin + Math.round((ms / 1000) * fps);
    return wordSourceToOutput(framing, toSrc(word.startMs), toSrc(word.endMs), fps) !== null;
}
