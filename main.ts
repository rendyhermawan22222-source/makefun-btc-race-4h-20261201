// Ladderhawk — BTC scalp-race bot for make.fun btc-race-4h-20261201-1000
//
// Strategy (one paragraph): a trend-following ladder. Enter when the fast
// EMA(4) crosses above EMA(14) while the close is above EMA(60), then scale
// in $100 at a time (max $1,000) while the trend holds and within 10 bars of
// the signal. Exits are sliced into $100 pieces so one ride yields up to 20
// fills: take profit +180 bps, stop -45 bps, max hold 240 bars, and a
// trailing stop once the ride peaks +60 bps (exit if it falls back to -20).
// Two fill-count safeguards keep the bot compliant in any 4h window: a
// zombie exit sells a ride still open at bar 215 when fewer than 15 fills
// have been made, and an endgame pacer (bars 180-235) runs sliced $100 x 5
// micro-cycles (TP +40 / SL -25 / hold 10) whenever the fill count is below
// 22. No cross-back exit, no dip-buying, no time-based pacer alone.
//
// Deterministic: no wall clock, no network, no randomness. All state derives
// from the bars and fills the harness delivers.
import { runBars, type Batch, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLICE = 100_000_000n; // $100 minimum notional
const TARGET = 1_000_000_000n; // $1,000 max position
const FAST = 4;
const SLOW = 14;
const TREND = 60;
const CROSS_GAP_BPS = 2; // EMA gap must exceed 2 bps for a cross
const SCALE_WINDOW = 10; // bars after the signal in which to scale in
const TP_BPS = 180;
const SL_BPS = 45;
const MAX_HOLD = 240;
const TRAIL_AT_BPS = 60; // once peak PnL reaches this, arm the trailing stop
const TRAIL_SL_BPS = 20; // exit if PnL falls back to this after arming
const ZOMBIE_BAR = 215; // sell a stale ride open at this bar
const ZOMBIE_FILLS = 15; // ...only when the fill count is below this
const ZOMBIE_HOLD = 30; // ...and the ride has been held this long
const EG_START = 180; // endgame pacer: first bar it may fire
const EG_END = 236; // endgame pacer: last bar it may fire
const EG_TARGET_FILLS = 22; // fire only while fills are below this
const EG_SLICES = 5; // $100 slices per endgame cycle
const EG_TP_BPS = 40;
const EG_SL_BPS = 25;
const EG_HOLD = 10;
const MAX_SLIPPAGE_BPS = 100;

class Ema {
  readonly alpha: number;
  readonly span: number;
  #warm: number[] = [];
  value: number | null = null;
  constructor(span: number) {
    this.span = span;
    this.alpha = 2 / (span + 1);
  }
  step(close: bigint): void {
    const c = Number(close);
    if (this.value === null) {
      this.#warm.push(c);
      if (this.#warm.length === this.span) {
        this.value = this.#warm.reduce((a, b) => a + b, 0) / this.span;
      }
      return;
    }
    this.value += this.alpha * (c - this.value);
  }
}

function truncDiv(a: bigint, b: bigint): number {
  return Number(a / b); // bigint division truncates toward zero
}

class Ladderhawk {
  #fast = new Ema(FAST);
  #slow = new Ema(SLOW);
  #trend = new Ema(TREND);
  #gapBps = 0;
  #prevGapBps = 0;
  #fills = 0;
  #mode: 'flat' | 'in' | 'hold' = 'flat';
  #signalBar = -1;
  #holdBars = 0;
  #egActive = false;
  #peakPnlBps = 0;

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    let fresh = false;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      fresh = true;
      const c = BigInt(bar.c);
      this.#prevGapBps = this.#gapBps;
      this.#fast.step(c);
      this.#slow.step(c);
      this.#trend.step(c);
      if (this.#fast.value !== null && this.#slow.value !== null) {
        this.#gapBps = ((this.#fast.value - this.#slow.value) / Number(c)) * 10000;
      }
    }
    if (state.warmingUp || !fresh) return [];

    const k = state.seq;
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const held = state.positions.get(SYMBOL);
    const qty = held?.qty ?? 0n;

    // --- trailing stop (core rides only). Mirrors the reference backtest:
    // checked before the fill count for this batch is added.
    if (qty > 0n) {
      const value = state.value(SYMBOL, qty);
      const pnlBps = held && held.cost > 0n ? truncDiv((value - held.cost) * 10000n, held.cost) : 0;
      if (!this.#egActive) {
        if (pnlBps > this.#peakPnlBps) this.#peakPnlBps = pnlBps;
        if (this.#peakPnlBps >= TRAIL_AT_BPS && pnlBps <= -TRAIL_SL_BPS) {
          return this.#exit(state, SYMBOL, qty, close);
        }
      }
    } else {
      this.#peakPnlBps = 0;
    }

    // --- zombie exit: a ride still open late in the window, with too few
    // fills, is sold now so the endgame pacer can still run.
    if (qty > 0n && k >= ZOMBIE_BAR && this.#fills < ZOMBIE_FILLS && this.#holdBars >= ZOMBIE_HOLD) {
      return this.#exit(state, SYMBOL, qty, close);
    }

    // --- count this batch's filled orders (after the zombie check, as in
    // the reference backtest).
    for (const f of batch.fills) {
      if (f.symbol === SYMBOL && f.status === 'filled') this.#fills += 1;
    }

    if (qty > 0n) {
      // --- holding branch
      this.#holdBars += 1;
      const value = state.value(SYMBOL, qty);
      const pnlBps = held && held.cost > 0n ? truncDiv((value - held.cost) * 10000n, held.cost) : 0;
      const tp = this.#egActive ? EG_TP_BPS : TP_BPS;
      const sl = this.#egActive ? EG_SL_BPS : SL_BPS;
      const mh = this.#egActive ? EG_HOLD : MAX_HOLD;
      if (pnlBps >= tp || pnlBps <= -sl || this.#holdBars >= mh) {
        return this.#exit(state, SYMBOL, qty, close);
      }
      // --- scale-in: one $100 slice per bar while the trend holds.
      if (this.#mode === 'in' && !this.#egActive) {
        const above = this.#trend.value !== null && Number(close) > this.#trend.value;
        if (above && k - this.#signalBar < SCALE_WINDOW && value < TARGET) {
          const room = state.weightRoom(SYMBOL);
          if (state.cash >= SLICE && room >= SLICE && TARGET - value >= SLICE) {
            return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          }
        }
        this.#mode = 'hold';
      }
      return [];
    }

    // --- flat branch
    this.#mode = 'flat';
    this.#holdBars = 0;
    this.#egActive = false;
    this.#peakPnlBps = 0;

    const above = this.#trend.value !== null && Number(close) > this.#trend.value;
    const crossUp = this.#gapBps > CROSS_GAP_BPS && this.#prevGapBps <= CROSS_GAP_BPS;
    if (crossUp && above && state.cash >= SLICE && state.weightRoom(SYMBOL) >= SLICE) {
      this.#mode = 'in';
      this.#signalBar = k;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    // --- endgame pacer: sliced micro-cycles when behind on fills.
    if (k >= EG_START && this.#fills < EG_TARGET_FILLS && k < EG_END) {
      const n = Math.min(EG_SLICES, Number(state.cash / SLICE), Number(state.equity / SLICE));
      if (n >= 1) {
        this.#mode = 'in';
        this.#signalBar = k;
        this.#egActive = true;
        return Array.from({ length: n }, () => ({
          side: 'buy' as const,
          symbol: SYMBOL,
          notional_quote_units: SLICE,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        }));
      }
    }
    return [];
  }

  #exit(state: BarsState, symbol: string, qty: bigint, _close: bigint): OrderInput[] {
    this.#mode = 'flat';
    this.#holdBars = 0;
    this.#egActive = false;
    this.#peakPnlBps = 0;
    const slices = sellSlices(state, symbol, qty);
    return slices.map((q) => ({
      side: 'sell' as const,
      symbol,
      qty: q,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    }));
  }
}

/** Split a position into ~$110 slices (max 16 orders), never a slice worth
 * less than the $100 minimum; the last slice empties the position. Multiple
 * orders in one reply fill at the same bar's open, so slicing costs nothing
 * extra but multiplies the fill count. */
function sellSlices(state: BarsState, symbol: string, qty: bigint): bigint[] {
  if (qty <= 0n) return [];
  const value = state.value(symbol, qty);
  let n = Math.min(16, Number(value / 110_000_000n));
  if (n <= 1) return [qty];
  while (n > 1) {
    const base = qty / BigInt(n);
    if (base > 0n && state.value(symbol, base) >= 100_000_000n) {
      const out: bigint[] = [];
      for (let i = 0; i < n - 1; i += 1) out.push(base);
      const last = qty - base * BigInt(n - 1);
      if (last > 0n) {
        out.push(last);
        return out;
      }
    }
    n -= 1;
  }
  return [qty];
}

const bot = new Ladderhawk();
runBars({ onBatch: (state, batch) => bot.onBatch(state, batch) });
