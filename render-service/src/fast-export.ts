import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { openBrowser, selectComposition, RenderInternals } from "@remotion/renderer";
import { placedRanges } from "../../remotion/src/lib/edl";
import { interpolateCrop, smoothedFaceRect, cropForFace, centerCrop } from "../../remotion/src/lib/reframe";

// Prototype "fast export": ffmpeg draws the footage, Chrome draws only the
// distinct pictures of the layers above it (captions/hook/text/fades).

const ms = (t: number) => Math.round(performance.now() - t);
const FFMPEG = process.env.FAST_FFMPEG || "ffmpeg";

/** null = this export can use the fast path; otherwise why not. */
export const whyNotFast = (p: any): string | null => {
  const f = p.framing;
  if (!f || !p.sourceVideoUrl) return "no framing";
  if (p.effects?.segments?.length) return "effects";
  if (f.broll?.length) return "b-roll";
  if ((f.overlays ?? []).some((o: any) => o.kind === "video" || true)) return "overlays";
  if (f.transitions?.cutCrossfade && f.transitions.cutStyle === "zoom") return "zoom cuts";
  if (f.music || f.audio?.length) return "extra audio";
  if (Math.abs(p.width / p.height - 9 / 16) >= 0.01) return "not 9:16";
  return null;
};

const PANELS: Record<string, [number, number, number, number, boolean?][]> = {
  split: [[0, 0, 1, 1 / 2], [0, 1 / 2, 1, 1 / 2]],
  three: [[0, 0, 1, 1 / 3], [0, 1 / 3, 1, 1 / 3], [0, 2 / 3, 1, 1 / 3]],
  four: [[0, 0, 0.5, 0.5], [0.5, 0, 0.5, 0.5], [0, 0.5, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]],
  screenshare: [[0, 0, 1, 0.6, true], [0, 0.6, 1, 0.4]],
  gameplay: [[0, 0, 1, 0.3], [0, 0.3, 1, 0.7, true]],
};

/** ffmpeg expression: picture N belongs at output frame frames[N]. */
export const ptsExpr = (frames: number[]) => {
  let e = `N+${frames[0] ?? 0}`;
  for (let i = 1; i < frames.length; i++) {
    const gap = frames[i] - frames[i - 1] - 1;
    if (gap > 0) e += `+${gap}*gte(N,${i})`;
  }
  return e;
};

const even = (n: number) => 2 * Math.round(n / 2);

/** ffmpeg filter graph + inputs that reproduce ReframedVideo for one export. */
export const footageGraph = (p: any, srcPath: string, tmp: string) => {
  const { framing, fps, width: W, height: H } = p;
  const { width: sw, height: sh, fps: sfps } = framing.source;
  const tracks = new Map((framing.faceTracks ?? []).map((t: any) => [t.id, t]));
  const ranges = placedRanges(framing, fps);
  const inputs: string[] = [];
  const g: string[] = [];
  const cat: string[] = [];
  let cmdId = 0;
  ranges.forEach((r: any, i: number) => {
    const c = r.clip;
    const dur = r.outDuration / fps;
    // Half a source frame early so -ss lands on the frame itself.
    const ss = Math.max(0, (r.startFrame - 0.5) / sfps);
    inputs.push("-ss", ss.toFixed(6), "-t", (dur + 0.5).toFixed(6), "-i", srcPath);
    const srcFrame = (f: number) => Math.min(r.startFrame + Math.round(f * (sfps / fps)), r.endFrame - 1);
    // Frame f shows the last source frame at or before f/fps (what the browser draws).
    const head =
      (Math.abs(sfps - fps) < 0.01 ? "" : `fps=${fps}:round=up,`) +
      `trim=end_frame=${r.outDuration},setpts=N/(${fps}*TB)`;

    /** Moving crop -> panel of pw x ph, positioned to the output pixel. */
    const cropChain = (cropAt: (f: number) => any, pw: number, ph: number) => {
      const crops = Array.from({ length: r.outDuration }, (_, f) => cropAt(srcFrame(f)));
      const first = crops[0];
      const scale = Math.max(pw / (first.w * sw), ph / (first.h * sh));
      const vw = even(sw * scale), vh = even(sh * scale);
      const at = (k: any) => ({
        x: Math.round(Math.min(vw - pw, Math.max(0, k.x * vw - (pw - k.w * vw) / 2))),
        y: Math.round(Math.min(vh - ph, Math.max(0, k.y * vh - (ph - k.h * vh) / 2))),
      });
      const pos = crops.map(at);
      const xs = pos.map((q) => q.x), ys = pos.map((q) => q.y);
      // Cut away source the panel never shows before enlarging.
      const x0 = Math.min(...xs), x1 = Math.max(...xs) + pw, y0 = Math.min(...ys), y1 = Math.max(...ys) + ph;
      const s = vw / sw;
      const px = Math.max(0, 2 * Math.floor(x0 / s / 2) - 4), py = Math.max(0, 2 * Math.floor(y0 / s / 2) - 4);
      const pr = Math.min(sw, 2 * Math.ceil(x1 / s / 2) + 4), pb = Math.min(sh, 2 * Math.ceil(y1 / s / 2) + 4);
      const preW = even((pr - px) * s), preH = even((pb - py) * s);
      const ox = px * s, oy = py * s;
      const cx = (v: number, max: number) => Math.min(max, Math.max(0, Math.round(v)));
      let chain = `crop=${pr - px}:${pb - py}:${px}:${py},scale=${preW}:${preH}:flags=bilinear`;
      const moving = new Set(pos.map((q) => `${q.x},${q.y}`)).size > 1;
      const X = (q: any) => cx(q.x - ox, preW - pw), Y = (q: any) => cx(q.y - oy, preH - ph);
      if (moving) {
        const file = path.join(tmp, `c${cmdId}.txt`);
        const name = `crop@m${cmdId++}`;
        let last = "";
        const lines: string[] = [];
        pos.forEach((q, f) => {
          const k = `${X(q)},${Y(q)}`;
          if (k === last) return;
          last = k;
          lines.push(`${((f - 0.4) / fps).toFixed(5)} ${name} x ${X(q)}, ${name} y ${Y(q)};`);
        });
        lines[0] = lines[0].replace(/^-?[\d.]+/, "0");
        fs.writeFileSync(file, lines.join("\n"));
        chain += `,sendcmd=f=${file},${name}=${pw}:${ph}:${X(pos[0])}:${Y(pos[0])}`;
      } else chain += `,crop=${pw}:${ph}:${X(pos[0])}:${Y(pos[0])}`;
      return chain;
    };

    const out = `[v${i}]`;
    if (!c.manualCrop && c.layout === "fit") {
      const fh = even(W * (sh / sw));
      // Blur at 1/8 size, then enlarge: a 40px blur has no detail to lose.
      const bw = even(W / 8), bh = even(H / 8);
      const zw = even(W * 1.3), zh = even(H * 1.3);
      g.push(
        `[${i}:v]${head},split[a${i}][b${i}]`,
        `[a${i}]scale=${bw}:${bh}:force_original_aspect_ratio=increase:flags=area,crop=${bw}:${bh},gblur=sigma=5:steps=3,` +
          `lutyuv=y='16+(val-16)*0.7':u='128+(val-128)*0.7':v='128+(val-128)*0.7',` +
          `crop=${even(bw / 1.3)}:${even(bh / 1.3)},scale=${W}:${H}:flags=bilinear[bg${i}]`,
        `[b${i}]scale=${W}:${fh}:flags=bilinear[fg${i}]`,
        `[bg${i}][fg${i}]overlay=0:${Math.round((H - fh) / 2)}${out}`
      );
      void zw; void zh;
    } else if (c.manualCrop || c.layout === "fill" || !PANELS[c.layout]) {
      const cropAt = (f: number) =>
        c.manualCrop ?? interpolateCrop(c.cameraKeyframes ?? [], f) ?? centerCrop(W / H, sw, sh);
      g.push(`[${i}:v]${head},${cropChain(cropAt, W, H)}${out}`);
    } else {
      const panels = PANELS[c.layout];
      g.push(`[${i}:v]${head},split=${panels.length + 1}${panels.map((_, k) => `[s${i}_${k}]`).join("")}[k${i}]`);
      g.push(`[k${i}]scale=${W}:${H},lutyuv=y=16:u=128:v=128[p${i}_0]`);
      panels.forEach(([l, t, w, h, content], k) => {
        const pw = even(W * w), ph = even(H * h);
        const pinned = c.panelCrops?.[k] ?? null;
        if (content && !pinned) {
          g.push(`[s${i}_${k}]scale=${pw}:${ph}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${pw}:${ph}:-1:-1[t${i}_${k}]`);
        } else {
          const track: any = tracks.get(c.trackedFaceIds?.[k]);
          const cropAt = (f: number) => {
            if (pinned) return pinned;
            const face = smoothedFaceRect(track, f, { from: r.startFrame, to: r.endFrame });
            return face ? cropForFace(face, pw / ph, sw, sh) : centerCrop(pw / ph, sw, sh);
          };
          g.push(`[s${i}_${k}]${cropChain(cropAt, pw, ph)}[t${i}_${k}]`);
        }
        g.push(`[p${i}_${k}][t${i}_${k}]overlay=${even(W * l)}:${even(H * t)}[p${i}_${k + 1}]`);
      });
      g.push(`[p${i}_${panels.length}]null${out}`);
    }
    // Audio: exactly the same stretch, starting where frame 0 starts.
    const lead = r.startFrame / sfps - ss;
    const vol = framing.sourceVolume ?? 1;
    g.push(
      `[${i}:a]atrim=start=${lead.toFixed(6)},asetpts=PTS-STARTPTS,aresample=48000,volume=${vol},` +
        `apad=whole_dur=${dur.toFixed(6)},atrim=duration=${dur.toFixed(6)}[a_${i}]`
    );
    cat.push(`${out}[a_${i}]`);
  });
  const n = ranges.length;
  g.push(`${cat.join("")}concat=n=${n}:v=1:a=1[base][aud]`);
  return { inputs, graph: g, ranges };
};

const SHEET_H = parseInt(process.env.SHEET_H || "", 10) || 1920;

const SET = (id: string, p: string, c: any) => {
  (window as any).remotion_setBundleMode({
    type: "composition", compositionName: id, serializedResolvedPropsWithSchema: p,
    compositionDurationInFrames: c.durationInFrames, compositionFps: c.fps, compositionHeight: c.height, compositionWidth: c.width,
    compositionDefaultCodec: null, compositionDefaultOutName: null, compositionDefaultVideoImageFormat: null,
    compositionDefaultPixelFormat: null, compositionDefaultProResProfile: null, compositionDefaultSampleRate: null,
  });
};

const SEEK = async (f: number, id: string) => {
  const w = window as any;
  const breathe = () => new Promise<void>((r) => { const c = new MessageChannel(); c.port1.onmessage = () => r(); c.port2.postMessage(0); });
  const ready = async () => {
    do {
      await breathe();
      if (w.remotion_cancelledError) throw new Error(w.remotion_cancelledError);
    } while (w.remotion_renderReady !== true);
  };
  await ready();
  w.remotion_setFrame(f, id, 1);
  await ready();
  await document.fonts.ready;
};

const STEP = async (a: number, b: number, id: string) => {
  const w = window as any;
  const breathe = () => new Promise<void>((r) => { const c = new MessageChannel(); c.port1.onmessage = () => r(); c.port2.postMessage(0); });
  const ready = async () => {
    do {
      await breathe();
      if (w.remotion_cancelledError) throw new Error(w.remotion_cancelledError);
    } while (w.remotion_renderReady !== true);
  };
  await ready();
  await document.fonts.ready;
  const frames: number[] = [];
  let last: string | null = null, top = Infinity, bottom = -Infinity, pad = 24;
  for (let f = a; f < b; f++) {
    w.remotion_setFrame(f, id, 1);
    await ready();
    const root = document.getElementById("video-container") ?? document.body;
    const html = root.innerHTML;
    if (html === last) continue;
    last = html;
    frames.push(f);
    // Shadows, glows and outlines paint outside the boxes: allow for the
    // largest px length any of them uses, times 3.
    for (const m of html.matchAll(/(?:text-shadow|box-shadow|filter|-webkit-text-stroke)[^;]*;/g))
      for (const n of m[0].matchAll(/([\d.]+)px/g)) pad = Math.max(pad, 3 * parseFloat(n[1]));
    for (const el of root.querySelectorAll("*")) {
      if (el.tagName === "STYLE") continue;
      const s = (el as HTMLElement).style;
      const leaf = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent?.trim()) ||
        (s?.backgroundColor && s.backgroundColor !== "transparent") || /^(img|svg|canvas)$/i.test(el.tagName);
      if (!leaf) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.top <= 0 && !w.__c) w.__c = (el as HTMLElement).outerHTML.slice(0, 300);
      top = Math.min(top, r.top); bottom = Math.max(bottom, r.bottom);
    }
  }
  return { frames, top, bottom, pad, c: w.__c };
};

/** One transparent PNG per distinct picture of the overlay layers. */
export const renderOverlayPictures = async (o: {
  composition: any; inputProps: any; serveUrl: string; tmp: string; pages: number;
  browserExecutable?: string; browser?: any;
}) => {
  const { composition, serveUrl, tmp } = o;
  const total = composition.durationInFrames;
  const RI: any = RenderInternals;
  const t0 = performance.now();
  const browser: any = o.browser ?? (await openBrowser("chrome", { browserExecutable: o.browserExecutable }));
  const server = await RI.prepareServer({
    webpackConfigOrServeUrl: serveUrl, port: null, remotionRoot: path.dirname(serveUrl), offthreadVideoThreads: 1,
    logLevel: "error", indent: false, offthreadVideoCacheSizeInBytes: null, binariesDirectory: null, forceIPv4: false, sampleRate: 48000,
  });
  const tBrowser = ms(t0);
  const stats = { browser: tBrowser, page: 0, step: 0, shot: 0, shots: 0 };
  const pages: { page: any; client: any }[] = [];
  const per = Math.ceil(total / o.pages);
  await Promise.all(
    Array.from({ length: o.pages }, async (_, w) => {
      const from = w * per, to = Math.min(total, from + per);
      let t = performance.now();
      const page = await browser.newPage({ context: () => null, logLevel: "error", indent: false, pageIndex: w, onBrowserLog: null, onLog: () => {} });
      await page.setViewport({ width: composition.width, height: composition.height, deviceScaleFactor: 1 });
      await page.evaluateOnNewDocument("window.__name = (f) => f"); // tsx/esbuild helper
      const props = JSON.stringify(o.inputProps);
      await page.evaluateOnNewDocument((input: string, f: number) => {
        Object.assign(window as any, {
          remotion_puppeteerTimeout: 30000, remotion_isMainTab: false, remotion_mediaCacheSizeInBytes: null,
          remotion_initialMemoryAvailable: 1e9, remotion_sampleRate: 48000, remotion_inputProps: input,
          remotion_initialFrame: f, remotion_attempt: 1, remotion_proxyPort: 0, remotion_audioEnabled: false,
          remotion_videoEnabled: true, remotion_logLevel: "error",
          remotion_broadcastChannel: new BroadcastChannel("remotion-video-frame-extraction"),
          process: { env: { NODE_ENV: "production" } },
        });
      }, props, from);
      await page.goto({ url: `http://localhost:${server.offthreadPort}`, timeout: 30000, options: {} });
      await page.evaluate(SET, composition.id, props, { durationInFrames: total, fps: composition.fps, height: composition.height, width: composition.width });
      const client = page._client();
      await client.send("Target.activateTarget", { targetId: page.target()._targetId });
      stats.page += ms(t);
      pages[w] = { page, client };
    })
  );
  // Pass 1 (no painting): step every frame, keep those whose HTML differs from
  // the frame before. Every layer here is inline-styled React, so same HTML =
  // same picture. Also collect how tall a strip of the canvas they touch.
  let t = performance.now();
  const parts = await Promise.all(
    pages.map(({ page }, w) =>
      page.evaluate(STEP, w * per, Math.min(total, (w + 1) * per), composition.id)
    )
  );
  stats.step = ms(t); if (process.env.DBG) console.log(parts.map((q: any) => [q.top, q.bottom, q.pad, q.c]));
  const frames: number[] = [];
  let top = Infinity, bottom = -Infinity, pad = 0;
  for (const q of parts as any[]) {
    frames.push(...q.frames);
    top = Math.min(top, q.top); bottom = Math.max(bottom, q.bottom); pad = Math.max(pad, q.pad);
  }
  if (bottom <= top) { top = 0; bottom = 16; }
  const y = Math.max(0, 2 * Math.floor((top - pad) / 2));
  const h = Math.min(composition.height, 2 * Math.ceil((bottom + pad) / 2)) - y;
  const perSheet = Math.max(1, Math.floor(SHEET_H / h));
  // Pass 2: photograph the strips, many per screenshot.
  t = performance.now();
  const sheets = Math.ceil(frames.length / perSheet);
  const sheetH = perSheet * h;
  let next = 0;
  const files: string[] = [];
  await Promise.all(
    pages.map(async ({ page, client }) => {
      await page.setViewport({ width: composition.width, height: sheetH, deviceScaleFactor: 1 });
      const props = JSON.stringify({ ...o.inputProps, sheet: { frames, perSheet, y, h, canvasH: composition.height } });
      // A page can't switch composition once mounted: load it again.
      await page.goto({ url: `http://localhost:${server.offthreadPort}`, timeout: 30000, options: {} });
      await page.evaluate(SET, "OverlaySheet", props, { durationInFrames: Math.max(total, sheets), fps: composition.fps, height: sheetH, width: composition.width });
      await page.evaluate("document.body.style.background = 'transparent'");
      await client.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
      while (next < sheets) {
        const i = next++;
        await page.evaluate(SEEK, i, "OverlaySheet");
        const { value } = await client.send("Page.captureScreenshot", {
          format: "png", captureBeyondViewport: false, optimizeForSpeed: true, fromSurface: true,
          clip: { x: 0, y: 0, width: composition.width, height: sheetH, scale: 1 },
        });
        files[i] = path.join(tmp, `s${String(i).padStart(5, "0")}.png`);
        fs.writeFileSync(files[i], Buffer.from(value.data, "base64"));
      }
    })
  );
  stats.shot = ms(t); stats.shots = sheets;
  if (process.env.DBG) console.log(await pages[0].page.evaluate(`[...document.body.querySelectorAll("*")].filter(e=>e.tagName!="STYLE").filter(e=>e.tagName!="SCRIPT").slice(0,30).map(e=>e.tagName+"#"+e.id+" "+getComputedStyle(e).backgroundColor+" "+(e.getAttribute("style")||"").slice(0,150)).join("\\n")`));
  if (!o.browser) await browser.close({ silent: true });
  await server.closeServer(true);
  return { frames, perSheet, y, h, sheets, stats: { ...stats, distinct: frames.length, y, h, perSheet } };
};

export async function fastExport(o: {
  props: any; sourcePath: string; serveUrl: string; outputLocation: string;
  browserExecutable?: string; pages?: number; browser?: any;
}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openshorts-fast-"));
  const T: Record<string, any> = {};
  const t0 = performance.now();
  try {
    const inputProps = { ...o.props, overlayOnly: true };
    const browser: any = o.browser ?? (await openBrowser("chrome", { browserExecutable: o.browserExecutable }));
    T.open = ms(t0);
    const composition = await selectComposition({ serveUrl: o.serveUrl, id: "ShortVideo", inputProps, puppeteerInstance: browser });
    T.select = ms(t0);
    const { frames, perSheet, y, h, sheets, stats } = await renderOverlayPictures({
      composition, inputProps, serveUrl: o.serveUrl, tmp, pages: o.pages ?? 2, browser,
    });
    if (!o.browser) void browser.close({ silent: true });
    T.overlay = ms(t0); T.stats = stats;
    const fps = composition.fps, total = composition.durationInFrames;
    const { inputs, graph, ranges } = footageGraph(o.props, o.sourcePath, tmp);
    graph.push(
      // Sheets back to one strip per distinct picture, each timed to its frame.
      `[${ranges.length}:v]${perSheet > 1 ? `untile=1x${perSheet},` : ""}scale=out_color_matrix=bt709:out_range=tv,format=yuva420p,` +
        `settb=1/${fps},setpts='${ptsExpr(frames)}'[ov]`,
      `[base]settb=1/${fps}[bs]`,
      `[bs][ov]overlay=0:${y}:eof_action=repeat:format=yuv420,format=yuv420p[vout]`
    );
    fs.writeFileSync(path.join(tmp, "g.txt"), graph.join(";\n"));
    const args = [
      "-y", "-v", "error", ...inputs, "-framerate", String(fps), "-start_number", "0", "-i", path.join(tmp, "s%05d.png"),
      "-filter_complex_script", path.join(tmp, "g.txt"), "-map", "[vout]", "-map", "[aud]",
      "-r", String(fps), "-frames:v", String(total),
      "-c:v", "libx264", "-preset", process.env.RENDER_X264_PRESET || "faster", "-crf", process.env.FAST_CRF || "22",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-c:a", "aac", "-b:a", "320k", "-movflags", "+faststart", o.outputLocation,
    ];
    await new Promise<void>((res, rej) => {
      const p = spawn(FFMPEG, args, { stdio: ["ignore", "inherit", "inherit"] });
      p.on("exit", (c) => (c === 0 ? res() : rej(new Error(`ffmpeg exited ${c}`))));
    });
    T.total = ms(t0); T.ffmpeg = T.total - T.overlay;
    return T;
  } finally {
    if (!process.env.KEEP) fs.rmSync(tmp, { recursive: true, force: true });
    else console.log("tmp", tmp);
  }
}
