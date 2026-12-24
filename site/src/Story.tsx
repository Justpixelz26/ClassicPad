// The hero does not end: the stone lifts off its island, turns all the way round, parts into the two halves of a creator fee, and one half burns.
import { useEffect, useRef, useState } from 'react';
import { Stone3D } from './stone3d';
import { Go, api, num, useApi } from './lib';

const clamp = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v); const ease = (v: number) => { v = clamp(v); return v * v * (3 - 2 * v); }; const span = (p: number, a: number, b: number) => clamp((p - a) / (b - a));
const quiet = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const STEPS = [
  { title: 'Every trade pays a creator fee', body: 'Coins on ClassicPad are paired with SOLC, so Pump.fun pays that fee in SOLC.' },
  { title: 'It splits down the middle', body: 'The split is written into the launch itself. Once a coin exists, nobody can change it, including us.' },
  { title: 'One half is burned', body: 'That SOLC leaves the supply for good, and every burn can be checked on Solana.' },
];
function Offer() { return <div className="offer"><h1>Every launch supports the original.</h1><p>Launch tokens paired with SOLC, with 50% of creator fees burned as SOLC, automatically and permanently.</p><div className="buttons"><Go to="/launch" className="btn dark">Launch a coin</Go><Go to="/explore" className="btn paper">Explore ecosystem</Go></div></div>; }
/** The stone is its own layer. These say where it stands in each picture and how that picture was seen, so the picture and the 3D stone line up. */
const SCENES = { wide: { w: 2400, h: 1350, ax: 0.86, ay: 0.62, x: 1463, y: 450, bw: 593, bh: 625, eye: 1416, level: 891, lookX: 0.375, yaw: -38 }, tall: { w: 1100, h: 2000, ax: 0.5, ay: 1, x: 284, y: 1044, bw: 552, bh: 633, eye: 1430, level: 1490, lookX: 0, yaw: -20 } };
const LOOK_Y = 0.0872;
function standing(w: number, h: number) {
  const a = w >= 800 ? SCENES.wide : SCENES.tall, s = Math.max(w / a.w, h / a.h), ox = (w - a.w * s) * a.ax, oy = (h - a.h * s) * a.ay;
  return { x: ox + a.x * s, y: oy + a.y * s, w: a.bw * s, h: a.bh * s, cx: ox + (a.w / 2 + a.eye * a.lookX) * s, cy: oy + (a.level - a.eye * LOOK_Y) * s, k: (a.eye * s) / 1302, lookX: a.lookX, yaw: (a.yaw * Math.PI) / 180 };
}
const Stone = () => <picture><source media="(max-width: 799px)" srcSet="/stone-m.webp" /><img className="stone" src="/stone.webp" alt="The ClassicPad CP, carved in stone" /></picture>;
const Art = () => <picture><source media="(max-width: 799px)" srcSet="/landscape-m.webp" /><img className="scene" src="/landscape.webp" alt="An engraved rock island with pines, in a lake below mountains" /></picture>;

function Burned() { const b = useApi(() => api.burns(), 'burns', 60_000).data; return <p className="burned-so-far">{b && b.burnCount > 0 ? <><b>{num(b.burned.ui)}</b> SOLC burned so far</> : <><b>Gone</b> for good</>}</p>; }

function Still() { // for people who prefer less motion: the same story as three finished pictures
  const refs = useRef<(HTMLCanvasElement | null)[]>([]); const hero = useRef<HTMLElement>(null); const [flat, setFlat] = useState(false);
  useEffect(() => {
    let gone = false, stone: Stone3D | null = null; const off = document.createElement('canvas'); off.style.cssText = 'position:fixed;left:-9999px;top:0;width:360px;height:240px;visibility:hidden'; document.body.append(off);
    const draw = () => { const el = hero.current, img = el?.querySelector<HTMLElement>('.stone'); if (el && img) { const b = standing(el.clientWidth, el.clientHeight); img.style.cssText = `width:${b.w}px;height:${b.h}px;transform:translate(${b.x}px,${b.y}px)`; } };
    const pictures = () => { if (!stone) return; refs.current.forEach((el, i) => { if (!el) return; const d = Math.min(2, devicePixelRatio || 1); el.width = 360 * d; el.height = 240 * d; stone!.draw({ cx: 180, cy: 120, k: i ? 0.3 : 0.36, lookX: 0, lookY: 0, yaw: i ? 0 : -0.42, pitch: 0, split: i ? 1 : 0, burn: i === 2 ? 0.5 : 0 }); el.getContext('2d')!.drawImage(off, 0, 0); }); };
    draw(); addEventListener('resize', draw); void Stone3D.make(off).then((s) => { if (gone) return s?.dispose(); if (!s) return setFlat(true); stone = s; pictures(); });
    return () => { gone = true; removeEventListener('resize', draw); stone?.dispose(); off.remove(); };
  }, []);
  return <><section className="hero still" ref={hero}><Art /><Stone /><Offer /></section><section className="wrap still-steps">{STEPS.map((s, i) => <div key={s.title}>{!flat && <canvas ref={(e) => { refs.current[i] = e; }} aria-hidden="true" />}<h2>{s.title}</h2><p>{s.body}</p></div>)}<Burned /></section></>;
}

export function Story() {
  const [still] = useState(quiet); const root = useRef<HTMLElement>(null); const stage = useRef<HTMLDivElement>(null); const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (still) return; const el = root.current!, st = stage.current!, cv = canvas.current!; const $ = (q: string) => st.querySelector<HTMLElement>(q)!; const scene = $('.scene'), veil = $('.veil'), offer = $('.offer'), stone = $('.stone'), left = $('.half-left'), right = $('.half-right'), ash = $('.ash'); const steps = [...st.querySelectorAll<HTMLElement>('.step')];
    let now = -1, raf = 0, last = 0, solid: Stone3D | null = null, gone = false; const want = () => { const r = el.getBoundingClientRect(); return Math.min(1, Math.max(0, -r.top / Math.max(1, r.height - innerHeight))); };
    const paint = (p: number) => {
      const w = st.clientWidth, h = st.clientHeight, wide = w >= 800; const mv = ease(span(p, 0.03, 0.3)); const b = standing(w, h);
      const r0 = b.k * 280, r1 = wide ? Math.min(w * 0.16, h * 0.27) : Math.min(w * 0.27, h * 0.18), r = r0 + (r1 - r0) * mv; const x1 = w * 0.5, y1 = wide ? h * 0.41 : h * 0.36; const cx = b.cx + (x1 - b.cx) * mv, cy = b.cy + (y1 - b.cy) * mv - Math.sin(mv * Math.PI) * h * 0.04;
      const turn = ease(span(p, 0.04, 0.38)), settle = ease(span(p, 0.36, 0.52)); const split = ease(span(p, 0.46, 0.62)), burn = span(p, 0.68, 0.97);
      scene.style.transform = `translate3d(0,${mv * 9}%,0) scale(${1 + mv * 0.16})`; veil.style.opacity = String(ease(span(p, 0.1, 0.33))); const out = span(p, 0.02, 0.13); offer.style.opacity = String(1 - out); offer.style.transform = `translate3d(0,${-out * 36}px,0)`; offer.style.visibility = out >= 1 ? 'hidden' : 'visible';
      if (solid) solid.draw({ cx, cy, k: r / 280, lookX: b.lookX * (1 - mv), lookY: LOOK_Y * (1 - mv), yaw: b.yaw + (Math.PI * 2 - 0.4 - b.yaw) * turn + 0.4 * settle, pitch: Math.sin(turn * Math.PI) * 0.16, split, burn });
      else { stone.style.width = `${b.w}px`; stone.style.height = `${b.h}px`; stone.style.transform = `translate3d(${b.x + (x1 - b.x - b.w / 2) * mv}px,${b.y + (y1 - b.y - b.h / 2) * mv}px,0)`; stone.style.clipPath = `inset(0 ${54.4 * burn}% 0 0)`; }
      const show = [span(p, 0.3, 0.36) * (1 - span(p, 0.44, 0.48)), span(p, 0.5, 0.56) * (1 - span(p, 0.66, 0.7)), span(p, 0.72, 0.78)]; steps.forEach((s, i) => { s.style.opacity = String(show[i]); s.style.visibility = show[i] > 0.01 ? 'visible' : 'hidden'; });
      const lab = span(p, 0.54, 0.62); for (const [n, s] of [[left, -1], [right, 1]] as const) { n.style.opacity = String(lab); n.style.transform = wide ? `translate3d(${cx + s * r * 1.78}px,${cy}px,0) translate(${s < 0 ? -100 : 0}%,-50%)` : `translate3d(${cx + s * r * 1.12}px,${cy + r * 1.12}px,0) translateX(-50%)`; }
      const gone = span(p, 0.88, 0.96); ash.style.opacity = String(gone); ash.style.transform = `translate3d(${cx + r * (wide ? 0.66 : 0.62)}px,${cy}px,0) translateY(-50%)`; ash.style.width = `${r * (wide ? 1.06 : 1.2)}px`;
    };
    const tick = (t: number) => { const dt = Math.min(64, t - last || 16); last = t; const to = want(); now = now < 0 ? to : now + (to - now) * (1 - Math.exp(-dt / 70)); if (Math.abs(to - now) < 0.0004) now = to; paint(now); raf = now === to ? 0 : requestAnimationFrame(tick); };
    const kick = () => { if (!raf) { last = performance.now(); raf = requestAnimationFrame(tick); } }; const size = () => { now = want(); paint(now); };
    size(); void Stone3D.make(cv).then((s) => { if (gone) return s?.dispose(); if (!s) return; solid = s; cv.addEventListener('webglcontextlost', () => { solid = null; stone.style.visibility = 'visible'; cv.style.visibility = 'hidden'; }); paint(now); stone.style.visibility = 'hidden'; });
    addEventListener('scroll', kick, { passive: true }); addEventListener('resize', size); return () => { gone = true; solid?.dispose(); cancelAnimationFrame(raf); removeEventListener('scroll', kick); removeEventListener('resize', size); };
  }, [still]);
  if (still) return <Still />;
  return <section className="story" ref={root}><div className="stage" ref={stage}>
    <Art /><div className="veil" /><Stone /><canvas ref={canvas} aria-hidden="true" /><Offer />
    <span className="half half-left"><b>50%</b> to the coin's creator</span><span className="half half-right"><b>50%</b> burned as SOLC</span>
    <div className="ash"><Burned /></div><div className="steps">{STEPS.map((s, i) => <div className="step" key={s.title}><h2>{s.title}</h2><p>{s.body}</p></div>)}</div>
  </div></section>;
}
