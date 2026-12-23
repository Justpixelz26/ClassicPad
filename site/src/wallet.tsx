import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { WALLETS, connectWallet, getProvider, type ConnectedWallet, type WalletId } from '../../client/wallet';
interface Ctx { wallet: ConnectedWallet | null; ask(): void; leave(): void }
const C = createContext<Ctx>(null!); export const useWallet = () => useContext(C);
const phone = () => matchMedia('(pointer: coarse)').matches;
export function WalletProvider({ children }: { children: ReactNode }) {
  const [wallet, set] = useState<ConnectedWallet | null>(null); const [error, setError] = useState(''); const [busy, setBusy] = useState<WalletId | null>(null); const box = useRef<HTMLDialogElement>(null);
  const connect = useCallback(async (id: WalletId, silent = false) => { setError(''); if (!silent) setBusy(id); try { const w = await connectWallet(id, { silent, onChange: () => set(null) }); set(w); try { localStorage.setItem('classicpad.wallet', id); } catch { /* private mode */ } box.current?.close(); } catch (e) { if (!silent) setError((e as Error).message); } finally { setBusy(null); } }, []);
  useEffect(() => { let id: string | null = null; try { id = localStorage.getItem('classicpad.wallet'); } catch { /* private mode */ } if (id) { const t = setTimeout(() => { if (getProvider(id as WalletId)) void connect(id as WalletId, true); }, 400); return () => clearTimeout(t); } }, [connect]);
  const here = encodeURIComponent(location.href); const ref = encodeURIComponent(location.origin);
  const deep: Record<WalletId, string> = { phantom: `https://phantom.app/ul/browse/${here}?ref=${ref}`, solflare: `https://solflare.com/ul/v1/browse/${here}?ref=${ref}`, backpack: 'https://backpack.app/downloads' };
  return <C.Provider value={{ wallet, ask: () => { setError(''); box.current?.showModal(); }, leave: () => { void wallet?.disconnect(); set(null); try { localStorage.removeItem('classicpad.wallet'); } catch { /* private mode */ } } }}>
    {children}
    <dialog ref={box} aria-labelledby="wallet-title" onClick={(e) => { if (e.target === box.current) box.current?.close(); }}>
      <h2 id="wallet-title">Connect a wallet</h2><p className="muted">ClassicPad only sees your address. You approve every transaction in your wallet.</p>
      <div className="wallets">{WALLETS.map((w) => getProvider(w.id) ? <button key={w.id} className="btn" disabled={!!busy} onClick={() => connect(w.id)}>{busy === w.id ? 'Check your wallet' : w.name}</button> : <a key={w.id} className="btn quiet" href={phone() ? deep[w.id] : w.installUrl} target={phone() ? undefined : '_blank'} rel="noopener">{phone() ? `Open in ${w.name}` : `Install ${w.name}`}</a>)}</div>
      {error && <p className="field-error" role="alert">{error}</p>}<form method="dialog"><button className="link">Close</button></form>
    </dialog>
  </C.Provider>;
}
export function WalletButton({ className = 'btn dark' }: { className?: string }) { const { wallet, ask, leave } = useWallet(); return wallet ? <button className={className} onClick={leave} title={`${wallet.address}. Press to disconnect.`}>Disconnect {wallet.address.slice(0, 4)}…{wallet.address.slice(-4)}</button> : <button className={className} onClick={ask}>Connect wallet</button>; }
