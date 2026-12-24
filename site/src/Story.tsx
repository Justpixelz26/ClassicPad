// The hero does not end: the stone lifts off its island, turns into a coin, parts into the two halves of a creator fee, and one half burns.
import { useEffect, useRef, useState } from 'react';
import { drawCoin, ease, fit, span } from './coin';
import { Go, api, num, useApi } from './lib';

const quiet = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const STEPS = [
  { title: 'Every trade pays a creator fee', body: 'Coins on ClassicPad are paired with SOLC, so Pump.fun pays that fee in SOLC.' },
  { title: 'It splits down the middle', body: 'The split is written into the launch itself. Once a coin exists, nobody can change it, including us.' },
  { title: 'One half is burned', body: 'That SOLC leaves the supply for good, and every burn can be checked on Solana.' },
];
function Offer() { return <div className="offer"><h1>Every launch supports the original.</h1><p>Launch tokens paired with SOLC, with 50% of creator fees burned as SOLC, automatically and permanently.</p><div className="buttons"><Go to="/launch" className="btn dark">Launch a coin</Go><Go to="/explore" className="btn paper">Explore ecosystem</Go></div></div>; }
/** The stone is its own layer. These boxes say where it stands in each picture, so it can be set down exactly there. */
const SCENES = { wide: { w: 2400, h: 1350, ax: 0.86, ay: 0.62, x: 1463, y: 450, bw: 593, bh: 625 }, tall: { w: 1100, h: 2000, ax: 0.5, ay: 1, x: 284, y: 1044, bw: 552, bh: 633 } };
function standing(w: number, h: number) { const a = w >= 800 ? SCENES.wide : SCENES.tall, s = Math.max(w / a.w, h / a.h); return { x: (w - a.w * s) * a.ax + a.x * s, y: (h - a.h * s) * a.ay + a.y * s, w: a.bw * s, h: a.bh * s }; }
const Stone = () => <picture><source media="(max-width: 799px)" srcSet="/stone-m.webp" /><img className="stone" src="/stone.webp" alt="The ClassicPad CP, carved in stone" /></picture>;
const Art = () => <picture><source media="(max-width: 799px)" srcSet="/landscape-m.webp" /><img className="scene" src="/landscape.webp" alt="An engraved rock island with pines, in a lake below mountains" /></picture>;

function Burned() { const b = useApi(() => api.burns(), 'burns', 60_000).data; return <p className="burned-so-far">{b && b.burnCount > 0 ? <><b>{num(b.burned.ui)}</b> SOLC burned so far</> : <><b>Gone</b> for good</>}</p>; }

function Still() { // for people who prefer less motion: the same story as three finished pictures
  const refs = useRef<(HTMLCanvasElement | null)[]>([]); const hero = useRef<HTMLElement>(null);
  useEffect(() => { const draw = () => { const el = hero.current, stone = el?.querySelector<HTMLElement>('.stone'); if (el && stone) { const b = standing(el.clientWidth, el.clientHeight); stone.style.cssText = `width:${b.w}px;height:${b.h}px;transform:translate(${b.x}px,${b.y}px)`; } refs.current.forEach((el, i) => { if (!el) return; const { c, w, h } = fit(el); drawCoin(c, { cx: w / 2, cy: h / 2, r: Math.min(w * 0.27, h * 0.42), turn: 1, split: i ? 0.55 : 0, burn: i === 2 ? 0.62 : 0, fill: '#f5f5f0' }); }); }; draw(); addEventListener('resize', draw); return () => removeEventListener('resize', draw); }, []);
  return <><section className="hero still" ref={hero}><Art /><Stone /><Offer /></section><section className="wrap still-steps">{STEPS.map((s, i) => <div key={s.title}><canvas ref={(e) => { refs.current[i] = e; }} aria-hidden="true" /><h2>{s.title}</h2><p>{s.body}</p></div>)}<Burned /></section></>;
}

export function Story() {
  const [still] = useState(quiet); const root = useRef<HTMLElement>(null); const stage = useRef<HTMLDivElement>(null); const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (still) return; const el = root.current!, st = stage.current!, cv = canvas.current!; const $ = (q: string) => st.querySelector<HTMLElement>(q)!; const scene = $('.scene'), veil = $('.veil'), offer = $('.offer'), stone = $('.stone'), left = $('.half-left'), right = $('.half-right'), ash = $('.ash'); const steps = [...st.querySelectorAll<HTMLElement>('.step')];
    let now = -1, raf = 0, last = 0; const want = () => { const r = el.getBoundingClientRect(); return Math.min(1, Math.max(0, -r.top / Math.max(1, r.height - innerHeight))); };
    const paint = (p: number) => {
      const w = st.clientWidth, h = st.clientHeight, wide = w >= 800; const mv = ease(span(p, 0.03, 0.3));
      const r1 = wide ? Math.min(w * 0.16, h * 0.28) : Math.min(w * 0.27, h * 0.19); const b = standing(w, h), r0 = b.h * 0.5, r = r0 + (r1 - r0) * mv;
      const x0 = b.x + b.w / 2, y0 = b.y + b.h / 2, x1 = w * 0.5, y1 = wide ? h * 0.41 : h * 0.36; const cx = x0 + (x1 - x0) * mv, cy = y0 + (y1 - y0) * mv - Math.sin(mv * Math.PI) * h * 0.04;
      const flip = ease(span(p, 0.08, 0.32)) * Math.PI; const face = Math.cos(flip); const split = ease(span(p, 0.45, 0.62)), burn = span(p, 0.68, 0.97);
      scene.style.transform = `translate3d(0,${mv * 9}%,0) scale(${1 + mv * 0.16})`; veil.style.opacity = String(ease(span(p, 0.1, 0.33))); const out = span(p, 0.02, 0.13); offer.style.opacity = String(1 - out); offer.style.transform = `translate3d(0,${-out * 36}px,0)`; offer.style.visibility = out >= 1 ? 'hidden' : 'visible';
      const k = r / r0; stone.style.width = `${b.w}px`; stone.style.height = `${b.h}px`; stone.style.transform = `translate3d(${cx - b.w / 2}px,${cy - b.h / 2}px,0) scale(${k * Math.max(0, face)},${k})`; stone.style.visibility = face > 0.004 ? 'visible' : 'hidden';
      const { c } = fit(cv); if (face <= 0.004) drawCoin(c, { cx, cy, r, turn: Math.max(0.01, -face), split, burn, fill: '#f5f5f0' });
      const show = [span(p, 0.3, 0.36) * (1 - span(p, 0.44, 0.48)), span(p, 0.5, 0.56) * (1 - span(p, 0.66, 0.7)), span(p, 0.72, 0.78)]; steps.forEach((s, i) => { s.style.opacity = String(show[i]); s.style.visibility = show[i] > 0.01 ? 'visible' : 'hidden'; });
      const lab = span(p, 0.54, 0.62); for (const [n, s] of [[left, -1], [right, 1]] as const) { n.style.opacity = String(lab); n.style.transform = wide ? `translate3d(${cx + s * r * 1.78}px,${cy}px,0) translate(${s < 0 ? -100 : 0}%,-50%)` : `translate3d(${cx + s * r * 1.12}px,${cy + r * 1.12}px,0) translateX(-50%)`; }
      const gone = span(p, 0.88, 0.96); ash.style.opacity = String(gone); ash.style.transform = `translate3d(${cx + r * (wide ? 0.66 : 0.62)}px,${cy}px,0) translateY(-50%)`; ash.style.width = `${r * (wide ? 1.06 : 1.2)}px`;
    };
    const tick = (t: number) => { const dt = Math.min(64, t - last || 16); last = t; const to = want(); now = now < 0 ? to : now + (to - now) * (1 - Math.exp(-dt / 70)); if (Math.abs(to - now) < 0.0004) now = to; paint(now); raf = now === to ? 0 : requestAnimationFrame(tick); };
    const kick = () => { if (!raf) { last = performance.now(); raf = requestAnimationFrame(tick); } }; const size = () => { now = want(); paint(now); };
    size(); addEventListener('scroll', kick, { passive: true }); addEventListener('resize', size); return () => { cancelAnimationFrame(raf); removeEventListener('scroll', kick); removeEventListener('resize', size); };
  }, [still]);
  if (still) return <Still />;
  return <section className="story" ref={root}><div className="stage" ref={stage}>
    <Art /><div className="veil" /><canvas ref={canvas} aria-hidden="true" /><Stone /><Offer />
    <span className="half half-left"><b>50%</b> to the coin's creator</span><span className="half half-right"><b>50%</b> burned as SOLC</span>
    <div className="ash"><Burned /></div><div className="steps">{STEPS.map((s, i) => <div className="step" key={s.title}><h2>{s.title}</h2><p>{s.body}</p></div>)}</div>
  </div></section>;
}
