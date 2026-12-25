/**
 * Assert-based self-check for the Translate editor's playhead clock.
 * Run: `npm run test:playclock` (from dashboard/).
 */
import assert from 'node:assert';
import { createClock, cueAt } from './playClock.js';

// Listeners hear a new time once, not a repeat, and stop when they leave.
{
  const clock = createClock();
  const heard = [];
  const leave = clock.subscribe(() => heard.push(clock.get()));
  clock.set(1.5);
  clock.set(1.5);
  clock.set(0.5);
  leave();
  clock.set(9);
  assert.deepStrictEqual(heard, [1.5, 0.5]);
  assert.strictEqual(clock.get(), 9);
}

// A subtitle shows from its start up to, not including, its end.
{
  const cues = [{ start: 1, end: 2 }, { start: 2, end: 3 }, { start: 4, end: 5 }];
  assert.deepStrictEqual([0, 1, 1.99, 2, 3, 3.5, 4, 5].map((t) => cueAt(cues, t)), [-1, 0, 0, 1, -1, -1, 2, -1]);
  assert.strictEqual(cueAt([], 0), -1);
}

console.log('playClock self-check passed');
