// Solana 1H paper bot: cross-sectional short momentum rotation with an
// absolute trend filter, concentrated in about four names, with trailing
// stops and portfolio drawdown brakes. Deterministic: no clock, no env,
// no randomness; every decision comes from the bars and account state.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const TOP_N = 4;              // concentrated book: ~4 positions
const KEEP_RANK = 5;          // hysteresis: hold while ranked in top 5
const TARGET_W = 0.24;        // per-name target weight (cap is 25%)
const REBAL_EVERY = 4;        // bars between rotation reviews
const TRAIL = 0.08;           // per-name trailing stop from peak close
const COOLDOWN = 4;           // bars a stopped name stays out
const DD_HALF = 0.15;         // portfolio drawdown: halve target weights
const DD_FLAT = 0.195;        // portfolio drawdown: go to cash and lock
const BUY_SLIP_BPS = 350;
const SELL_SLIP_BPS = 500;    // exits matter more than price
const MIN_TRADE_USD = 80;     // ignore dust adjustments (fee drag)
const FINAL_BARS = 72;        // scored window length in hourly bars

interface BarRec { c: number; h: number; l: number; tp: number; v: number }

const hist = new Map<string, BarRec[]>();
const peak = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const desired = new Map<string, number>(); // symbol -> target weight
let equityPeak = 0;
let filledTrades = 0;
let locked = false;
let lastRebal = -100;

function price(state: BarsState, symbol: string, raw: string): number {
  const s = state.symbols.get(symbol);
  const scale = s === undefined ? 6 : s.price_scale;
  return Number(BigInt(raw)) / 10 ** scale;
}

function recordBars(state: BarsState, batch: Batch): void {
  for (const b of batch.bars) {
    const s = state.symbols.get(b.symbol);
    const c = price(state, b.symbol, b.c);
    const h = price(state, b.symbol, b.h);
    const l = price(state, b.symbol, b.l);
    let v = 0;
    if (b.v !== null && s !== undefined) v = Number(BigInt(b.v)) / 10 ** s.qty_scale;
    const arr = hist.get(b.symbol) ?? [];
    arr.push({ c, h, l, tp: (h + l + c) / 3, v });
    if (arr.length > 200) arr.splice(0, arr.length - 200);
    hist.set(b.symbol, arr);
  }
}

interface Signal {
  symbol: string;
  score: number;
  ret: number;
  close: number;
  qualified: boolean;
  trendOk: boolean;
}

function signal(symbol: string): Signal | null {
  const arr = hist.get(symbol);
  if (arr === undefined || arr.length < 4) return null;
  const n = arr.length;
  const look = Math.min(6, n - 1);
  const last = arr[n - 1]!;
  const ret = last.c / arr[n - 1 - look]!.c - 1;
  // Average bar range over the lookback, as the volatility yardstick.
  let rangeSum = 0;
  for (let i = n - look; i < n; i++) rangeSum += (arr[i]!.h - arr[i]!.l) / arr[i]!.c;
  const avgRange = Math.max(rangeSum / look, 0.002);
  const score = ret / avgRange;
  // MA over the same span and an expanding VWAP (capped at 48 bars so a
  // stale anchor from two days ago cannot veto a fresh trend).
  const maN = Math.min(6, n);
  let ma = 0;
  for (let i = n - maN; i < n; i++) ma += arr[i]!.c;
  ma /= maN;
  const vwapN = Math.min(48, n);
  let pv = 0;
  let vv = 0;
  for (let i = n - vwapN; i < n; i++) { pv += arr[i]!.tp * arr[i]!.v; vv += arr[i]!.v; }
  const vwap = vv > 0 ? pv / vv : ma;
  const qualified = ret > 0 && score > 1 && last.c > ma && last.c > vwap;
  const trendOk = ret > -0.01 && last.c > ma * 0.995;
  return { symbol, score, ret, close: last.c, qualified, trendOk };
}

function heldValue(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined) return 0;
  return Number(state.value(symbol, pos.qty)) / 1e6;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    recordBars(state, batch);
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    if (equity > equityPeak) equityPeak = equity;
    const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;
    const scored = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];
    const sold = new Set<string>();

    const sellAll = (symbol: string): void => {
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n || sold.has(symbol)) return;
      sold.add(symbol);
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIP_BPS });
    };

    // Portfolio brake: deep drawdown flattens everything and locks cash.
    // In cash the equity cannot recover, so the lock is effectively final;
    // that is the point — protect the 25% guardrail with room to spare.
    if (!locked && drawdown >= DD_FLAT) locked = true;
    if (locked) {
      for (const symbol of state.positions.keys()) sellAll(symbol);
      desired.clear();
      return orders;
    }

    // Per-name trailing stops, checked every bar.
    for (const symbol of state.positions.keys()) {
      const sig = signal(symbol);
      if (sig === null) continue;
      const p = Math.max(peak.get(symbol) ?? sig.close, sig.close);
      peak.set(symbol, p);
      if (sig.close <= p * (1 - TRAIL)) {
        sellAll(symbol);
        desired.delete(symbol);
        peak.delete(symbol);
        cooldownUntil.set(symbol, scored + COOLDOWN);
      }
    }
    for (const symbol of [...peak.keys()]) {
      if (!state.positions.has(symbol)) peak.delete(symbol);
    }

    const riskScale = drawdown >= DD_HALF ? 0.5 : 1;
    const signals: Signal[] = [];
    for (const symbol of state.symbols.keys()) {
      const sig = signal(symbol);
      if (sig !== null) signals.push(sig);
    }
    signals.sort((a, b) => b.score - a.score);
    const rank = new Map<string, number>();
    signals.forEach((s, i) => rank.set(s.symbol, i + 1));
    const sigOf = new Map(signals.map((s) => [s.symbol, s]));

    const nearEnd = scored >= FINAL_BARS - 3 && scored <= FINAL_BARS;
    const dueRebal = scored - lastRebal >= REBAL_EVERY || desired.size === 0;

    if (dueRebal && !nearEnd && signals.length > 0) {
      lastRebal = scored;
      // Rotation with hysteresis: keep held names still ranked well and
      // on-trend; fill remaining slots from qualified names in score order.
      const next = new Map<string, number>();
      for (const symbol of state.positions.keys()) {
        if (sold.has(symbol)) continue;
        const r = rank.get(symbol) ?? 99;
        const sig = sigOf.get(symbol);
        if (r <= KEEP_RANK && sig !== undefined && sig.trendOk) next.set(symbol, TARGET_W);
      }
      for (const sig of signals) {
        if (next.size >= TOP_N) break;
        if (next.has(sig.symbol) || !sig.qualified) continue;
        if ((cooldownUntil.get(sig.symbol) ?? -1) > scored) continue;
        next.set(sig.symbol, TARGET_W);
      }
      // SOL and JITOSOL are near-perfect substitutes; holding both at full
      // weight is one bet counted twice, so cap their combined weight.
      if (next.has('SOL') && next.has('JITOSOL')) {
        next.set('SOL', 0.15);
        next.set('JITOSOL', 0.15);
      }
      for (const [symbol, w] of next) next.set(symbol, w * riskScale);
      desired.clear();
      for (const [symbol, w] of next) desired.set(symbol, w);
      // Sell anything held that fell out of the desired book.
      for (const symbol of state.positions.keys()) {
        if (!desired.has(symbol)) {
          sellAll(symbol);
          cooldownUntil.set(symbol, scored + 1);
        }
      }
    }

    // Trim overweights back toward target (also enforces the halved cap
    // after the drawdown brake engages).
    for (const [symbol, w] of desired) {
      if (sold.has(symbol)) continue;
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n) continue;
      const value = heldValue(state, symbol);
      const excess = value - w * equity;
      if (excess > Math.max(MIN_TRADE_USD, 0.03 * equity) && value > 0) {
        const frac = Math.min(excess / value, 1);
        const qty = (pos.qty * BigInt(Math.floor(frac * 1e6))) / 1000000n;
        if (qty > 0n) {
          sold.add(symbol);
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIP_BPS });
        }
      }
    }

    // Buys: top desired names up to target. A sell in this same reply does
    // not fund buys, so size against cash on hand; any shortfall is topped
    // up next bar once the sell has settled.
    if (!nearEnd) {
      let cashLeft = cash * 0.98;
      const byScore = [...desired.entries()].sort(
        (a, b) => (sigOf.get(b[0])?.score ?? -99) - (sigOf.get(a[0])?.score ?? -99),
      );
      for (const [symbol, w] of byScore) {
        if (sold.has(symbol)) continue;
        if ((cooldownUntil.get(symbol) ?? -1) > scored && !state.positions.has(symbol)) continue;
        const deficit = w * equity - heldValue(state, symbol);
        if (deficit < Math.max(MIN_TRADE_USD, 0.02 * equity)) continue;
        const room = Number(state.weightRoom(symbol)) / 1e6;
        const spend = Math.min(deficit, room, cashLeft);
        if (spend < MIN_TRADE_USD) continue;
        cashLeft -= spend;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(spend * 1e6)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
      }
    }

    // Guardrail insurance: at least 8 filled trades. If late in the window
    // the count is short, add one small genuine top-up (or trim) every few
    // bars rather than churning for its own sake.
    if (scored >= 54 && scored < FINAL_BARS - 2 && filledTrades < 8 && orders.length === 0 && scored % 3 === 0) {
      const best = signals.find((s) => s.qualified && !sold.has(s.symbol));
      if (best !== undefined && cash > 400) {
        orders.push({
          side: 'buy',
          symbol: best.symbol,
          notional_quote_units: 150000000n,
          max_slippage_bps: BUY_SLIP_BPS,
        });
      } else {
        for (const symbol of state.positions.keys()) {
          const pos = state.positions.get(symbol)!;
          const qty = pos.qty / 20n;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIP_BPS });
            break;
          }
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
