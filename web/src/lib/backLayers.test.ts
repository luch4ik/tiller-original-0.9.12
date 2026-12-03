import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackLayers } from './backLayers.js';

/** A session history whose back() pops asynchronously, like a browser's. */
function fakeWindow(initial: unknown = null) {
  const entries: unknown[] = [initial];
  let index = 0;
  let listener: () => void = () => {};
  const queue: (() => void)[] = [];
  const win = {
    history: {
      get state() { return entries[index]; },
      pushState(state: unknown) { entries.splice(index + 1); entries.push(state); index++; },
      replaceState(state: unknown) { entries[index] = state; },
      back() { queue.push(() => { if (index > 0) { index--; listener(); } }); },
    } as any,
    addEventListener(_type: 'popstate', l: () => void) { listener = l; },
  };
  return {
    win,
    entries: () => entries.slice(0, index + 1),
    /** The person presses Back. */
    pressBack() { if (index > 0) { index--; listener(); } },
    /** Let pending history traversals land. */
    flush() { while (queue.length) queue.shift()!(); },
  };
}

test('Back closes the top sheet and keeps the app open', () => {
  const browser = fakeWindow();
  const layers = createBackLayers(browser.win);
  const closed: string[] = [];
  const releaseDrawer = layers.open(() => closed.push('drawer'));
  layers.open(() => closed.push('confirm'));
  assert.equal(browser.entries().length, 2, 'one layer, however many sheets are open');
  browser.pressBack();
  assert.deepEqual(closed, ['confirm']);
  assert.equal(browser.entries().length, 2, 'a layer is pushed again for the sheet still open');
  browser.pressBack();
  assert.deepEqual(closed, ['confirm', 'drawer']);
  assert.equal(browser.entries().length, 1);
  releaseDrawer(); // React's cleanup after the Back-close is a no-op
  browser.flush();
  assert.equal(browser.entries().length, 1);
});

test('closing from the UI takes the layer back off, and a quick reopen survives the late pop', () => {
  const browser = fakeWindow();
  const layers = createBackLayers(browser.win);
  const release = layers.open(() => {});
  release();
  // The back() is still in flight when the next sheet opens.
  const closed: string[] = [];
  layers.open(() => closed.push('models'));
  browser.flush();
  assert.equal(browser.entries().length, 2, 'the new sheet owns a layer once the pop has landed');
  browser.pressBack();
  assert.deepEqual(closed, ['models']);
});

test('a stale layer from before a reload is retired in place', () => {
  const browser = fakeWindow({ tillerLayer: true, other: 1 });
  const layers = createBackLayers(browser.win);
  const release = layers.open(() => {});
  assert.deepEqual(browser.entries()[0], { other: 1 });
  release();
  browser.flush();
  assert.equal(browser.entries().length, 1);
});
