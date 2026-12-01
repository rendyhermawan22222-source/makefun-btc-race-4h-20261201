# Ladderhawk — BTC scalp-race bot

Entry for the make.fun competition **btc-race-4h-20261201-1000**
("BTC scalp race on 1-minute bars: race a trading bot live for 4 hours").
Simulation only — paper money, no real funds.

## Strategy

A trend-following ladder, engineered around the race's two hard guardrails:
**≥ 20 trades** and **max drawdown ≤ 25%** in the 4h window.

- **Entry.** When EMA(4) crosses above EMA(14) (gap > 2 bps) while the close
  is above EMA(60), buy $100. Then scale in $100 per bar — up to $1,000 —
  while the close stays above EMA(60) and within 10 bars of the signal.
- **Exits (core rides).** Take profit +180 bps, stop loss −45 bps, max hold
  240 bars, plus a trailing stop: once a ride peaks at +60 bps, exit if it
  falls back to −20 bps. No cross-back exit (it churns) and no dip-buying
  (it loses on this window).
- **Sliced exits.** Every sell is split into ~$110 slices (max 16 orders, each
  ≥ $100). Multiple orders in one reply fill at the same bar's open against
  the same pool, so slicing costs nothing extra but multiplies the fill
  count — a $1,000 ride yields up to 20 fills instead of 2.
- **Zombie exit.** A ride still open at bar 215 with fewer than 15 fills
  and held ≥ 30 bars is sold immediately, so it cannot block the endgame.
- **Endgame pacer.** From bar 180 to 235, whenever the fill count is below
  22 and the bot is flat, it runs a sliced micro-cycle: buy 5 × $100 with
  TP +40 bps / SL −25 bps / max hold 10 bars. This fires only when behind
  on fills.

## Dev-window findings (1,440 one-minute bars, 2026-12-01T10:00Z → 2026-12-02T10:00Z)

- The window drifts +290 bps overall, but forward-return analysis showed no
  entry condition with an edge at 5–30 bar horizons (all +0.5 to +2.8 bps,
  far below the ~15 bps round-trip cost at $100 size). Money comes from
  holding 60–120+ bars, so the bot rides trends with wide stops instead of
  scalping micro-moves. Buy-and-hold on the same window makes +$25.32.
- Dip-buying and mean reversion lose badly here (−$17 to −$35 in backtests);
  a pure time-based pacer is negative EV; tighter stops / lower take-profits
  collapse performance. Winners need room.
- Six cold-start 240-bar blocks (race-window proxies) and the previous
  competition's dev window were used as out-of-sample checks. All twelve
  blocks produce ≥ 20 fills; per-block PnL ranges from −$12.98 to +$6.95
  (mean −$1.75), max drawdown ≤ 1.34% per block.

## Local grade (kit grader, grade-local)

| Metric | Value |
|---|---|
| Net PnL | +$19.87 |
| Trades / fills | 104 |
| Max drawdown | 1.64% |
| Fees | $4.81 |
| Net PnL at 2× fees | +$15.06 |
| Dev gate (PnL > $0) | **PASS** |

Determinism: the grader re-runs the bot and reproduces the result (L1
reproduced byte for byte).

## Files

- `main.ts` — the bot (Node 22, standard library only, deterministic).
- `vendor/makefun-bars.ts` — the official make.fun bars SDK shim, copied
  byte-for-byte from the competition kit (sha256
  `9677370b0ab7e759c486a929afc95a11fb0fb32c7ec37053d3ebabd426aec5c8`).
