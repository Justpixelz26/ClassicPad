// The complete launch flow for a frontend: prepare, independently check, sign, submit, track, recover.
import { Keypair, VersionedTransaction } from '@solana/web3.js';
import { base64ToBytes, bytesEqual, bytesToBase64 } from '../shared/encoding.js';
import { checkLaunchTransaction } from '../shared/pump.js';
import type { BuildResponse, DevBuyRequest, LaunchKind, LaunchProgress, PrepareResponse, TokenInput, TradeStatusResponse } from '../shared/api-types.js';
import { ClassicPadError, type ClassicPadApi } from './api.js';
import { checkBuiltTrade, checkSignedTrade } from './trade.js';
import type { ConnectedWallet } from './wallet.js';

export interface LaunchSession { prepared: PrepareResponse; wallet: string; mint: Keypair }
export interface StoredLaunch { launchId: string; mint: string; name: string; ticker: string; savedAt: number }
const KEY = 'classicpad.launch';
const store = (s: StoredLaunch | null) => { try { if (s) localStorage.setItem(KEY, JSON.stringify(s)); else localStorage.removeItem(KEY); } catch { /* private mode */ } };
/** A launch this browser started and did not finish. Holds no keys. Call api.progress(launchId) with it. */
export function loadInterrupted(): StoredLaunch | null { try { const s = JSON.parse(localStorage.getItem(KEY) ?? 'null'); return s && typeof s.launchId === 'string' && Date.now() - s.savedAt < 48 * 3600_000 ? s : null; } catch { return null; } }
export const clearInterrupted = () => store(null);

export async function startLaunch(api: ClassicPadApi, wallet: string, token: TokenInput, image: string, kind: LaunchKind = 'community'): Promise<LaunchSession> {
  const mint = Keypair.generate(); // the coin's address key; it stays in this tab and is only needed to create the coin
  const prepared = await api.prepare({ wallet, token, image, kind });
  store({ launchId: prepared.launchId, mint: mint.publicKey.toBase58(), name: prepared.token.name, ticker: prepared.token.ticker, savedAt: Date.now() });
  return { prepared, wallet, mint };
}

/** Builds the transaction(s) and proves they are the expected ones. Show `built.fees` (and `built.devBuy.quote`) to the user next. */
export async function buildLaunch(api: ClassicPadApi, s: LaunchSession, devBuy?: DevBuyRequest, expected?: { wallet: string | null }): Promise<{ built: BuildResponse; tx: VersionedTransaction }> {
  const mint = s.mint.publicKey.toBase58();
  const built = await api.build({ launchId: s.prepared.launchId, mint, ...(devBuy ? { devBuy } : {}) });
  const tx = VersionedTransaction.deserialize(base64ToBytes(built.transaction));
  const refused = checkLaunchTransaction(tx, { wallet: s.wallet, mint, name: s.prepared.token.name, ticker: s.prepared.token.ticker, metadataUri: s.prepared.metadataUri, burnWallet: built.split.burnWallet }, built.split.launchTable);
  if (refused) throw new ClassicPadError('transaction_rejected', `${refused} Nothing was signed.`);
  // The burn wallet shown on the site must be the one written into the transaction.
  if (expected?.wallet && built.split.burnWallet !== expected.wallet) throw new ClassicPadError('transaction_rejected', 'The burn wallet does not match the one ClassicPad shows. Nothing was signed.');
  if (devBuy) {
    if (!built.devBuy) throw new ClassicPadError('transaction_rejected', 'The server did not include the first buy. Nothing was signed.');
    checkBuiltTrade(built.devBuy, { wallet: s.wallet, mint, side: 'buy', currency: devBuy.currency, amount: devBuy.amount });
  }
  return { built, tx };
}

/**
 * Signs the launch and the first buy in one wallet prompt, submits the launch, and sends the buy as soon as the coin is
 * live. The buy is never sent if the launch does not land.
 */
export async function signLaunchWithDevBuy(api: ClassicPadApi, s: LaunchSession, wallet: ConnectedWallet, built: BuildResponse, tx: VersionedTransaction,
  onUpdate: (p: LaunchProgress) => void = () => undefined, intervalMs = 1000): Promise<{ launch: LaunchProgress; devBuy: { sent?: TradeStatusResponse; error?: string } }> {
  if (wallet.address !== s.wallet) throw new ClassicPadError('transaction_rejected', 'The connected wallet changed. Start again.');
  if (!wallet.signAllTransactions) throw new ClassicPadError('transaction_rejected', 'This wallet cannot approve two transactions at once. Launch without a first buy, then buy on the coin page.');
  const m1 = tx.message.serialize();
  // Signing the launch with the coin key first makes it unchangeable: wallets leave partly signed transactions alone.
  const locked = VersionedTransaction.deserialize(tx.serialize()); locked.sign([s.mint]);
  const [signed, signedBuy] = await wallet.signAllTransactions([locked, VersionedTransaction.deserialize(base64ToBytes(built.devBuy!.transaction))]);
  if (!bytesEqual(signed.message.serialize(), m1)) throw new ClassicPadError('wallet_modified_transaction', 'Your wallet changed the launch transaction, so nothing was sent. Try again.');
  checkSignedTrade(signedBuy, built.devBuy!.terms);
  signed.sign([s.mint]);
  let p = await api.submit(s.prepared.launchId, bytesToBase64(signed.serialize()));
  onUpdate(p);
  for (let i = 0; i < 60 && !['confirmed', 'verified'].includes(p.state) && p.nextAction === 'wait'; i++) {
    await new Promise((r) => setTimeout(r, intervalMs));
    try { p = await api.progress(s.prepared.launchId); onUpdate(p); } catch { /* keep polling */ }
  }
  if (!['confirmed', 'verified'].includes(p.state)) return { launch: p, devBuy: { error: 'The coin did not land, so the first buy was not sent.' } };
  try { return { launch: p, devBuy: { sent: await api.tradeSend({ transaction: bytesToBase64(signedBuy.serialize()), terms: built.devBuy!.terms }) } }; }
  catch (e) { return { launch: p, devBuy: { error: (e as Error).message } }; }
}

export async function signAndSubmit(api: ClassicPadApi, s: LaunchSession, wallet: ConnectedWallet, tx: VersionedTransaction): Promise<LaunchProgress> {
  if (wallet.address !== s.wallet) throw new ClassicPadError('transaction_rejected', 'The connected wallet changed. Start again.');
  const message = tx.message.serialize();
  let signed = await wallet.signTransaction(VersionedTransaction.deserialize(tx.serialize()));
  if (!bytesEqual(signed.message.serialize(), message)) {
    // Some wallets add their own instructions. Signing with the coin key first makes the message unchangeable.
    const locked = VersionedTransaction.deserialize(tx.serialize()); locked.sign([s.mint]);
    signed = await wallet.signTransaction(locked);
    if (!bytesEqual(signed.message.serialize(), message)) throw new ClassicPadError('wallet_modified_transaction', 'Your wallet changed the transaction, so it was not sent. Try another wallet.');
  }
  signed.sign([s.mint]);
  return api.submit(s.prepared.launchId, bytesToBase64(signed.serialize()));
}

/** Polls until the launch is verified, needs another signature, or has to start over. Safe to call after a reload. */
export async function trackLaunch(api: ClassicPadApi, launchId: string, onUpdate: (p: LaunchProgress) => void, o: { intervalMs?: number; signal?: AbortSignal } = {}): Promise<LaunchProgress> {
  for (;;) {
    if (o.signal?.aborted) throw new ClassicPadError('timeout', 'Tracking stopped.');
    try { const p = await api.progress(launchId); onUpdate(p); if (p.nextAction !== 'wait') { if (p.nextAction === 'done') clearInterrupted(); return p; } } 
    catch (e) { if (!(e instanceof ClassicPadError) || !['offline', 'timeout', 'rate_limited', 'chain_unavailable', 'internal'].includes(e.code)) throw e; }
    await new Promise((r) => setTimeout(r, o.intervalMs ?? 3000));
  }
}

/** Browser helper: turns any picked image into the PNG data URL the API expects (square crop, 512 px). */
export async function imageToPng(file: Blob, size = 512): Promise<string> {
  const bmp = await createImageBitmap(file); const side = Math.min(bmp.width, bmp.height);
  const c = document.createElement('canvas'); c.width = c.height = size;
  c.getContext('2d')!.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, size, size);
  return c.toDataURL('image/png');
}
