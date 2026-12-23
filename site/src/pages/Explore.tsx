import { useEffect, useState } from 'react';
import type { TokenFilter, TokenSort } from '../../../shared/api-types'; import { CoinTable } from '../parts'; import { Go, api, useApi } from '../lib';
const TABS: { label: string; sort: TokenSort; filter: TokenFilter; none: string }[] = [{ label: 'New', sort: 'newest', filter: 'all', none: 'No coins yet. Yours could be the first.' }, { label: 'Trending', sort: 'trending', filter: 'all', none: 'Nothing is trading yet.' }, { label: 'Graduated', sort: 'volume', filter: 'graduated', none: 'No coin has graduated to PumpSwap yet.' }];
export default function Explore() {
  const [tab, setTab] = useState(0); const [text, setText] = useState(''); const [q, setQ] = useState(''); const [n, setN] = useState(24); useEffect(() => { const t = setTimeout(() => setQ(text.trim()), 300); return () => clearTimeout(t); }, [text]); const t = TABS[tab];
  const r = useApi(() => api.tokens({ sort: t.sort, filter: t.filter, search: q || undefined, limit: n }), `${tab}|${q}|${n}`, 30_000);
  return <div className="page"><h1>Explore coins</h1><p className="lede">Every coin here is paired with SOLC. A SOLC burned figure means its split was read back from Solana.</p>
    <div className="tools"><div className="tabs" role="group" aria-label="Show">{TABS.map((x, i) => <button key={x.label} aria-pressed={i === tab} onClick={() => { setTab(i); setN(24); }}>{x.label}</button>)}</div><input type="search" aria-label="Search by name, ticker or address" placeholder="Name, ticker or address" value={text} onChange={(e) => setText(e.target.value)} /></div>
    {r.data ? r.data.tokens.length ? <><CoinTable tokens={r.data.tokens} />{r.data.total > n && n < 96 && <button className="btn" onClick={() => setN(n + 24)}>Show more</button>}</> : <div className="empty first"><p>{q ? `Nothing matches "${q}".` : t.none}</p>{!q && <Go to="/launch" className="btn dark">Launch a coin</Go>}</div> : <p className="empty">{r.error ?? 'Loading coins'}</p>}</div>;
}
