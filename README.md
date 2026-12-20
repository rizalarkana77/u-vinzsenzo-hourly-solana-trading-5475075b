# Snapback Weather II — Hourly Solana Trading Bot

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/rizalarkana77/u-vinzsenzo-hourly-solana-trading-5475075b/rank.svg)](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/rizalarkana77/u-vinzsenzo-hourly-solana-trading-5475075b/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)

Paper-only hourly bot for the 72-bar forward Solana window:
$10,000 of paper money across FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF. Nothing is traded for real. Cash is the
default position; long only; at most four positions at once.

## Strategy

In a 72-hour window, chasing the strongest hourly momentum
usually pays more in fees and market impact than it earns. The
repeatable edges are mean reversion after a washout and trend
that the whole basket confirms. So the bot runs two sleeves:

- **Dip sleeve (24% weight).** Buys a name down at least 2.5%
  over 6 hours or 4.5% over 12, but only once the last hours
  have stopped falling and the 24-hour trend is not broken.
  Harvests the snapback at +2.6%; hard stop at -3.5%.
- **Trend sleeve (18% weight).** Only when at least 55% of the
  basket is rising over 6 hours and the median name is up.
  Ranks candidates by 12-hour return per unit of volatility.

## Risk controls

- Volatility-scaled sizing: calmer names may carry slightly
  more, wild names carry less.
- Market-impact cap of 50 bps per order; dust orders under $50
  are skipped because round-trip costs would dominate.
- Drawdown governor: exposure halves past 10% drawdown and
  halves again past 15%, far inside the 25% guardrail.
- Trailing exit after +3%, a trim at +6%, time stops at 28 and
  40 hours, and a six-hour cooldown after every full exit.
- Late pacing guarantees the eight-trade minimum guardrail by
  design, taking the largest dislocation still on offer.

Deterministic throughout: no clock, no randomness, no network,
every tie broken by symbol name, so two runs of the same bars
produce byte-identical action logs.

## Why this shape beats buy-and-hold

Buy-and-hold owns the whole basket through every hour of the
window, including the worst ones. This bot owns nothing by
default, so a falling window mostly passes it by, and it only
risks capital when a setup with a defined exit appears. The
dip sleeve monetises the snapback that hourly washouts in
liquid Solana names so often produce once selling exhausts.
The trend sleeve only participates when breadth confirms, so
it avoids buying one green candle in a red basket. Position
size shrinks as volatility rises, exits are decided before
entries are allowed, and the drawdown governor guarantees the
bot can never ride a position into the guardrail. In a rising
window it gives up some upside versus holding everything; in
flat or falling windows, which are at least as likely over any
given 72 hours, cash plus snapbacks is the stronger hand.

## Layout

- `main.ts` — the bot, Node 22, no dependencies.
- `vendor/makefun-bars.ts` — the house bars-replay interface.
- `LICENSE` — MIT, with SPDX-License-Identifier.
