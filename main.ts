// Anchor-and-ride scalper for the cbBTC 4-hour scalp race.
//
// The idea, in one paragraph: hold a target exposure that leans against the
// price's deviation from a slow anchor (buy the dips, trim the rips), but
// never fade a real move -- when the 30-minute return is strong the target
// jumps to 90% and the bot rides the rally, and when the 15-minute return
// breaks down below the slow average the bot flattens everything and sits
// out. Trades are $100 slices, one per bar at most, and a slice only fires
// once the close has moved at least 2 bps since the last trade, so the bot
// does not churn on noise wiggles. Every fee is 4 bps plus 2 bps of
// slippage, so a round trip costs about 15 bps; the bot only trades when the
// move that triggers it is big enough to be worth that.
//
// What the numbers are:
//   - anchor: EMA(60) of closes. z = (close / anchor - 1) in bps.
//   - slow average: EMA(120), the reference the cliff exit is measured
//     against.
//   - centre: 0.65 of equity at zero deviation, drifting with the 240-bar
//     return (centre = 0.65 + slow240 / 300, clamped to [0, 1]).
//   - target fraction = clamp(centre - z / 60, 0, 1): a 60 bps dip below the
//     anchor lifts the target to 100%, a 60 bps rip above it drops the
//     target toward 0.
//   - ride: while the 30-minute return is above +40 bps the target is at
//     least 0.90 -- the bot holds through a rally instead of selling it.
//   - cliff exit: while the 15-minute return is below -25 bps AND the close
//     is below EMA(120), sell everything and stay out until the 30-minute
//     return is above +25 bps or 90 bars have passed.
//   - knife filter: never buy while the 10-minute return is below -15 bps
//     (a freefall), never sell while it is above +15 bps (a breakout).
//   - minimum move: a slice only fires once the close has moved 2 bps from
//     the price of the last trade.
//
// The bot reads only the bars it is sent, keeps no wall clock, no
// environment and no randomness: the same bars always give the same orders.
// All arithmetic is float64 on closes and integer (bigint) quote units for
// the amounts, so the two graded executions agree byte for byte.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/** Slow anchor span (bars). */
const ANCHOR_SPAN = 60;
/** Slow average span (bars), the cliff exit's reference. */
const SLOW_SPAN = 120;
/** Exposure at zero deviation from the anchor, as a fraction of equity. */
const CENTRE = 0.65;
/** bps of deviation that swing the target by the full 0..1 range. */
const SPAN_BPS = 60;
/** Divisor for the 240-bar return's pull on the centre. */
const CENTRE_DIV = 300;
/** 30-minute return above which the bot rides at RIDE_FRAC. */
const RIDE_R30_BPS = 40;
const RIDE_FRAC = 0.9;
/** Cliff exit: 15-minute return below this, with the close under EMA(120). */
const EXIT_R15_BPS = -25;
/** Re-entry: 30-minute return above this ends the cool-off early. */
const REENTER_R30_BPS = 25;
/** Bars to stay out after a cliff exit, unless the re-entry return fires. */
const COOL_BARS = 90;
/** Knife filter: 10-minute return beyond this blocks a trade that way. */
const KNIFE_R10_BPS = 15;
/** A slice only fires once the close moved this far from the last trade. */
const MIN_MOVE_BPS = 2;
/** One slice, in quote units ($100). */
const SLICE_QUOTE = 100_000_000n;
/** Slippage cap on every order, in bps (1% past the deciding close). */
const MAX_SLIPPAGE_BPS = 100;

interface Series {
  /** Closes seen so far, oldest first, as plain numbers (price-scale units). */
  closes: number[];
  /** EMA(ANCHOR_SPAN) of the closes, seeded on the first close. */
  anchor: number | null;
  /** EMA(SLOW_SPAN) of the closes, seeded on the first close. */
  slow: number | null;
  /** Close at which the last trade was decided, or the first close. */
  lastPx: number | null;
  /** True while the bot is sitting out after a cliff exit. */
  out: boolean;
  /** Bar index (closes.length - 1) at which the exit fired. */
  outBar: number;
}

const series: Series = { closes: [], anchor: null, slow: null, lastPx: null, out: false, outBar: -1_000_000 };

/** Simple return of the close at index i over the close w bars earlier, in bps (0 when too early). */
function retBps(closes: number[], i: number, w: number): number {
  if (i < w) return 0;
  return (closes[i] / closes[i - w] - 1) * 10_000;
}

/** Quantity of the symbol worth at least `valueQuote` quote units at `price` (both bigints, scales from hello). Ceiling division: the truncated quantity would be worth a hair under the target and trip the minimum-notional check, so round up. */
function qtyForValue(valueQuote: bigint, price: bigint, symbol: { qty_scale: number; price_scale: number }, quoteScale: number): bigint {
  const num = valueQuote * 10n ** BigInt(symbol.qty_scale + symbol.price_scale);
  const den = price * 10n ** BigInt(quoteScale);
  return (num + den - 1n) / den;
}

await runBars({
  onBatch(state: BarsState, batch: { bars: Bar[] }) {
    const symbol = state.hello.symbols[0];
    if (symbol === undefined) return [];
    const bar = batch.bars.find((b) => b.symbol === symbol.symbol);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    const closes = series.closes;
    closes.push(close);
    const i = closes.length - 1;

    // Indicators read every bar, warm-up included; orders wait below.
    const aFast = 2 / (ANCHOR_SPAN + 1);
    series.anchor = series.anchor === null ? close : series.anchor + aFast * (close - series.anchor);
    const aSlow = 2 / (SLOW_SPAN + 1);
    series.slow = series.slow === null ? close : series.slow + aSlow * (close - series.slow);
    if (series.lastPx === null) series.lastPx = close;
    if (state.warmingUp) return [];

    const r15 = retBps(closes, i, 15);
    const r30 = retBps(closes, i, 30);
    const r10 = retBps(closes, i, 10);
    const slow240 = retBps(closes, i, 240);

    // Cliff exit and cool-off.
    if (series.out) {
      if (r30 > REENTER_R30_BPS || i - series.outBar >= COOL_BARS) series.out = false;
      else return [];
    } else if (r15 < EXIT_R15_BPS && series.slow !== null && close < series.slow) {
      series.out = true;
      series.outBar = i;
      series.lastPx = close;
      const held = state.positions.get(symbol.symbol);
      if (held !== undefined && held.qty > 0n) {
        return [{ side: 'sell', symbol: symbol.symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Exposure target: lean against the deviation, ride a strong rally.
    const z = series.anchor !== null ? (close / series.anchor - 1) * 10_000 : 0;
    const centre = Math.max(0, Math.min(1, CENTRE + slow240 / CENTRE_DIV));
    let frac = Math.max(0, Math.min(1, centre - z / SPAN_BPS));
    if (r30 > RIDE_R30_BPS) frac = Math.max(frac, RIDE_FRAC);

    const equity = state.equity;
    const target = BigInt(Math.floor(Number(equity) * frac));
    const held = state.positions.get(symbol.symbol);
    const heldQty = held === undefined ? 0n : held.qty;
    const posVal = state.value(symbol.symbol, heldQty);
    const diff = target - posVal;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const moved = Math.abs(close / series.lastPx - 1) * 10_000;

    if (diff >= SLICE_QUOTE) {
      // Buy one slice toward the target.
      if (r10 < -KNIFE_R10_BPS || moved < MIN_MOVE_BPS) return [];
      let size = diff < state.cash ? diff : state.cash;
      if (size > SLICE_QUOTE) size = SLICE_QUOTE;
      if (size < SLICE_QUOTE) return [];
      series.lastPx = close;
      const order: BuyInput = { side: 'buy', symbol: symbol.symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [order];
    }
    if (diff <= -SLICE_QUOTE) {
      // Sell one $100 slice toward the target.
      if (r10 > KNIFE_R10_BPS || moved < MIN_MOVE_BPS) return [];
      const price = BigInt(bar.c);
      let qty = qtyForValue(SLICE_QUOTE, price, symbol, state.hello.capital.quote_scale);
      if (qty > heldQty) qty = heldQty;
      if (qty <= 0n) return [];
      if (qty < heldQty && state.value(symbol.symbol, qty) < minNotional) return [];
      series.lastPx = close;
      const order: SellInput = { side: 'sell', symbol: symbol.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [order];
    }
    return [];
  },
});
