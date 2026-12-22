// Pump.fun program facts plus an INDEPENDENT reconstruction of every transaction ClassicPad asks a wallet to sign.
//
// The server builds transactions with the official SDK. This file never imports the SDK: it derives every address and
// encodes every byte itself, and the validators demand an exact match. If either side is wrong, tampered with, or the
// SDK changes, nothing is offered for signing. Runs unchanged in the browser (before signing) and on the server.
import { PublicKey, type VersionedTransaction } from '@solana/web3.js';
import { base58Encode, bytesEqual, concat, startsWith, view } from './encoding.js';
import { SOLC_MINT, type Currency, type Side, type Venue } from './pair.js';

export const PUMP_PROGRAM_ID = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const PUMP_AMM_PROGRAM_ID = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
export const PUMP_FEE_PROGRAM_ID = 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ';
export const MAYHEM_PROGRAM_ID = 'MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e';
export const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';
export const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
/** Lighthouse: the assertion program wallets such as Phantom add when signing. Its checks can only make a transaction fail, never move funds. */
export const LIGHTHOUSE_PROGRAM_ID = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95';
/** First entry of Pump's published buyback fee recipients; the one the official SDK uses for token-quoted trades. */
export const BUYBACK_RECIPIENT = '5YxQFdt3Tr9zJLvkFccqXVUwhdTWJQc1fFg2YPbxvxeD';

const DISC = {
  createV2: [214, 144, 76, 236, 95, 139, 49, 180],
  multiHopSwap: [43, 100, 73, 19, 233, 246, 111, 148],
  bondingCurve: [23, 183, 248, 55, 96, 216, 172, 96],
} as const;

export const LAMPORTS_PER_SOL = 1_000_000_000;
export const INITIAL_REAL_TOKEN_RESERVES = 793_100_000_000_000n;
export const MAX_TRANSACTION_BYTES = 1232;
/** Hard ceilings a wallet will ever be asked to approve. */
export const MAX_COMPUTE_UNIT_LIMIT = 800_000;
export const MAX_COMPUTE_UNIT_PRICE = 5_000_000n; // micro-lamports; worst case 0.004 SOL of priority fee
export const MAX_LAUNCH_COST_LAMPORTS = 50_000_000; // refuse to offer a launch that would cost more than 0.05 SOL
/** Most a wallet may add as its own priority fee on a trade (0.01 SOL, paid by the trader). */
export const MAX_WALLET_PRIORITY_LAMPORTS = 10_000_000n;

// ---- addresses --------------------------------------------------------------------------------------
const utf8 = (s: string) => new TextEncoder().encode(s);
const key = (s: string) => new PublicKey(s).toBytes();
const pda = (program: string, ...seeds: Uint8Array[]) => PublicKey.findProgramAddressSync(seeds, new PublicKey(program))[0].toBase58();
export const ata = (owner: string, mint: string, tokenProgram: string) => pda(ATA_PROGRAM_ID, key(owner), key(tokenProgram), key(mint));

export const PUMP_GLOBAL = pda(PUMP_PROGRAM_ID, utf8('global'));
export const PUMP_EVENT_AUTHORITY = pda(PUMP_PROGRAM_ID, utf8('__event_authority'));
export const PUMP_FEE_CONFIG = pda(PUMP_FEE_PROGRAM_ID, utf8('fee_config'), key(PUMP_PROGRAM_ID));
export const QUOTE_CONTROL = pda(PUMP_PROGRAM_ID, utf8('quote-control'));
export const AMM_GLOBAL_CONFIG = pda(PUMP_AMM_PROGRAM_ID, utf8('global_config'));
export const AMM_FEE_CONFIG = pda(PUMP_FEE_PROGRAM_ID, utf8('fee_config'), key(PUMP_AMM_PROGRAM_ID));
export const AMM_EVENT_AUTHORITY = pda(PUMP_AMM_PROGRAM_ID, utf8('__event_authority'));
const MINT_AUTHORITY = pda(PUMP_PROGRAM_ID, utf8('mint-authority'));
const MAYHEM_GLOBAL = pda(MAYHEM_PROGRAM_ID, utf8('global-params'));
const MAYHEM_VAULT = pda(MAYHEM_PROGRAM_ID, utf8('sol-vault'));

export const bondingCurveAddress = (mint: string) => pda(PUMP_PROGRAM_ID, utf8('bonding-curve'), key(mint));
/** The one PumpSwap pool Pump's migration creates for a coin and its pair. */
export const canonicalPoolAddress = (mint: string, quoteMint: string) =>
  pda(PUMP_AMM_PROGRAM_ID, utf8('pool'), Uint8Array.of(0, 0), key(pda(PUMP_PROGRAM_ID, utf8('pool-authority'), key(mint))), key(mint), key(quoteMint));

/** SOLC's own accounts. SOLC graduated against SOL, so Pump needs its curve, its pool and both pool vaults to price a new pair. */
export const SOLC = (() => {
  const pool = canonicalPoolAddress(SOLC_MINT, WSOL_MINT);
  return { mint: SOLC_MINT, curve: bondingCurveAddress(SOLC_MINT), pool, baseVault: ata(pool, SOLC_MINT, TOKEN_2022_PROGRAM_ID), quoteVault: ata(pool, WSOL_MINT, TOKEN_PROGRAM_ID) } as const;
})();

export interface RawInstruction { program: string; accounts: string[]; data: Uint8Array }
const borshString = (s: string) => { const b = utf8(s); const n = new Uint8Array(4); view(n).setUint32(0, b.length, true); return concat(n, b); };
const u64 = (n: bigint) => { const b = new Uint8Array(8); view(b).setBigUint64(0, n, true); return b; };

// ---- the launch transaction ---------------------------------------------------------------------------
export interface LaunchSpec { wallet: string; mint: string; name: string; ticker: string; metadataUri: string }

/** The only instruction a ClassicPad launch may contain: Pump's `create_v2`, paired with SOLC, creator = the launching wallet. */
export function expectedCreate(s: LaunchSpec): RawInstruction {
  const curve = bondingCurveAddress(s.mint);
  return {
    program: PUMP_PROGRAM_ID,
    accounts: [s.mint, MINT_AUTHORITY, curve, ata(curve, s.mint, TOKEN_2022_PROGRAM_ID), PUMP_GLOBAL, s.wallet, SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ATA_PROGRAM_ID,
      MAYHEM_PROGRAM_ID, MAYHEM_GLOBAL, MAYHEM_VAULT, pda(MAYHEM_PROGRAM_ID, utf8('mayhem-state'), key(s.mint)), ata(MAYHEM_VAULT, s.mint, TOKEN_2022_PROGRAM_ID), PUMP_EVENT_AUTHORITY, PUMP_PROGRAM_ID,
      // the pair: SOLC, the curve's SOLC account, SOLC's token program, Pump's list of extra pairs, then SOLC's own curve and pool
      SOLC.mint, ata(curve, SOLC.mint, TOKEN_2022_PROGRAM_ID), TOKEN_2022_PROGRAM_ID, QUOTE_CONTROL, SOLC.curve, SOLC.pool, SOLC.baseVault, SOLC.quoteVault],
    // trailing 11 zero bytes: no mayhem mode, no cashback, Pump's standard creator fee, no holder-reward redirect
    data: concat(DISC.createV2, borshString(s.name), borshString(s.ticker), borshString(s.metadataUri), key(s.wallet), new Uint8Array(11)),
  };
}

interface Opened { keys: string[]; rest: { program: string; accounts: string[]; data: Uint8Array }[]; limit: number; price: bigint; limits: number; prices: number }
/** Splits off compute-budget instructions. Lookup tables are never used, so every account is visible in the message. */
function open(tx: VersionedTransaction, guards: boolean): Opened | string {
  const m = tx.message;
  if (m.version !== 0) return 'Unexpected transaction version.';
  if (m.addressTableLookups.length) return 'Unexpected address lookup table.';
  const keys = m.staticAccountKeys.map((k) => k.toBase58());
  const o: Opened = { keys, rest: [], limit: 0, price: 0n, limits: 0, prices: 0 };
  for (const ix of m.compiledInstructions) {
    const program = keys[ix.programIdIndex]; const d = ix.data;
    if (program === COMPUTE_BUDGET_PROGRAM_ID) {
      if (ix.accountKeyIndexes.length) return 'Unexpected compute budget accounts.';
      if (d[0] === 2 && d.length === 5) { o.limits++; o.limit = Math.max(o.limit, view(d).getUint32(1, true)); }
      else if (d[0] === 3 && d.length === 9) { o.prices++; const p = view(d).getBigUint64(1, true); if (p > o.price) o.price = p; }
      else return 'Unexpected compute budget instruction.';
    } else if (guards && program === LIGHTHOUSE_PROGRAM_ID) continue; // a wallet's read-only safety check
    else o.rest.push({ program, accounts: ix.accountKeyIndexes.map((i) => keys[i]), data: d });
  }
  if (guards) {
    // A wallet may pick its own fee settings; only what they can cost in total is capped (no limit set = up to 1.4M units).
    if (o.limit > 1_400_000 || (o.price * BigInt(o.limit || 1_400_000)) / 1_000_000n > MAX_WALLET_PRIORITY_LAMPORTS) return 'Priority fee is out of range.';
  } else {
    if (o.limits !== 1 || o.limit > MAX_COMPUTE_UNIT_LIMIT) return 'Compute limit is missing or out of range.';
    if (o.prices > 1 || o.price > MAX_COMPUTE_UNIT_PRICE) return 'Priority fee is out of range.';
  }
  return o;
}
function compare(got: Opened['rest'], want: RawInstruction[], names: string[]): string | null {
  if (got.length !== want.length) return 'Transaction contains missing or extra instructions.';
  for (let n = 0; n < want.length; n++) {
    if (got[n].program !== want[n].program) return `Unexpected program in the ${names[n]} step.`;
    if (got[n].accounts.length !== want[n].accounts.length || got[n].accounts.some((k, j) => k !== want[n].accounts[j])) return `Unexpected accounts in the ${names[n]} step.`;
    if (!bytesEqual(got[n].data, want[n].data)) return `Unexpected details in the ${names[n]} step.`;
  }
  return null;
}

/** Null when the transaction is exactly the expected launch, otherwise the reason it is refused. */
export function checkLaunchTransaction(tx: VersionedTransaction, s: LaunchSpec): string | null {
  const o = open(tx, false);
  if (typeof o === 'string') return o;
  if (tx.message.header.numRequiredSignatures !== 2) return 'Unexpected number of signers.';
  if (o.keys[0] !== s.wallet) return 'The fee payer is not the launching wallet.';
  if (o.keys[1] !== s.mint) return 'The second signer is not the new coin address.';
  return compare(o.rest, [expectedCreate(s)], ['coin creation']);
}

// ---- trades ---------------------------------------------------------------------------------------------
/** Everything that defines a trade. `amountIn` is spent exactly; the trade fails rather than return less than `minOut`. */
export interface TradeSpec { wallet: string; mint: string; side: Side; currency: Currency; venue: Venue; amountIn: bigint; minOut: bigint }

const createAta = (payer: string, owner: string, mint: string, program: string): RawInstruction =>
  ({ program: ATA_PROGRAM_ID, accounts: [payer, ata(owner, mint, program), owner, mint, SYSTEM_PROGRAM_ID, program], data: Uint8Array.of(1) });

/**
 * One Pump `multi_hop_swap` plus the account housekeeping around it. The same instruction covers every case:
 * SOL or SOLC in or out, on the bonding curve or on PumpSwap. SOL takes two hops (SOL <> SOLC <> coin), SOLC takes one.
 */
export function expectedTrade(s: TradeSpec): { instructions: RawInstruction[]; names: string[] } {
  const T22 = TOKEN_2022_PROGRAM_ID;
  const sol = s.currency === 'SOL'; const buy = s.side === 'buy';
  const [curMint, curProgram] = sol ? [WSOL_MINT, TOKEN_PROGRAM_ID] : [SOLC.mint, T22];
  const curAta = ata(s.wallet, curMint, curProgram); const coinAta = ata(s.wallet, s.mint, T22);
  const venue = s.venue === 'curve' ? bondingCurveAddress(s.mint) : canonicalPoolAddress(s.mint, SOLC.mint);
  const coinHop = [s.mint, SOLC.mint, venue, ata(venue, s.mint, T22), ata(venue, SOLC.mint, T22)];
  const solcHop = [SOLC.mint, WSOL_MINT, SOLC.pool, SOLC.baseVault, SOLC.quoteVault];
  const hops = !sol ? coinHop : buy ? [...solcHop, ...coinHop] : [...coinHop, ...solcHop];
  const list: [string, RawInstruction][] = [];
  if (buy && sol) {
    const transfer = new Uint8Array(12); view(transfer).setUint32(0, 2, true); view(transfer).setBigUint64(4, s.amountIn, true);
    list.push(['wrapped SOL account', createAta(s.wallet, s.wallet, WSOL_MINT, TOKEN_PROGRAM_ID)]);
    list.push(['SOL wrap', { program: SYSTEM_PROGRAM_ID, accounts: [s.wallet, curAta], data: transfer }]);
    list.push(['SOL wrap', { program: TOKEN_PROGRAM_ID, accounts: [curAta], data: Uint8Array.of(17) }]);
  }
  list.push(['token account', buy ? createAta(s.wallet, s.wallet, s.mint, T22) : createAta(s.wallet, s.wallet, curMint, curProgram)]);
  list.push(['Pump fee account', createAta(s.wallet, BUYBACK_RECIPIENT, curMint, curProgram)]);
  list.push(['swap', {
    program: PUMP_AMM_PROGRAM_ID,
    accounts: [s.wallet, buy ? curAta : coinAta, buy ? coinAta : curAta, AMM_GLOBAL_CONFIG, AMM_FEE_CONFIG, pda(PUMP_AMM_PROGRAM_ID, utf8('user_volume_accumulator'), key(s.wallet)), ata(BUYBACK_RECIPIENT, curMint, curProgram),
      TOKEN_PROGRAM_ID, T22, SYSTEM_PROGRAM_ID, AMM_EVENT_AUTHORITY, PUMP_AMM_PROGRAM_ID, PUMP_PROGRAM_ID, PUMP_GLOBAL, PUMP_FEE_CONFIG, PUMP_EVENT_AUTHORITY, ...hops],
    data: concat(DISC.multiHopSwap, u64(s.amountIn), u64(s.minOut)),
  }]);
  if (sol) list.push(['SOL unwrap', { program: TOKEN_PROGRAM_ID, accounts: [curAta, s.wallet, s.wallet], data: Uint8Array.of(9) }]);
  return { instructions: list.map(([, i]) => i), names: list.map(([n]) => n) };
}

/** Null when the transaction is exactly this trade. `walletGuards` also allows a wallet's own fee settings and Lighthouse checks. */
export function checkTradeTransaction(tx: VersionedTransaction, s: TradeSpec, walletGuards = false): string | null {
  if (s.amountIn <= 0n || s.minOut <= 0n) return 'The trade amounts must be positive.';
  const o = open(tx, walletGuards);
  if (typeof o === 'string') return o;
  if (tx.message.header.numRequiredSignatures !== 1 || o.keys[0] !== s.wallet) return 'Unexpected payer or signer.';
  const want = expectedTrade(s);
  return compare(o.rest, want.instructions, want.names);
}

// ---- account decoding -----------------------------------------------------------------------------------
export interface CurveState { virtualTokenReserves: bigint; virtualQuoteReserves: bigint; realTokenReserves: bigint; realQuoteReserves: bigint; supply: bigint; complete: boolean; creator: string; quoteMint: string }
export function decodeBondingCurve(d: Uint8Array): CurveState | null {
  if (d.length < 115 || !startsWith(d, DISC.bondingCurve)) return null;
  const u = (o: number) => view(d).getBigUint64(o, true); const k = (o: number) => base58Encode(d.subarray(o, o + 32));
  return { virtualTokenReserves: u(8), virtualQuoteReserves: u(16), realTokenReserves: u(24), realQuoteReserves: u(32), supply: u(40), complete: d[48] === 1, creator: k(49), quoteMint: k(83) };
}
/** How much of the curve's supply is sold, 0 to 100. */
export function bondingProgressPct(c: CurveState): number {
  if (c.complete) return 100;
  const pct = Number(((INITIAL_REAL_TOKEN_RESERVES - c.realTokenReserves) * 10_000n) / INITIAL_REAL_TOKEN_RESERVES) / 100;
  return Math.max(0, Math.min(100, pct));
}
/** Extensions that would make SOLC unsafe as a pair (taxed, frozen by default, hooked, seizable, pausable). Pump coins carry only metadata. */
const UNSAFE_EXTENSIONS: Record<number, string> = { 1: 'transfer fee', 6: 'frozen by default', 9: 'non-transferable', 12: 'permanent delegate', 14: 'transfer hook', 26: 'pausable' };
export interface MintInfo { supply: bigint; decimals: number; mintAuthority: boolean; freezeAuthority: boolean; extensions: number[]; unsafe: string[] }
export function decodeMint(d: Uint8Array): MintInfo | null {
  if (d.length < 82 || d[45] !== 1) return null;
  const extensions: number[] = [];
  if (d.length > 166) for (let o = 166; o + 4 <= d.length;) { const type = view(d).getUint16(o, true); if (!type) break; extensions.push(type); o += 4 + view(d).getUint16(o + 2, true); }
  return { supply: view(d).getBigUint64(36, true), decimals: d[44], mintAuthority: view(d).getUint32(0, true) !== 0, freezeAuthority: view(d).getUint32(46, true) !== 0, extensions, unsafe: extensions.flatMap((e) => UNSAFE_EXTENSIONS[e] ?? []) };
}
export const tokenAmount = (d: Uint8Array | null | undefined): bigint => (d && d.length >= 72 ? view(d).getBigUint64(64, true) : 0n);
