// Run against a disposable dashboard server with RECENT_TEST_URL set to its
// loopback URL. Playwright and a browser must be installed separately.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';

const base = new URL(process.env.RECENT_TEST_URL || 'http://127.0.0.1:5173');
assert.ok(['localhost', '127.0.0.1', '::1', '[::1]'].includes(base.hostname), 'Use a disposable local server');
const key = 'openshorts_projects';
const oldTime = Date.now() - 60 * 60 * 1000;
const projects = [
  { id: 'clip-1', title: 'Saved clip', status: 'complete', clipCount: 2, createdAt: oldTime, thumb: 'https://example.invalid/cover.jpg' },
  { id: 'trailer-1', title: 'Saved trailer', kind: 'trailer', status: 'completed', clipCount: 1, createdAt: oldTime, thumb: 'https://example.invalid/cover.jpg' },
  { id: 'trailer-running', title: 'Running trailer', kind: 'trailer', status: 'processing', clipCount: 0, createdAt: oldTime },
];

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true, ...(process.env.RECENT_TEST_BROWSER ? { executablePath: process.env.RECENT_TEST_BROWSER } : {}) });
});
after(async () => { await browser?.close(); });

async function openApp(initialProjects = projects, { fastPolling = false } = {}) {
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [{ origin: base.origin, localStorage: [
      { name: key, value: JSON.stringify(initialProjects) },
      { name: 'openshorts_projects_migrated_v1', value: '1' },
    ] }] },
  });
  const state = { status: {}, deletion: {}, calls: [], acceptDeletion: true };
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== base.origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    state.calls.push(`${request.method()} ${url.pathname}`);
    if (url.pathname === '/api/status/all') return route.fulfill({ json: { jobs: [] } });
    if (url.pathname.startsWith('/api/status/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/status/'.length));
      const data = state.status[id];
      return data ? route.fulfill({ json: data }) : route.fulfill({ status: 404, json: { detail: 'Not found' } });
    }
    if (request.method() === 'DELETE' && url.pathname.startsWith('/api/jobs/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/jobs/'.length));
      const reply = state.deletion[id] || { status: 404 };
      if (reply.offline) return route.abort();
      if (reply.invalid) return route.fulfill({ status: 200, body: 'invalid JSON' });
      return route.fulfill({ status: reply.status || 200, json: reply.body || {} });
    }
    return route.fulfill({ status: 200, json: {} });
  });
  const page = await context.newPage();
  if (fastPolling) {
    await page.addInitScript(() => {
      const setRealInterval = window.setInterval;
      window.setInterval = (fn, delay, ...args) => setRealInterval(fn, delay === 2000 ? 30 : delay, ...args);
      const realNow = Date.now;
      window.advanceTestClock = (ms) => { Date.now = () => realNow() + ms; };
    });
  }
  const dialogs = [];
  page.on('dialog', async (dialog) => {
    dialogs.push(dialog.message());
    if (dialog.type() === 'confirm' && !state.acceptDeletion) await dialog.dismiss();
    else await dialog.accept();
  });
  await page.goto(base.href);
  await page.getByText('Recent projects', { exact: false }).first().waitFor();
  return { context, page, state, dialogs };
}

const stored = (page) => page.evaluate((name) => JSON.parse(localStorage.getItem(name)), key);
const waitFor = async (fn, expected) => {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(await fn(), expected);
};

test('empty or unavailable lists and 404s do not erase clip or trailer cards', async () => {
  const { context, page, state, dialogs } = await openApp();
  try {
    await page.getByText('Saved clip', { exact: true }).waitFor();
    await page.getByText('Saved clip', { exact: true }).click();
    await waitFor(() => dialogs.length, 1);
    assert.match(dialogs[0], /card is still in Recent projects/);
    assert.deepEqual(await stored(page), projects);

    const resumed = page.waitForRequest((req) => req.url().endsWith('/api/status/trailer-running'));
    await page.getByRole('button', { name: 'Podcast Trailer' }).click();
    await resumed;
    await page.getByText('Running trailer', { exact: true }).waitFor();
    assert.deepEqual(await stored(page), projects);
    assert.ok(!state.calls.includes('GET /api/status/all'));

    await page.getByText('Saved trailer', { exact: true }).click();
    await page.getByText("Couldn't find this project", { exact: true }).waitFor();
    assert.match(await page.locator('body').innerText(), /card is still in your recent projects/i);
    assert.deepEqual(await stored(page), projects);
    await page.reload();
    await page.getByText("Couldn't find this project", { exact: true }).waitFor();
    assert.deepEqual(await stored(page), projects);
  } finally {
    await context.close();
  }
});

test('unconfirmed deletions keep both cards, and confirmed deletions remove only the selected card', async () => {
  const { context, page, state, dialogs } = await openApp(projects.slice(0, 2));
  try {
    state.acceptDeletion = false;
    await page.getByRole('button', { name: 'Delete project' }).click();
    await waitFor(() => dialogs.length, 1);
    assert.ok(!state.calls.some((call) => call.startsWith('DELETE ')));
    assert.deepEqual(await stored(page), projects.slice(0, 2));
    state.acceptDeletion = true;
    const failures = [
      { status: 404 }, { status: 500 }, { offline: true }, { invalid: true },
      { body: { success: true, removed: false } },
    ];
    for (const reply of failures) {
      state.deletion['clip-1'] = reply;
      const before = dialogs.length;
      await page.getByRole('button', { name: 'Delete project' }).click();
      await waitFor(() => dialogs.length, before + 2);
      assert.match(dialogs.at(-1), /card has been kept/i);
      assert.deepEqual(await stored(page), projects.slice(0, 2));
    }
    state.deletion['clip-1'] = { body: { success: true, removed: true } };
    await page.getByRole('button', { name: 'Delete project' }).click();
    await waitFor(async () => (await stored(page)).length, 1);
    assert.deepEqual(await stored(page), [projects[1]]);

    await page.getByRole('button', { name: 'Podcast Trailer' }).click();
    for (const reply of failures) {
      state.deletion['trailer-1'] = reply;
      const before = dialogs.length;
      await page.getByRole('button', { name: 'Delete trailer' }).click();
      await waitFor(() => dialogs.length, before + 2);
      assert.match(dialogs.at(-1), /card has been kept/i);
      assert.deepEqual(await stored(page), [projects[1]]);
    }
    state.deletion['trailer-1'] = { body: { success: true, removed: true } };
    await page.getByRole('button', { name: 'Delete trailer' }).click();
    await waitFor(async () => (await stored(page)).length, 0);
  } finally {
    await context.close();
  }
});

test('processing cards recover after temporary 404 responses', async () => {
  const runningClip = { ...projects[0], status: 'processing' };
  const { context, page, state } = await openApp([runningClip, projects[2]]);
  try {
    await waitFor(() => state.calls.includes('GET /api/status/clip-1'), true);
    assert.deepEqual(await stored(page), [runningClip, projects[2]]);
    state.status['clip-1'] = { status: 'completed', result: { clips: [{}, {}] }, logs: [] };
    await waitFor(async () => (await stored(page))[0].status, 'complete');

    const resumed = page.waitForRequest((req) => req.url().endsWith('/api/status/trailer-running'));
    await page.getByRole('button', { name: 'Podcast Trailer' }).click();
    await resumed;
    assert.equal((await stored(page))[1].status, 'processing');
    state.status['trailer-running'] = { status: 'completed', result: { clips: [{}] }, logs: [] };
    await waitFor(async () => (await stored(page))[1].status, 'completed');
  } finally {
    await context.close();
  }
});

test('repeated failed checks keep the card and retry after a pause', async () => {
  const runningClip = { ...projects[0], status: 'processing' };
  const { context, page, state } = await openApp([runningClip], { fastPolling: true });
  try {
    const count = () => state.calls.filter((call) => call === 'GET /api/status/clip-1').length;
    await waitFor(() => count() >= 5, true);
    const pausedAt = count();
    state.status['clip-1'] = { status: 'completed', result: { clips: [{}, {}] }, logs: [] };
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(count(), pausedAt);
    assert.deepEqual(await stored(page), [runningClip]);
    await page.evaluate(() => window.advanceTestClock(31000));
    await waitFor(async () => (await stored(page))[0].status, 'complete');
  } finally {
    await context.close();
  }
});

test('a confirmed cancellation stops checking the removed card', async () => {
  const runningClip = { ...projects[0], status: 'processing' };
  const { context, page, state } = await openApp([runningClip], { fastPolling: true });
  try {
    await waitFor(() => state.calls.includes('GET /api/status/clip-1'), true);
    state.deletion['clip-1'] = { body: { success: true, removed: true, cancelled: true } };
    await page.getByRole('button', { name: 'Cancel project' }).click();
    await waitFor(async () => (await stored(page)).length, 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const checks = state.calls.filter((call) => call === 'GET /api/status/clip-1').length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(state.calls.filter((call) => call === 'GET /api/status/clip-1').length, checks);
  } finally {
    await context.close();
  }
});
