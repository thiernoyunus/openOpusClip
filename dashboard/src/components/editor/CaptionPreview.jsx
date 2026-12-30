import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
    getCaptionTemplate,
    resolveTemplateId,
    captionWordSpacing,
    wordGrowth,
    useWordPush,
    captionBlockStyle,
} from '@remotion-src/lib/captionTemplates';
import { getFontStack, captionFontFaces } from '@remotion-src/lib/fonts';

/**
 * Accurate preview of a caption template using the template's real `renderWord`
 * (the same code the editor/export use), so highlight colour, outline,
 * background and animation pose all match the finished clip.
 *
 * - The caption is laid out at its native font size, allowed to WRAP, then
 *   scaled to fit its parent box (measured) — so a big/long style shows every
 *   word instead of clipping. Give the parent an explicit width and height.
 * - `animate` runs the caption word-by-word on a loop (highlight walks across
 *   the words, entrance animations play), but only while the tile is on screen.
 *   Without it the tile shows a settled pose.
 *
 * ponytail: skips the block-level glow/drop-shadow filter (blockFilter lives
 * inside Subtitles.tsx and isn't exported). Core look is faithful.
 */

const BASE_STYLE = {
    template: 'classic-pop',
    fontFamily: 'Inter',
    fontSize: 56,
    fontColor: '#FFFFFF',
    highlightColor: '#FFDD00',
    borderColor: '#000000',
    borderWidth: 3,
    bgColor: '#000000',
    bgOpacity: 0,
    animation: 'pop',
    captionAnimation: 'none',
    wordAnimation: 'none',
    emojiAnimation: 'pop-in',
};

const SAMPLE_WORDS = ['To', 'get', 'started'];
const FPS = 30;
const FROZEN_FRAME = 30; // settled/resting pose for tiles that aren't animating
const WORD_SECONDS = 0.5; // how long each word holds the highlight while animating
const TAIL_SECONDS = 1.0; // pause on the full line before the loop restarts

// One clock for every animated tile, so a whole grid costs one React update per
// tick. It stops when no tile is on screen, and the browser pauses it when the
// window is hidden.
const LOOP_SECONDS = SAMPLE_WORDS.length * WORD_SECONDS + TAIL_SECONDS;
const listeners = new Set();
let raf = 0;
let lastTick = -1;
function tick(t) {
    raf = requestAnimationFrame(tick);
    const n = Math.floor((t / 1000) * FPS);
    if (n === lastTick) return;
    lastTick = n;
    const frame = n % (LOOP_SECONDS * FPS);
    listeners.forEach((listener) => listener(frame));
}
function onClock(listener) {
    listeners.add(listener);
    if (listeners.size === 1) raf = requestAnimationFrame(tick);
    return () => {
        listeners.delete(listener);
        if (!listeners.size) cancelAnimationFrame(raf);
    };
}

let fontsInjected = false;
function ensureFonts() {
    if (fontsInjected) return;
    const el = document.createElement('style');
    el.id = 'caption-preview-fonts';
    el.textContent = captionFontFaces;
    document.head.appendChild(el);
    fontsInjected = true;
}

export default function CaptionPreview({ templateId, animate = false }) {
    useEffect(ensureFonts, []);
    const boxRef = useRef(null);
    const capRef = useRef(null);
    const [fit, setFit] = useState(0); // 0 until first measure → avoids a flash at scale 1
    const [frame, setFrame] = useState(FROZEN_FRAME);
    const [fontsReady, setFontsReady] = useState(false);

    const template = getCaptionTemplate(resolveTemplateId({ template: templateId }));

    // Re-fit once the bundled caption fonts finish loading (their real widths
    // differ from the fallback the first paint measured).
    useEffect(() => {
        let alive = true;
        document.fonts?.ready.then(() => alive && setFontsReady(true));
        return () => { alive = false; };
    }, []);

    // Follow the shared clock while the tile is on screen.
    useEffect(() => {
        if (!animate) return undefined;
        let stop = null;
        const observer = new IntersectionObserver((entries) => {
            const visible = entries[entries.length - 1].isIntersecting;
            if (visible && !stop) stop = onClock(setFrame);
            else if (!visible && stop) { stop(); stop = null; }
        });
        observer.observe(boxRef.current);
        return () => {
            observer.disconnect();
            stop?.();
            setFrame(FROZEN_FRAME);
        };
    }, [animate]);

    // Scale the (wrapped) caption to fit its box. scrollWidth/Height ignore CSS
    // transforms, so the natural layout size is stable across animation frames
    // (templates animate via transforms) — measuring only when the template
    // or loaded fonts change avoids per-frame layout thrashing.
    useLayoutEffect(() => {
        const box = boxRef.current, cap = capRef.current;
        if (!box || !cap) return;
        const bw = box.clientWidth, bh = box.clientHeight;
        const cw = cap.scrollWidth, ch = cap.scrollHeight;
        if (!bw || !bh || !cw || !ch) return;
        // Leave room for the spoken word at its biggest, or a long one is cut off.
        const grown = Math.max(1, template.activeScale ?? 1);
        const next = Math.min(bw / (cw * grown), bh / ch, 1) * 0.94;
        setFit((prev) => (Math.abs(prev - next) > 0.005 ? next : prev));
    }, [template, fontsReady]);

    const wordStart = (i) => i * WORD_SECONDS * FPS;
    const activeIndex = animate
        ? SAMPLE_WORDS.reduce((acc, _w, i) => (frame >= wordStart(i) ? i : acc), 0)
        : Math.floor(SAMPLE_WORDS.length / 2); // middle word carries the highlight when settled
    const pushing = (template.activeScale ?? 1) > 1;
    const growth = SAMPLE_WORDS.map((_w, i) =>
        pushing
            ? wordGrowth(template, i === activeIndex, false, animate ? frame : FROZEN_FRAME, animate ? wordStart(i) : 0, FPS)
            : 0
    );
    const wordPush = useWordPush(SAMPLE_WORDS.length, growth, template.growFrom);

    const style = { ...BASE_STYLE, ...template.defaultStyle, template: template.id };
    const fontStack = getFontStack(style.fontFamily);
    const uppercase = style.uppercase ?? template.uppercase ?? false;
    const containerStyle = captionBlockStyle(template, style);

    const spacing = captionWordSpacing(template, SAMPLE_WORDS, style);


    // Emphasis word = the longest (drives size-contrast templates like Podcast).
    let emphasisIndex = 0, longest = -1;
    SAMPLE_WORDS.forEach((w, i) => { if (w.length > longest) { longest = w.length; emphasisIndex = i; } });
    // Templates with per-word layout roles (DOAC lead/big/tail) pick them here too.
    const roles = template.assignRoles?.(SAMPLE_WORDS.map((text) => ({ text })));
    const accents = template.assignAccents?.(SAMPLE_WORDS.map((text) => ({ text })), roles);

    return (
        <div
            ref={boxRef}
            style={{
                width: '100%',
                height: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                overflow: 'hidden',
            }}
            data-fonts-ready={fontsReady ? '1' : '0'}
        >
            <span
                ref={capRef}
                dir="auto"
                style={{
                    display: 'inline-flex',
                    flexWrap: 'wrap',
                    transform: `scale(${fit || 0.0001})`,
                    transformOrigin: 'center',
                    visibility: fit ? 'visible' : 'hidden',
                    gap: `${Math.round(style.fontSize * 0.12)}px ${Math.round(style.fontSize * 0.28)}px`,
                    alignItems: 'center',
                    justifyContent: 'center',
                    // Cap the line width so long captions wrap to 2–3 lines
                    // instead of one very wide line (which would scale tiny).
                    maxWidth: template.renderBlock ? undefined : `${Math.round(style.fontSize * 5.5)}px`,
                    ...containerStyle,
                }}
            >
                {template.renderBlock?.({
                    words: SAMPLE_WORDS.map((text, i) => ({
                        text,
                        start: animate ? wordStart(i) : 0,
                        end: animate ? wordStart(i + 1) : 12,
                        active: i === activeIndex,
                        past: i < activeIndex,
                        highlight: false,
                    })),
                    frame: animate ? frame : FROZEN_FRAME,
                    fps: FPS,
                    style,
                    fontStack,
                    rtl: false,
                    durationFrames: LOOP_SECONDS * FPS,
                    compact: true,
                })}
                {!template.renderBlock && SAMPLE_WORDS.map((word, i) => {
                    // Same spacing as the export: room for thick outlines at
                    // rest, and neighbours nudged aside while a word is big.
                    const after = spacing.after[i];
                    const shift = wordPush.shifts[i];
                    return (
                    <span
                        key={i}
                        ref={pushing ? wordPush.ref(i) : undefined}
                        style={after || spacing.y || pushing
                            ? { display: 'inline-block', marginInlineEnd: after, paddingBlock: spacing.y, transform: shift ? `translateX(${shift.toFixed(2)}px)` : undefined }
                            : { display: 'contents' }}
                    >
                        {template.renderWord({
                            word,
                            isActive: i === activeIndex,
                            isPast: i < activeIndex,
                            frame: animate ? frame : FROZEN_FRAME,
                            fps: FPS,
                            wordStartFrame: animate ? wordStart(i) : 0,
                            wordEndFrame: animate ? wordStart(i) + WORD_SECONDS * FPS : 12,
                            style,
                            fontStack,
                            uppercase,
                            seed: i * 17 + 3,
                            isEmphasis: i === emphasisIndex,
                            role: roles?.[i],
                            accentColor: accents?.[i],
                        })}
                    </span>
                    );
                })}
            </span>
        </div>
    );
}
