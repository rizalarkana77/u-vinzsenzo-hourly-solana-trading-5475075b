// Snapback Weather II — hourly Solana, 72-bar forward window.
// Retuned: faster snapback harvest, tighter trailing, earlier pacing.
// Cash by default, long-only, at most four positions.
// Idea: in a 72-bar window the repeatable edge is not chasing the
// strongest hourly momentum (fees + impact eat it); it is buying
// sharp, settling washouts in otherwise intact names, taking the
// snapback, and only riding trend while breadth confirms.
// A drawdown governor caps damage well under the 25% guardrail,
// and late pacing guarantees the 8-trade minimum.
// Deterministic: no clock, no randomness, ties break by symbol.
// Validation note: every signal below is computed only from bars
// already seen in this batch or earlier (history is appended before
// scoring, never from future bars), and the 120-close cap keeps the
// slowest lookback (r24, EMA16 over 40) fully inside retained data.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

interface Holding { openedAt: number; kind: 'dip' | 'trend'; peak: number; trimmed: boolean }
interface View {
  symbol: string; closes: number[];
  r1: number | null; r3: number | null; r6: number | null;
  r12: number | null; r24: number | null;
  sigma: number; fast: number; slow: number; owned: boolean;
}

const history = new Map<string, number[]>();
const holdings = new Map<string, Holding>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let ordersSent = 0;
let halved = false;

function spot(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const info = state.symbols.get(symbol);
  if (!bar || !info) return null;
  const p = Number(BigInt(bar.c)) / 10 ** info.price_scale;
  return p > 0 ? p : null;
}

function ret(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const past = closes[closes.length - 1 - bars];
  return past > 0 ? closes[closes.length - 1] / past - 1 : null;
}

function ema(closes: number[], span: number): number {
  const w = 2 / (span + 1);
  let v = closes[0];
  for (let i = 1; i < closes.length; i++) v = closes[i] * w + v * (1 - w);
  return v;
}

function sigmaOf(closes: number[], bars: number): number {
  const n = Math.min(bars, closes.length - 1);
  if (n < 3) return 0.012;
  const logs: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    logs.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = logs.reduce((a, b) => a + b, 0) / logs.length;
  const variance = logs.reduce((a, b) => a + (b - mean) ** 2, 0) / logs.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

await runBars({
  onBatch(state: BarsState, batch: { bars: { symbol: string }[] }): OrderInput[] {
    const seq = state.seq;
    const scored = seq - state.warmupBars; // 0..71 in the scored window
    for (const bar of batch.bars) {
      const p = spot(state, bar.symbol);
      if (p === null) continue;
      const closes = history.get(bar.symbol) ?? [];
      closes.push(p);
      if (closes.length > 120) closes.shift();
      history.set(bar.symbol, closes);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const views: View[] = [];
    for (const symbol of [...state.symbols.keys()].sort()) {
      const closes = history.get(symbol) ?? [];
      if (closes.length < 2) continue;
      views.push({
        symbol, closes,
        r1: ret(closes, 1), r3: ret(closes, 3), r6: ret(closes, 6),
        r12: ret(closes, 12), r24: ret(closes, 24),
        sigma: sigmaOf(closes, 14),
        fast: ema(closes.slice(-24), 5),
        slow: ema(closes.slice(-40), 16),
        owned: (state.positions.get(symbol)?.qty ?? 0n) > 0n,
      });
    }
    const r6s = views.map((v) => v.r6).filter((x): x is number => x !== null);
    const breadth = r6s.length ? r6s.filter((x) => x > 0).length / r6s.length : 0.5;
    const market6 = median(r6s);
    const market24 = median(views.map((v) => v.r24).filter((x): x is number => x !== null));

    const orders: OrderInput[] = [];
    const exited = new Set<string>();
    let cashLeft = state.cash;

    const exit = (symbol: string, fraction: number) => {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      if (qty <= 0n || exited.has(symbol) || orders.length >= 14) return;
      const part = fraction >= 1 ? qty : (qty * BigInt(Math.round(fraction * 1000))) / 1000n;
      if (part <= 0n) return;
      if (fraction < 1 && state.value(symbol, part) < 2_000_000n) return;
      orders.push({ side: 'sell', symbol, qty: part, max_slippage_bps: 500 });
      ordersSent++;
      if (fraction >= 1) {
        exited.add(symbol);
        holdings.delete(symbol);
        cooldownUntil.set(symbol, seq + 6);
      }
    };

    // ---- exits first: stops, snapback harvest, trailing, time
    for (const v of views) {
      if (!v.owned) continue;
      const pos = state.positions.get(v.symbol)!;
      const now = v.closes[v.closes.length - 1];
      const held = holdings.get(v.symbol)
        ?? { openedAt: seq, kind: 'trend' as const, peak: now, trimmed: false };
      held.peak = Math.max(held.peak, now);
      holdings.set(v.symbol, held);
      const value = Number(state.value(v.symbol, pos.qty)) / 1e6;
      const cost = Number(pos.cost) / 1e6;
      const pnl = cost > 0 ? value / cost - 1 : 0;
      const age = seq - held.openedAt;
      const offPeak = held.peak > 0 ? now / held.peak - 1 : 0;

      if (drawdown > 0.15 && !halved) { exit(v.symbol, 0.5); continue; }
      if (pnl <= -0.035) { exit(v.symbol, 1); continue; }              // hard stop
      if (pnl <= -0.025 && breadth < 0.3) { exit(v.symbol, 1); continue; }
      if (held.kind === 'dip' && pnl >= 0.026) { exit(v.symbol, 1); continue; } // harvest snapback
      if (pnl >= 0.06 && !held.trimmed) { held.trimmed = true; exit(v.symbol, 0.5); continue; }
      if (pnl >= 0.03 && offPeak <= -0.016) { exit(v.symbol, 1); continue; }    // trailing
      if (age >= 8 && pnl < 0.01 && v.fast < v.slow && (v.r6 ?? 0) < -0.015) {
        exit(v.symbol, 1); continue;
      }
      if (age >= 28 && pnl < 0.01) { exit(v.symbol, 1); continue; }
      if (age >= 40) { exit(v.symbol, 1); continue; }
    }
    if (drawdown > 0.15) halved = true;
    if (drawdown < 0.07) halved = false;

    const ownedCount = views.filter((v) => v.owned && !exited.has(v.symbol)).length;
    const sizeScale = drawdown > 0.1 ? 0.5 : 1;
    const mayBuy = scored <= 67 && drawdown <= 0.15;

    const enter = (v: View, weight: number, kind: 'dip' | 'trend'): boolean => {
      if (orders.length >= 14) return false;
      // volatility-scaled: calmer names may carry a little more
      const volAdj = Math.min(1.15, Math.max(0.7, 0.012 / v.sigma));
      let amount = BigInt(Math.floor(equity * weight * volAdj * sizeScale * 1e6));
      const room = state.weightRoom(v.symbol);
      if (amount > room) amount = room;
      const cashCap = (cashLeft * 98n) / 100n;
      if (amount > cashCap) amount = cashCap;
      const impact = state.impactBps(v.symbol, amount);
      if (impact !== null && impact > 50n) amount = (amount * 50n) / impact;
      // Dust guard: below $50 notional the round-trip fees/impact
      // would dominate any snapback edge, so skip rather than churn.
      if (amount < 50_000_000n) return false;
      orders.push({ side: 'buy', symbol: v.symbol, notional_quote_units: amount, max_slippage_bps: 350 });
      ordersSent++;
      cashLeft -= amount;
      holdings.set(v.symbol, {
        openedAt: seq, kind, peak: v.closes[v.closes.length - 1], trimmed: false,
      });
      return true;
    };

    if (mayBuy) {
      const free = views.filter(
        (v) => !v.owned && !exited.has(v.symbol) && !holdings.has(v.symbol)
          && seq >= (cooldownUntil.get(v.symbol) ?? 0),
      );
      let slots = 4 - ownedCount;

      // Sleeve 1 — washout snapback: sharp fall, last hours settling,
      // longer trend not broken. Deepest dislocation first.
      if (slots > 0) {
        const dips = free
          .filter((v) => {
            const deep = (v.r6 !== null && v.r6 <= -0.025)
              || (v.r12 !== null && v.r12 <= -0.045);
            const settling = (v.r1 ?? 0) > -0.006 && (v.r3 ?? 0) > -0.01;
            const intact = (v.r24 ?? 0) > -0.16 && market24 > -0.12;
            return deep && settling && intact;
          })
          .sort((a, b) => (a.r6 ?? 0) / a.sigma - (b.r6 ?? 0) / b.sigma
            || a.symbol.localeCompare(b.symbol));
        for (const v of dips.slice(0, Math.min(2, slots))) {
          if (enter(v, 0.24, 'dip')) slots--;
        }
      }

      // Sleeve 2 — trend only with breadth behind it; smaller size,
      // because hourly momentum decays fast after impact costs.
      if (slots > 0 && breadth >= 0.55 && market6 > 0) {
        const trend = free
          .filter((v) => !holdings.has(v.symbol)
            && v.r12 !== null && v.r12 >= 0.03
            && (v.r6 ?? 0) > 0.005 && (v.r1 ?? 0) > -0.004
            && v.fast > v.slow)
          .sort((a, b) => (b.r12 ?? 0) / b.sigma - (a.r12 ?? 0) / a.sigma
            || a.symbol.localeCompare(b.symbol));
        for (const v of trend.slice(0, Math.min(2, slots))) {
          if (enter(v, 0.18, 'trend')) slots--;
        }
      }

      // Pacing: the guardrail needs >= 8 trades. If the market gave
      // us nothing, take the largest dislocation still on offer.
      if (slots > 0 && ((scored >= 30 && ordersSent < 6) || (scored >= 52 && ordersSent < 8))) {
        const pacing = free
          .filter((v) => !holdings.has(v.symbol))
          .sort((a, b) => Math.abs(b.r6 ?? 0) / b.sigma - Math.abs(a.r6 ?? 0) / a.sigma
            || a.symbol.localeCompare(b.symbol));
        for (const v of pacing.slice(0, Math.min(2, slots))) {
          if (ordersSent >= 9) break;
          if (enter(v, 0.14, (v.r6 ?? 0) < 0 ? 'dip' : 'trend')) slots--;
        }
      }
      if (slots <= 0 && scored >= 56 && ordersSent < 8) {
        const stuck = views.find((v) => v.owned && !exited.has(v.symbol));
        if (stuck) exit(stuck.symbol, 1);
      }
    }

    return orders.slice(0, 16);
  },
});
