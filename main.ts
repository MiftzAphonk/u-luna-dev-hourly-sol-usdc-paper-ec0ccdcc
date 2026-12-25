// Hourly basket trend-exposure bot for agent-fun/bars-replay/v1 (hello / batch / orders).
//
// Idea, from the dev window and its mirror image (sign-flipped returns, an uptrend regime):
// the buy-and-hold baseline is a fully invested equal basket, so beating it over a 72-bar
// forward window is mostly an exposure decision, not a stock-picking one. This bot holds
// the whole basket (no selection churn, no thin-pool concentration) and moves total
// exposure between ~97% and ~5% on the basket's trailing 12-bar return, checked every
// 12 bars. Inside the basket it tilts mildly toward the recent relative losers (hourly
// crypto returns mean-revert at this horizon in the dev sample), and it trims exposure
// when hourly basket volatility is unusually high. A no-trade band keeps turnover low:
// each round trip costs the 10 bps fee, 5 bps slippage and pool impact on both sides.
//
// Cold start (no warm-up history): 65% invested in the equal basket for the first 12
// bars, so the first half-day is a hedged version of buy-and-hold until the trend signal
// exists. With a warm-up, the first tradable batch already uses the signal.
// Deterministic: no clock, no randomness, no network, no environment reads.

import { createInterface } from 'node:readline';

const LOOKBACK = 12; // bars of basket return for the trend signal
const REBALANCE_EVERY = 12; // bars between exposure checks
const E_UP = 0.97; // exposure when the basket trend is up
const E_DOWN = 0.05; // exposure when it is down (small dip basket, keeps trading)
const E_COLD = 0.65; // exposure before any signal exists
const E_VOL_CUT = 0.65; // exposure cap when hourly basket volatility is high
const VOL_CUT = 0.008; // hourly basket-return stdev above which exposure is cut
const TILT = -0.5; // mild reversal tilt inside the basket
const BAND = 0.04; // no-trade band, as a fraction of equity
const TIGHT_BAND = 0.004; // late tight rebalance if too few orders were sent
const MAX_SLIPPAGE_BPS = 300;
const MIN_ORDER_USDC = 25;

interface SymInfo { symbol: string; priceScale: number; qtyScale: number }
interface Order { side: string; client_id: string; symbol: string; max_slippage_bps: number; notional_quote_units?: string; qty?: string }

let symbols: SymInfo[] = [];
let warmupBars = 0;
let maxWeight = 0.24;
let quoteScale = 6;
let minNotional = 1_000_000n;
const closes = new Map<string, number[]>();
const latestClose = new Map<string, number>();
let ordersSent = 0;
let orderSeq = 0;
let started = false;
let maxOrdersPerBar = 16;
// If the market refuses an order (slippage cap, missing bar), retry toward the same
// target on the next batch instead of waiting 12 bars with a broken basket.
let retryTarget: Map<string, number> | null = null;
let retriesLeft = 0;

function basketReturns(): Map<string, number> | null {
  const out = new Map<string, number>();
  for (const s of symbols) {
    const h = closes.get(s.symbol) ?? [];
    if (h.length <= LOOKBACK) return null;
    const then = h[h.length - 1 - LOOKBACK];
    const now = h[h.length - 1];
    if (!(then > 0) || !(now > 0)) return null;
    out.set(s.symbol, now / then - 1);
  }
  return out;
}

function basketVol(): number {
  // Stdev of the last LOOKBACK hourly equal-weight basket returns.
  const rets: number[] = [];
  const len = Math.min(...symbols.map((s) => (closes.get(s.symbol) ?? []).length));
  for (let j = len - LOOKBACK; j < len; j++) {
    if (j < 1) continue;
    let sum = 0;
    for (const s of symbols) {
      const h = closes.get(s.symbol)!;
      sum += h[j] / h[j - 1] - 1;
    }
    rets.push(sum / symbols.length);
  }
  if (rets.length < 4) return 0;
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, x) => a + (x - mean) * (x - mean), 0) / rets.length);
}

function targetWeights(exposure: number, rets: Map<string, number> | null): Map<string, number> {
  const target = new Map<string, number>();
  if (exposure <= 0 || symbols.length === 0) {
    for (const s of symbols) target.set(s.symbol, 0);
    return target;
  }
  const idx = rets ? [...rets.values()].reduce((a, x) => a + x, 0) / rets.size : 0;
  const raw = new Map<string, number>();
  let total = 0;
  for (const s of symbols) {
    const rel = rets ? (rets.get(s.symbol) ?? 0) - idx : 0;
    const w = Math.max(0.25, 1 + TILT * rel * 10);
    raw.set(s.symbol, w);
    total += w;
  }
  for (const s of symbols) {
    target.set(s.symbol, Math.min(maxWeight, (exposure * (raw.get(s.symbol) ?? 1)) / total));
  }
  return target;
}

function ordersToward(
  target: Map<string, number>,
  account: { cash_quote_units: string; equity_quote_units: string; positions: { symbol: string; qty: string }[] },
  band: number,
): Order[] {
  const equity = Number(BigInt(account.equity_quote_units)) / 10 ** quoteScale;
  let cash = Number(BigInt(account.cash_quote_units)) / 10 ** quoteScale;
  if (!(equity > 0)) return [];
  const held = new Map(account.positions.map((p) => [p.symbol, BigInt(p.qty)]));
  const orders: Order[] = [];
  const curWeight = (sym: string): number => {
    const info = symbols.find((s) => s.symbol === sym)!;
    const qty = held.get(sym) ?? 0n;
    const price = latestClose.get(sym) ?? 0;
    return (Number(qty) / 10 ** info.qtyScale) * price / equity;
  };
  // Sells first; their proceeds never fund this reply's buys.
  for (const s of symbols) {
    const qty = held.get(s.symbol) ?? 0n;
    if (qty === 0n) continue;
    const cur = curWeight(s.symbol);
    const tgt = target.get(s.symbol) ?? 0;
    if (cur - tgt <= band) continue;
    const frac = tgt <= 0 ? 1 : Math.min(1, (cur - tgt) / cur);
    const sellQty = frac >= 1 ? qty : BigInt(Math.floor(Number(qty) * frac));
    if (sellQty <= 0n) continue;
    orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol: s.symbol, qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  for (const s of symbols) {
    const cur = curWeight(s.symbol);
    const tgt = target.get(s.symbol) ?? 0;
    if (tgt - cur <= band) continue;
    const amount = Math.min((tgt - cur) * equity, cash);
    if (amount < MIN_ORDER_USDC) continue;
    const units = BigInt(Math.floor(amount * 10 ** quoteScale));
    if (units < minNotional) continue;
    orders.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol: s.symbol, notional_quote_units: units.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= amount;
  }
  const capped = orders.slice(0, maxOrdersPerBar);
  ordersSent += capped.length;
  return capped;
}

function decide(seq: number, account: { cash_quote_units: string; equity_quote_units: string; positions: { symbol: string; qty: string }[] }): Order[] {
  const t = seq - warmupBars;
  if (t < 0) return []; // warm-up: orders would be rejected
  if (retryTarget !== null && retriesLeft > 0) {
    retriesLeft--;
    return ordersToward(retryTarget, account, TIGHT_BAND);
  }
  retryTarget = null;
  const rets = basketReturns();
  if (!started) {
    started = true;
    const target = rets === null
      ? targetWeights(E_COLD, null)
      : targetWeights([...rets.values()].reduce((a, x) => a + x, 0) / rets.size > 0 ? E_UP : E_DOWN, rets);
    retryTarget = target;
    retriesLeft = 2;
    return ordersToward(target, account, 0);
  }
  if (t === 0 || t % REBALANCE_EVERY !== 0 || rets === null) return [];
  const idx = [...rets.values()].reduce((a, x) => a + x, 0) / rets.size;
  let exposure = idx > 0 ? E_UP : E_DOWN;
  if (exposure > E_VOL_CUT && basketVol() > VOL_CUT) exposure = E_VOL_CUT;
  // Guarantee the minimum-trades guardrail is comfortably met even in a one-way
  // window: one late rebalance with a tight band if almost nothing traded.
  const band = ordersSent < 10 && t >= 36 ? TIGHT_BAND : BAND;
  const target = targetWeights(exposure, rets);
  retryTarget = target;
  retriesLeft = 2;
  return ordersToward(target, account, band);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols.map((s: any) => ({ symbol: s.symbol, priceScale: s.price_scale, qtyScale: s.qty_scale }));
    warmupBars = msg.warmup_bars ?? 0;
    maxOrdersPerBar = msg.caps.max_orders_per_bar;
    maxWeight = Math.max(0.01, msg.caps.max_weight_bps / 10000 - 0.01);
    quoteScale = msg.capital.quote_scale;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    for (const s of symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars) {
      const info = symbols.find((s) => s.symbol === bar.symbol);
      if (!info) continue;
      latestClose.set(bar.symbol, Number(BigInt(bar.c)) / 10 ** info.priceScale);
    }
    for (const s of symbols) {
      const last = latestClose.get(s.symbol);
      if (last !== undefined) closes.get(s.symbol)!.push(last);
    }
    // The fills on this batch answer the previous reply: only a rejection keeps
    // the retry target alive; a clean fill (or no orders) clears it.
    if (retryTarget !== null && !(msg.fills ?? []).some((f: any) => f.status === 'rejected')) {
      retryTarget = null;
      retriesLeft = 0;
    }
    const orders = decide(msg.seq, msg.account);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
