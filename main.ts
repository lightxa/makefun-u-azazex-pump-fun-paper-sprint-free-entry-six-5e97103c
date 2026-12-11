// Instant-launch momentum scalper for the pump.fun paper replay.
//
// Idea, from studying the dev window's slot-end reserves: a coin that already
// holds a large real SOL reserve in its creation slot (a bundled, heavily
// bought launch) tends to keep rising for a few dozen slots, while coins that
// climb slowly to the same reserve are usually being sold into. So this bot
// only buys launches that are already big within a couple of slots of their
// CreateEvent, sizes at the per-reply cap (bounded), and exits fast: a modest
// take-profit, a trailing stop off the peak, a hard stop, and a short time
// stop. It never averages down, never re-enters a coin, and holds at most the
// harness position cap. If entries are running below the pace needed for the
// 20-coin round-trip guardrail, the launch-size bar steps down late in the
// window so the guardrail is met with the best launches still available.
//
// Protocol: agent-fun/replay/v2 via the vendored shim. The shim hands us the
// hello, then one batch per slot with that slot's events, marks and fills;
// we answer each batch with orders (buys quote_lamports, sells token_amount).
// Orders decided on slot s fill at slot s + latency_slots. Deterministic:
// no clock, no randomness, iteration only over insertion-ordered maps.

import { runBot, LAMPORTS_PER_SOL, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry: real reserve (SOL) a launch must already hold, and how old (slots
// since CreateEvent) it may be. Tier 1 is the core signal; later tiers only
// unlock when the entry pace is too slow for the round-trip guardrail.
const TIER1_REAL = 22;
const TIER1_AGE = 2;
const TIER2_REAL = 12;
const TIER2_AGE = 2;
const TIER3_REAL = 8;
const TIER3_AGE = 5;
// Pace checkpoints (slots since the first batch, ~0.4s per slot): if distinct
// coins bought is below the mark, unlock the next tier.
const PACE2_SLOT = 18_000;
const PACE2_MIN = 7;
const PACE3_SLOT = 36_000;
const PACE3_MIN = 14;

// Sizing: spend the per-reply cap (1% of real reserve) up to SIZE_CAP_SOL,
// never below the 0.01 SOL round-trip minimum.
const SIZE_CAP_SOL = 0.6;
const TIER2_SIZE_SOL = 0.08; // guardrail fillers trade small: their edge is thin
const TIER3_SIZE_SOL = 0.03;
const MIN_BUY_SOL = 0.011;

// Exits, as price ratios versus the average entry price.
const TAKE_PROFIT = 0.12;
const TRAIL = 0.055; // sell when price falls this far below its peak
const TRAIL_ARM = 0.03; // trailing stop only arms after this much gain
const STOP_LOSS = 0.25;
const MAX_HOLD_SLOTS = 300;
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 2500;

interface Coin {
  createdSlot: number;
  creator: string;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  entered: boolean;
  entrySlot: number;
  peakPrice: number;
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
let firstSlot = -1;
let boughtCount = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold this slot's events into per-coin flow stats.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            createdSlot: e.slot,
            creator: e.creator,
            buySol: 0,
            sellSol: 0,
            buyers: new Set(),
            entered: false,
            entrySlot: -1,
            peakPrice: 0,
            sellPending: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (!c) {
          c = {
            createdSlot: e.slot,
            creator: e.creator,
            buySol: 0,
            sellSol: 0,
            buyers: new Set(),
            entered: false,
            entrySlot: -1,
            peakPrice: 0,
            sellPending: false,
          };
          coins.set(e.mint, c);
        }
        const amt = Number(BigInt(e.sol_amount)) / SOL;
        if (e.is_buy) {
          c.buySol += amt;
          c.buyers.add(e.user);
        } else {
          c.sellSol += amt;
        }
      }
    }

    // A filled buy starts the hold clock; a resolved sell frees the coin.
    for (const f of batch.fills) {
      const c = coins.get(f.mint);
      if (!c) continue;
      if (f.side === 'buy' && f.status === 'filled') {
        c.entrySlot = f.decided_slot;
        boughtCount += 1;
      }
      if (f.side === 'sell') c.sellPending = false;
    }

    // Exits first, so a freed slot can be reused by an entry this batch.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete || c.sellPending) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (price > c.peakPrice) c.peakPrice = price;
      // Average entry price: cost (fees included) per token held.
      const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      const gain = price / entryPrice - 1;
      const fromPeak = c.peakPrice > 0 ? price / c.peakPrice - 1 : 0;
      const held = c.entrySlot >= 0 ? batch.slot - c.entrySlot : 0;
      const exit =
        gain >= TAKE_PROFIT ||
        gain <= -STOP_LOSS ||
        (c.peakPrice / entryPrice - 1 >= TRAIL_ARM && fromPeak <= -TRAIL) ||
        held >= MAX_HOLD_SLOTS;
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        c.sellPending = true;
      }
    }

    // Entries: big instant launches only, best (largest real reserve) first.
    const tier =
      elapsed >= PACE3_SLOT && boughtCount < PACE3_MIN
        ? 3
        : elapsed >= PACE2_SLOT && boughtCount < PACE2_MIN
          ? 2
          : 1;
    const minReal = tier === 1 ? TIER1_REAL : tier === 2 ? TIER2_REAL : TIER3_REAL;
    const maxAge = tier === 1 ? TIER1_AGE : tier === 2 ? TIER2_AGE : TIER3_AGE;

    const candidates: { mint: string; real: number }[] = [];
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
      const c = coins.get(e.mint);
      const curve = state.curves.get(e.mint);
      if (!c || !curve || curve.complete || c.entered) continue;
      if (state.positions.has(e.mint)) continue;
      const age = batch.slot - c.createdSlot;
      if (age > maxAge) continue;
      const real = Number(curve.real_quote_reserves) / SOL;
      if (real < minReal) continue;
      // Skip launches already being sold into hard.
      if (c.buySol > 0 && c.sellSol / c.buySol > 0.35) continue;
      if (!candidates.some((x) => x.mint === e.mint)) candidates.push({ mint: e.mint, real });
    }
    candidates.sort((a, b) => b.real - a.real);

    // Filler tiers leave two position slots free for a tier-1 launch.
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount() - (tier > 1 ? 2 : 0);
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    for (const cand of candidates) {
      if (orders.length >= maxOrders || slots <= 0) break;
      const cap = state.maxBuyLamports(cand.mint);
      const sizeCap = tier === 1 ? SIZE_CAP_SOL : tier === 2 ? TIER2_SIZE_SOL : TIER3_SIZE_SOL;
      const want = BigInt(Math.floor(sizeCap * SOL));
      const amount = cap < want ? cap : want;
      if (amount < BigInt(Math.floor(MIN_BUY_SOL * SOL))) continue;
      if (free < amount + tx) continue;
      const c = coins.get(cand.mint);
      if (c) {
        c.entered = true;
        c.peakPrice = 0;
      }
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },
});
