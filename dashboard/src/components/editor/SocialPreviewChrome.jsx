import React, { useLayoutEffect, useRef, useState } from 'react';
import { PHONE, TAB_BAR_TOP } from './socialPreviewLayout';

/**
 * The app interface (buttons, names, tab bar) of TikTok, YouTube Shorts or
 * Instagram Reels, drawn over the editor preview so you can see what your
 * captions will collide with on a real phone.
 *
 * The whole layer is laid out on a fixed 393 x 852 pt iPhone screen (numbers
 * measured from real screenshots, see socialPreviewLayout.js) and scaled as
 * one piece to the preview's width. Nothing here is sized in screen pixels,
 * which is what made the earlier version drift.
 *
 * It never takes clicks (pointer-events: none), so caption dragging, the
 * tracker and crop overlays underneath keep working.
 */

const SYS = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "Helvetica Neue", Helvetica, Arial, sans-serif';
const ROBOTO = `Roboto, "YouTube Sans", ${SYS}`;
const SHADOW = '0 0.5px 1.5px rgba(0,0,0,0.35)';
const ICON_SHADOW = 'drop-shadow(0 0.5px 1.2px rgba(0,0,0,0.35))';

// ---------------------------------------------------------------------------
// Layout helpers (all numbers are iOS points on the 393 x 852 screen).
// ---------------------------------------------------------------------------

/** Centre a child at (cx, cy). */
const At = ({ cx, cy, children, style }) => (
    <div style={{ position: 'absolute', left: cx, top: cy, transform: 'translate(-50%, -50%)', ...style }}>{children}</div>
);

/** A line of text whose vertical centre sits at cy. */
const Text = ({ x, cy, size, weight = 400, color = '#fff', font = SYS, children, width, align = 'left', style }) => (
    <div
        style={{
            position: 'absolute',
            left: align === 'center' ? x - (width ?? 200) / 2 : x,
            top: cy - size * 0.65,
            width: width ?? (align === 'center' ? 200 : undefined),
            height: size * 1.3,
            lineHeight: `${size * 1.3}px`,
            fontSize: size,
            fontWeight: weight,
            fontFamily: font,
            color,
            textAlign: align,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            textShadow: SHADOW,
            letterSpacing: size >= 15 ? '-0.2px' : 0,
            ...style,
        }}
    >
        {children}
    </div>
);

/** An SVG icon whose glyph box (viewBox) is drawn at w x h, centred on (cx, cy). */
const Icon = ({ cx, cy, w, h, viewBox, children, shadow = true, style }) => (
    <svg
        viewBox={viewBox}
        width={w}
        height={h}
        style={{ position: 'absolute', left: cx - w / 2, top: cy - h / 2, overflow: 'visible', filter: shadow ? ICON_SHADOW : undefined, ...style }}
    >
        {children}
    </svg>
);

const stroke = (width = 2) => ({ fill: 'none', stroke: '#fff', strokeWidth: width, strokeLinecap: 'round', strokeLinejoin: 'round' });

// ---------------------------------------------------------------------------
// Shared phone pieces
// ---------------------------------------------------------------------------

function StatusBar() {
    return (
        <>
            {/* Dynamic Island */}
            <div style={{ position: 'absolute', left: (PHONE.width - 126) / 2, top: 11, width: 126, height: 37, borderRadius: 18.5, background: '#000' }} />
            <Text x={54} cy={31} size={17} weight={600} width={60} align="center" style={{ textShadow: 'none', letterSpacing: 0 }}>
                9:41
            </Text>
            {/* Signal */}
            <svg viewBox="0 0 18 12" width={18} height={12} style={{ position: 'absolute', left: 293, top: 25 }}>
                {[0, 1, 2, 3].map((i) => (
                    <rect key={i} x={i * 5} y={9 - i * 3} width={3} height={3 + i * 3} rx={1} fill="#fff" />
                ))}
            </svg>
            {/* Wi-Fi */}
            <svg viewBox="0 0 17 12" width={17} height={12} style={{ position: 'absolute', left: 316, top: 25 }}>
                <path d="M8.5 2.2c2.5 0 4.8 1 6.5 2.6l1.2-1.2A10.6 10.6 0 0 0 8.5.5 10.6 10.6 0 0 0 .8 3.6L2 4.8a9 9 0 0 1 6.5-2.6z" fill="#fff" />
                <path d="M8.5 5.6c1.6 0 3 .6 4.1 1.6l1.2-1.2a7.6 7.6 0 0 0-10.6 0l1.2 1.2c1.1-1 2.5-1.6 4.1-1.6z" fill="#fff" />
                <path d="M8.5 9c.6 0 1.2.2 1.6.6L8.5 11.3 6.9 9.6c.4-.4 1-.6 1.6-.6z" fill="#fff" />
            </svg>
            {/* Battery */}
            <svg viewBox="0 0 27 13" width={27} height={13} style={{ position: 'absolute', left: 338, top: 24.5 }}>
                <rect x={0.5} y={0.5} width={23} height={12} rx={3.8} fill="none" stroke="rgba(255,255,255,0.4)" />
                <rect x={2} y={2} width={20} height={9} rx={2.5} fill="#fff" />
                <path d="M25 4.5v4c.8-.3 1.4-1.1 1.4-2s-.6-1.7-1.4-2z" fill="rgba(255,255,255,0.4)" />
            </svg>
        </>
    );
}

function HomeIndicator() {
    return <div style={{ position: 'absolute', left: (PHONE.width - 134) / 2, top: 839, width: 134, height: 5, borderRadius: 2.5, background: '#fff' }} />;
}

/** Black bottom tab bar from TAB_BAR_TOP to the bottom of the screen. */
function TabBarBase({ children, color = '#000' }) {
    return (
        <div style={{ position: 'absolute', left: 0, top: TAB_BAR_TOP, width: PHONE.width, height: PHONE.height - TAB_BAR_TOP, background: color }}>
            <div style={{ position: 'absolute', left: 0, top: -TAB_BAR_TOP, width: PHONE.width, height: PHONE.height }}>{children}</div>
        </div>
    );
}

// Five equal tab slots across the screen width.
const slot = (i) => (PHONE.width / 5) * (i + 0.5);

/** A generic round profile picture placeholder. */
function Avatar({ size, ring = 0, ringColor = '#fff', style }) {
    return (
        <div
            style={{
                width: size,
                height: size,
                borderRadius: '50%',
                boxSizing: 'border-box',
                border: ring ? `${ring}px solid ${ringColor}` : undefined,
                background: 'linear-gradient(145deg, #9aa3ad 0%, #5d6670 100%)',
                overflow: 'hidden',
                position: 'relative',
                ...style,
            }}
        >
            <svg viewBox="0 0 24 24" width="100%" height="100%" style={{ position: 'absolute', inset: 0 }}>
                <circle cx="12" cy="9.5" r="4" fill="rgba(255,255,255,0.75)" />
                <path d="M4.5 21.5c.8-4 3.8-6.3 7.5-6.3s6.7 2.3 7.5 6.3z" fill="rgba(255,255,255,0.75)" />
            </svg>
        </div>
    );
}

// ---------------------------------------------------------------------------
// TikTok (iOS For You feed)
// ---------------------------------------------------------------------------

function TikTokChrome() {
    const railX = 362.5;
    const count = (cy, label) => (
        <Text x={railX} cy={cy} size={13} weight={600} width={80} align="center">
            {label}
        </Text>
    );
    return (
        <>
            {/* Header: LIVE, Following | For You, search */}
            <Icon cx={28} cy={81} w={24} h={22} viewBox="0 0 24 22">
                <path d="M7 1.5 12 5l5-3.5" {...stroke(1.6)} />
                <rect x={1} y={5} width={22} height={16} rx={3} {...stroke(1.8)} />
                <text x={12} y={16.6} textAnchor="middle" fontSize={8.6} fontWeight={800} fill="#fff" fontFamily={SYS}>LIVE</text>
            </Icon>
            <Text x={157.5} cy={81} size={17} weight={600} color="rgba(255,255,255,0.72)" width={90} align="center">
                Following
            </Text>
            <div style={{ position: 'absolute', left: 202.5, top: 74, width: 1, height: 13, background: 'rgba(255,255,255,0.3)' }} />
            <Text x={245.5} cy={81} size={17} weight={700} width={90} align="center">
                For You
            </Text>
            <Icon cx={366} cy={81} w={22} h={22} viewBox="0 0 24 24">
                <circle cx={10.5} cy={10.5} r={8} {...stroke(2.4)} />
                <path d="m16.5 16.5 5.5 5.5" {...stroke(2.6)} />
            </Icon>

            {/* Right action rail */}
            <At cx={railX} cy={399}>
                <Avatar size={44} ring={1} />
            </At>
            <At cx={railX} cy={423}>
                <div style={{ width: 20, height: 20, borderRadius: '50%', background: '#FE2C55', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <svg viewBox="0 0 20 20" width={20} height={20}>
                        <path d="M10 5.5v9M5.5 10h9" stroke="#fff" strokeWidth={2.2} strokeLinecap="round" />
                    </svg>
                </div>
            </At>
            <Icon cx={railX} cy={469} w={28} h={25.7} viewBox="2 3 20 18.35">
                <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" fill="#fff" />
            </Icon>
            {count(491, '123.4K')}
            <Icon cx={railX} cy={533} w={29} h={26.6} viewBox="1.5 2.5 21 19.3">
                <path d="M12 2.5c-5.8 0-10.5 3.9-10.5 8.75 0 2.75 1.5 5.2 3.9 6.8-.2 1.45-.9 2.8-2.1 3.75 2.6.15 4.75-.85 6.1-2.2.85.15 1.7.2 2.6.2 5.8 0 10.5-3.9 10.5-8.55S17.8 2.5 12 2.5z" fill="#fff" />
                {[7.3, 12, 16.7].map((x) => (
                    <circle key={x} cx={x} cy={11.2} r={1.45} fill="rgba(22,24,35,0.5)" />
                ))}
            </Icon>
            {count(556, '1,024')}
            <Icon cx={railX} cy={597} w={22} h={26.4} viewBox="4 2 16 19.2">
                <path d="M5.5 2h13A1.5 1.5 0 0 1 20 3.5v16.9a.8.8 0 0 1-1.25.66L12 16.4l-6.75 4.66A.8.8 0 0 1 4 20.4V3.5A1.5 1.5 0 0 1 5.5 2z" fill="#fff" />
            </Icon>
            {count(620, '8,210')}
            <Icon cx={railX} cy={663} w={28} h={24.4} viewBox="2 2.5 20.7 18">
                <path d="M13.2 3.2a.7.7 0 0 1 1.15-.54l8.1 7.4a.75.75 0 0 1 0 1.1l-8.1 7.4a.7.7 0 0 1-1.15-.54V14.4C7.6 14.5 4.3 16.4 2 20.1c.5-6.9 4.6-11.4 11.2-12.1V3.2z" fill="#fff" />
            </Icon>
            {count(686, '2,113')}
            {/* Spinning sound disc */}
            <At cx={railX} cy={735}>
                <div
                    style={{
                        width: 40,
                        height: 40,
                        borderRadius: '50%',
                        background: 'radial-gradient(circle, #3a3a3a 0%, #1c1c1c 60%, #2b2b2b 100%)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                    }}
                >
                    <Avatar size={23} />
                </div>
            </At>

            {/* Username + description, bottom left */}
            <Text x={12} cy={703} size={17} weight={600} width={310}>
                yourname
            </Text>
            <div
                style={{
                    position: 'absolute',
                    left: 12,
                    top: 719,
                    width: 318,
                    fontSize: 15,
                    lineHeight: '20px',
                    fontFamily: SYS,
                    color: '#fff',
                    textShadow: SHADOW,
                    display: '-webkit-box',
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: 'vertical',
                    overflow: 'hidden',
                }}
            >
                This is where your description goes, so you can see how much room it takes up #fyp #viral... <b>more</b>
            </div>
            {/* Progress bar track right above the tab bar */}
            <div style={{ position: 'absolute', left: 0, top: 766, width: PHONE.width, height: 2, background: 'rgba(255,255,255,0.22)' }} />

            <TabBarBase>
                {[
                    ['Home', true],
                    ['Friends', false],
                    [null, false],
                    ['Inbox', false],
                    ['Profile', false],
                ].map(([label, active], i) =>
                    label ? (
                        <Text key={i} x={slot(i)} cy={806} size={10} weight={600} width={70} align="center" color={active ? '#fff' : 'rgba(255,255,255,0.72)'} style={{ textShadow: 'none', letterSpacing: 0 }}>
                            {label}
                        </Text>
                    ) : null
                )}
                <Icon cx={slot(0)} cy={786} w={26} h={24} viewBox="2.5 2.7 19 18.3" shadow={false}>
                    <path d="M12 3.2 2.8 11a.8.8 0 0 0 .52 1.4H5v7.6A1 1 0 0 0 6 21h4v-5.5h4V21h4a1 1 0 0 0 1-1v-7.6h1.7a.8.8 0 0 0 .5-1.4z" fill="#fff" />
                </Icon>
                <Icon cx={slot(1)} cy={786} w={28} h={22} viewBox="0 0 28 22" shadow={false}>
                    <circle cx={9.5} cy={7} r={4.6} {...stroke(1.9)} stroke="rgba(255,255,255,0.75)" />
                    <path d="M1.5 20.5c.6-4.3 3.7-6.8 8-6.8s7.4 2.5 8 6.8" {...stroke(1.9)} stroke="rgba(255,255,255,0.75)" />
                    <circle cx={19.5} cy={7.8} r={3.6} {...stroke(1.9)} stroke="rgba(255,255,255,0.75)" />
                    <path d="M20.5 13.8c3.3.3 5.5 2.6 6 6" {...stroke(1.9)} stroke="rgba(255,255,255,0.75)" />
                </Icon>
                <div style={{ position: 'absolute', left: slot(1) + 9, top: 774, width: 8, height: 8, borderRadius: '50%', background: '#FE2C55' }} />
                {/* Create (+) button */}
                <div style={{ position: 'absolute', left: slot(2) - 22, top: 776, width: 44, height: 28 }}>
                    <div style={{ position: 'absolute', left: 0, top: 0, width: 38, height: 28, borderRadius: 8, background: '#25F4EE' }} />
                    <div style={{ position: 'absolute', left: 6, top: 0, width: 38, height: 28, borderRadius: 8, background: '#FE2C55' }} />
                    <div style={{ position: 'absolute', left: 3, top: 0, width: 38, height: 28, borderRadius: 8, background: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <svg viewBox="0 0 16 16" width={16} height={16}>
                            <path d="M8 2v12M2 8h12" stroke="#000" strokeWidth={2.6} strokeLinecap="round" />
                        </svg>
                    </div>
                </div>
                <Icon cx={slot(3)} cy={786} w={24} h={23} viewBox="0 0 24 23" shadow={false}>
                    <path d="M3.5 2h17A1.5 1.5 0 0 1 22 3.5v13a1.5 1.5 0 0 1-1.5 1.5h-5.8L12 21l-2.7-3H3.5A1.5 1.5 0 0 1 2 16.5v-13A1.5 1.5 0 0 1 3.5 2z" {...stroke(1.9)} stroke="rgba(255,255,255,0.75)" />
                    <path d="M7 8.5h10M7 12.5h6" {...stroke(1.9)} stroke="rgba(255,255,255,0.75)" />
                </Icon>
                <Icon cx={slot(4)} cy={786} w={22} h={24} viewBox="0 0 22 24" shadow={false}>
                    <circle cx={11} cy={7} r={5.2} {...stroke(1.9)} stroke="rgba(255,255,255,0.75)" />
                    <path d="M1.5 22.5c.6-5 4.4-8.2 9.5-8.2s8.9 3.2 9.5 8.2" {...stroke(1.9)} stroke="rgba(255,255,255,0.75)" />
                </Icon>
            </TabBarBase>
        </>
    );
}

// ---------------------------------------------------------------------------
// Instagram Reels (iOS, 2025 redesign: Reels | Friends header, repost button)
// ---------------------------------------------------------------------------

function ReelsChrome() {
    const railX = 360;
    const count = (cy, label) => (
        <Text x={railX} cy={cy} size={12.5} weight={500} width={80} align="center">
            {label}
        </Text>
    );
    return (
        <>
            {/* Header: +, Reels / Friends */}
            <Icon cx={30} cy={69} w={20} h={20} viewBox="0 0 20 20">
                <path d="M10 1.5v17M1.5 10h17" {...stroke(1.8)} />
            </Icon>
            <Text x={129} cy={69} size={21} weight={700} width={80} align="center">
                Reels
            </Text>
            <Text x={213} cy={69} size={21} weight={700} width={90} align="center" color="rgba(255,255,255,0.6)">
                Friends
            </Text>
            {[0, 1, 2].map((i) => (
                <At key={i} cx={267 + i * 16} cy={69}>
                    <Avatar size={22} style={{ boxShadow: '0 0 0 1.5px rgba(0,0,0,0.25)' }} />
                </At>
            ))}

            {/* Right action rail */}
            <Icon cx={railX} cy={434} w={27} h={27} viewBox="0 0 24 24">
                <path d="M12 20.3s-8.6-5.2-8.6-11A4.9 4.9 0 0 1 12 6.4a4.9 4.9 0 0 1 8.6 2.9c0 5.8-8.6 11-8.6 11z" {...stroke(1.9)} />
            </Icon>
            {count(459, '58.2K')}
            <Icon cx={railX} cy={498} w={27} h={27} viewBox="0 0 24 24">
                <path d="M20.3 16.9A9.2 9.2 0 1 0 16.9 20.3L21.4 21.4z" {...stroke(1.9)} />
            </Icon>
            {count(523.5, '412')}
            <Icon cx={railX} cy={563} w={27} h={27} viewBox="0 0 24 24">
                <path d="M4 11.5V9.5A3.5 3.5 0 0 1 7.5 6H19.5M16.5 3l3 3-3 3M20 12.5v2A3.5 3.5 0 0 1 16.5 18H4.5M7.5 21l-3-3 3-3" {...stroke(1.9)} />
            </Icon>
            {count(588, '1,320')}
            <Icon cx={railX} cy={627.5} w={26} h={26} viewBox="0 0 24 24">
                <path d="M22 3H2.5l7.3 7.1L12.4 21z" {...stroke(1.9)} />
                <path d="M9.8 10.1 22 3" {...stroke(1.9)} />
            </Icon>
            {count(653, '3,045')}
            <Icon cx={railX} cy={689} w={20} h={4} viewBox="0 0 20 4">
                {[2, 10, 18].map((x) => (
                    <circle key={x} cx={x} cy={2} r={1.9} fill="#fff" />
                ))}
            </Icon>
            {/* Audio thumbnail */}
            <At cx={railX} cy={730}>
                <div style={{ width: 26, height: 26, borderRadius: 7, border: '2px solid #fff', boxSizing: 'border-box', background: 'linear-gradient(145deg, #9aa3ad, #5d6670)' }} />
            </At>

            {/* Username row, audio line and caption, bottom left */}
            <At cx={32} cy={702}>
                <Avatar size={32} />
            </At>
            <Text x={56} cy={691} size={14.5} weight={600} width={124}>
                yourname
            </Text>
            <div
                style={{
                    position: 'absolute',
                    left: 128,
                    top: 678,
                    height: 26,
                    padding: '0 10px',
                    borderRadius: 8,
                    border: '1px solid rgba(255,255,255,0.7)',
                    display: 'flex',
                    alignItems: 'center',
                    fontSize: 14,
                    fontWeight: 600,
                    fontFamily: SYS,
                    color: '#fff',
                    textShadow: SHADOW,
                    boxSizing: 'border-box',
                }}
            >
                Follow
            </div>
            <Icon cx={61} cy={710} w={10} h={12} viewBox="0 0 10 12">
                <path d="M3.5 9.6V2.2L9 1v7.3" {...stroke(1.3)} />
                <circle cx={2.2} cy={9.8} r={1.7} fill="#fff" />
                <circle cx={7.7} cy={8.6} r={1.7} fill="#fff" />
            </Icon>
            <Text x={70} cy={710} size={13} color="rgba(255,255,255,0.88)" width={250}>
                Original audio
            </Text>
            <Text x={17} cy={735} size={15} width={308}>
                This is where your caption goes, so you can see how it…
            </Text>

            <TabBarBase>
                <Icon cx={slot(0)} cy={788} w={26} h={26} viewBox="0 0 24 24" shadow={false}>
                    <path d="M3 10.2 12 3l9 7.2V21h-6.2v-6.2H9.2V21H3z" {...stroke(1.9)} />
                </Icon>
                <Icon cx={slot(1)} cy={788} w={26} h={26} viewBox="0 0 24 24" shadow={false}>
                    <rect x={2.5} y={2.5} width={19} height={19} rx={5} fill="#fff" />
                    <path d="M10 8.2v7.6l6-3.8z" fill="#000" />
                </Icon>
                <Icon cx={slot(2)} cy={788} w={26} h={26} viewBox="0 0 24 24" shadow={false}>
                    <path d="M22 3H2.5l7.3 7.1L12.4 21z" {...stroke(1.9)} />
                    <path d="M9.8 10.1 22 3" {...stroke(1.9)} />
                </Icon>
                <Icon cx={slot(3)} cy={788} w={26} h={26} viewBox="0 0 24 24" shadow={false}>
                    <circle cx={10.5} cy={10.5} r={7.5} {...stroke(1.9)} />
                    <path d="m16.2 16.2 5.3 5.3" {...stroke(1.9)} />
                </Icon>
                <Icon cx={slot(4)} cy={788} w={26} h={26} viewBox="0 0 24 24" shadow={false}>
                    <circle cx={12} cy={12} r={10} {...stroke(1.8)} />
                    <circle cx={12} cy={9.8} r={3.4} {...stroke(1.8)} />
                    <path d="M5.6 19.2c1.3-2.6 3.6-4 6.4-4s5.1 1.4 6.4 4" {...stroke(1.8)} />
                </Icon>
            </TabBarBase>
        </>
    );
}

// ---------------------------------------------------------------------------
// YouTube Shorts (2026 player: heart like, no dislike, Remix, sound tile)
// ---------------------------------------------------------------------------

function ShortsChrome() {
    const railX = 357;
    const label = (cy, text) => (
        <Text x={railX} cy={cy} size={12} weight={500} font={ROBOTO} width={80} align="center">
            {text}
        </Text>
    );
    return (
        <>
            {/* Header: search + menu */}
            <Icon cx={313} cy={81} w={24} h={24} viewBox="0 0 24 24">
                <circle cx={10.5} cy={10.5} r={7} {...stroke(2)} />
                <path d="m15.8 15.8 5 5" {...stroke(2.2)} />
            </Icon>
            <Icon cx={367} cy={81} w={4} h={18} viewBox="0 0 4 18">
                {[2, 9, 16].map((y) => (
                    <circle key={y} cx={2} cy={y} r={2} fill="#fff" />
                ))}
            </Icon>

            {/* Right action rail */}
            <Icon cx={railX} cy={466.5} w={27} h={27} viewBox="0 0 24 24">
                <path d="M12 20.3s-8.6-5.2-8.6-11A4.9 4.9 0 0 1 12 6.4a4.9 4.9 0 0 1 8.6 2.9c0 5.8-8.6 11-8.6 11z" {...stroke(2)} />
            </Icon>
            {label(492.5, '12K')}
            <Icon cx={railX} cy={532} w={26} h={26} viewBox="0 0 24 24">
                <path d="M4.5 3.5h15A1.5 1.5 0 0 1 21 5v10.5a1.5 1.5 0 0 1-1.5 1.5h-7l-3.5 3.5V17h-4.5A1.5 1.5 0 0 1 3 15.5V5a1.5 1.5 0 0 1 1.5-1.5z" {...stroke(2)} />
                <path d="M7.5 8.5h9M7.5 12h6" {...stroke(2)} />
            </Icon>
            {label(558, '348')}
            <Icon cx={railX} cy={607} w={26} h={26} viewBox="0 0 24 24">
                <path d="M14 4.5 21 11l-7 6.5V14c-5.5 0-8.6 1.8-11 5.5.7-6.2 4-9.8 11-10.4z" {...stroke(2)} />
            </Icon>
            <Icon cx={railX} cy={662} w={26} h={26} viewBox="0 0 24 24">
                <path d="M19.3 9.2A7.8 7.8 0 0 0 5.3 7.6M4.7 14.8a7.8 7.8 0 0 0 14 1.6" {...stroke(2)} />
                <path d="M5 3.6v4.2h4.2M19 20.4v-4.2h-4.2M12 8.6v6.8M8.6 12h6.8" {...stroke(2)} />
            </Icon>
            {label(688.5, 'Remix')}
            {/* Sound tile */}
            <At cx={railX} cy={734.5}>
                <div style={{ width: 28, height: 28, borderRadius: 7, border: '2.5px solid #fff', boxSizing: 'border-box', background: 'linear-gradient(145deg, #9aa3ad, #5d6670)' }} />
            </At>

            {/* Channel row, title and sound chip, bottom left */}
            <At cx={35} cy={672}>
                <Avatar size={34} />
            </At>
            <Text x={60} cy={672} size={14} weight={500} font={ROBOTO} width={120}>
                @yourchannel
            </Text>
            <div
                style={{
                    position: 'absolute',
                    left: 160,
                    top: 656,
                    height: 32,
                    padding: '0 13px',
                    borderRadius: 16,
                    background: '#fff',
                    color: '#0f0f0f',
                    display: 'flex',
                    alignItems: 'center',
                    fontSize: 14,
                    fontWeight: 500,
                    fontFamily: ROBOTO,
                    boxSizing: 'border-box',
                }}
            >
                Subscribe
            </div>
            <Text x={19} cy={709} size={15} font={ROBOTO} width={300}>
                This is where your Shorts title goes #shorts
            </Text>
            <div
                style={{
                    position: 'absolute',
                    left: 19,
                    top: 731,
                    height: 26,
                    padding: '0 10px',
                    borderRadius: 13,
                    background: 'rgba(255,255,255,0.18)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 5,
                    fontSize: 13,
                    fontFamily: ROBOTO,
                    color: '#fff',
                    boxSizing: 'border-box',
                    maxWidth: 160,
                    whiteSpace: 'nowrap',
                }}
            >
                <svg viewBox="0 0 10 12" width={10} height={12} style={{ flex: 'none' }}>
                    <path d="M3.5 9.6V2.2L9 1v7.3" {...stroke(1.3)} />
                    <circle cx={2.2} cy={9.8} r={1.7} fill="#fff" />
                    <circle cx={7.7} cy={8.6} r={1.7} fill="#fff" />
                </svg>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>Original sound</span>
            </div>

            <TabBarBase color="#0f0f0f">
                {/* Progress bar sits on the top edge of the tab bar */}
                <div style={{ position: 'absolute', left: 0, top: TAB_BAR_TOP - 1, width: PHONE.width, height: 2, background: 'rgba(255,255,255,0.3)' }} />
                <div style={{ position: 'absolute', left: 0, top: TAB_BAR_TOP - 1, width: PHONE.width * 0.42, height: 2, background: '#ff0033' }} />
                {['Home', 'Shorts', null, 'Subscriptions', 'You'].map((t, i) =>
                    t ? (
                        <Text key={t} x={slot(i)} cy={809} size={10} font={ROBOTO} width={78} align="center" color={t === 'Shorts' ? '#fff' : 'rgba(255,255,255,0.75)'} style={{ textShadow: 'none', letterSpacing: 0 }}>
                            {t}
                        </Text>
                    ) : null
                )}
                <Icon cx={slot(0)} cy={790} w={24} h={24} viewBox="0 0 24 24" shadow={false}>
                    <path d="M4 10.5 12 4l8 6.5V20h-5.5v-5.5h-5V20H4z" {...stroke(1.7)} />
                </Icon>
                <Icon cx={slot(1)} cy={790} w={20} h={24} viewBox="0 0 20 24" shadow={false}>
                    <path d="M13.6 1.6 4 7.2a5 5 0 0 0 .3 8.8l1 .5-1.1.6a5 5 0 1 0 5 8.6l9.6-5.6a5 5 0 0 0-.3-8.8l-1-.5 1.1-.6a5 5 0 1 0-5-8.6z" fill="#fff" transform="translate(-0.3 -1.3) scale(0.95)" />
                    <path d="M8 9.2v6.2l5.2-3.1z" fill="#0f0f0f" />
                </Icon>
                <div style={{ position: 'absolute', left: slot(2) - 18, top: 773, width: 36, height: 36, borderRadius: '50%', background: 'rgba(255,255,255,0.15)' }} />
                <Icon cx={slot(2)} cy={791} w={18} h={18} viewBox="0 0 18 18" shadow={false}>
                    <path d="M9 1.5v15M1.5 9h15" {...stroke(1.7)} />
                </Icon>
                <Icon cx={slot(3)} cy={790} w={24} h={24} viewBox="0 0 24 24" shadow={false}>
                    <path d="M6 3.5h12M4.5 6.5h15" {...stroke(1.6)} />
                    <rect x={3} y={9.5} width={18} height={11} rx={1.5} {...stroke(1.6)} />
                    <path d="M10.3 12.4v5.2l4.3-2.6z" fill="#fff" />
                </Icon>
                <At cx={slot(4)} cy={790}>
                    <Avatar size={24} />
                </At>
            </TabBarBase>
        </>
    );
}

const CHROME = { tiktok: TikTokChrome, reels: ReelsChrome, shorts: ShortsChrome };

/**
 * Fills its positioned parent (which must have the phone's 393:852 shape) and
 * draws the chosen app's interface on it.
 */
export default function SocialPreviewChrome({ platform }) {
    const wrapRef = useRef(null);
    const [scale, setScale] = useState(0);
    useLayoutEffect(() => {
        const el = wrapRef.current;
        if (!el) return;
        // clientWidth ignores the editor's Cmd+scroll CSS zoom (a transform on
        // an ancestor), which is what we want: that zoom scales us too.
        const update = () => setScale(el.clientWidth / PHONE.width);
        update();
        const ro = new ResizeObserver(update);
        ro.observe(el);
        return () => ro.disconnect();
    }, []);
    const Chrome = CHROME[platform];
    if (!Chrome) return null;
    return (
        <div ref={wrapRef} className="absolute inset-0 pointer-events-none select-none overflow-hidden" data-social-preview={platform} aria-hidden="true">
            {scale > 0 && (
                <div
                    style={{
                        position: 'absolute',
                        left: 0,
                        top: 0,
                        width: PHONE.width,
                        height: PHONE.height,
                        transform: `scale(${scale})`,
                        transformOrigin: '0 0',
                        fontFamily: SYS,
                        WebkitFontSmoothing: 'antialiased',
                    }}
                >
                    <Chrome />
                    <StatusBar />
                    <HomeIndicator />
                </div>
            )}
        </div>
    );
}
