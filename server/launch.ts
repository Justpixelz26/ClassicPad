// The launch state machine.
//
//   prepared -> built -> submitted -> confirmed -> verified
//                 ^          |            |
//                 +-- expired/rebuild ----+   (only after the chain proves nothing landed)
//
// A launch is ONE transaction: Pump's `create_v2`, then Pump's fee split (50% creator, 50% SOLC burn), which can never be
// changed afterwards. Either all of it happens or none of it. Every change of state is a compare-and-set in the database, and
// "verified" is only ever written after re-reading finalized chain state.
import { createHash, randomBytes } from 'node:crypto';
import { PublicKey, VersionedTransaction, type TransactionInstruction } from '@solana/web3.js';
import { createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token';
import { base58Encode } from '../shared/encoding.js';
import { isWallet, sanitizeToken } from '../shared/input.js';
import { BURN_SHARE_BPS, CREATOR_SHARE_BPS, LAUNCH_TABLE, MAX_LAUNCH_COST_LAMPORTS, MAX_TRANSACTION_BYTES, PUMP_FEE_PROGRAM_ID, SOLC, TOKEN_2022_PROGRAM_ID, ata, bondingCurveAddress, checkLaunchTransaction, curveFeeVault, decodeBondingCurve, decodeSharingConfig, sharingConfigAddress, splitProblem, tokenAmount, type LaunchSpec } from '../shared/pump.js';
import type { BuildRequest, BuildResponse, FeeLine, LaunchKind, LaunchProgress, NextAction, PrepareRequest, PrepareResponse } from '../shared/api-types.js';
import { burnWallet, type BurnWallet } from './burnwallet.js';
import { newCoinState, snapshot, solcPriceSol } from './chain.js';
import { amount } from './format.js';
import { ApiError } from './errors.js';
import { DbError, type Db, type Launch } from './db.js';
import type { Env } from './env.js';
import { cleanPng } from './png.js';
import { DEV_BUY_SLIPPAGE_BPS, parseAmount, parseSlippage, quoteTrade } from './quote.js';
import { RENT_EXEMPT_WALLET, RpcFailure, type Rpc } from './rpc.js';
import { compile, sdk } from './sdk.js';
import { signaturesValid } from './signatures.js';
import { assembleTrade, currencyOf } from './trade.js';

export interface Deps { env: Env; db: Db; rpc: Rpc; now?: () => number }
/** Largest first buy a creator can attach, counted in SOL at SOLC's current price. */
export const MAX_DEV_BUY_SOL = 5;
/** SOL a dev buy needs on top of the amount spent: token account deposits (coin, volume record, sometimes wrapped SOL) and fees. */
const DEV_BUY_OVERHEAD_LAMPORTS = 7_000_000;
export const PREPARE_TTL_MS = 60 * 60_000;
const EXPIRY_MARGIN_BLOCKS = 20; // extra finalized blocks before a missing transaction counts as dead
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const clock = (d: Deps) => (d.now ?? Date.now)();

/** The burn wallet and the launch table. Without both, no launch can be offered. */
async function burnSide(d: Deps): Promise<Required<{ wallet: string; table: string }>> {
  const w: BurnWallet | null = await burnWallet(d.db);
  if (!w?.table) throw new ApiError(503, 'launches_closed', 'Launches are not open right now.', { reasons: ['no_burn_wallet'] });
  return { wallet: w.address, table: w.table };
}
export const specOf = (l: Launch, burn: string, mint = l.mint!): LaunchSpec => ({ burnWallet: burn, wallet: l.creator_wallet, mint, name: l.name, ticker: l.ticker, metadataUri: l.metadata_uri });
/** Built with the official SDK, then compared byte for byte with shared/pump.ts, which does not use the SDK. */
export async function launchInstructions(s: LaunchSpec): Promise<TransactionInstruction[]> {
  const creator = new PublicKey(s.wallet); const T22 = new PublicKey(TOKEN_2022_PROGRAM_ID); const mint = new PublicKey(s.mint);
  const half = [{ address: creator, shareBps: CREATOR_SHARE_BPS }, { address: new PublicKey(s.burnWallet), shareBps: BURN_SHARE_BPS }];
  return [await sdk().PUMP_SDK.createV2Instruction({
    mint: new PublicKey(s.mint), name: s.name, symbol: s.ticker, uri: s.metadataUri, creator, user: creator, mayhemMode: false, quoteMint: new PublicKey(SOLC.mint), quoteTokenProgram: T22,
    // Always sent. If Pump later adds SOLC to its own pair list, the program simply ignores these accounts.
    pumpQuote: { pool: { pool: new PublicKey(SOLC.pool), baseVault: new PublicKey(SOLC.baseVault), quoteVault: new PublicKey(SOLC.quoteVault) }, chain: [] },
  }), await sdk().PUMP_SDK.createFeeSharingConfig({ creator, mint, pool: null }),
  ...[creator, new PublicKey(curveFeeVault(sharingConfigAddress(s.mint)))].map((owner) => createAssociatedTokenAccountIdempotentInstruction(creator, new PublicKey(ata(owner.toBase58(), SOLC.mint, TOKEN_2022_PROGRAM_ID)), owner, new PublicKey(SOLC.mint), T22)),
  await sdk().PUMP_SDK.updateFeeSharesV2({ authority: creator, mint, quoteMint: new PublicKey(SOLC.mint), quoteTokenProgram: T22, currentShareholders: [creator], newShareholders: half, bondingCurveComplete: false })];
}
export const pumpUrl = (mint: string) => `https://pump.fun/coin/${mint}`;

// ---- prepare ------------------------------------------------------------------------------------------------
export async function prepare(d: Deps, body: Partial<PrepareRequest>, isAdmin: boolean): Promise<PrepareResponse> {
  const kind: LaunchKind = body.kind === 'official' ? 'official' : 'community';
  if (kind === 'official' && !isAdmin) throw new ApiError(401, 'unauthorized', 'Only ClassicPad can launch the official token.');
  const { token, errors } = sanitizeToken(body.token, { official: kind === 'official' });
  if (!isWallet(body.wallet)) errors.wallet = 'Connect a Solana wallet first.';
  const png = cleanPng(body.image);
  if (!png) errors.image = 'Use a PNG image between 64 and 2048 pixels, up to 1 MB.';
  if (Object.keys(errors).length) throw new ApiError(400, 'invalid_input', 'Some details need fixing.', { fields: errors });

  const launchId = randomBytes(24).toString('base64url'); // bearer secret; only its hash is stored
  const assetId = randomBytes(16).toString('base64url'); // public, reveals nothing about launchId
  const imageUrl = `${d.env.apiUrl}/api/asset/${assetId}.png`;
  const metadataUri = `${d.env.apiUrl}/api/asset/${assetId}.json`;
  const metadata = { name: token.name, symbol: token.ticker, description: token.description, image: imageUrl, showName: true, createdOn: d.env.siteUrl ?? 'https://classicpad.io', ...(token.website ? { website: token.website } : {}), ...(token.x ? { twitter: token.x } : {}), ...(token.telegram ? { telegram: token.telegram } : {}) };
  await d.db.assetPut(`${assetId}.png`, 'image/png', png!);
  await d.db.assetPut(`${assetId}.json`, 'application/json', new TextEncoder().encode(JSON.stringify(metadata)));
  const expiresAt = new Date(clock(d) + PREPARE_TTL_MS).toISOString();
  await d.db.launchInsert({ launch_hash: sha256(launchId), kind, network: d.env.network, creator_wallet: body.wallet, name: token.name, ticker: token.ticker, description: token.description, website: token.website ?? null, x: token.x ?? null, telegram: token.telegram ?? null, image_url: imageUrl, metadata_uri: metadataUri, expires_at: expiresAt });
  return { launchId, token, metadataUri, imageUrl, expiresAt };
}

export async function findLaunch(d: Deps, launchId: unknown): Promise<Launch> {
  if (typeof launchId !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(launchId)) throw new ApiError(400, 'bad_request', 'Missing launch id.');
  const l = await d.db.launchGet('hash', sha256(launchId));
  if (!l || l.network !== d.env.network) throw new ApiError(404, 'not_found', 'Launch not found. Start again.');
  return l;
}

// ---- build ----------------------------------------------------------------------------------------------------
export async function build(d: Deps, body: Partial<BuildRequest>): Promise<BuildResponse> {
  const { launchId, mint } = body;
  let l = await findLaunch(d, launchId);
  if (!isWallet(mint) || mint === l.creator_wallet) throw new ApiError(400, 'bad_request', 'Invalid coin address.');
  const want = body.devBuy ? { currency: currencyOf(body.devBuy.currency), amountIn: parseAmount(body.devBuy.amount), slippageBps: parseSlippage(body.devBuy.slippageBps, DEV_BUY_SLIPPAGE_BPS) } : null;
  if (l.state !== 'prepared') l = await advance(d, l); // learn the truth from the chain before replacing anything
  if (!['prepared', 'built', 'expired'].includes(l.state)) throw new ApiError(409, 'already_submitted', 'This launch was already signed. Check its progress instead.');
  if (!l.first_submitted_at && Date.parse(l.expires_at) < clock(d)) throw new ApiError(410, 'launch_expired', 'This launch expired. Start again.');
  // After a first submission the coin address is locked: the same address can never be created twice on-chain,
  // so even an old transaction that lands late cannot turn into a second coin.
  if (l.first_submitted_at && l.mint !== mint && l.state !== 'expired') throw new ApiError(409, 'mint_locked', 'Use the same coin address as before.');
  if (l.mint !== mint && (await d.db.launchGet('mint', mint))) throw new ApiError(409, 'mint_taken', 'That coin address is already in use.');

  const burn = await burnSide(d); const spec = specOf(l, burn.wallet, mint);
  const latest = await d.rpc.getLatestBlockhash(); const { blockhash, lastValidBlockHeight } = latest;
  const tx = compile(l.creator_wallet, blockhash, await launchInstructions(spec), { units: d.env.computeUnitLimit, microLamports: d.env.priorityMicroLamports, table: { address: burn.table, entries: LAUNCH_TABLE } });
  const refused = checkLaunchTransaction(tx, spec, burn.table);
  if (refused) { console.error('[build] self-check failed:', refused); throw new ApiError(500, 'internal', 'The launch could not be built safely, so nothing was offered for signing.'); }
  const raw = tx.serialize();
  if (raw.length > MAX_TRANSACTION_BYTES) throw new ApiError(400, 'invalid_input', 'The name or links are too long for one transaction.', { fields: { name: 'Use a shorter name.' } });

  const b64 = Buffer.from(raw).toString('base64');
  const [pre, existing] = await d.rpc.getAccounts([l.creator_wallet, mint]);
  if (existing) throw new ApiError(409, 'mint_taken', 'That coin address already exists on Solana.');
  const balance = pre?.lamports ?? 0;
  const sim = await d.rpc.simulate(b64, [l.creator_wallet]);
  const networkFee = 10_000; const priorityFee = Math.ceil((d.env.priorityMicroLamports * d.env.computeUnitLimit) / 1e6);
  if (sim.err || sim.lamports[0] == null) {
    if (balance < 15_000_000 || /insufficient (lamports|funds)|InsufficientFunds|AccountNotFound/i.test(JSON.stringify(sim.err) + sim.logs.join(' '))) throw new ApiError(402, 'insufficient_funds', 'Your wallet needs about 0.03 SOL to cover the launch.');
    console.error('[build] simulation', JSON.stringify(sim.err), sim.logs.slice(-5).join(' | '));
    throw new ApiError(502, 'network_rejected', 'Solana refused a dry run of this launch. Nothing was charged. Try again.');
  }
  // Simulated balances already have the network and priority fee taken out; what remains is deposits.
  const deposits = Math.max(0, balance - sim.lamports[0] - networkFee - priorityFee);
  const total = deposits + networkFee + priorityFee;
  if (total > MAX_LAUNCH_COST_LAMPORTS) throw new ApiError(502, 'cost_too_high', 'The launch would cost more than expected, so it was stopped. Nothing was charged.');
  if (balance - total < RENT_EXEMPT_WALLET) throw new ApiError(402, 'insufficient_funds', 'Add a little more SOL: your wallet must keep about 0.001 SOL after the launch.');
  let devBuy: BuildResponse['devBuy'] = null;
  if (want) {
    const { solc } = await snapshot(d.rpc);
    const price = solcPriceSol(solc); const inSol = want.currency === 'SOL' ? Number(want.amountIn) / 1e9 : price === null ? Infinity : (Number(want.amountIn) / 1e6) * price;
    if (inSol > MAX_DEV_BUY_SOL) throw new ApiError(400, 'invalid_input', `The first buy can be at most ${MAX_DEV_BUY_SOL} SOL, or the same value in SOLC.`, { fields: { devBuy: `At most ${MAX_DEV_BUY_SOL} SOL.` } });
    const left = balance - total - DEV_BUY_OVERHEAD_LAMPORTS - RENT_EXEMPT_WALLET - (want.currency === 'SOL' ? Number(want.amountIn) : 0);
    if (left < 0) throw new ApiError(402, 'insufficient_funds', `Your wallet needs about ${((balance - left) / 1e9).toFixed(3)} SOL for the launch and the first buy.`);
    if (want.currency === 'SOLC') { const [a] = await d.rpc.getAccounts([ata(l.creator_wallet, SOLC.mint, TOKEN_2022_PROGRAM_ID)]); if (tokenAmount(a?.data) < want.amountIn) throw new ApiError(402, 'insufficient_funds', 'Your wallet does not hold that much SOLC.'); }
    // The coin does not exist yet, so this quotes the curve Pump will open for it at SOLC's current price.
    const q = quoteTrade(solc, newCoinState(solc, mint, l.creator_wallet), { side: 'buy', ...want, ticker: l.ticker });
    devBuy = await assembleTrade(d, { wallet: l.creator_wallet, mint, side: 'buy', currency: want.currency, venue: q.venue, amountIn: want.amountIn, minOut: q.minOut }, q, latest);
  }

  const moved = await d.db.launchMove(l.id, ['prepared', 'built', 'expired'], { state: 'built', mint, message_hash: sha256(tx.message.serialize()), last_valid_block_height: lastValidBlockHeight, signature: null, signed_tx: null, fail_reason: null })
    .catch((e) => { if (e instanceof DbError && e.code === '23505') throw new ApiError(409, 'mint_taken', 'That coin address is already in use.'); throw e; });
  if (!moved) throw new ApiError(409, 'conflict', 'This launch changed while it was being built. Check its progress.');
  const fees: FeeLine[] = [
    { label: 'Solana network fee', amount: amount(networkFee), note: 'Two signatures: your wallet and the new coin address.' },
    ...(priorityFee ? [{ label: 'Priority fee', amount: amount(priorityFee), note: 'Helps the transaction land when Solana is busy.' }] : []),
    { label: 'Account deposits', amount: amount(deposits), note: 'Measured with a dry run. Pays for the coin, its bonding curve and their token accounts on Solana.' },
    { label: 'ClassicPad fee', amount: amount(0), note: 'ClassicPad charges nothing to launch and adds no trading fee.' },
  ];
  return { transaction: b64, mint, fees, total: amount(total), lastValidBlockHeight, devBuy, split: { creatorBps: CREATOR_SHARE_BPS, burnBps: BURN_SHARE_BPS, burnWallet: burn.wallet, launchTable: burn.table } };
}

// ---- submit ---------------------------------------------------------------------------------------------------
export async function submit(d: Deps, launchId: unknown, transaction: unknown): Promise<LaunchProgress> {
  const l = await findLaunch(d, launchId);
  if (typeof transaction !== 'string' || transaction.length > 1700) throw new ApiError(400, 'bad_request', 'Missing transaction.');
  let tx: VersionedTransaction;
  try { tx = VersionedTransaction.deserialize(Buffer.from(transaction, 'base64')); } catch { throw new ApiError(400, 'transaction_rejected', 'The transaction could not be read.'); }
  if (!l.mint || !l.message_hash) throw new ApiError(409, 'conflict', 'Build the launch first.');
  const signature = base58Encode(tx.signatures[0] ?? new Uint8Array());
  if (l.signature && l.signature !== signature) throw new ApiError(409, 'already_submitted', 'A different transaction was already submitted for this launch.');
  // Three independent gates: byte-identical to what we built, structurally the expected launch, and truly signed.
  const burn = await burnSide(d); const refused = checkLaunchTransaction(tx, specOf(l, burn.wallet), burn.table);
  if (refused) throw new ApiError(400, 'transaction_rejected', refused);
  if (sha256(tx.message.serialize()) !== l.message_hash) throw new ApiError(400, 'wallet_modified_transaction', 'The signed transaction differs from the one ClassicPad prepared. Build it again.');
  if (!signaturesValid(tx)) throw new ApiError(400, 'bad_signature', 'The transaction is not fully signed.');
  const raw = Buffer.from(tx.serialize()).toString('base64');

  let cur: Launch = l;
  if (l.state === 'built') {
    if ((await d.rpc.getBlockHeight('confirmed')) > l.last_valid_block_height!) {
      await d.db.launchMove(l.id, ['built'], { state: 'expired', fail_reason: 'The approval window passed before signing.' });
      throw new ApiError(410, 'launch_expired', 'The approval window passed. Build and sign again; nothing was charged.');
    }
    // Bound to the launch BEFORE sending, so a crash or a second tab cannot lose track of it or send another.
    const moved = await d.db.launchMove(l.id, ['built'], { state: 'submitted', signature, signed_tx: raw, first_submitted_at: new Date(clock(d)).toISOString() });
    if (moved) cur = moved;
    else {
      const again = await findLaunch(d, launchId);
      if (again.signature !== signature) throw new ApiError(409, 'already_submitted', 'A different transaction was already submitted for this launch.');
      cur = again;
    }
  }
  if (cur.state === 'submitted') {
    try { await d.rpc.send(raw); } catch (e) {
      const msg = e instanceof Error ? e.message : '';
      if (/already been processed/i.test(msg)) { /* landed: advance() will find it */ } 
      else if (e instanceof RpcFailure && e.definite) {
        // Preflight refused it and it was not forwarded. Still confirm with the chain before allowing a rebuild.
        const onChain = await d.rpc.getSignatureStatus(signature).catch(() => 'unknown' as const);
        if (onChain === null) {
          await d.db.launchMove(cur.id, ['submitted'], { state: 'built', signature: null, signed_tx: null, fail_reason: 'Solana refused the transaction.' }, signature);
          throw /insufficient|custom program error: 0x1\b/i.test(msg) ? new ApiError(402, 'insufficient_funds', 'Your wallet does not have enough SOL for this launch.') : new ApiError(502, 'network_rejected', 'Solana refused the transaction. Nothing was created. Try again.');
        }
      } else console.error('[submit] ambiguous send, keeping the launch bound:', msg.slice(0, 160));
    }
  }
  return progressOf(await advance(d, cur));
}

// ---- progress / recovery -----------------------------------------------------------------------------------------
/** Moves a launch forward using only what the chain says. Safe to call any number of times, from anywhere. */
export async function advance(d: Deps, l: Launch): Promise<Launch> {
  if (l.state === 'verified' || l.state === 'failed' || l.state === 'prepared' || !l.mint) return l;
  if (l.state === 'built' || l.state === 'expired') {
    // Maybe the wallet broadcast it itself, or an "expired" one landed after all.
    const found = await discover(d, l);
    if (!found) {
      // Refused earlier and now provably dead: release the coin address so a lost key cannot strand the launch.
      if (l.state === 'built' && l.first_submitted_at && (await d.rpc.getBlockHeight('finalized')) > l.last_valid_block_height! + EXPIRY_MARGIN_BLOCKS && (await d.rpc.getAccounts([l.mint], 'finalized'))[0] === null)
        return (await d.db.launchMove(l.id, ['built'], { state: 'expired' })) ?? reload(d, l);
      return l;
    }
    l = (await d.db.launchMove(l.id, ['built', 'expired'], { state: 'submitted', signature: found, first_submitted_at: new Date(clock(d)).toISOString() })) ?? (await d.db.launchGet('mint', l.mint))!;
  }
  if (!l.signature) return l;
  const st = await d.rpc.getSignatureStatus(l.signature);
  if (!st) {
    const height = await d.rpc.getBlockHeight('finalized');
    if (l.last_valid_block_height != null && height > l.last_valid_block_height + EXPIRY_MARGIN_BLOCKS) {
      const [mint] = await d.rpc.getAccounts([l.mint!], 'finalized');
      if (!mint && !(await d.rpc.getSignatureStatus(l.signature))) return (await d.db.launchMove(l.id, ['submitted', 'confirmed'], { state: 'expired', signature: null, signed_tx: null, fail_reason: 'The transaction expired before it landed.' }, l.signature)) ?? reload(d, l);
      return l;
    }
    if (l.signed_tx) await d.rpc.send(l.signed_tx).catch(() => undefined); // same bytes, same signature: cannot run twice
    return l;
  }
  if (st.err) {
    if (st.confirmationStatus !== 'finalized') return l;
    return (await d.db.launchMove(l.id, ['submitted', 'confirmed'], { state: 'expired', signature: null, signed_tx: null, fail_reason: 'The transaction failed on Solana, so no coin was created.' }, l.signature)) ?? reload(d, l);
  }
  if (st.confirmationStatus !== 'finalized') {
    if (l.state === 'submitted' && st.confirmationStatus === 'confirmed') return (await d.db.launchMove(l.id, ['submitted'], { state: 'confirmed' }, l.signature)) ?? reload(d, l);
    return l;
  }
  const v = await verifyFinalized(d, l);
  if (v === 'retry') return l;
  if ('reason' in v) return (await d.db.launchMove(l.id, ['submitted', 'confirmed'], { state: 'failed', signed_tx: null, fail_reason: v.reason }, l.signature)) ?? reload(d, l);
  const at = new Date(clock(d)).toISOString();
  return (await d.db.launchMove(l.id, ['submitted', 'confirmed'], { state: 'verified', signed_tx: null, fail_reason: null, verified_at: at, launched_at: v.blockTime ? new Date(v.blockTime * 1000).toISOString() : at }, l.signature)) ?? reload(d, l);
}
const reload = async (d: Deps, l: Launch) => (await d.db.launchGet('hash', l.launch_hash))!;

/** Full check against finalized data: the transaction itself, and a SOLC-paired curve whose creator is the launching wallet. */
async function verifyFinalized(d: Deps, l: Launch): Promise<'retry' | { reason: string } | { blockTime: number | null }> {
  const r = await d.rpc.getTransaction(l.signature!, 'finalized');
  if (!r?.meta) return 'retry';
  if (r.meta.err) return { reason: 'The transaction failed on Solana.' };
  let tx: VersionedTransaction;
  try { tx = VersionedTransaction.deserialize(Buffer.from(r.transaction[0], 'base64')); } catch { return 'retry'; }
  if (base58Encode(tx.signatures[0]) !== l.signature) return { reason: 'The signature does not match the transaction.' };
  const burn = await burnSide(d); const refused = checkLaunchTransaction(tx, specOf(l, burn.wallet), burn.table);
  if (refused) return { reason: refused };
  const [curve, mint, config] = await d.rpc.getAccounts([bondingCurveAddress(l.mint!), l.mint!, sharingConfigAddress(l.mint!)], 'finalized');
  if (!curve || !mint) return 'retry'; // a lagging node, not a failed launch
  const c = decodeBondingCurve(curve.data);
  if (mint.owner !== TOKEN_2022_PROGRAM_ID || !c) return { reason: 'The coin is not a Pump.fun coin.' };
  if (c.quoteMint !== SOLC.mint) return { reason: 'The coin is not paired with SOLC.' };
  // The split is read back from the chain. Only then does the site say this coin takes part.
  const split = splitProblem(config?.owner === PUMP_FEE_PROGRAM_ID ? decodeSharingConfig(config.data) : null, l.mint!, burn.wallet);
  if (split) return { reason: split };
  if (c.creator !== sharingConfigAddress(l.mint!)) return { reason: 'The coin does not pay its creator fees through the split.' };
  await d.db.participantAdd({ mint: l.mint!, name: l.name, ticker: l.ticker, source: 'classicpad', currency: 'SOLC', burn_bps: BURN_SHARE_BPS });
  return { blockTime: r.blockTime };
}

/** Finds the creating transaction of a coin address that exists on-chain without a recorded signature. */
async function discover(d: Deps, l: Launch): Promise<string | null> {
  const [mint] = await d.rpc.getAccounts([l.mint!], 'finalized');
  if (!mint) return null;
  let before: string | undefined; let oldest: string | null = null;
  for (let page = 0; page < 5; page++) {
    const sigs = await d.rpc.getSignatures(l.mint!, { before, limit: 1000 });
    const ok = sigs.filter((s) => !s.err);
    if (ok.length) oldest = ok[ok.length - 1].signature;
    if (sigs.length < 1000) return oldest;
    before = sigs[sigs.length - 1].signature;
  }
  return null;
}

export function progressOf(l: Launch): LaunchProgress {
  const say: Record<Launch['state'], [NextAction, string]> = {
    prepared: ['build_and_sign', 'Ready to sign.'],
    built: ['build_and_sign', l.fail_reason ?? 'Waiting for your wallet approval.'],
    submitted: ['wait', 'Sent to Solana. Waiting for it to land.'],
    confirmed: ['wait', 'Live on Solana. Waiting for final confirmation.'],
    verified: ['done', 'Live, paired with SOLC, and its 50% burn share is locked on Solana.'],
    expired: ['build_and_sign', `${l.fail_reason ?? 'The last attempt expired.'} You can sign again.`],
    failed: ['start_over', l.fail_reason ?? 'This launch could not be verified.'],
  };
  const [nextAction, message] = say[l.state];
  return { state: l.state, nextAction, message, mint: l.mint, signature: l.signature, mintLocked: !!l.first_submitted_at && l.state === 'built', pumpUrl: l.state === 'verified' ? pumpUrl(l.mint!) : null, verifiedAt: l.verified_at };
}

/** Public recovery by coin address, for a user whose browser lost the launch id. Reveals only chain facts. */
export async function recover(d: Deps, mint: unknown): Promise<LaunchProgress> {
  if (!isWallet(mint)) throw new ApiError(400, 'bad_request', 'Enter a valid coin address.');
  const l = await d.db.launchGet('mint', mint);
  if (!l || l.network !== d.env.network) throw new ApiError(404, 'not_found', 'No ClassicPad launch uses that coin address.');
  return progressOf(await advance(d, l));
}
