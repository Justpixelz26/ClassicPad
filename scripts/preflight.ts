// Read-only go-live check. Signs nothing, sends nothing and spends nothing. Run with the production environment variables:
//   npm run preflight
// Set SIMULATE_WALLET to any funded public address to also dry-run a launch against the live programs, and SIMULATE_MINT
// to a live SOLC-paired coin to dry-run buying it with SOL.
import { Keypair } from '@solana/web3.js';
import { checkLaunchTransaction } from '../shared/pump.js';
import { pairProblem, snapshot, isListed } from '../server/chain.js';
import { Db } from '../server/db.js';
import { configProblems, readEnv } from '../server/env.js';
import { launchInstructions } from '../server/launch.js';
import { pairView } from '../server/market.js';
import { chainProblems } from '../server/readiness.js';
import { JsonRpc } from '../server/rpc.js';
import { compile } from '../server/sdk.js';
import { buildTrade } from '../server/trade.js';

const env = readEnv(); const problems: string[] = configProblems(env).map((p) => `Configuration: ${p}`);
console.log(`Network: ${env.network}. Launches ${env.launchEnabled ? 'ENABLED' : 'disabled'}, trading ${env.tradingEnabled ? 'ENABLED' : 'disabled'}.`);
if (env.rpcUrl) {
  const rpc = new JsonRpc(env.rpcUrl); const deps = { env, rpc, db: new Db(async () => null) };
  problems.push(...(await chainProblems(env, rpc)).map((p) => `Chain: ${p}`));
  const { solc } = await snapshot(rpc);
  console.log(`SOLC: ${solc.mint.decimals} decimals, extensions [${solc.mint.extensions}], mint authority ${solc.mint.mintAuthority}, freeze authority ${solc.mint.freezeAuthority}, on Pump's own list: ${isListed(solc)}, problem: ${pairProblem(solc) ?? 'none'}`);
  console.log(JSON.stringify(await pairView(deps), null, 2));
  const wallet = process.env.SIMULATE_WALLET;
  if (wallet) {
    const spec = { wallet, mint: Keypair.generate().publicKey.toBase58(), name: 'N'.repeat(32), ticker: 'T'.repeat(10), metadataUri: `${env.apiUrl ?? 'https://cpad.live'}/api/asset/${'a'.repeat(22)}.json` };
    const { blockhash } = await rpc.getLatestBlockhash(); const tx = compile(wallet, blockhash, await launchInstructions(spec), { units: env.computeUnitLimit, microLamports: 0 });
    const bad = checkLaunchTransaction(tx, spec); const before = (await rpc.getAccounts([wallet]))[0]?.lamports ?? 0; const sim = await rpc.simulate(Buffer.from(tx.serialize()).toString('base64'), [wallet]);
    if (bad || sim.err) problems.push(`Launch dry run: ${bad ?? JSON.stringify(sim.err)} ${sim.logs.slice(-3).join(' | ')}`);
    else console.log(`Launch dry run OK: ${tx.serialize().length} bytes, ${sim.unitsConsumed} compute units, ${(before - sim.lamports[0]!) / 1e9} SOL.`);
    const mint = process.env.SIMULATE_MINT;
    if (mint) try { const t = await buildTrade(deps, { wallet, mint, side: 'buy', currency: 'SOL', amount: '10000000' }); console.log('Buy dry run OK:', JSON.stringify(t.quote)); } catch (e) { problems.push(`Buy dry run: ${(e as Error).message}`); }
  } else console.log('Set SIMULATE_WALLET to a funded public address to dry-run a launch.');
}
console.log(problems.length ? `\nNOT READY\n- ${problems.join('\n- ')}` : '\nREADY'); process.exit(problems.length ? 1 : 0);
