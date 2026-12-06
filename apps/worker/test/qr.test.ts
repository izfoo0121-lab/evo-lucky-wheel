import test from 'node:test';
import assert from 'node:assert/strict';
import { renderQrSvg } from '../../web/public/js/qr.js';

test('QR SVG generator renders valid SVG for coupon code', () => {
  const svg = renderQrSvg('TG-AB12-CD34', 180);
  assert.ok(svg.startsWith('<svg '));
  assert.ok(svg.includes('viewBox="0 0 '));
  assert.ok(svg.includes('<path d="M'));
  assert.ok(svg.endsWith('</svg>'));
});
