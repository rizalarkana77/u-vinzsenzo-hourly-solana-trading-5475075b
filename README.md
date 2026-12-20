# Snapback Weather II — Hourly Solana Trading Bot

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/rizalarkana77/u-vinzsenzo-hourly-solana-trading-5475075b/rank.svg)](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/rizalarkana77/u-vinzsenzo-hourly-solana-trading-5475075b/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)

Paper-only hourly bot for the 72-bar forward Solana window
(FARTCOIN/JITOSOL/POPCAT/RAY/SOL/WETH/WIF, $10,000 paper). Cash by
default, long-only, at most four positions.

## Strategy
- **Dip sleeve:** buy sharp washouts (r6 <= -2.5% or r12 <= -4.5%) only
  once the last hours settle and the 24h trend is not broken; harvest
  the snapback at +3%, hard stop -3.5%.
- **Trend sleeve:** smaller size, only with breadth >= 55% and market
  r6 positive; relative strength ranked by r12/sigma.
- **Risk:** volatility-scaled sizing, 50bps impact cap, drawdown
  governor halving exposure past 10-15% (guardrail is 25%), trailing
  exit, time stops, late pacing so the 8-trade minimum is met without
  churn. Deterministic: no clock, no randomness, ties break by symbol.

## Layout
- `main.ts` — the bot (Node 22, no network).
- `vendor/makefun-bars.ts` — house bars-replay interface.

