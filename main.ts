// Rally Rider v2 — one-shot momentum entry on CBBTC, full size, no re-entry.
//
// Idea: catch one clean rally in the 24-hour window and ride it with a trailing
// stop, instead of chopping in and out. The bot watches every 1-minute close of
// Coinbase Wrapped BTC and fires exactly once:
//
//   ENTRY (once, ever): bar index in [120, 1200), close above its SMA(120),
//     and the 30-bar return above +0.5%. Buy with all cash.
//   EXIT: sell the whole position when the close falls 1% below the highest
//     close seen since entry (trailing stop), or give up if 240+ bars after
//     entry the close is still 1.5% below the entry close.
//   Otherwise hold to the forced final sale.
//
// An entry counts as committed only once a position is actually seen in a
// batch: a buy the market rejects is retried while the signal holds, and after
// an exit the bot never re-enters. Everything is integer arithmetic on the raw
// close units (bigint), so the same bars always give the same orders: no clock,
// no network, no randomness.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** The simple moving average spans this many closes, current bar included. */
const SMA_BARS = 120;
/** The momentum lookback: the close this many bars ago. */
const MOMENTUM_BARS = 30;
/** Entry needs a 30-bar return above this, in basis points (+0.5%). */
const MOMENTUM_MIN_BPS = 50n;
/** First bar index the entry may fire on (0-based count of closes seen). */
const ENTRY_MIN_INDEX = 120;
/** Last bar index the entry may fire on (exclusive): no late entries. */
const ENTRY_MAX_INDEX = 1200;
/** Trailing stop: sell when the close is this far below the peak, in bps (1%). */
const TRAIL_BPS = 100n;
/** Give-up: only considered this many bars after entry. */
const GIVEUP_BARS = 240;
/** Give-up: sell when the close is this far below the entry close, in bps (1.5%). */
const GIVEUP_BPS = 150n;
/** Slippage left wide open, like the house buy-and-hold baseline. */
const MAX_SLIPPAGE_BPS = 10_000;

/** Every CBBTC close seen so far, in bar order. A minute with no bar adds nothing. */
const closes: bigint[] = [];
/** True once a position has actually been seen (a fill reported in a batch). */
let hasEntered = false;
/** Bar index and close at which the position was first seen. */
let entryIndex = -1;
let entryClose = 0n;
/** Highest close seen since entry (the trailing stop's peak). */
let peak = 0n;

/** Sum of the last `n` closes; the caller guarantees closes.length >= n. */
function sumLast(n: number): bigint {
  let s = 0n;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i]!;
  return s;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Record this batch's CBBTC close, if the minute has a bar at all.
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) closes.push(BigInt(bar.c));
    }
    const close = state.close(SYMBOL);
    if (close === null) return [];
    // 0-based index of the latest close (stale when this minute had no bar).
    const index = closes.length - 1;

    const held = state.positions.get(SYMBOL);
    if (held !== undefined) {
      // Register the entry on first sight of the position, not on the order:
      // a rejected buy must not count as entered.
      if (!hasEntered) {
        hasEntered = true;
        entryIndex = index;
        entryClose = close;
        peak = close;
      }
      if (close > peak) peak = close;
      // Trailing stop: close < peak * (1 - 1%).
      const trailing = close * 10_000n < peak * (10_000n - TRAIL_BPS);
      // Give-up: 240+ bars after entry and close < entry close * (1 - 1.5%).
      const giveUp = index - entryIndex >= GIVEUP_BARS && close * 10_000n < entryClose * (10_000n - GIVEUP_BPS);
      if (trailing || giveUp) {
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Flat: the single entry, only once the warm-up (if any) is over.
    if (hasEntered || state.warmingUp) return [];
    if (index < ENTRY_MIN_INDEX || index >= ENTRY_MAX_INDEX) return [];
    if (closes.length < SMA_BARS || closes.length <= MOMENTUM_BARS) return [];
    // Close above SMA(120): 120 * close > sum of the last 120 closes.
    if (120n * close <= sumLast(SMA_BARS)) return [];
    // 30-bar return above +0.5%: close > close[30 bars ago] * 1.005.
    const ago = closes[closes.length - 1 - MOMENTUM_BARS]!;
    if (close * 10_000n <= ago * (10_000n + MOMENTUM_MIN_BPS)) return [];
    // Full size: all cash, bounded by the weight cap (here 10,000 bps, so
    // the cap never binds — the bound only guards another caps config).
    // A rejected buy is retried while the signal holds.
    const cash = state.cash;
    const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / 10_000n;
    const notional = cash < byWeight ? cash : byWeight;
    if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },
});
