// @ts-check

export const SPIN_MS = 3600;
const RAMP_MS = 720;
const COAST_MS = SPIN_MS - RAMP_MS;
// Integral of a linear velocity ramp followed by a quadratic fall to rest.
const PEAK = 1 / (RAMP_MS / 2 + COAST_MS / 3);

/** @param {number} start @param {number} target */
export function endAngle(start, target) {
  return start + 5 * 360 + ((target - start) % 360 + 360) % 360;
}

/** @param {number} start @param {number} end @param {number} ms */
export function angleAt(start, end, ms) {
  if (ms <= 0) return start;
  if (ms >= SPIN_MS) return end;
  const progress = ms < RAMP_MS
    ? PEAK * ms ** 2 / (2 * RAMP_MS)
    : 1 - PEAK * COAST_MS / 3 * ((SPIN_MS - ms) / COAST_MS) ** 3;
  return start + (end - start) * progress;
}

/** Count edges in (from, to], including whole turns skipped between frames.
 * @param {number} from @param {number} to @param {number} count */
export function crossings(from, to, count) {
  if (count < 2 || to <= from) return 0;
  return Math.floor(to * count / 360 + 1e-10) - Math.floor(from * count / 360 + 1e-10);
}

const TICK_MS = 140;
/** The downward tip moves right as the rim passes clockwise.
 * @param {number} age @param {number} remaining */
export function pointerTilt(age, remaining) {
  if (age <= 0 || age >= TICK_MS || remaining <= 0) return 0;
  return -11 * Math.sin(Math.PI * age / TICK_MS) ** 2 * Math.min(1, remaining / TICK_MS);
}

/** @param {number} start @param {number} target @param {number} count
 * @param {(degrees: number, tilt: number) => void} paint */
export function spinTo(start, target, count, paint) {
  const end = endAngle(start, target);
  const began = performance.now();
  let previous = start;
  let lastTick = -Infinity;
  return new Promise(resolve => {
    /** @param {number} now */
    function frame(now) {
      const elapsed = now - began;
      const degrees = angleAt(start, end, elapsed);
      // Coalesce fast crossings and let each swing return before the next.
      if (crossings(previous, degrees, count) && now - lastTick >= TICK_MS) lastTick = now;
      paint(degrees, pointerTilt(now - lastTick, SPIN_MS - elapsed));
      previous = degrees;
      if (elapsed >= SPIN_MS) resolve(end);
      else requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  });
}

/** @param {HTMLCanvasElement} canvas */
export function celebrate(canvas) {
  let ctx;
  try { ctx = canvas.getContext('2d'); } catch { return () => {}; }
  if (!ctx) return () => {};
  const context = ctx;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const width = window.innerWidth;
  const height = window.innerHeight;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  context.scale(ratio, ratio);
  const palette = ['#ffcd58', '#ff805e', '#62e0ca', '#fff4cb', '#b8baff'];
  const pieces = Array.from({ length: 76 }, (_, i) => ({
    x: width * Math.random(), delay: Math.random() * .36,
    drift: Math.random() * 100 - 50, speed: .9 + Math.random() * .6,
    color: palette[i % palette.length],
  }));
  const start = performance.now();
  let id = requestAnimationFrame(frame);
  function stop() {
    if (!pieces.length) return;
    pieces.length = 0;
    cancelAnimationFrame(id);
    context.clearRect(0, 0, width, height);
    canvas.width = canvas.height = 0;
  }
  /** @param {number} now */
  function frame(now) {
    const t = (now - start) / 2000;
    if (t >= 1) return stop();
    context.clearRect(0, 0, width, height);
    context.globalAlpha = Math.min(1, (1 - t) * 5);
    for (const p of pieces) {
      const age = t - p.delay;
      if (age < 0) continue;
      context.fillStyle = p.color;
      context.fillRect(p.x + p.drift * Math.sin(9 * age), height * age * (.65 + age) * p.speed - 10,
        7, 10 * Math.cos(23 * age + p.x));
    }
    id = requestAnimationFrame(frame);
  }
  return stop;
}
