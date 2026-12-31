// --- Word-level caption ---
export interface CaptionWord {
  text: string;
  startMs: number;
  endMs: number;
  /**
   * Optional emoji attached to this word (AI-inserted or manual). Display style
   * controls decide whether it renders inline, above, below, or hidden.
   */
  emoji?: string;
  /**
   * Draw this emoji as Google's animated artwork rather than the plain
   * character. Chosen per emoji in the picker; ignored when Google has no
   * animation for it.
   */
  emojiAnimated?: boolean;
  /**
   * Phrase emoji: every word of a phrase the user selected carries the same
   * emoji and this shared id, so the emoji stays on screen for as long as any
   * word of the phrase is (shown once per caption block). Absent → the emoji
   * belongs to this word alone.
   */
  emojiSpan?: string;
  /**
   * When true, this word is a highlighted keyword and gets the active-word
   * highlight treatment even when it isn't the word currently being spoken.
   * Optional → existing caption data is unaffected (back-compat).
   */
  highlight?: boolean;
  /** Per-word color override (e.g. DOAC emotion accent). When set, persists from the word's start. */
  accentColor?: string;
  /** DOAC: draw this word white on a red box (the trailer's 2-3 strongest words). */
  box?: boolean;
  /**
   * When true, this word is dropped from the burned-in captions but its video
   * and audio stay (the "Remove caption only" transcript action). The word
   * remains in the transcript so it can be restored. Optional → back-compat.
   */
  captionHidden?: boolean;
  /**
   * BCP-47/ISO language code for this word (Soniox per-token language). Optional;
   * caption grouping uses it to keep a phrase in another language together.
   */
  language?: string;
  /**
   * Translated clips: the subtitle this word belongs to. The words of a
   * translation are not spoken one by one (the speaker says the original), so
   * they are kept together a whole subtitle at a time instead of being grouped
   * by speech timing. A word without one joins the subtitle before it.
   */
  cue?: number;
  /**
   * RENDER-INTERNAL (transient): which placed clip on the output timeline
   * emitted this word, set by remapCaptions. A duplicated segment repeats its
   * words with the same `cue`; this keeps each copy its own subtitle.
   */
  occurrence?: number;
  /**
   * Translated subtitles: the line ends after this word (the subtitle's own
   * line break, placed by the subtitle rules). Used by the Subtitle style.
   */
  lineBreak?: boolean;
  /**
   * RENDER-INTERNAL (transient): the owning clip's caption placement, attached by
   * remapCaptions so the renderer can position this word's block per-clip. Never
   * set on stored caption data.
   */
  placement?: CaptionPlacement;
}

// --- Subtitle config ---
export type SubtitleAnimation = "none" | "word-highlight" | "pop" | "karaoke";
export type SubtitlePosition = "top" | "middle" | "bottom";

/**
 * Per-clip caption placement override. When present on a clip it positions THAT
 * clip's caption blocks; absent → the global SubtitleConfig position/x,y is used.
 * x/y are normalized 0..1, center-anchored (same convention as SubtitleConfig);
 * when both are set they win over `position`. Lives ON the clip so split / reorder
 * / duplicate carry it automatically.
 */
export interface CaptionPlacement {
  position?: SubtitlePosition;
  x?: number;
  y?: number;
  /**
   * Max caption block width as a fraction of frame width (0..1). Smart placement
   * narrows side-placed captions so they sit in the negative space beside the
   * speaker instead of overrunning the frame. Absent → the default ~0.88.
   */
  maxWidthPct?: number;
}
export type SubtitleEmojiPlacement = "none" | "above-word" | "below-word" | "inline";
export type SubtitleEmojiAnimation =
  | "none"
  | "scale"
  | "slide-up"
  | "slide-up-down"
  | "slide-down"
  | "slide-right"
  | "slide-left"
  | "slide-bottom-right"
  | "slide-top-right"
  | "pop-in"
  | "bounce-in"
  | "rotate"
  | "fade-in"
  | "slide-diagonal-bottom-left"
  | "slide-diagonal-bottom-right"
  | "slide-diagonal-top-left"
  | "slide-diagonal-top-right"
  | "bounce-in-wiggle"
  | "float";

export type SubtitleShadow = "none" | "small" | "medium" | "large";
export type SubtitleEntrance =
  | "none"
  | "show-in"
  | "pop-in"
  | "pop-out"
  | "bounce-in"
  | "zoom-out"
  | "fade"
  | "fade-in"
  | "fade-out"
  | "rotate-wiggle"
  | "rotate-wiggle-small"
  | "rotate-wiggle-mini"
  | "rotate-wiggle-scale"
  | "pop-in-zoom"
  | "scale-bounce"
  | "rotate-left"
  | "rotate-right"
  | "rotate-slow-right"
  | "rotate-slow-left"
  | "scale-slow-in"
  | "slide-up"
  | "slide-up-zoom-out"
  | "slide-up-out"
  | "scale-rotate-right"
  | "typewriter"
  | "typewriter-simple"
  | "letter-fade-in"
  | "screw-in"
  | "letter-spacing-in"
  | "letter-spacing-bounce-in"
  | "letter-spacing-large-in"
  | "slide-right-bounce"
  | "slide-right-dust"
  | "slide-up-wiggle"
  | "slide-up-in"
  | "slide-left-in-typewriter"
  | "blink-fade"
  | "border-reveal"
  | "zoom-in";

export type SubtitleWordAnimation =
  | "none"
  | "fade-in"
  | "show-in"
  | "show-in-fast"
  | "zoom-in"
  | "opacity-30"
  | "slide-up"
  | "slide-up-fast"
  | "fade-in-fast"
  | "white-flash-reveal"
  | "slide-right-dust";

export interface SubtitleStyle {
  fontFamily: string;
  fontSize: number;
  fontColor: string;
  highlightColor: string;
  borderColor: string;
  borderWidth: number;
  bgColor: string;
  bgOpacity: number;
  animation: SubtitleAnimation;
  /**
   * Caption template id (see captionTemplates.tsx). Optional for back-compat:
   * when absent the renderer derives a "classic" template from `animation`.
   */
  template?: string;
  // --- Tier 2 customization overrides (all optional → back-compat). ---
  /** Per-word font weight 100–900. When unset each template uses its designed weight. */
  fontWeight?: number;
  /** Override the template's baked uppercase behavior. */
  uppercase?: boolean;
  /** Drop shadow applied to the whole caption block (size preset). */
  shadow?: SubtitleShadow;
  /** Drop shadow color (defaults to black). */
  shadowColor?: string;
  /** Max words per on-screen block (overrides the template's grouping). */
  maxWords?: number;
  /** Extra spacing between letters, in em (inherited by word spans). */
  letterSpacing?: number;
  /** Multiplier on the horizontal gap between words (1 = template default). */
  wordSpacing?: number;
  /** Block entrance animation, layered over the per-word template animation. */
  captionAnimation?: SubtitleEntrance;
  /** Per-word entrance/accent animation, separate from template highlighting. */
  wordAnimation?: SubtitleWordAnimation;
  /** Trailing punctuation is stripped unless this is explicitly true. */
  punctuation?: boolean;
  /** Per-template tunables (e.g. typewriter/matrix speed), keyed by control. */
  effectParams?: Record<string, number>;
  /**
   * Podcast template: stack the emphasized word on its own line (vertical) vs
   * flow all words on one wrapped line (horizontal). Defaults to vertical.
   * Generic toggle for other templates too (column vs row), default horizontal.
   */
  verticalStack?: boolean;
  /** Glow effect on the caption block (a colored blur halo behind the text). */
  glow?: boolean;
  /** Glow color (defaults to white). */
  glowColor?: string;
  /** Glow strength 0–100 (mapped to a font-size-relative blur). Default 30. */
  glowIntensity?: number;
  /** Where word-attached emojis render. Defaults to above-word. */
  emojiPlacement?: SubtitleEmojiPlacement;
  /** Emoji motion preset. Defaults to pop-in. Applies to both emoji styles. */
  emojiAnimation?: SubtitleEmojiAnimation;
  /** Emoji size multiplier relative to caption text. Defaults to 2.5. */
  emojiSize?: number;
  /**
   * Gap between an above/below emoji and the caption word, as a fraction of the
   * caption font size (0.2 = 20%). Larger values push the emoji further away.
   * Defaults to 0.2.
   */
  emojiGap?: number;
}

export interface SubtitleConfig {
  captions: CaptionWord[];
  position: SubtitlePosition;
  style: SubtitleStyle;
  /**
   * Free-drag caption placement. Normalized 0..1, center-anchored, relative to
   * the 9:16 frame. When BOTH are present they override `position`; when absent
   * the top/middle/bottom preset is used (back-compat default).
   */
  x?: number;
  y?: number;
  /**
   * Max caption block width (fraction of frame width) for free-placed global
   * captions — mirrors CaptionPlacement.maxWidthPct. Lets a narrowed (e.g.
   * smart-placed) caption keep its width when promoted to "all clips". Absent → ~0.88.
   */
  maxWidthPct?: number;
}

// --- Framing config (non-destructive reframing) ---
// All coordinates are normalized 0-1 relative to the SOURCE video frame.
// All frame numbers are in SOURCE fps (framing.source.fps), not composition fps.
export type FramingLayout =
  | "fill"
  | "fit"
  | "split"
  | "three"
  | "four"
  | "screenshare"
  | "gameplay";

export interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CameraKeyframe extends CropRect {
  frame: number;
}

export interface FaceSample extends CropRect {
  frame: number;
}

export interface FaceTrack {
  id: number;
  samples: FaceSample[];
}

export interface FramingSegment {
  id: string;
  startFrame: number;
  endFrame: number; // exclusive
  layout: FramingLayout;
  trackedFaceIds: number[]; // one per panel, reading order
  cameraKeyframes: CameraKeyframe[];
  manualCrop: CropRect | null; // user override; wins over keyframes/tracks
  // Per-tile manual crop for multi-panel layouts, indexed like trackedFaceIds'
  // panels. A non-null entry pins that panel to a fixed source region (no
  // tracking); null/absent → auto framing. Optional → old files stay valid.
  panelCrops?: (CropRect | null)[] | null;
  captionPlacement?: CaptionPlacement; // per-segment caption position (carried to clips on migration)
}

/**
 * v3 timeline clip — the main video track is an ORDERED list of these; the
 * array index is the playback order, decoupled from source time (so clips can
 * be reordered/duplicated/inserted). A clip is a slice of the source video
 * [sourceStart, sourceEnd) carrying the same framing decision a v2 segment did.
 * cameraKeyframes[].frame stay ABSOLUTE source frames (a clip reads the subset
 * that falls inside its range).
 */
export interface TimelineClip {
  id: string;
  sourceStart: number; // SOURCE frames, 0 <= sourceStart < sourceEnd <= source.durationFrames
  sourceEnd: number; // exclusive
  layout: FramingLayout;
  trackedFaceIds: number[]; // one per panel, reading order
  cameraKeyframes: CameraKeyframe[];
  manualCrop: CropRect | null;
  // Per-tile manual crop for multi-panel layouts (see FramingSegment.panelCrops).
  panelCrops?: (CropRect | null)[] | null;
  captionPlacement?: CaptionPlacement; // per-clip caption position; absent → global subtitle position
}

export interface FramingSource {
  file: string;
  fps: number;
  width: number;
  height: number;
  durationFrames: number;
}

/** Removed source range (EDL cut). Sorted, non-overlapping, inside clip bounds. */
export interface SourceCut {
  startFrame: number;
  endFrame: number; // exclusive
}

/** Text overlay track (max 5). Frame times in SOURCE frames, EDL-mapped. */
export interface TextOverlay {
  id: string;
  text: string;
  startFrame: number;
  endFrame: number;
  x: number; // normalized center 0-1
  y: number;
  size: "S" | "M" | "L";
  color: string;
  bg: boolean;
}

export interface MusicConfig {
  url: string;
  volume: number; // 0-1
  originalVolume: number; // 0-1, applied to the source video audio
}

export interface TransitionsConfig {
  fadeIn: boolean;
  fadeOut: boolean;
  cutCrossfade: boolean;
  /**
   * Style of the smooth cut at internal boundaries. 'dip' = dip-to-black
   * (current behavior), 'zoom' = brief zoom punch on the footage. Back-compat:
   * when undefined and cutCrossfade is true, treat as 'dip'.
   */
  cutStyle?: "dip" | "zoom";
}

export interface BrollItem {
  id: string;
  url: string;
  startFrame: number; // SOURCE frames, EDL-mapped
  endFrame: number;
}

// --- Generic overlay + audio tracks (supersede BrollItem / MusicConfig) ---
export type OverlayKind = "video" | "image";
export type OverlayAnchor = "source" | "output";

/**
 * Generic overlay track item — supersedes `BrollItem` (video-only, max 3,
 * full-cover). Supports images too, and free positioning via normalized
 * x/y/w/h (x,y = center of the box). `anchor: "source"` (default) behaves
 * like b-roll: startFrame/endFrame are SOURCE frames, EDL-mapped through
 * `sourceRangeToOutputWindows` so the overlay follows its content across
 * trims/cuts/reorder. `anchor: "output"` places it directly on the output
 * timeline instead (a plain Sequence), for overlays tied to a fixed on-screen
 * moment rather than source content.
 */
export interface OverlayItem {
  id: string;
  kind: OverlayKind;
  url: string;
  startFrame: number; // SOURCE frames (or OUTPUT frames when anchor === "output")
  endFrame: number;
  anchor?: OverlayAnchor; // default "source"
  x?: number; // normalized 0-1, center of the box. default 0.5
  y?: number; // default 0.5
  w?: number; // normalized 0-1, fraction of canvas width. default 1
  h?: number; // default 1
  volume?: number; // 0-1, default 0 (muted, like legacy b-roll)
  z?: number; // stacking order among overlays, default 0
}

export type AudioRole = "sfx" | "music";

/**
 * Generic audio track item — SFX + music. Always OUTPUT-anchored (unlike
 * overlays) so a sound effect timed to a moment doesn't drift when clips are
 * reordered/trimmed upstream of it.
 */
export interface AudioItem {
  id: string;
  role: AudioRole;
  url: string;
  startFrame: number; // OUTPUT frames
  endFrame: number; // OUTPUT frames
  trimBefore?: number; // frames into the media file, default 0
  volume?: number; // 0-1, default 1
  loop?: boolean; // default false
  fadeInSec?: number; // default 0
  fadeOutSec?: number; // default 0
}

// --- Editing styles (see lib/editingStyle.ts) ---
export type StyleMomentKind =
  | "headline" | "list" | "card" | "number" | "steps" | "compare" | "radar" | "follow";

/** One graphic of an editing style, tied to the words spoken under it. */
export interface StyleMoment {
  id: string;
  kind: StyleMomentKind;
  startFrame: number; // SOURCE frames, EDL-mapped
  endFrame: number;
  /** Source frames at which the parts come on: the accent, or each item. */
  cues?: number[];
  title?: string;
  accent?: string; // the key word, in the style's colour
  detail?: string;
  button?: string;
  value?: string; // "$4.5M"
  items?: string[];
  /** Headline: the first words stand behind the speaker (not in Editorial Grid, where they always do). */
  behind?: boolean;
  /** "bad" turns the picture red: something went wrong. */
  tone?: "good" | "bad" | "neutral";
}

/** Where the speaker's head is in the source, 0-1 of its width and height. */
export interface LookPerson {
  cx: number;
  top: number;
  headHeight: number;
}

export interface EditingLook {
  style: "editorial-grid" | "amber-studio" | "teal-dusk" | "crimson-noir" | "marigold";
  /** Files next to the clip's source: the cut-out speaker and the empty room. */
  cutout: string;
  room: string;
  person: LookPerson;
  moments: StyleMoment[];
  /** Switched off in the editor: show the plain video. */
  hidden?: boolean;
}

export interface FramingConfig {
  version: number;
  source: FramingSource;
  faceTracks: FaceTrack[];
  /**
   * v3 main track: an ordered list of clips. When present this is the single
   * source of truth for what plays and in what order. The editor migrates v1/v2
   * files to this on load (see useEditorState.normalizeFraming).
   */
  clips?: TimelineClip[];
  /**
   * v1/v2 legacy: contiguous, source-ordered layout segments. Optional now —
   * v3 files omit it. Kept so old saved files still load and migrate.
   */
  segments?: FramingSegment[];
  /**
   * v2 (EDL): playable content = [clipInFrame, clipOutFrame] minus cuts.
   * v1 files omit these; consumers default to 0..durationFrames with no cuts.
   * v3: legacy/back-compat only — superseded by clips[]; not consulted by EDL math.
   */
  clipInFrame?: number;
  clipOutFrame?: number;
  /**
   * The clipInFrame value captured when the caption transcript was generated
   * (the ORIGINAL clip start). Caption word ms are relative to this immutable
   * source frame, not the mutable clipInFrame, so trimming the head doesn't
   * shift subtitles. Optional/back-compat: consumers fall back to clipInFrame.
   */
  captionsOriginFrame?: number;
  cuts?: SourceCut[];
  subtitles?: SubtitleConfig | null;
  textOverlays?: TextOverlay[];
  music?: MusicConfig | null;
  transitions?: TransitionsConfig;
  broll?: BrollItem[];
  /** Generic overlay track (video/image); supersedes broll. */
  overlays?: OverlayItem[];
  /** Generic audio track (SFX + music); supersedes music. */
  audio?: AudioItem[];
  /**
   * Volume of the source video's own audio (0-1, default 1). Replaces the
   * legacy music.originalVolume "ducking" knob, which the music -> audio[]
   * migration would otherwise silently drop.
   */
  sourceVolume?: number;
  /** An editing style. While set, it draws the picture instead of the layouts. */
  look?: EditingLook | null;
}

// --- Main composition props ---
export interface ShortVideoProps {
  videoUrl: string;
  durationInFrames: number;
  fps: number;
  width: number;
  height: number;
  subtitles: SubtitleConfig | null;
  /** 16:9 original clip; when set together with `framing`, it replaces videoUrl as the base layer */
  sourceVideoUrl?: string | null;
  framing?: FramingConfig | null;
}
