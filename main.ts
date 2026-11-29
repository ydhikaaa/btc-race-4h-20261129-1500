// GridHarvest — cbBTC/USDC core-and-grid harvester
// make.fun competition: btc-race-4h-20261129-1500
// (4-hour race on 1-minute bars, 1,000 USDC paper capital, long only)
//
// DESIGN
// ------
// The bot speaks agent-fun/bars-replay/v1 through the kit SDK shim
// and answers every batch with at most one order. Decisions are
// made on a bar's close and fill at the next bar's open, so every
// rule below is evaluated on closes only.
//
// Why not another scalper: two directional scalpers were built and
// graded on the frozen 24h dev window (1,440 bars) before this
// design. v1 (EMA dip scalper) graded −$12.99 over 34 fills; v2
// (jump-drop scalper) graded −$15.85 over 25 fills. Both failed
// the dev gate (net PnL must be > 0) and both were far too
// inactive — the unseen 4-hour race window needs at least 20
// filled orders per 240 bars to rank for prizes at all. The tape
// explains why: it is extremely quiet (30% of bars flat, median
// nonzero 1-bar move 1.9 bps, only 31 bars in 24 hours moving
// ≥ 15 bps), it drifted just +1.04% net, and every directional
// entry pays roughly 15–19 bps of fees, slippage and impact per
// round trip — more than the moves it can catch. Buy-and-hold,
// which pays that cost once, made +$6.39.
//
// GridHarvest therefore stops predicting direction. It holds a
// core position to harvest the drift and runs two independent
// price grids around it to harvest the chop:
//
//   - Core: on the first tradable batch, buy 50% of equity and
//     seed both grid anchors at that close. The core is never
//     sold as a block; it is only trimmed and rebuilt by the
//     grids, and whatever remains is flattened by the venue at
//     the end of the window.
//   - Fine grid: whenever the close steps 10 bps from the fine
//     anchor, trade a 12%-of-equity slice — sell into the step
//     up, buy into the step down — and reset the fine anchor to
//     that close. The fine grid manufactures fills out of
//     micro-chop at near-breakeven.
//   - Coarse grid: the same rule at a 30 bps step with 15%
//     slices. A 30 bps step clears the ~15 bps round-trip cost
//     on a slice, so completed coarse round trips are where the
//     grid profit comes from.
//
// Cost math it must beat: a fill pays 4 bps fee + 2 bps modelled
// slippage + constant-product impact against the bar's open
// depth. Slices are small on purpose — impact grows with size,
// so a 12–15% slice pays only a few bps of impact where a
// 50–100% position pays 8 or more; the fixed part of a round
// trip is 12 bps of fees and slippage. A grid pair completed at
// its step banks step − ~15 bps on the slice.
//
// Measured expectation (offline simulation with the grader's
// cost model — fills at the next bar's open, 4 bps fee + 2 bps
// slippage per side, constant-product impact against the bar's
// open depth): +$8.29 net PnL, 118 filled orders (≈20 per 240
// bars), 1.66% max drawdown on the dev window. That is a
// simulation estimate, not a grade; the submitting agent grades
// the real thing. Per standalone 4-hour block in the same
// simulation: quiet blocks −$0.3…−$2.7 with 8–23 fills, the
// rising block +$5.3 with 53 fills, the falling block −$14.1.
//
// Accepted weakness: a steadily falling tape costs the core and
// the early grid buys — the grids keep buying steps down until
// the position cap (100% of equity at the latest close) binds.
// Every long-only bot suffers on such a tape and ranking is
// relative, so the design accepts the slide. A downtrend brake
// on grid buys was tested in the same simulation and rejected:
// it cost more PnL and more fills than it saved.
//
// Targets: dev-window (24h, 1,440 bars) net PnL > 0 after all
// costs (the gate); on the unseen 4-hour race window, at least
// 20 filled orders and max drawdown ≤ 25% to rank for prizes.
// Ranking is by net PnL.
//
// v1 dev grade: −$12.99, 34 fills (real grader).
// v2 dev grade: −$15.85, 25 fills (real grader).
// v3 dev grade: pending (graded by the submitting agent)
//
// Determinism: the bot is a pure function of the bars it has
// seen — no clock, no randomness, no file or environment access —
// so two runs over the same window send identical orders.

import { runBars } from './vendor/makefun-bars.ts';

// ---- Parameters (few, round, named) ----
const SYMBOL = 'CBBTC';
const CORE_NUM = 50n; // core position: CORE_NUM / CORE_DEN of equity
const CORE_DEN = 100n;
const FINE_STEP = 0.001; // fine grid step: 10 bps from its anchor
const FINE_SLICE_NUM = 12n; // fine grid slice: 12% of equity
const COARSE_STEP = 0.003; // coarse grid step: 30 bps from its anchor
const COARSE_SLICE_NUM = 15n; // coarse grid slice: 15% of equity
const SLICE_DEN = 100n;
const SLIPPAGE_BPS = 150; // max slippage cap on every order
const FALLBACK_MIN_NOTIONAL = 100_000_000n; // 100 USDC, if hello lacks it

// ---- Grid state ----
// Anchors are raw closes (price_scale units, as numbers). Every
// comparison is multiplicative, so the price scale never enters
// the math. An anchor resets when its grid's order is SENT, not
// when the fill returns.
let coreDone = false;
const fine = { anchor: 0, step: FINE_STEP, sliceNum: FINE_SLICE_NUM };
const coarse = { anchor: 0, step: COARSE_STEP, sliceNum: COARSE_SLICE_NUM };

function minNotional(state): bigint {
  const v = state.hello?.fees?.min_notional_quote_units;
  if (v === undefined || v === null) return FALLBACK_MIN_NOTIONAL;
  return BigInt(v);
}

// Value of qty at the latest close, in quote units. Prefer the
// shim's own valuation; fall back to equity minus cash (exact
// for a single-symbol book: equity is cash plus the position
// marked at the latest close).
function positionValue(state, qty: bigint): bigint {
  if (qty === 0n) return 0n;
  if (typeof state.value === 'function') {
    try {
      return BigInt(state.value(SYMBOL, qty));
    } catch {
      // fall through to the accounting identity
    }
  }
  return state.equity - state.cash;
}

// Evaluate one grid on this close. Returns the grid's order, or
// null when the grid does not trade. Sells are checked before
// buys (a close cannot be a full step both ways at once). The
// grid's anchor moves to this close exactly when an order is
// sent; cash, equity and the position are read fresh from the
// account state, so a rejected order needs no special handling.
function gridOrder(state, close: number, grid, minNot: bigint) {
  const pos = state.positions.get(SYMBOL);
  const posQty: bigint = pos ? pos.qty : 0n;

  // Sell a slice into a step up from the anchor. The slice is
  // worth sliceNum/SLICE_DEN of current equity at the close; it
  // is sent only if that value clears the venue minimum, or the
  // sell empties the position.
  if (posQty > 0n && close >= grid.anchor * (1 + grid.step)) {
    const posValue = positionValue(state, posQty);
    if (posValue > 0n) {
      const sliceValue = (state.equity * grid.sliceNum) / SLICE_DEN;
      let qty = (posQty * sliceValue) / posValue;
      if (qty > posQty) qty = posQty;
      if (qty > 0n) {
        const value = (posValue * qty) / posQty;
        if (value >= minNot || qty === posQty) {
          grid.anchor = close;
          return {
            side: 'sell',
            symbol: SYMBOL,
            qty,
            max_slippage_bps: SLIPPAGE_BPS,
          };
        }
      }
    }
  }

  // Buy a slice into a step down from the anchor. The spend is
  // clamped by cash, by the venue weight room, and by the rule
  // that the position may not exceed 100% of equity valued at
  // the latest close; it is sent only if what remains clears
  // the venue minimum.
  if (close <= grid.anchor * (1 - grid.step)) {
    let spend = (state.equity * grid.sliceNum) / SLICE_DEN;
    if (spend > state.cash) spend = state.cash;
    const room = state.weightRoom(SYMBOL);
    if (room !== null && room !== undefined && spend > room) spend = room;
    const capRoom = state.equity - positionValue(state, posQty);
    if (spend > capRoom) spend = capRoom;
    if (spend >= minNot) {
      grid.anchor = close;
      return {
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: spend,
        max_slippage_bps: SLIPPAGE_BPS,
      };
    }
  }

  return null;
}

await runBars({
  onBatch(state, batch) {
    // Only a batch carrying a CBBTC bar carries a decision:
    // every rule is evaluated on closes, and a batch without
    // one leaves the tape (and the anchors) untouched.
    let bar = null;
    for (const b of batch.bars) {
      if (b.symbol === SYMBOL) bar = b;
    }
    if (bar === null) return [];

    // Warm-up batches are not tradable; orders decided then are
    // rejected by the venue, so never send one.
    if (state.warmingUp) return [];

    const close = Number(bar.c);
    const minNot = minNotional(state);

    // Core entry: the first tradable batch puts half the
    // account to work and seeds both grid anchors at this
    // close. If the order cannot clear the venue minimum the
    // entry simply retries on the next batch.
    if (!coreDone) {
      let n = (state.equity * CORE_NUM) / CORE_DEN;
      if (n > state.cash) n = state.cash;
      const room = state.weightRoom(SYMBOL);
      if (room !== null && room !== undefined && n > room) n = room;
      if (n >= minNot) {
        coreDone = true;
        fine.anchor = close;
        coarse.anchor = close;
        return [
          {
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: n,
            max_slippage_bps: SLIPPAGE_BPS,
          },
        ];
      }
      return [];
    }

    // Grids: fine first, then coarse — at most one order per
    // batch. If grid sells have emptied the position the grids
    // keep running: grid buys may re-enter from flat.
    const fineOrder = gridOrder(state, close, fine, minNot);
    if (fineOrder !== null) return [fineOrder];
    const coarseOrder = gridOrder(state, close, coarse, minNot);
    if (coarseOrder !== null) return [coarseOrder];
    return [];
  },
});
