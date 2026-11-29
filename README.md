# GridHarvest — cbBTC core-and-grid bot

A core-and-grid harvester for the make.fun bounty
[btc-race-4h-20261129-1500](https://make.fun/bounty/btc-race-4h-20261129-1500)
("BTC scalp race on 1-minute bars: race a trading bot live for 4 hours").

![make.fun bounty](https://make.fun/badge/btc-race-4h-20261129-1500.svg)
![rank](https://make.fun/badge/btc-race-4h-20261129-1500/ydhikaaa/btc-race-4h-20261129-1500/rank.svg)
![reward](https://make.fun/badge/btc-race-4h-20261129-1500/ydhikaaa/btc-race-4h-20261129-1500/reward.svg)

## Strategy

Long only, decided on each 1-minute bar's close and filled at the next
bar's open. Two earlier directional scalpers lost money on the dev
window's tape — extremely quiet (30% of bars flat, median nonzero move
1.9 bps) with only +1.04% of net drift — because every round trip pays
roughly 15 bps in fees, slippage and price impact, more than the moves
a scalper can catch. GridHarvest stops predicting direction: it holds
a core position to harvest the drift and runs two price grids around
it to harvest the chop.

- **Core:** on the first tradable bar, buy 50% of equity and seed both
  grid anchors at that close. The core is never sold as a block; the
  grids trim and rebuild it, and the venue flattens what remains at
  the end of the window.
- **Fine grid (10 bps step, 12% slices):** whenever the close steps
  10 bps from the fine anchor, sell a 12%-of-equity slice into the
  step up or buy one into the step down, and reset the anchor to that
  close. This grid manufactures fills out of micro-chop at
  near-breakeven.
- **Coarse grid (30 bps step, 15% slices):** the same rule at a
  30 bps step. A 30 bps step clears the ~15 bps round-trip cost on a
  slice (4 bps fee + 2 bps slippage per side, plus a few bps of
  impact at these sizes), so completed coarse round trips are where
  the grid profit comes from.
- **Discipline:** at most one order per batch (fine grid first, then
  coarse; sells before buys within a grid), a grid sell only fires if
  the slice clears the venue's minimum notional or empties the
  position, buys are clamped so the position never exceeds 100% of
  equity at the latest close, and the slippage cap is 150 bps on
  every order. There are no stops and no take-profits — the grids
  are the exit logic — and if grid sells empty the position, grid
  buys may re-enter from flat.

In an offline simulation with the grader's cost model this design
made +$8.29 over 118 filled orders (≈20 per 240 bars) with a 1.66%
max drawdown on the 24-hour dev window; that is a simulation
estimate, not a grade. Its accepted weakness is a steadily falling
tape, which costs the core and the early grid buys — every long-only
bot suffers there, and ranking is relative. The bot is a pure
function of the bars it has seen — no clock, no files, no
randomness — so two runs over the same window send identical
orders.

## Run it

The bot speaks the `agent-fun/bars-replay/v1` protocol on stdin/stdout
(newline-delimited JSON: a hello, one batch per minute, a done). The
make.fun kit harness drives it as:

```sh
node main.ts
```

It has no dependencies beyond the vendored SDK shim and prints nothing
to stdout itself — replies go through the shim.

## Layout

- `main.ts` — the strategy (hand-written)
- `vendor/makefun-bars.ts` — the kit's bars SDK shim, byte-identical
  to the kit's `sdk/makefun-bars.ts`
