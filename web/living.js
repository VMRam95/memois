// Matrix's living field (tmf-matrix lab/matrix-kit concept/LivingField.tsx), without React:
// domain-warped noise with contour lines, inked with the --living-* tokens. About 2 kB of WebGL.
// Pauses off screen, in background tabs and with reduced motion (then it paints one still frame).
const FRAGMENT = `
precision mediump float;
uniform vec2 uRes; uniform float uTime; uniform vec2 uPtr;
uniform vec3 uA; uniform vec3 uB; uniform vec3 uC; uniform float uGrain; uniform float uCalm;
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p) { float v = 0.0, a = 0.5; for (int i = 0; i < 5; i++) { v += a * noise(p); p = p * 2.02 + vec2(1.7, 9.2); a *= 0.5; } return v; }
void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  vec2 p = (gl_FragCoord.xy - 0.5 * uRes) / uRes.y;
  float t = uTime * 0.1;
  vec2 q = vec2(fbm(p * 1.3 + vec2(0.0, t)), fbm(p * 1.3 + vec2(5.2, -t)));
  vec2 r = vec2(fbm(p * 1.7 + 3.0 * q + vec2(1.7, 9.2) + t * 0.7), fbm(p * 1.7 + 3.0 * q + vec2(8.3, 2.8) - t * 0.5));
  float f = fbm(p * 1.5 + 3.2 * r);
  float d = length(p - uPtr);
  float glow = exp(-d * d * 3.0) * 0.3;
  vec3 col = mix(uA, uC, smoothstep(0.25, 0.8, f));
  col = mix(col, uB, smoothstep(0.42, 0.95, f * length(r) * 1.3 + glow));
  float iso = 1.0 - smoothstep(0.0, 0.03, abs(fract(f * 9.0 + t * 0.6) - 0.5));
  col = mix(col, uB, iso * (0.2 + glow * 0.6) * smoothstep(0.2, 0.7, f));
  col = mix(col, mix(uA, col, 0.12 + 0.88 * smoothstep(0.05, 0.7, uv.x)), uCalm);
  col += (hash(gl_FragCoord.xy + fract(uTime)) - 0.5) * uGrain * 0.55;
  gl_FragColor = vec4(col, 1.0);
}`;
const VERTEX = 'attribute vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }';

const rgb = (v) => { const n = parseInt(v.trim().replace('#', ''), 16); return Number.isNaN(n) ? [0, 0, 0] : [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; };

/** `scale`: share of pixels computed (a blurred backdrop needs few). `calm` keeps the left side quiet for text. */
export function living(canvas, { scale = 0.75, calm = 1, speed = 1 } = {}) {
  const gl = canvas.getContext('webgl', { antialias: false, alpha: false, powerPreference: 'low-power' });
  if (!gl) return () => {};
  const shader = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, shader(gl.VERTEX_SHADER, VERTEX));
  gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, FRAGMENT));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return () => {};
  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const at = gl.getAttribLocation(prog, 'p');
  gl.enableVertexAttribArray(at);
  gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
  const u = (n) => gl.getUniformLocation(prog, n);
  const uni = { res: u('uRes'), time: u('uTime'), ptr: u('uPtr'), a: u('uA'), b: u('uB'), c: u('uC'), grain: u('uGrain'), calm: u('uCalm') };
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const start = performance.now();
  const ptr = [0.45, 0.05], target = [0.45, 0.05];
  let frame = 0, visible = true, last = 0, stopped = false;

  const ink = () => {
    const css = getComputedStyle(canvas);
    gl.uniform3fv(uni.a, rgb(css.getPropertyValue('--living-a')));
    gl.uniform3fv(uni.b, rgb(css.getPropertyValue('--living-b')));
    gl.uniform3fv(uni.c, rgb(css.getPropertyValue('--living-c')));
    gl.uniform1f(uni.grain, parseFloat(css.getPropertyValue('--living-grain')) || 0.05);
    gl.uniform1f(uni.calm, calm);
  };
  const resize = () => {
    const k = Math.min(devicePixelRatio, 1.5) * scale;
    const w = Math.max(2, Math.round(canvas.clientWidth * k)), h = Math.max(2, Math.round(canvas.clientHeight * k));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.uniform2f(uni.res, w, h);
  };
  const paint = (now) => {
    ptr[0] += (target[0] - ptr[0]) * 0.06;
    ptr[1] += (target[1] - ptr[1]) * 0.06;
    gl.uniform1f(uni.time, ((now - start) / 1000) * speed + 40);
    gl.uniform2f(uni.ptr, ptr[0], ptr[1]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  const schedule = () => { if (!stopped && !frame && visible && !document.hidden && !reduce.matches) frame = requestAnimationFrame(tick); };
  function tick(now) { frame = 0; if (now - last > 30) { paint(now); last = now; } schedule(); } // ~30 fps is enough for smoke
  const redo = () => { ink(); resize(); paint(performance.now()); schedule(); };
  const move = (e) => {
    const b = canvas.getBoundingClientRect();
    target[0] = (e.clientX - b.left - b.width / 2) / b.height;
    target[1] = (b.height / 2 - (e.clientY - b.top)) / b.height;
  };
  const sized = new ResizeObserver(redo);
  sized.observe(canvas);
  const seen = new IntersectionObserver(([e]) => { visible = e.isIntersecting; schedule(); });
  seen.observe(canvas);
  reduce.addEventListener('change', redo);
  document.addEventListener('visibilitychange', schedule);
  addEventListener('pointermove', move, { passive: true });
  redo();
  return () => {
    stopped = true;
    cancelAnimationFrame(frame);
    sized.disconnect(); seen.disconnect();
    reduce.removeEventListener('change', redo);
    document.removeEventListener('visibilitychange', schedule);
    removeEventListener('pointermove', move);
    gl.getExtension('WEBGL_lose_context')?.loseContext(); // free the GPU context now, not at garbage collection
  };
}
