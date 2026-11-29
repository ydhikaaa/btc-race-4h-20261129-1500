// DipTurn Scalper — cbBTC/USDC 1-minute scalping bot
// make.fun competition: btc-race-4h-20261129-1500
// (4-hour race on 1-minute bars, 1,000 USDC paper capital, long only)
//
// DESIGN
// ------
// The bot speaks agent-fun/bars-replay/v1 through the kit SDK shim and
// answers every batch with at most one order. Decisions are made on a
// bar's close and fill at the next bar's open, so every rule below is
// evaluated on closes only.
//
// Cost math it must beat: a fill pays 4 bps fee + 2 bps modelled
// slippage + constant-product impact against the bar's open depth.
// At ~50% of equity per trade the all-in round trip is roughly
// 15–19 bps (a full-size 1,000 USDC round trip is ~26 bps). Entries
// therefore demand a snap or a breakout whose expected follow-through
// is well clear of ~20 bps, and exits bank +50 bps — about 2.5× the
// round-trip cost — rather than holding out for moves the tape
// rarely gives twice in 4 hours.
//
// Rules (all parameters are the named constants below):
//   - Indicators over CBBTC closes only (batches without a CBBTC bar
//     leave the tape untouched): fast EMA(5), slow EMA(30), the
//     stdev of the last 60 one-bar log returns (sigma), and the
//     highest close of the previous 20 bars.
//   - Dip entry (primary): the close has snapped to or below
//     fastEMA × (1 − 1.0 × sigma) AND this bar closed up versus the
//     previous close — the first sign of a turn. Never buy a bar
//     that is still falling: the losing editions of this race all
//     died catching falling knives without a turn confirmation.
//   - Momentum entry (secondary): fast EMA above slow EMA and the
//     close breaks the highest close of the previous 20 bars —
//     ride the continuation while the tape is aligned up.
//   - Size: 50% of equity per position (min 100 USDC, capped by
//     cash and the position weight room), one position at a time.
//   - Exits (sell everything): take profit at +50 bps over the
//     recorded fill price, stop loss at −35 bps, a 25-bar time
//     stop if the trade has not reached +10 bps, and — for
//     momentum entries only — fast EMA crossing back under the
//     slow EMA. 4-bar cooldown after any exit.
//   - Slippage cap 150 bps on every order, measured from the
//     latest close, so next-open gaps rarely reject an order.
//
// Targets: dev-window (24h, 1,440 bars) net PnL > 0 after all
// costs with margin (goal ≥ +$8); on the unseen 4-hour race
// window, at least 20 filled orders and max drawdown ≤ 25% are
// required to rank for prizes, so the bot scalps frequently but
// only on the two confirmed setups above. Ranking is by net PnL.
//
// dev grade: pending (graded by the submitting agent)
//
// Determinism: the bot is a pure function of the bars it has
// seen — no clock, no randomness, no file or environment access —
// so two runs over the same window send identical orders.

import { runBars } from './vendor/makefun-bars.ts';

// ---- Parameters (few, round, named) ----
const SYMBOL = 'CBBTC';
const FAST_PERIOD = 5; // fast EMA period, bars
const SLOW_PERIOD = 30; // slow EMA period, bars
const VOL_WINDOW = 60; // log returns kept for the volatility estimate
const HISTORY_MIN = 60; // CBBTC closes required before any entry
const DIP_K = 1.0; // dip depth, in units of sigma below the fast EMA
const MIN_SIGMA = 0.0003; // per-bar stdev floor: no trades on a dead tape
const HIGH_WINDOW = 20; // bars in the breakout lookback
const SIZE_NUM = 50n; // position size: SIZE_NUM / SIZE_DEN of equity
const SIZE_DEN = 100n;
const MIN_NOTIONAL = 100_000_000n; // 100 USDC, the venue minimum buy
const TP_FACTOR = 1.005; // take profit: +50 bps over entry fill
const SL_FACTOR = 0.9965; // stop loss: −35 bps under entry fill
const TIME_STOP_BARS = 25; // bars a trade may linger
const TIME_STOP_MAX = 1.001; // ...if it never reached +10 bps
const COOLDOWN_BARS = 4; // bars to sit out after an exit
const SLIPPAGE_BPS = 150; // max slippage cap on every order
const MOMENTUM_ENABLED = true; // secondary breakout entry on/off

// ---- Tape state (CBBTC closes only) ----
const closes: number[] = []; // recent closes, capped at 128
const rets: number[] = []; // recent one-bar log returns, capped at VOL_WINDOW
let barsSeen = 0;
let prevClose = 0;
let fastEMA = 0;
let slowEMA = 0;

// ---- Position state (tracked from fills, reconciled with the account) ----
let holding = false;
let pendingBuy = false;
let pendingSell = false;
let pendingType = 'dip'; // entry type of the buy order in flight
let entryPrice = 0; // recorded buy fill price, at price_scale
let entryType = 'dip'; // 'dip' | 'momentum'
let heldBars = 0;
let cooldown = 0;

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  let mean = 0;
  for (const x of xs) mean += x;
  mean /= xs.length;
  let acc = 0;
  for (const x of xs) {
    const d = x - mean;
    acc += d * d;
  }
  return Math.sqrt(acc / xs.length);
}

function buyNotional(state): bigint | null {
  let n = (state.equity * SIZE_NUM) / SIZE_DEN;
  if (n < MIN_NOTIONAL) n = MIN_NOTIONAL;
  if (n > state.cash) n = state.cash;
  const room = state.weightRoom(SYMBOL);
  if (room !== null && room !== undefined && n > room) n = room;
  if (n < MIN_NOTIONAL) return null;
  return n;
}

await runBars({
  onBatch(state, batch) {
    // 1) Fills of orders decided on the previous batch: record the
    //    true entry price from the buy fill, arm the cooldown on a
    //    sell fill, and clear the in-flight flags either way.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.side === 'buy') {
        pendingBuy = false;
        if (fill.status === 'filled') {
          holding = true;
          entryPrice = Number(fill.price);
          entryType = pendingType;
          heldBars = 0;
        }
      } else if (fill.side === 'sell') {
        pendingSell = false;
        if (fill.status === 'filled') {
          holding = false;
          entryPrice = 0;
          cooldown = COOLDOWN_BARS;
        }
      }
    }
    // Reconcile with the account: no position means we are flat,
    // whatever the flags say (e.g. the end-of-window flatten).
    const pos = state.positions.get(SYMBOL);
    const posQty = pos ? pos.qty : 0n;
    if (posQty === 0n && !pendingSell) holding = false;

    // 2) Tape update: only a batch carrying a CBBTC bar moves the
    //    indicators; otherwise the close is stale and we sit out.
    let bar = null;
    for (const b of batch.bars) {
      if (b.symbol === SYMBOL) bar = b;
    }
    if (bar === null) return [];

    const close = Number(bar.c);
    const prev = prevClose; // close of the previous CBBTC bar

    // Highest close of the previous HIGH_WINDOW bars (before this one).
    let prevHigh = 0;
    const lookback = Math.min(HIGH_WINDOW, closes.length);
    for (let i = 1; i <= lookback; i++) {
      const v = closes[closes.length - i];
      if (v > prevHigh) prevHigh = v;
    }

    if (barsSeen > 0 && prev > 0) {
      rets.push(Math.log(close / prev));
      if (rets.length > VOL_WINDOW) rets.shift();
    }
    closes.push(close);
    if (closes.length > 128) closes.shift();
    if (barsSeen === 0) {
      fastEMA = close;
      slowEMA = close;
    } else {
      fastEMA += (2 / (FAST_PERIOD + 1)) * (close - fastEMA);
      slowEMA += (2 / (SLOW_PERIOD + 1)) * (close - slowEMA);
    }
    prevClose = close;
    barsSeen += 1;
    if (cooldown > 0) cooldown -= 1;
    if (holding) heldBars += 1;

    // Warm-up batches build history only; orders decided then are
    // rejected by the venue, so never send one.
    if (state.warmingUp) return [];

    // 3) Exits: sell the whole position when any rule fires.
    if (holding && !pendingSell && posQty > 0n) {
      const tp = close >= entryPrice * TP_FACTOR;
      const sl = close <= entryPrice * SL_FACTOR;
      const timeStop =
        heldBars >= TIME_STOP_BARS && close < entryPrice * TIME_STOP_MAX;
      const invalidated =
        entryType === 'momentum' && fastEMA < slowEMA;
      if (tp || sl || timeStop || invalidated) {
        pendingSell = true;
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty: posQty,
            max_slippage_bps: SLIPPAGE_BPS,
          },
        ];
      }
      return [];
    }

    // 4) Entries: flat, nothing in flight, cooldown over, enough tape.
    if (
      !holding &&
      !pendingBuy &&
      cooldown === 0 &&
      barsSeen >= HISTORY_MIN &&
      rets.length >= 20
    ) {
      const sigma = stdev(rets);
      let type = '';
      if (
        sigma >= MIN_SIGMA &&
        close <= fastEMA * (1 - DIP_K * sigma) &&
        close > prev
      ) {
        type = 'dip'; // snapped below the fast EMA and turned up
      } else if (
        MOMENTUM_ENABLED &&
        sigma >= MIN_SIGMA &&
        fastEMA > slowEMA &&
        prevHigh > 0 &&
        close > prevHigh
      ) {
        type = 'momentum'; // breakout with the tape aligned up
      }
      if (type !== '') {
        const notional = buyNotional(state);
        if (notional !== null) {
          pendingBuy = true;
          pendingType = type;
          return [
            {
              side: 'buy',
              symbol: SYMBOL,
              notional_quote_units: notional,
              max_slippage_bps: SLIPPAGE_BPS,
            },
          ];
        }
      }
    }

    return [];
  },
});
