// Run against a disposable dashboard server with CLIP_TEST_URL set to its
// loopback URL. Playwright and a browser must be installed separately.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';

const base = new URL(process.env.CLIP_TEST_URL || 'http://127.0.0.1:5173');
assert.ok(['localhost', '127.0.0.1', '::1', '[::1]'].includes(base.hostname), 'Use a disposable local server');
const styleKey = 'openshorts_caption_style_default';
const captionStyle = (fontColor) => JSON.stringify({ position: 'bottom', style: { fontSize: 56, fontColor }, enabled: true });

const clips = [0, 1, 2].map((i) => ({
  video_url: `/videos/job-1/clip_${i}.mp4`,
  source_url: '/videos/job-1/source.mp4',
  framing_url: `/videos/job-1/clip_${i}.framing.json`,
  video_title_for_youtube_short: `Clip title ${i}`,
  virality_score: 90 - i,
  start: i * 10,
  end: i * 10 + 5,
}));
const framing = (i) => ({
  version: 3,
  source: { width: 1920, height: 1080, fps: 30, durationInFrames: 150 },
  outputWidth: 1080,
  outputHeight: 1920,
  faceTracks: [],
  clips: [{ id: 'c1', sourceStart: 0, sourceEnd: 150, layout: 'fit' }],
  // Clip B opens with captions already decided, so opening it is not an edit.
  ...(i === 1 ? { subtitles: null, captionsInitialized: true } : {}),
});

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true, ...(process.env.CLIP_TEST_BROWSER ? { executablePath: process.env.CLIP_TEST_BROWSER } : {}) });
});
after(async () => { await browser?.close(); });

async function openProject() {
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [{ origin: base.origin, localStorage: [
      { name: 'openshorts_projects', value: JSON.stringify([{ id: 'job-1', title: 'Saved clips', status: 'complete', clipCount: 3, createdAt: Date.now() - 3600000 }]) },
      { name: 'openshorts_projects_migrated_v1', value: '1' },
      { name: styleKey, value: captionStyle('#FFFFFF') },
    ] }] },
  });
  const calls = [];
  const renders = [];
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== base.origin) return route.abort();
    const { pathname } = url;
    if (!pathname.startsWith('/api/') && !pathname.startsWith('/videos/')) return route.continue();
    calls.push(`${request.method()} ${pathname}`);
    if (pathname === '/api/status/job-1') return route.fulfill({ json: { status: 'completed', result: { clips }, logs: [] } });
    if (pathname.endsWith('/transcript')) return route.fulfill({ json: { durationSec: 5, captions: [{ text: 'hello', startMs: 0, endMs: 900, timestampMs: 0, confidence: 1 }] } });
    const saved = pathname.match(/clip_(\d)\.framing\.json$/);
    if (saved) return route.fulfill({ json: framing(Number(saved[1])) });
    if (pathname === '/api/render') {
      renders.push(request.postDataJSON());
      return route.fulfill({ json: { renderId: `r${renders.length}` } });
    }
    if (pathname.startsWith('/api/render/')) return route.fulfill({ json: { status: 'done', progress: 100, outputUrl: `/out/${pathname.split('/').pop()}.mp4` } });
    if (pathname.startsWith('/videos/')) return route.fulfill({ contentType: 'video/mp4', body: 'x' });
    return route.fulfill({ json: {} });
  });
  const page = await context.newPage();
  page.on('dialog', (dialog) => dialog.accept());
  await page.goto(base.href);
  await page.getByText('Saved clips', { exact: true }).click();
  await page.getByText('Clip title 2', { exact: true }).waitFor();
  await page.waitForLoadState('networkidle');
  return { context, page, calls, renders };
}

const card = (page, i) => page.locator('[data-tour="clip-card"]').filter({ hasText: `Clip title ${i}` });
const download = async (page, i) => {
  const done = page.waitForEvent('download');
  await card(page, i).getByTitle('Download', { exact: true }).click();
  await done;
};
const refetches = (calls, i) => calls.filter((call) => (
  call === `GET /api/clip/job-1/${i}/transcript` || call === `GET /videos/job-1/clip_${i}.framing.json`
)).length;

// Opens clip B's editor, runs `inside`, closes it; returns only the calls made by the close.
async function closeEditorOfB(page, calls, inside) {
  await card(page, 1).getByText('Clip title 1', { exact: true }).click();
  await page.getByRole('button', { name: 'Edit clip' }).click();
  await page.getByRole('button', { name: 'Export', exact: false }).first().waitFor();
  await page.waitForTimeout(500);
  await inside?.();
  const start = calls.length;
  await page.getByRole('button', { name: 'Back to clips' }).click();
  await page.getByRole('button', { name: 'Back to clips' }).waitFor({ state: 'detached' });
  await page.waitForTimeout(700);
  return calls.slice(start);
}

test("closing one clip's editor refreshes only that clip and keeps other clips' finished renders", async (t) => {
  const { context, page, calls, renders } = await openProject();
  try {
    await download(page, 0);
    assert.equal(renders.length, 1);

    const closing = await closeEditorOfB(page, calls);
    const counts = [0, 1, 2].map((i) => refetches(closing, i));
    await download(page, 0);
    t.diagnostic(`refetches per close, clips A/B/C: ${counts.join('/')}; renders of clip A: ${renders.length}`);
    assert.deepEqual(counts, [0, 2, 0]);
    assert.equal(renders.length, 1, 'clip A must reuse its finished render');

    // A new default caption style saved in B's editor must still reach clip A.
    await closeEditorOfB(page, calls, () => page.evaluate(
      ([name, value]) => localStorage.setItem(name, value), [styleKey, captionStyle('#FF0000')],
    ));
    await download(page, 0);
    assert.equal(renders.length, 2, 'clip A must be rendered again in the new default style');
    assert.equal(renders[1].clipIndex, 0);
    assert.equal(renders[1].props.subtitles.style.fontColor, '#FF0000');
  } finally {
    await context.close();
  }
});
