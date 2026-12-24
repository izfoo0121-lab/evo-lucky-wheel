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

test('voucher QR round trips its byte payload with a four-module quiet zone',()=>{
  const payload='EVO1:'+'0123456789abcdef'.repeat(2);
  const svg=renderQrSvg(payload,222);
  // Version 3, mask 0. Read the rendered path rather than the encoder input.
  assert.match(svg,/viewBox="0 0 37 37"/);
  const matrix=Array.from({length:29},()=>Array(29).fill(0));
  for (const match of svg.matchAll(/M(\d+),(\d+)h1v1h-1z/g)) {
    const x=Number(match[1])-4, y=Number(match[2])-4;
    assert.ok(x>=0 && y>=0 && x<29 && y<29);
    matrix[y]![x]=1;
  }
  let bits='';
  for (let right=28;right>0;right-=2) {
    if (right===6) right--;
    const ascending=((right<6 ? right+1 : right) % 4)===0;
    for(let step=0;step<29;step++) {
      const y=ascending ? 28-step : step;
      for(const x of [right,right-1]) {
        if(x===6 || y===6 || (x<9 && y<9) || (x>=21 && y<9) || (x<9 && y>=21)
          || (x>=20 && x<=24 && y>=20 && y<=24)) continue;
        bits+=matrix[y]![x]^Number((x+y)%2===0);
      }
    }
  }
  assert.equal(bits.slice(0,4),'0100');
  const length=parseInt(bits.slice(4,12),2);
  assert.equal(length,payload.length);
  const bytes=bits.slice(12,12+length*8).match(/.{8}/g)!.map(b=>parseInt(b,2));
  assert.equal(String.fromCharCode(...bytes),payload);
});
