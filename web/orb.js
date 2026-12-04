// The red record orb, after Matrix's dotted Cortex orb: points on a sphere that turn slowly and
// swell and spin faster with the sound level. Canvas only; a still frame under reduced motion.
const STILL = matchMedia('(prefers-reduced-motion: reduce)');

export function orb(canvas, { level = () => 0, dots = 420 } = {}) {
  const ctx = canvas.getContext('2d');
  const pts = Array.from({ length: dots }, (_, i) => {
    const y = 1 - (2 * (i + 0.5)) / dots;
    const r = Math.sqrt(1 - y * y);
    const t = i * 2.399963; // golden angle: even spread
    return [Math.cos(t) * r, y, Math.sin(t) * r];
  });
  let raf = 0, angle = 0.6, lv = 0, alive = true;
  const frame = () => {
    if (!alive) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) { raf = requestAnimationFrame(frame); return; }
    // Both sides: the recorder lays itself out after the first frame, and a stale height stretches and cuts the orb.
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    lv += (Math.min(1, level()) - lv) * 0.18;
    if (!STILL.matches) angle += 0.004 + lv * 0.03;
    const R = Math.min(w, h) * (0.34 + lv * 0.07);
    const cx = w / 2, cy = h / 2;
    const glow = ctx.createRadialGradient(cx, cy, R * 0.1, cx, cy, R * 1.45);
    glow.addColorStop(0, `rgba(255, 82, 64, ${0.42 + lv * 0.3})`);
    glow.addColorStop(0.55, 'rgba(255, 60, 48, 0.12)');
    glow.addColorStop(1, 'rgba(255, 60, 48, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);
    const ca = Math.cos(angle), sa = Math.sin(angle), ct = Math.cos(0.42), st = Math.sin(0.42);
    const dot = Math.max(0.7, R / 70);
    for (const [x, y, z] of pts) {
      const x1 = x * ca - z * sa, z1 = x * sa + z * ca;
      const y1 = y * ct - z1 * st, z2 = y * st + z1 * ct;
      const wob = 1 + lv * 0.14 * Math.sin(y * 7 + angle * 9);
      const d = (z2 + 1) / 2; // 0 = back, 1 = front
      ctx.fillStyle = `rgba(255, ${(96 + d * 110) | 0}, ${(84 + d * 70) | 0}, ${0.12 + d * 0.88})`;
      ctx.beginPath();
      ctx.arc(cx + x1 * R * wob, cy + y1 * R * wob, dot * (0.45 + d), 0, 6.2832);
      ctx.fill();
    }
    if (!STILL.matches) raf = requestAnimationFrame(frame);
  };
  frame();
  return () => { alive = false; cancelAnimationFrame(raf); };
}
