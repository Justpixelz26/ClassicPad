import { Suspense, lazy, useEffect, useState } from 'react';
import { CPAD_MINT, MARK, MARK_LIGHT, SOLC_MINT, X_HANDLE } from './config';
import { Address, Copy, Go, useRoute } from './lib';
import { Home } from './pages/Home';
import { WalletButton, WalletProvider } from './wallet';
const Launch = lazy(() => import('./pages/Launch')); const Explore = lazy(() => import('./pages/Explore')); const Coin = lazy(() => import('./pages/Coin')); const Burns = lazy(() => import('./pages/Burns'));
const NAV: [string, string][] = [['/explore', 'Explore'], ['/burns', 'Burns'], ['/launch', 'Launch']];

export function App() {
  const path = useRoute(); const [open, setOpen] = useState(false); useEffect(() => { setOpen(false); document.title = ({ '/launch': 'Launch a coin', '/explore': 'Explore coins', '/burns': 'SOLC burns' } as Record<string, string>)[path] ? `${({ '/launch': 'Launch a coin', '/explore': 'Explore coins', '/burns': 'SOLC burns' } as Record<string, string>)[path]} | ClassicPad` : 'ClassicPad: every launch supports the original'; }, [path]);
  const coin = /^\/coin\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(path)?.[1];
  return <WalletProvider>
    <a className="skip" href="#main">Skip to content</a>
    <header className={`head${path === '/' ? ' over' : ''}`}><div className="wrap head-inner">
      <Go to="/" className="brand" aria-label="ClassicPad home"><img src={MARK} alt="" width={34} height={34} />ClassicPad</Go>
      <nav className="mainnav" aria-label="Main">{NAV.map(([to, label]) => <Go key={to} to={to} aria-current={path === to ? 'page' : undefined}>{label}</Go>)}</nav>
      <div className="head-actions"><WalletButton className="btn small wide-only" /><Go to="/launch" className="btn dark small">Launch a coin</Go><button className="menu-toggle" aria-expanded={open} aria-controls="menu" onClick={() => setOpen(!open)}>{open ? 'Close' : 'Menu'}</button></div>
    </div>{open && <nav className="menu" id="menu" aria-label="Menu"><Go to="/">Home</Go>{NAV.map(([to, label]) => <Go key={to} to={to}>{label}</Go>)}<WalletButton className="btn" /></nav>}</header>
    {CPAD_MINT && <div className="strip"><div className="wrap strip-inner"><b>CPAD</b><Address value={CPAD_MINT} /><span className="strip-links"><Copy text={CPAD_MINT} label="Copy address" /><a className="link" href={`https://solscan.io/token/${CPAD_MINT}`} target="_blank" rel="noopener">Solscan</a></span></div></div>}
    <main id="main" tabIndex={-1}><Suspense fallback={<div className="page loading" aria-busy="true">Loading</div>}>
      {path === '/' ? <Home /> : path === '/launch' ? <Launch /> : path === '/explore' ? <Explore /> : path === '/burns' ? <Burns /> : coin ? <Coin mint={coin} key={coin} /> : <div className="page"><h1>Page not found</h1><p className="lede">That address does not exist on ClassicPad.</p><Go to="/" className="btn dark">Go to the home page</Go></div>}
    </Suspense></main>
    <footer><div className="wrap foot"><div><Go to="/" className="brand"><img src={MARK_LIGHT} alt="" width={34} height={34} />ClassicPad</Go><p>ClassicPad is an independent project built on Pump.fun and Solana Classic. Coins launched here are not reviewed and can lose all their value.</p></div>
      <div className="foot-links"><Go to="/explore">Explore</Go><Go to="/burns">Burns</Go><Go to="/launch">Launch</Go><a href="https://solanaclassic.io" target="_blank" rel="noopener">Solana Classic</a>{X_HANDLE && <a href={`https://x.com/${X_HANDLE}`} target="_blank" rel="noopener">X</a>}</div>
      <div className="foot-mint"><span>SOLC token address</span><Address value={SOLC_MINT} /><Copy text={SOLC_MINT} /></div></div></footer>
  </WalletProvider>;
}
