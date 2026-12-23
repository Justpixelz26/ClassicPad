// The engraved coin that explains the fee split. Every line is drawn here, so it can part in two and burn away line by line.
const INK = '#153d30'; const EMBER = '#a5481f'; const ASH = '#7d8c80';
interface Seg { x0: number; y0: number; x1: number; y1: number; w: number; n: number }
const rnd = (() => { let s = 20261223; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; })();
const SEGS: Seg[] = (() => {
  const out: Seg[] = [];
  const curve = (r: (t: number) => number, n: number, w: number) => { let px = 0, py = 0; for (let i = 0; i <= n; i++) { const t = (i / n) * Math.PI * 2; const q = r(t); const x = Math.sin(t) * q, y = -Math.cos(t) * q; if (i) { if (px * x < -1e-12) { const my = py + ((y - py) * px) / (px - x); out.push({ x0: px, y0: py, x1: 0, y1: my, w, n: rnd() }, { x0: 0, y0: my, x1: x, y1: y, w, n: rnd() }); } else out.push({ x0: px, y0: py, x1: x, y1: y, w, n: rnd() }); } px = x; py = y; } };
  curve(() => 1, 260, 2.6); curve(() => 0.968, 240, 0.9); curve(() => 0.7, 200, 1.5); curve(() => 0.678, 200, 0.7);
  for (let k = 0; k < 10; k++) curve((t) => 0.834 + 0.112 * Math.sin(16 * t + (k / 10) * Math.PI * 2) * (0.82 + 0.18 * Math.cos(32 * t)), 384, 0.75);
  for (let k = 0; k < 9; k++) curve((t) => 0.44 + 0.2 * Math.sin(12 * t + (k / 9) * Math.PI * 2) + 0.024 * Math.sin(24 * t), 300, 0.7);
  for (let r = 0.04; r < 0.235; r += 0.024) curve(() => r, 60, 0.7);
  return out;
})();
const clamp = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v); export const ease = (v: number) => { v = clamp(v); return v * v * (3 - 2 * v); }; export const span = (p: number, a: number, b: number) => clamp((p - a) / (b - a));

export interface CoinState { cx: number; cy: number; r: number; /** 1 facing us, 0 edge-on */ turn: number; /** 0 whole, 1 apart */ split: number; /** 0 to 1 */ burn: number; fill: string }
export function drawCoin(c: CanvasRenderingContext2D, s: CoinState) {
  const gap = s.split * s.r * 0.62; const { r } = s;
  c.save(); c.translate(s.cx, s.cy); c.lineCap = 'round';
  for (const side of [-1, 1]) {
    const burn = side > 0 ? s.burn : 0; c.save(); c.translate(side * gap, 0); c.scale(Math.max(0.004, s.turn), 1);
    if (burn < 0.02) { c.beginPath(); c.arc(0, 0, r, side > 0 ? -Math.PI / 2 : Math.PI / 2, side > 0 ? Math.PI / 2 : Math.PI * 1.5); c.fillStyle = s.fill; c.fill(); }
    const groups = new Map<number, Path2D>(); const loose: [number, Path2D, boolean][] = [0, 1, 2, 3].map((i) => [1 - (i + 0.5) / 4, new Path2D(), i === 0]);
    for (const g of SEGS) {
      const mx = (g.x0 + g.x1) / 2; if (mx < 0 !== side < 0) continue;
      const when = 0.78 * (1 - (mx * 0.62 + ((g.y0 + g.y1) / 2) * 0.5 + 0.5) / 1.3) + 0.22 * g.n; const t = burn ? (burn * 1.3 - when) / 0.3 : 0;
      if (t >= 1) continue;
      if (t <= 0) { let p = groups.get(g.w); if (!p) groups.set(g.w, (p = new Path2D())); p.moveTo(g.x0 * r, g.y0 * r); p.lineTo(g.x1 * r, g.y1 * r); continue; }
      const k = 1 - t * 0.75; const dx = (Math.sin(g.n * 40 + t * 3) * 0.1 * t + 0.1 * t) * r, dy = -t * t * (0.3 + 0.35 * g.n) * r; const hx = ((g.x1 - g.x0) / 2) * k * r, hy = ((g.y1 - g.y0) / 2) * k * r; const x = mx * r + dx, y = ((g.y0 + g.y1) / 2) * r + dy; const b = loose[Math.min(3, Math.floor(t * 4))][1]; b.moveTo(x - hx, y - hy); b.lineTo(x + hx, y + hy);
    }
    const scale = Math.max(0.62, r / 250); c.strokeStyle = INK; for (const [w, p] of groups) { c.lineWidth = w * scale; c.stroke(p); }
    for (const [a, p, hot] of loose) { c.globalAlpha = a; c.strokeStyle = hot ? EMBER : ASH; c.lineWidth = 1.25 * scale; c.stroke(p); } c.globalAlpha = 1;
    if (s.split > 0.01 && burn < 0.35) { c.globalAlpha = s.split * (1 - burn / 0.35); c.strokeStyle = INK; c.lineWidth = 1.6 * scale; c.beginPath(); c.moveTo(0, -r); c.lineTo(0, r); c.stroke(); c.globalAlpha = 1; }
    c.restore();
  }
  c.restore();
}
export function fit(canvas: HTMLCanvasElement): { c: CanvasRenderingContext2D; w: number; h: number } { const d = Math.min(2, devicePixelRatio || 1); const w = canvas.clientWidth, h = canvas.clientHeight; if (canvas.width !== Math.round(w * d) || canvas.height !== Math.round(h * d)) { canvas.width = Math.round(w * d); canvas.height = Math.round(h * d); } const c = canvas.getContext('2d')!; c.setTransform(d, 0, 0, d, 0, 0); c.clearRect(0, 0, w, h); return { c, w, h }; }
