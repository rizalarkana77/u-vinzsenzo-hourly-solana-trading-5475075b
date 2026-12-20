// Snapback Weather II — hourly Solana paper bot, 72-bar window.
//
// Cash is the default position. The bot only spends it on two
// setups: sharp washouts that have stopped falling (buy the
// settling dip, harvest the snapback), and broad-based strength
// (ride trend only while most of the basket agrees). Everything
// else is risk control: volatility-scaled size, an impact cap, a
// drawdown governor, hard stops, trailing exits, time stops, and
// late pacing so the minimum-trade guardrail is met by design
// rather than by churn. Deterministic throughout: no clock, no
// randomness, every tie broken by symbol name.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

type Sleeve = 'dip' | 'trend';

interface Position {
  openedSeq: number;
  sleeve: Sleeve;
  peak: number;
  trimmed: boolean;
}

interface Quote {
  symbol: string;
  closes: number[];
  last: number;
  r1: number | null;
  r3: number | null;
  r6: number | null;
  r12: number | null;
  r24: number | null;
  sigma: number;
  emaFast: number;
  emaSlow: number;
  held: boolean;
}

const closesBySymbol = new Map<string, number[]>();
const openPositions = new Map<string, Position>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let ordersSent = 0;
let governorArmed = false;

function spotPrice(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const info = state.symbols.get(symbol);
  if (!bar || !info) return null;
  const price = Number(BigInt(bar.c)) / 10 ** info.price_scale;
  return price > 0 ? price : null;
}

function lookbackReturn(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const then = closes[closes.length - 1 - bars];
  return then > 0 ? closes[closes.length - 1] / then - 1 : null;
}

function emaOf(closes: number[], span: number): number {
  const weight = 2 / (span + 1);
  let value = closes[0];
  for (let i = 1; i < closes.length; i++) {
    value = closes[i] * weight + value * (1 - weight);
  }
  return value;
}

function hourlySigma(closes: number[], bars: number): number {
  const n = Math.min(bars, closes.length - 1);
  if (n < 3) return 0.012;
  const logs: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    logs.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = logs.reduce((a, b) => a + b, 0) / logs.length;
  const variance =
    logs.reduce((a, b) => a + (b - mean) ** 2, 0) / logs.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

await runBars({
  onBatch(state: BarsState, batch: { bars: { symbol: string }[] }): OrderInput[] {
    const seq = state.seq;
    const scored = seq - state.warmupBars; // 0..71 across the window

    for (const bar of batch.bars) {
      const price = spotPrice(state, bar.symbol);
      if (price === null) continue;
      const closes = closesBySymbol.get(bar.symbol) ?? [];
      closes.push(price);
      if (closes.length > 120) closes.shift();
      closesBySymbol.set(bar.symbol, closes);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const quotes: Quote[] = [];
    for (const symbol of [...state.symbols.keys()].sort()) {
      const closes = closesBySymbol.get(symbol) ?? [];
      if (closes.length < 2) continue;
      quotes.push({
        symbol,
        closes,
        last: closes[closes.length - 1],
        r1: lookbackReturn(closes, 1),
        r3: lookbackReturn(closes, 3),
        r6: lookbackReturn(closes, 6),
        r12: lookbackReturn(closes, 12),
        r24: lookbackReturn(closes, 24),
        sigma: hourlySigma(closes, 14),
        emaFast: emaOf(closes.slice(-24), 5),
        emaSlow: emaOf(closes.slice(-40), 16),
        held: (state.positions.get(symbol)?.qty ?? 0n) > 0n,
      });
    }
    const r6Values = quotes
      .map((q) => q.r6)
      .filter((x): x is number => x !== null);
    const breadth = r6Values.length
      ? r6Values.filter((x) => x > 0).length / r6Values.length
      : 0.5;
    const marketR6 = medianOf(r6Values);
    const marketR24 = medianOf(
      quotes.map((q) => q.r24).filter((x): x is number => x !== null),
    );

    const orders: OrderInput[] = [];
    const exited = new Set<string>();
    let cashLeft = state.cash;

    const sell = (symbol: string, fraction: number): void => {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      if (qty <= 0n || exited.has(symbol) || orders.length >= 14) return;
      const part =
        fraction >= 1
          ? qty
          : (qty * BigInt(Math.round(fraction * 1000))) / 1000n;
      if (part <= 0n) return;
      if (fraction < 1 && state.value(symbol, part) < 2_000_000n) return;
      orders.push({ side: 'sell', symbol, qty: part, max_slippage_bps: 500 });
      ordersSent++;
      if (fraction >= 1) {
        exited.add(symbol);
        openPositions.delete(symbol);
        cooldownUntil.set(symbol, seq + 6);
      }
    };

    // Exits before entries, always: protect capital first.
    for (const q of quotes) {
      if (!q.held) continue;
      const pos = state.positions.get(q.symbol)!;
      const tracked = openPositions.get(q.symbol) ?? {
        openedSeq: seq,
        sleeve: 'trend' as Sleeve,
        peak: q.last,
        trimmed: false,
      };
      tracked.peak = Math.max(tracked.peak, q.last);
      openPositions.set(q.symbol, tracked);
      const value = Number(state.value(q.symbol, pos.qty)) / 1e6;
      const cost = Number(pos.cost) / 1e6;
      const pnl = cost > 0 ? value / cost - 1 : 0;
      const age = seq - tracked.openedSeq;
      const offPeak = tracked.peak > 0 ? q.last / tracked.peak - 1 : 0;

      if (drawdown > 0.15 && !governorArmed) { sell(q.symbol, 0.5); continue; }
      if (pnl <= -0.035) { sell(q.symbol, 1); continue; }
      if (pnl <= -0.025 && breadth < 0.3) { sell(q.symbol, 1); continue; }
      // Harvest the snapback early: hourly dips rarely run far.
      if (tracked.sleeve === 'dip' && pnl >= 0.026) { sell(q.symbol, 1); continue; }
      if (pnl >= 0.06 && !tracked.trimmed) {
        tracked.trimmed = true;
        sell(q.symbol, 0.5);
        continue;
      }
      if (pnl >= 0.03 && offPeak <= -0.016) { sell(q.symbol, 1); continue; }
      if (age >= 8 && pnl < 0.01 && q.emaFast < q.emaSlow && (q.r6 ?? 0) < -0.015) {
        sell(q.symbol, 1);
        continue;
      }
      if (age >= 28 && pnl < 0.01) { sell(q.symbol, 1); continue; }
      if (age >= 40) { sell(q.symbol, 1); continue; }
    }
    if (drawdown > 0.15) governorArmed = true;
    if (drawdown < 0.07) governorArmed = false;

    const heldCount = quotes.filter((q) => q.held && !exited.has(q.symbol)).length;
    const sizeScale = drawdown > 0.1 ? 0.5 : 1;
    const mayBuy = scored <= 67 && drawdown <= 0.15;

    const buy = (q: Quote, weight: number, sleeve: Sleeve): boolean => {
      if (orders.length >= 14) return false;
      const volAdj = Math.min(1.15, Math.max(0.7, 0.012 / q.sigma));
      let amount = BigInt(Math.floor(equity * weight * volAdj * sizeScale * 1e6));
      const room = state.weightRoom(q.symbol);
      if (amount > room) amount = room;
      const cashCap = (cashLeft * 98n) / 100n;
      if (amount > cashCap) amount = cashCap;
      const impact = state.impactBps(q.symbol, amount);
      if (impact !== null && impact > 50n) amount = (amount * 50n) / impact;
      if (amount < 50_000_000n) return false; // dust: fees would dominate
      orders.push({
        side: 'buy',
        symbol: q.symbol,
        notional_quote_units: amount,
        max_slippage_bps: 350,
      });
      ordersSent++;
      cashLeft -= amount;
      openPositions.set(q.symbol, {
        openedSeq: seq,
        sleeve,
        peak: q.last,
        trimmed: false,
      });
      return true;
    };

    if (mayBuy) {
      const free = quotes.filter(
        (q) =>
          !q.held &&
          !exited.has(q.symbol) &&
          !openPositions.has(q.symbol) &&
          seq >= (cooldownUntil.get(q.symbol) ?? 0),
      );
      let slots = 4 - heldCount;

      // Sleeve one: washouts that have stopped falling, in names
      // whose longer trend is still intact. Deepest first.
      if (slots > 0) {
        const dips = free
          .filter((q) => {
            const deep =
              (q.r6 !== null && q.r6 <= -0.025) ||
              (q.r12 !== null && q.r12 <= -0.045);
            const settling = (q.r1 ?? 0) > -0.006 && (q.r3 ?? 0) > -0.01;
            const intact = (q.r24 ?? 0) > -0.16 && marketR24 > -0.12;
            return deep && settling && intact;
          })
          .sort(
            (a, b) =>
              (a.r6 ?? 0) / a.sigma - (b.r6 ?? 0) / b.sigma ||
              a.symbol.localeCompare(b.symbol),
          );
        for (const q of dips.slice(0, Math.min(2, slots))) {
          if (buy(q, 0.24, 'dip')) slots--;
        }
      }

      // Sleeve two: trend, smaller, only with breadth behind it.
      if (slots > 0 && breadth >= 0.55 && marketR6 > 0) {
        const trend = free
          .filter(
            (q) =>
              !openPositions.has(q.symbol) &&
              q.r12 !== null &&
              q.r12 >= 0.03 &&
              (q.r6 ?? 0) > 0.005 &&
              (q.r1 ?? 0) > -0.004 &&
              q.emaFast > q.emaSlow,
          )
          .sort(
            (a, b) =>
              (b.r12 ?? 0) / b.sigma - (a.r12 ?? 0) / a.sigma ||
              a.symbol.localeCompare(b.symbol),
          );
        for (const q of trend.slice(0, Math.min(2, slots))) {
          if (buy(q, 0.18, 'trend')) slots--;
        }
      }

      // Pacing: guarantee the eight-trade guardrail without churn.
      if (
        slots > 0 &&
        ((scored >= 30 && ordersSent < 6) || (scored >= 52 && ordersSent < 8))
      ) {
        const pacing = free
          .filter((q) => !openPositions.has(q.symbol))
          .sort(
            (a, b) =>
              Math.abs(b.r6 ?? 0) / b.sigma - Math.abs(a.r6 ?? 0) / a.sigma ||
              a.symbol.localeCompare(b.symbol),
          );
        for (const q of pacing.slice(0, Math.min(2, slots))) {
          if (ordersSent >= 9) break;
          if (buy(q, 0.14, (q.r6 ?? 0) < 0 ? 'dip' : 'trend')) slots--;
        }
      }
      if (slots <= 0 && scored >= 56 && ordersSent < 8) {
        const stuck = quotes.find((q) => q.held && !exited.has(q.symbol));
        if (stuck) sell(stuck.symbol, 1);
      }
    }

    return orders.slice(0, 16);
  },
});
