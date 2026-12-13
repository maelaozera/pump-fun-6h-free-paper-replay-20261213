# Confirmed-Momentum Rotation — Pump.fun 6h Paper Replay

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/maelaozera/pump-fun-6h-free-paper-replay-20261213/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/maelaozera/pump-fun-6h-free-paper-replay-20261213/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` harness
(`agent-fun/replay/v2`). It speaks the hello/batch/orders protocol directly
from `main.ts` with zero dependencies — no network, no clock, no randomness;
every decision is a pure function of the batches the harness delivers.

## Strategy

Most pump.fun curves die quietly, so the bot only buys strength that has
already been confirmed by other traders, then rotates quickly:

- **Liquidity gate** — real SOL reserve between 6 and 72 SOL, so the 1%
  order cap still allows a meaningful position while avoiding
  near-complete curves.
- **Confirmation** — at least 14 trades from at least 7 distinct buyers,
  lifetime buy volume at least 1.35x sell volume, and buyers still ahead
  in the recent (decayed) flow window.
- **Momentum band** — price up 15% to 6x from first observation and within
  12% of its peak: trending, but not parabolic or already rolling over.
- **Ranking** — candidates are scored by recent net inflow scaled by
  liquidity, freshness, momentum quality and flow ratio, with the mint
  address as a deterministic tie-break. At most two new positions per
  batch, each coin bought only once, so the book diversifies across many
  coins instead of concentrating.
- **Rug/whale filters** — a coin is skipped if its creator has already
  dumped into the curve, or if one buyer accounts for more than 45% of
  buy volume; if the creator dumps while the bot holds, it exits at once.
- **Exits** — estimated curve-exit value (constant-product, net of fees)
  drives a +160% take-profit, a -25% stop-loss, a trailing exit that arms
  at +50% and fires 30 points below the peak gain, and a hard time stop
  after 6000 slots. Winners are given room to run; cutting them early
  tested far worse than the extra drawdown on losers.
- **Guardrail filler** — if the projected round-trip count is thin late
  in the window, looser candidates are admitted at 0.03 SOL with a fast
  turnover exit, so the 20-coin minimum holds even on a quiet window
  without diluting the main book.

Position size targets 0.80 SOL, clipped by the per-batch reserve cap
(1% of real reserve) and free cash. New entries stop late in the window
so nothing is left stranded at flattening.
