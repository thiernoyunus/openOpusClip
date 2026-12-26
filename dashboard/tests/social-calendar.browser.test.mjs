// Run against a disposable dashboard server with CALENDAR_TEST_URL set to its
// loopback URL. Playwright and a browser must be installed separately.
// CALENDAR_TEST_SCREENSHOT=<path> also saves a picture of the refreshing state.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';

const base = new URL(process.env.CALENDAR_TEST_URL || 'http://127.0.0.1:5173');
assert.ok(['localhost', '127.0.0.1', '::1', '[::1]'].includes(base.hostname), 'Use a disposable local server');
const DELAY = 600;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

const now = new Date();
const monthStart = (offset) => new Date(now.getFullYear(), now.getMonth() + offset, 1);
const utcDay = (d) => d.toISOString().slice(0, 10);
// The calendar asks from the day before the month.
const monthKey = (offset) => utcDay(new Date(now.getFullYear(), now.getMonth() + offset, 0));
const post = (id, title, offset = 0, day = 15) => {
  const d = monthStart(offset);
  return { _id: id, title, status: 'scheduled', scheduledFor: new Date(d.getFullYear(), d.getMonth(), day, 12).toISOString(), platforms: [{ platform: 'tiktok' }] };
};

async function openCalendar() {
  const context = await browser.newContext({ timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone, deviceScaleFactor: 2 });
  const state = {
    posts: { [monthKey(0)]: [post('a', 'This month post')], [monthKey(1)]: [post('b', 'Next month post', 1)] },
    views: { all: 1111, acc1: 2222 },
    delay: () => DELAY, // (method, key) => ms
    fail: false,
    gets: 0,
  };
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== base.origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const reply = async (key, body) => {
      const { fail } = state;
      const json = structuredClone(body); // the answer as it was when asked
      await sleep(state.delay(request.method(), key));
      return route.fulfill(fail ? { status: 500, json: { detail: 'Zernio is down' } } : { json }).catch(() => {});
    };
    if (url.pathname === '/api/social/accounts') return route.fulfill({ json: { accounts: [{ id: 'acc1', platform: 'tiktok', displayName: 'Account one' }] } });
    if (url.pathname === '/api/social/analytics') {
      const account = url.searchParams.get('accountId') || 'all';
      return reply(account, { overview: { views: state.views[account] } });
    }
    if (url.pathname === '/api/social/posts') {
      state.gets += 1;
      const key = url.searchParams.get('dateFrom');
      state.lastDateTo = url.searchParams.get('dateTo');
      return reply(key, { posts: state.posts[key] || [] });
    }
    if (url.pathname.startsWith('/api/social/posts/')) {
      const id = url.pathname.split('/').pop();
      await sleep(state.delay(request.method(), id));
      for (const key of Object.keys(state.posts)) state.posts[key] = state.posts[key].filter((p) => p._id !== id);
      if (request.method() === 'PUT') state.posts[monthKey(1)].push(post(id, 'This month post', 1, 20));
      return route.fulfill({ json: {} });
    }
    return route.fulfill({ json: {} });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('dialog', (dialog) => dialog.accept());
  await page.goto(base.href);
  // Typed into Settings so the app stores the key its own way.
  await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
  await page.locator('input[placeholder="zern_..."]').first().fill('zern_test_key');
  await go(page, 'Calendar');
  await seen(page, 'This month post');
  await sleep(100);
  return { context, page, state };
}

const go = (page, name) => page.getByRole('button', { name, exact: true }).first().click();
const text = (page, value) => page.getByText(value, { exact: true });
const seen = (page, value) => text(page, value).first().waitFor({ timeout: 5000 });
const arrow = (page, dir) => page.locator(`button:has(svg.lucide-chevron-${dir})`).first().click();
const settle = () => sleep(DELAY * 2 + 200);

test('returning shows the last answer at once and still refreshes', async (t) => {
  const { context, page, state } = await openCalendar();
  try {
    await go(page, 'Translate');
    state.posts[monthKey(0)].push(post('c', 'Added elsewhere'));
    const gets = state.gets;
    const timeUntil = async (click, title) => {
      const start = Date.now();
      await click();
      await seen(page, title);
      return Date.now() - start;
    };
    const back = await timeUntil(() => go(page, 'Calendar'), 'This month post');
    t.diagnostic(`return to calendar: ${back} ms`);
    if (back < DELAY) await seen(page, 'Refreshing…');
    if (process.env.CALENDAR_TEST_SCREENSHOT) await page.screenshot({ path: process.env.CALENDAR_TEST_SCREENSHOT });
    await seen(page, 'Added elsewhere');
    assert.ok(state.gets > gets);
    await arrow(page, 'right');
    await seen(page, 'Next month post');
    const month = await timeUntil(() => arrow(page, 'left'), 'This month post');
    await go(page, 'Analytics');
    await seen(page, '1.1K');
    await go(page, 'Schedule');
    const stats = await timeUntil(() => go(page, 'Analytics'), '1.1K');
    t.diagnostic(`return to month: ${month} ms; return to analytics: ${stats} ms`);
    assert.ok(Math.max(back, month, stats) < DELAY / 2);
    await settle();
    assert.equal(await text(page, 'Refreshing…').count(), 0);
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
    assert.doesNotMatch(stored, /month post|1111/);
  } finally { await context.close(); }
});

test('the last evening of the month is asked for in every timezone', async () => {
  const { context, state } = await openCalendar();
  try {
    assert.ok(state.lastDateTo > utcDay(new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59)));
  } finally { await context.close(); }
});

test('late replies for a month or account that is no longer on screen are ignored', async () => {
  const { context, page, state } = await openCalendar();
  try {
    state.delay = (_, key) => (key === monthKey(1) || key === 'all' ? DELAY * 2 : 100);
    await arrow(page, 'right');
    await arrow(page, 'left');
    await sleep(DELAY * 2 + 300);
    assert.equal(await text(page, 'This month post').count(), 1);
    await go(page, 'Analytics');
    await go(page, 'Account one');
    await sleep(DELAY * 2 + 300);
    assert.equal(await text(page, '2.2K').count(), 1);
  } finally { await context.close(); }
});

test('a failed refresh keeps the old posts and numbers and shows the error', async () => {
  const { context, page, state } = await openCalendar();
  try {
    await go(page, 'Analytics');
    await seen(page, '1.1K');
    state.fail = true;
    await go(page, 'Refresh');
    await seen(page, 'Could not load analytics: Zernio is down');
    assert.equal(await text(page, '1.1K').count(), 1);
    await go(page, 'Schedule');
    await seen(page, 'Could not load posts: Zernio is down');
    assert.equal(await text(page, 'This month post').count(), 1);
    await arrow(page, 'right'); // never loaded: nothing to keep
    await seen(page, 'Could not load posts: Zernio is down');
    assert.equal(await text(page, 'Next month post').count(), 0);
  } finally { await context.close(); }
});

for (const action of ['Delete', 'Reschedule']) {
  test(`${action.toLowerCase()} drops remembered months`, async () => {
    const { context, page, state } = await openCalendar();
    try {
      await arrow(page, 'right');
      await seen(page, 'Next month post');
      await arrow(page, 'left');
      await settle();
      await text(page, 'This month post').click();
      if (action === 'Reschedule') await page.locator('input[type="datetime-local"]').fill('2030-01-01T10:00');
      state.delay = (method) => (method === 'GET' ? DELAY : 50);
      await go(page, action);
      await sleep(200); // changed, but the refresh has not answered yet
      assert.equal(await text(page, 'This month post').count(), 0);
      state.fail = true; // from here only remembered answers could show posts
      await arrow(page, 'right');
      await seen(page, 'Could not load posts: Zernio is down');
      assert.equal(await text(page, 'Next month post').count(), 0);
      await arrow(page, 'left');
      await settle();
      assert.equal(await text(page, 'This month post').count(), 0);
    } finally { await context.close(); }
  });
}

test('leaving or changing month while a delete is under way never brings the post back', async () => {
  const { context, page, state } = await openCalendar();
  try {
    // Refresh asked before the delete lands, answered after it.
    state.delay = (method) => (method === 'DELETE' ? 300 : DELAY);
    await text(page, 'This month post').click();
    await go(page, 'Delete');
    await page.locator('.fixed button:has(svg.lucide-x)').click();
    await go(page, 'Translate');
    await go(page, 'Calendar');
    await settle();
    assert.equal(await text(page, 'This month post').count(), 0);

    state.posts[monthKey(0)] = [post('d', 'Second post')];
    await go(page, 'Refresh');
    await text(page, 'Second post').click();
    await go(page, 'Delete');
    await page.locator('.fixed button:has(svg.lucide-x)').click();
    await arrow(page, 'right');
    await settle();
    assert.equal(await text(page, 'Next month post').count(), 1);
  } finally { await context.close(); }
});
