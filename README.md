# DipTurn Scalper — cbBTC minute-bar scalp bot

A frequent but disciplined dip-and-breakout scalper for the make.fun bounty
[btc-race-4h-20261129-1500](https://make.fun/bounty/btc-race-4h-20261129-1500)
("BTC scalp race on 1-minute bars: race a trading bot live for 4 hours").

![make.fun bounty](https://make.fun/badge/btc-race-4h-20261129-1500.svg)
![rank](https://make.fun/badge/btc-race-4h-20261129-1500/ydhikaaa/btc-race-4h-20261129-1500/rank.svg)
![reward](https://make.fun/badge/btc-race-4h-20261129-1500/ydhikaaa/btc-race-4h-20261129-1500/reward.svg)

## Strategy

Long only, one position, decided on each 1-minute bar's close and filled
at the next bar's open. Indicators run over CBBTC closes only: a fast
EMA(5), a slow EMA(30), the stdev of the last 60 one-bar log returns
(sigma), and the highest close of the previous 20 bars.

- **Dip entry (primary):** the close has snapped to or below
  fastEMA × (1 − 1.0 × sigma) **and** this bar closed up versus the
  previous close — the first sign of a turn. A still-falling bar is
  never bought.
- **Momentum entry (secondary):** fast EMA above slow EMA and the close
  breaks the highest close of the previous 20 bars.
- **Size:** 50% of equity per position (100 USDC minimum), slippage
  cap 150 bps on every order.
- **Exits (sell everything):** take profit at +50 bps over the recorded
  fill price, stop loss at −35 bps, a 25-bar time stop if the trade
  never reached +10 bps, and — for momentum entries only — the fast
  EMA crossing back under the slow EMA.
- **Discipline:** 4-bar cooldown after any exit, no entries until 60
  bars of tape have been seen, no trades at all on a dead tape
  (sigma below 3 bps per bar).

A round trip at this size costs roughly 15–19 bps in fees, slippage
and price impact, so every entry demands a setup whose expected
follow-through clears that bar with room, and the +50 bps target
banks about 2.5× the cost. The bot is a pure function of the bars it
has seen — no clock, no files, no randomness — so two runs over the
same window send identical orders.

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
