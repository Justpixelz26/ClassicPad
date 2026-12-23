import type { BurnEntry, TokenView } from '../../shared/api-types';
import { Go, ago, amt, num, stamp, usd, pct, worth } from './lib';
const STATUS = { live: 'On the bonding curve', migrating: 'Moving to PumpSwap', graduated: 'Graduated' } as const;
export function CoinTable({ tokens }: { tokens: TokenView[] }) {
  return <div className="table-wrap"><table className="coins"><thead><tr><th>Coin</th><th className="n">Market cap</th><th className="n">24h volume</th><th className="n">24h</th><th>Bonding curve</th><th className="n">SOLC burned</th></tr></thead><tbody>{tokens.map((t) => <tr key={t.mint}>
    <td><Go to={`/coin/${t.mint}`} className="coin-link"><img src={t.imageUrl} alt="" width={40} height={40} loading="lazy" /><span><b>{t.name}</b><small>{t.ticker}, {ago(t.createdAt)}</small></span></Go></td>
    <td className="n" data-label="Market cap">{worth(t.market.marketCapUsd, t.market.marketCapSolc)}</td><td className="n" data-label="24h volume">{usd(t.market.volume24hUsd)}</td><td className="n" data-label="24h">{pct(t.market.priceChange24hPct)}</td>
    <td data-label="Bonding curve">{t.market.status === 'live' && t.market.bondingProgressPct != null ? <span className="curve"><i style={{ width: `${t.market.bondingProgressPct}%` }} /><em>{num(t.market.bondingProgressPct, 1)}%</em></span> : t.market.status ? STATUS[t.market.status] : 'Unknown'}</td>
    <td className="n" data-label="SOLC burned">{t.burn ? num(t.burn.burned.ui, 2) : 'Not verified'}</td></tr>)}</tbody></table></div>;
}
export const rowText = (e: BurnEntry) => (e.kind === 'fee' ? `Creator fee${e.coin ? ` from ${e.coin.ticker}` : ''}` : e.kind === 'swap' ? 'Bought SOLC with SOL fees' : 'Burned SOLC');
export function History({ items }: { items: BurnEntry[] }) {
  return <div className="table-wrap"><table className="history"><thead><tr><th>When</th><th>What happened</th><th className="n">Amount</th><th>Status</th><th>Transaction</th></tr></thead><tbody>{items.map((e) => <tr key={`${e.kind}${e.signature}${e.coin?.mint ?? ''}`} className={`${e.kind}${e.status === 'pending' ? ' is-waiting' : ''}`}>
    <td data-label="When">{stamp(e.at)}</td><td>{e.coin ? <Go to={`/coin/${e.coin.mint}`} className="plain">{rowText(e)}</Go> : rowText(e)}</td><td className="n" data-label="Amount">{amt(e.bought ?? e.amount)}</td><td data-label="Status">{e.status === 'confirmed' ? 'Confirmed' : <span className="waiting">Pending</span>}</td><td data-label="Transaction"><a className="link" href={e.explorerUrl} target="_blank" rel="noopener">View on Solscan</a></td></tr>)}</tbody></table></div>;
}
