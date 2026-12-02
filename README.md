# Dip Rider — stocks-race-24h-20261202-0400

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/ichwann12/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/ichwann12/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A causal mean-reversion bot that trades four tokenized stocks (NVDAX, QQQX,
SPYX, TSLAX) on 1-minute bars with $1,000 of paper money, long only, for the
make.fun bounty "Race a tokenized stock trading bot live for 24 hours".

## Strategy

The dev window is range-bound and choppy, and 1-minute momentum has no edge
on it (the house ema-cross baseline loses $64.77; trend-following versions of
this bot lost $18–$45). Buying dips does: NVDAX fell 60+ bps below its
EMA(60) eight times on dev and reverted to the mean 7 of 8 times.

- **Scalp:** flat and the close is 60+ bps under EMA(60) → buy $250. Exit
  on reversion to EMA(60), hard stop −250 bps, trailing stop −150 bps from
  the peak, sell half at +150 bps. Top up $200 per dip (max $500/asset).
- **Ride:** flat and the close is 80+ bps under EMA(90) → buy $400; a scalp
  position whose dip deepens that far converts to a ride. Ride exits: hard
  stop −150 bps, trailing stop −100 bps, sell half at +150 bps.
- Every order caps slippage at 150 bps; buys never exceed cash on hand or
  50% of equity per asset. No randomness, no clock, no network, no files.

Dev backtest (grade-local, two runs byte-identical): **net PnL +$12.48,
28 trades, win rate 0.78, max drawdown 1.16%** — vs the house ema-cross
baseline at −$64.77 / 175 trades / win rate 0.10.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (Node 22,
standard library only). The `vendor/makefun-bars.ts` shim is a byte-identical
copy of the kit SDK. To grade locally from the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```
