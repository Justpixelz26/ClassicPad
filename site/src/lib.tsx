import { useCallback, useEffect, useRef, useState, type AnchorHTMLAttributes, type ReactNode } from 'react';
import { createApi, type ClassicPadError } from '../../client/api';
import type { TokenAmount } from '../../shared/api-types';
export const api = createApi();

// ---- routing: real addresses, no library
export const go = (to: string) => { if (to !== location.pathname + location.search) history.pushState(null, '', to); dispatchEvent(new Event('route')); window.scrollTo({ top: 0, behavior: 'instant' }); };
export function useRoute() { const [p, set] = useState(location.pathname); useEffect(() => { const f = () => set(location.pathname); addEventListener('popstate', f); addEventListener('route', f); return () => { removeEventListener('popstate', f); removeEventListener('route', f); }; }, []); return p; }
export const Go = ({ to, ...p }: { to: string } & AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...p} href={to} onClick={(e) => { p.onClick?.(e); if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return; e.preventDefault(); go(to); }} />;

// ---- data
export interface Loaded<T> { data: T | null; error: string | null; reload(): void }
export function useApi<T>(load: () => Promise<T>, key: string, everyMs = 0): Loaded<T> {
  const [s, set] = useState<{ key: string; data: T | null; error: string | null }>({ key, data: null, error: null }); const fn = useRef(load); fn.current = load;
  const run = useCallback(() => { fn.current().then((data) => set({ key, data, error: null }), (e: ClassicPadError) => set((o) => ({ key, data: o.key === key ? o.data : null, error: e.message }))); }, [key]);
  useEffect(() => { run(); if (!everyMs) return; const t = setInterval(() => { if (!document.hidden) run(); }, everyMs); return () => clearInterval(t); }, [run, everyMs]);
  return { data: s.key === key ? s.data : null, error: s.key === key ? s.error : null, reload: run };
}

// ---- words and numbers
const nf = (o: Intl.NumberFormatOptions) => new Intl.NumberFormat('en-US', o);
export function num(v: number | null | undefined, digits = 2): string { if (v == null || !Number.isFinite(v)) return 'Unknown'; const a = Math.abs(v); if (a >= 1e6) return nf({ notation: 'compact', maximumFractionDigits: 2 }).format(v); if (a >= 1000) return nf({ maximumFractionDigits: 0 }).format(v); if (a === 0) return '0'; if (a < 0.01) return nf({ maximumSignificantDigits: 3 }).format(v); return nf({ maximumFractionDigits: digits }).format(v); }
export const usd = (v: number | null | undefined) => (v == null ? 'Unknown' : v !== 0 && Math.abs(v) < 0.01 ? `$${nf({ maximumSignificantDigits: 3 }).format(v)}` : `$${num(v)}`);
/** Dollars when the price is known, otherwise the same value in SOLC. */
export const worth = (dollars: number | null | undefined, solc: number | null | undefined) => (dollars == null && solc != null ? `${num(solc, 6)} SOLC` : usd(dollars));
export const amt = (a: TokenAmount) => `${num(a.ui, 4)} ${a.symbol}`;
export const pct = (v: number | null | undefined) => (v == null ? 'Unknown' : `${v > 0 ? '+' : ''}${nf({ maximumFractionDigits: 1 }).format(v)}%`);
export function ago(iso: string): string { const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000); if (s < 60) return 'just now'; if (s < 3600) return `${Math.floor(s / 60)} min ago`; if (s < 86400) return `${Math.floor(s / 3600)} h ago`; return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }); }
export const stamp = (iso: string) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
/** "1.5" with 9 decimals -> "1500000000", without floating point. */
export function toBase(text: string, decimals: number): string | null { const m = /^(\d{0,12})(?:\.(\d*))?$/.exec(text.trim()); if (!m || (!m[1] && !m[2]) || (m[2] ?? '').length > decimals) return null; const v = BigInt((m[1] || '0') + (m[2] ?? '').padEnd(decimals, '0')); return v > 0n ? v.toString() : null; }

export function Copy({ text, label = 'Copy' }: { text: string; label?: string }) { const [done, set] = useState(false); return <button type="button" className="link" onClick={async () => { try { await navigator.clipboard.writeText(text); set(true); setTimeout(() => set(false), 1600); } catch { getSelection()?.selectAllChildren(document.getElementById(`ca-${text}`)!); } }} aria-live="polite">{done ? 'Copied' : label}</button>; }
export const Address = ({ value }: { value: string }) => <span className="mono address" id={`ca-${value}`}>{value}</span>;
export const Note = ({ children, tone }: { children: ReactNode; tone?: 'bad' }) => <p className={`note-box${tone ? ' bad' : ''}`} role={tone ? 'alert' : undefined}>{children}</p>;
