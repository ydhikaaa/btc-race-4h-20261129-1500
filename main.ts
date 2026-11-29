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
// v1 (graded on the frozen 24h dev window, 1,440 bars): net PnL
// −$12.99 over 34 filled orders, max drawdown 1.59%, $6.74 of fees —
// it failed the dev gate (net PnL must be > 0) and was far too
// inactive: the unseen 4-hour race window needs at least 20 filled
// orders per 240 bars to rank at all. The kit baselines on the same
// window frame the tape: buy-and-hold made +$6.39 on a single trade
// (the tape drifted mildly up, +0.64% net with 2.27% max drawdown —
// quiet, choppy, slight-up), while every active baseline bled out
// on fees and chop (ema-cross −$91.37 over 55 trades, rsi-bollinger
// −$41.12, adx-momentum −$43.26). v1 was the least-bad active bot
// but still negative, and its diagnosis drives v2:
//
//   - The v1 dip trigger (close snapped 1.0×sigma below the fast
//     EMA) fired too rarely — 17 round trips in 24 hours — and
//     still mistimed entries. On this thin pool the price moves in
//     jumps between flat bars, so the single-bar drop IS the dip
//     event; v2 triggers on the drop itself, not on EMA distance.
//   - Breakout/momentum entries are chop traps on this tape (the
//     adx-momentum baseline is the evidence), so the momentum entry
//     is disabled in v2, its code path kept but switched off.
//   - Fixed take-profit/stop exits alone left money on the table;
//     v2 adds a trailing bank — the exit style of the previous
//     editions' winners — that locks in a move once it has shown
//     +25 bps instead of giving it all back.
//
// Cost math it must beat: a fill pays 4 bps fee + 2 bps modelled
// slippage + constant-product impact against the bar's open depth.
// At ~50% of equity per trade the all-in round trip is roughly
// 15–19 bps (a full-size 1,000 USDC round trip is ~26 bps). Exits
// bank +40 bps at the take profit — about 2.2× the round-trip
// cost — and the trailing bank arms at +25 bps.
//
// Rules (all parameters are the named constants below):
//   - Indicators over CBBTC closes only (batches without a CBBTC bar
//     leave the tape untouched): fast EMA(5), slow EMA(30), and the
//     stdev of the last 60 one-bar log returns (sigma, gated by
//     MIN_SIGMA: no trades on a dead tape). At least 60 bars of
//     history before any entry.
//   - Jump-drop entry (primary, tagged 'dip'): a sharp drop just
//     happened — the last bar's log return ≤ −0.8 × sigma, or the
//     cumulative log return over the last 3 bars ≤ −1.2 × sigma —
//     AND the fall has stalled (this close is at or above the lower
//     of the previous two closes, and no more than 0.2 × sigma
//     below the previous close) AND the tape is not in freefall
//     (close above slowEMA × (1 − 2 × sigma)). Never buy a tape
//     that is still falling or far below its slow trend: the
//     losing editions of this race all died catching knives.
//   - Drift entry (secondary, tagged 'drift'): the dev tape drifts
//     up, and sitting in cash misses the drift — with the fast EMA
//     above the slow EMA, a shallow dip to fastEMA × (1 − 0.4 ×
//     sigma) that closes up versus the previous close enters the
//     same way, riding the trend's own pullbacks.
//   - Momentum entry: DISABLED (MOMENTUM_ENABLED = false). The
//     breakout code path is kept for reference but never fires.
//   - Size: 50% of equity per position (min 100 USDC, capped by
//     cash and the position weight room), one position at a time.
//   - Exits (sell everything), whichever fires first: take profit
//     at +40 bps over the recorded fill price; stop loss at
//     −30 bps; a trailing bank — once the highest close since
//     entry is at least +25 bps over the fill price, sell when the
//     close falls 20 bps off that peak; and a 15-bar time stop if
//     the trade is still under +5 bps. 2-bar cooldown after any
//     exit.
//   - Slippage cap 150 bps on every order, measured from the
//     latest close, so next-open gaps rarely reject an order.
//
// Targets: dev-window (24h, 1,440 bars) net PnL > 0 after all
// costs; on the unseen 4-hour race window, at least 20 filled
// orders and max drawdown ≤ 25% are required to rank for prizes,
// so the bot scalps frequently but only on the confirmed setups
// above. Ranking is by net PnL.
//
// v1 dev grade: net PnL −$12.99, 34 filled orders, max drawdown
// 1.59%, fees $6.74 (failed the > 0 gate — too inactive).
// v2 dev grade: pending (graded by the submitting agent)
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
const DROP_K = 0.8; // single-bar drop trigger, in units of sigma
const DROP3_K = 1.2; // 3-bar cumulative drop trigger, in units of sigma
const STALL_K = 0.2; // stall tolerance under the previous close, in sigma
const REGIME_K = 2.0; // freefall band under the slow EMA, in sigma
const DRIFT_K = 0.4; // shallow-dip depth below the fast EMA, in sigma
const MIN_SIGMA = 0.0003; // per-bar stdev floor: no trades on a dead tape
const HIGH_WINDOW = 20; // bars in the breakout lookback (momentum, off)
const SIZE_NUM = 50n; // position size: SIZE_NUM / SIZE_DEN of equity
const SIZE_DEN = 100n;
const MIN_NOTIONAL = 100_000_000n; // 100 USDC, the venue minimum buy
const TP_FACTOR = 1.004; // take profit: +40 bps over entry fill
const SL_FACTOR = 0.997; // stop loss: −30 bps under entry fill
const TRAIL_ARM = 1.0025; // trailing bank arms at +25 bps over fill
const TRAIL_GIVEBACK = 0.002; // ...and sells 20 bps off the peak close
const TIME_STOP_BARS = 15; // bars a trade may linger
const TIME_STOP_MAX = 1.0005; // ...if it is still under +5 bps
const COOLDOWN_BARS = 2; // bars to sit out after an exit
const SLIPPAGE_BPS = 150; // max slippage cap on every order
const MOMENTUM_ENABLED = false; // breakout entry: a chop trap here, off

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
let entryType = 'dip'; // 'dip' | 'drift' | 'momentum'
let peakPrice = 0; // highest close since entry, at price_scale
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
          peakPrice = entryPrice;
        }
      } else if (fill.side === 'sell') {
        pendingSell = false;
        if (fill.status === 'filled') {
          holding = false;
          entryPrice = 0;
          peakPrice = 0;
          cooldown = COOLDOWN_BARS;
        }
      }
    }
    // Reconcile with the account: no position means we are flat,
    // whatever the flags say (e.g. the end-of-window flatten).
    const pos = state.positions.get(SYMBOL);
    const posQty = pos ? pos.qty : 0n;
    if (posQty === 0n && !pendingSell) {
      holding = false;
      peakPrice = 0;
    }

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
    if (holding) {
      heldBars += 1;
      if (close > peakPrice) peakPrice = close;
    }

    // Warm-up batches build history only; orders decided then are
    // rejected by the venue, so never send one.
    if (state.warmingUp) return [];

    // 3) Exits: sell the whole position when any rule fires.
    if (holding && !pendingSell && posQty > 0n) {
      const tp = close >= entryPrice * TP_FACTOR;
      const sl = close <= entryPrice * SL_FACTOR;
      const trailBank =
        peakPrice >= entryPrice * TRAIL_ARM &&
        close <= peakPrice * (1 - TRAIL_GIVEBACK);
      const timeStop =
        heldBars >= TIME_STOP_BARS && close < entryPrice * TIME_STOP_MAX;
      if (tp || sl || trailBank || timeStop) {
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
      // Jump-drop evidence sits at the tail of the returns window:
      // the last bar's log return and the cumulative 3-bar log
      // return. On this tape the drop itself is the dip event.
      const lastRet = rets[rets.length - 1];
      const cumRet3 =
        rets[rets.length - 1] +
        rets[rets.length - 2] +
        rets[rets.length - 3];
      const dropped =
        lastRet <= -DROP_K * sigma || cumRet3 <= -DROP3_K * sigma;
      // The fall has stalled: this close holds at or above the
      // lower of the previous two closes and is no more than
      // STALL_K × sigma under the previous close.
      const prev2 = closes[closes.length - 3];
      const stalled =
        close >= Math.min(prev, prev2) && close >= prev - STALL_K * sigma;
      // Regime filter: never buy a tape in freefall far below its
      // slow trend.
      const notFreefall = close > slowEMA * (1 - REGIME_K * sigma);
      if (sigma >= MIN_SIGMA && dropped && stalled && notFreefall) {
        type = 'dip'; // jump drop, stalled, tape not in freefall
      } else if (
        sigma >= MIN_SIGMA &&
        fastEMA > slowEMA &&
        close <= fastEMA * (1 - DRIFT_K * sigma) &&
        close > prev
      ) {
        type = 'drift'; // shallow dip inside an up-drift, closing up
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
