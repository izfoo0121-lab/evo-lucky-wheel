import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../../web/public/js/staff.js', import.meta.url), 'utf8');

function workspace(tops: number[], hash = '') {
  const events = new Map<string, () => void>();
  const window = {
    location: { hash }, scrollY: 200, innerHeight: 700,
    addEventListener: (event: string, callback: () => void) => events.set(event, callback),
  };
  const links = ['#redeemPanel', '#grantPanel', '#historyPanel', '#reviewPanel'].map((hash, i) => ({
    hash, current: '', addEventListener() {},
    setAttribute(name: string, value: string) { if (name === 'aria-current') this.current = value; },
    removeAttribute(name: string) { if (name === 'aria-current') this.current = ''; },
    getClientRects: () => Number.isFinite(tops[i]) ? [{}] : [],
    getBoundingClientRect: () => ({ top: tops[i] }),
  }));
  const document = {
    documentElement: { scrollHeight: 1700 },
    querySelectorAll: () => [],
    querySelector: (selector: string) => selector === '.workspace-nav'
      ? { querySelectorAll: () => links } : links.find(link => link.hash === selector),
  };
  runInNewContext(source, { document, window });
  const active = () => links.filter(link => link.current === 'location').map(link => link.hash);
  return { window, active, emit: (name: string) => events.get(name)?.() };
}

test('side-by-side panels follow the selected fragment even when the page does not scroll', () => {
  const tops = [78, 78, 800, 1200];
  const page = workspace(tops, '#redeemPanel');
  assert.deepEqual(page.active(), ['#redeemPanel']);
  page.window.location.hash = '#grantPanel';
  page.emit('hashchange');
  assert.deepEqual(page.active(), ['#grantPanel']);
  tops[1] = 450;
  page.emit('resize');
  assert.deepEqual(page.active(), ['#redeemPanel']);
});

test('scrolling to the bottom selects the final visible panel even below the sticky header', () => {
  const tops = [-800, -800, -100, 330];
  const page = workspace(tops, '#historyPanel');
  assert.deepEqual(page.active(), ['#historyPanel']);
  page.window.scrollY = 999.5;
  page.emit('scroll');
  assert.deepEqual(page.active(), ['#reviewPanel']);
  tops[3] = NaN;
  page.emit('resize');
  assert.deepEqual(page.active(), ['#historyPanel']);
});

test('a fragment can still select a short penultimate panel clamped at the same bottom offset', () => {
  const page = workspace([-800, -800, 120, 400], '#historyPanel');
  page.window.scrollY = 1000;
  page.emit('scroll');
  assert.deepEqual(page.active(), ['#historyPanel']);
  page.window.location.hash = '#reviewPanel';
  page.emit('hashchange');
  assert.deepEqual(page.active(), ['#reviewPanel']);
});

test('a tall viewport keeps the selected visible panel when the whole page fits', () => {
  const tops = [330, 330, 860, 1230];
  const page = workspace(tops);
  page.window.scrollY = 0;
  page.window.innerHeight = 1700;
  page.emit('resize');
  assert.deepEqual(page.active(), []);
  page.window.location.hash = '#grantPanel';
  page.emit('hashchange');
  assert.deepEqual(page.active(), ['#grantPanel']);
  page.window.location.hash = '#historyPanel';
  page.emit('hashchange');
  assert.deepEqual(page.active(), ['#historyPanel']);
  tops[2] = NaN;
  page.emit('resize');
  assert.deepEqual(page.active(), []);
});

test('a rounded anchor offset at the bottom still selects the requested panel', () => {
  const tops = [-800, -800, 77.8, 455];
  const page = workspace(tops, '#historyPanel');
  page.window.scrollY = 1000;
  page.emit('scroll');
  assert.deepEqual(page.active(), ['#historyPanel']);
  tops[2] = 75;
  page.emit('scroll');
  assert.deepEqual(page.active(), ['#reviewPanel']);
});
