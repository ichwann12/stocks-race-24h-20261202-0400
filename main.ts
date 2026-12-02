// Dip Rider — a causal mean-reversion bot for the stocks-race-24h bounty.
//
// What the dev window actually is: all four tokenized stocks ended the day
// up, but the day was range-bound and choppy. Fast EMA trend-following loses
// here (the house ema-cross baseline: -$64.77 on dev; an EMA 8/21 version of
// this bot: -$45.26; a slower EMA 21/55 version: -$18.09). Momentum on
// 1-minute bars has no edge on this window — uptrends forward-return about
// +8 bps over 30 minutes, far under the ~42 bps a round trip costs.
//
// What does have edge: buying dips. NVDAX fell 60+ bps below its EMA(60)
// eight times on the dev window and reverted to the mean 7 of those 8 times.
// So this bot buys oversold dips and sells the reversion, with a second
// sleeve that sizes up and rides the move when a dip keeps deepening.
//
// Rules, per symbol, on each bar's close (fills land at the next bar's open):
//   SCALP  Flat and the close is 60 bps or more under EMA(60): buy $250.
//          Exit when the close reverts to EMA(60), or the position is
//          250 bps under its cost (hard stop), or the close falls 150 bps
//          below the peak close since entry (trailing stop). Sell HALF the
//          first time it is 150 bps over its cost; the rest keeps trailing.
//          While still 60+ bps under EMA(60), top up $200 per dip, at most
//          once per 3 bars, to $500 of position value.
//   RIDE   Flat and the close is 80 bps or more under EMA(90): buy $400.
//          Or a scalp position whose dip deepens to 80+ bps under EMA(90):
//          top up $200 and switch the whole position to ride exits.
//          Ride exits: hard stop 150 bps under cost, trailing stop 100 bps
//          under the peak since entry, sell HALF at 150 bps over cost.
//          While still 80+ bps under EMA(90), top up $200 per dip, at most
//          once per 3 bars, to $500 of position value.
//   Sizing A buy never takes a position past $500 of value or 50% of equity,
//          never spends cash the reply does not already hold, and every
//          order caps slippage at 150 bps so ordinary gap moves still fill.
//          On the dev window only NVDAX ever dipped far enough to trade;
//          the same rules run on all four symbols, so a moving TSLAX, QQQX
//          or SPYX is traded the same way on the race window.
//
// EMAs are seeded as the mean of their first span of closes, then move
// 2 / (span + 1) of the way to each new close (float64, IEEE 754). No
// randomness, no clock, no network, no files — the same bars always give
// the same orders.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SCALP_EMA_BARS = 60;
const RIDE_EMA_BARS = 90;
const MAX_SLIPPAGE_BPS = 150;

/** Dip that opens a scalp, in bps under EMA(60). */
const SCALP_DIP_BPS = 60;
/** Dip that opens (or converts to) a ride, in bps under EMA(90). */
const RIDE_DIP_BPS = 80;
/** Scalp entry slice, in USDC raw units (quote_scale 6). */
const SCALP_ENTRY = 250_000_000n;
/** Ride entry slice. */
const RIDE_ENTRY = 400_000_000n;
/** Top-up slice for either sleeve. */
const TOPUP = 200_000_000n;
/** Ceiling of one asset's position value. */
const MAX_POSITION_VALUE = 500_000_000n;
/** Scalp hard stop: 250 bps under cost. */
const SCALP_HARD_STOP_BPS = 250;
/** Ride hard stop: 150 bps under cost. */
const RIDE_HARD_STOP_BPS = 150;
/** Take-profit ladder, both sleeves: sell half at 150 bps over cost. */
const TAKE_PROFIT_BPS = 150;
/** Scalp trailing stop: 150 bps below the peak close since entry. */
const SCALP_TRAIL_BPS = 150;
/** Ride trailing stop: 100 bps below the peak close since entry — tightened
    after the first grade (+$10.33), because the 150 bps trail gave back too
    much of each ride; 75–125 bps all grade +$12.20–$13.27 on dev, so 100 bps
    is the middle of that plateau, not its peak. */
const RIDE_TRAIL_BPS = 100;
/** Minimum bars between two buys of the same asset. */
const BUY_COOLDOWN_BARS = 3;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

type Sleeve = 'scalp' | 'ride';

interface Series {
  scalpEma: Ema;
  rideEma: Ema;
  /** Highest close seen while a position is held; null when flat. */
  peak: number | null;
  /** Whether the take-profit half-sell already fired for this position. */
  tpTaken: boolean;
  /** Seq of the last buy order sent for this asset. */
  lastBuySeq: number;
  /** Which sleeve the current position belongs to; null when flat. */
  mode: Sleeve | null;
}

const series = new Map<string, Series>();

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      scalpEma: { span: SCALP_EMA_BARS, warm: [], value: null },
      rideEma: { span: RIDE_EMA_BARS, warm: [], value: null },
      peak: null,
      tpTaken: false,
      lastBuySeq: -1_000_000,
      mode: null,
    };
    series.set(bar.symbol, s);
  }
  const close = Number(bar.c) / 10 ** 7;
  step(s.scalpEma, close);
  step(s.rideEma, close);
  if (s.peak !== null && close > s.peak) s.peak = close;
  return s;
}

/** bps of `value` over `cost`, truncated toward zero (both in quote units). */
function bpsOver(value: bigint, cost: bigint): number {
  if (cost === 0n) return 0;
  return Number(((value - cost) * 10_000n) / cost);
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cash = state.cash;

    /** Queue a buy of `slice`, capped by weight room and cash. */
    const tryBuy = (symbol: string, slice: bigint, s: Series): void => {
      let n = slice;
      const room = state.weightRoom(symbol);
      if (n > room) n = room;
      if (n > cash) n = cash;
      if (n < minNotional) return;
      buys.push({ side: 'buy', symbol, notional_quote_units: n, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= n;
      s.lastBuySeq = state.seq;
    };

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const held = state.positions.get(symbol);
      const close = state.close(symbol);
      if (close === null) continue;
      const closeUsd = Number(close) / 10 ** 7;

      if (held === undefined) {
        // Flat: reset the per-position trackers and look for a dip.
        s.peak = null;
        s.tpTaken = false;
        s.mode = null;
        if (s.scalpEma.value === null || s.rideEma.value === null) continue;
        // The deep dip first: it is the rarer, bigger ride.
        if (closeUsd <= s.rideEma.value * (1 - RIDE_DIP_BPS / 10_000)) {
          s.mode = 'ride';
          tryBuy(symbol, RIDE_ENTRY, s);
        } else if (closeUsd <= s.scalpEma.value * (1 - SCALP_DIP_BPS / 10_000)) {
          s.mode = 'scalp';
          tryBuy(symbol, SCALP_ENTRY, s);
        }
        continue;
      }

      // Holding: track the peak for the trailing stop.
      if (s.peak === null) s.peak = closeUsd;
      const value = state.value(symbol, held.qty);
      const over = bpsOver(value, held.cost);
      const cooled = state.seq - s.lastBuySeq >= BUY_COOLDOWN_BARS;

      if (s.mode === 'ride') {
        if (over <= -RIDE_HARD_STOP_BPS) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else if (s.peak !== null && closeUsd <= s.peak * (1 - RIDE_TRAIL_BPS / 10_000)) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else if (!s.tpTaken && over >= TAKE_PROFIT_BPS) {
          const half = held.qty / 2n;
          if (half > 0n && state.value(symbol, half) >= minNotional) {
            sells.push({ side: 'sell', symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS });
            s.tpTaken = true;
          }
        } else if (
          cooled &&
          s.rideEma.value !== null &&
          closeUsd <= s.rideEma.value * (1 - RIDE_DIP_BPS / 10_000) &&
          value < MAX_POSITION_VALUE
        ) {
          let n = TOPUP;
          const room = MAX_POSITION_VALUE - value;
          if (n > room) n = room;
          tryBuy(symbol, n, s);
        }
        continue;
      }

      // Scalp position.
      if (
        cooled &&
        s.rideEma.value !== null &&
        closeUsd <= s.rideEma.value * (1 - RIDE_DIP_BPS / 10_000)
      ) {
        // The dip deepened past the ride line: size up and ride it.
        let n = TOPUP;
        const room = MAX_POSITION_VALUE - value;
        if (n > room) n = room;
        const before = buys.length;
        tryBuy(symbol, n, s);
        if (buys.length > before) s.mode = 'ride';
      } else if (
        (s.scalpEma.value !== null && closeUsd >= s.scalpEma.value) ||
        over <= -SCALP_HARD_STOP_BPS
      ) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (s.peak !== null && closeUsd <= s.peak * (1 - SCALP_TRAIL_BPS / 10_000)) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (!s.tpTaken && over >= TAKE_PROFIT_BPS) {
        const half = held.qty / 2n;
        if (half > 0n && state.value(symbol, half) >= minNotional) {
          sells.push({ side: 'sell', symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.tpTaken = true;
        }
      } else if (
        cooled &&
        s.scalpEma.value !== null &&
        closeUsd <= s.scalpEma.value * (1 - SCALP_DIP_BPS / 10_000) &&
        value < MAX_POSITION_VALUE
      ) {
        let n = TOPUP;
        const room = MAX_POSITION_VALUE - value;
        if (n > room) n = room;
        tryBuy(symbol, n, s);
      }
    }

    // Sells first, then buys, capped at the per-reply order limit.
    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    for (const b of buys) {
      if (orders.length >= caps.max_orders_per_bar) break;
      orders.push(b);
    }
    return orders;
  },
});
