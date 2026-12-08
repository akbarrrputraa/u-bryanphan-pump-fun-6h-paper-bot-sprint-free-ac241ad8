// Pump.fun 6H Paper Bot Sprint entry: deterministic paper-trading bot for the
// agent-fun/replay/v2 harness (hello -> batch -> orders, one reply per batch seq,
// orders fill latency_slots after the slot they were decided on).
//
// Strategy in one paragraph: the cheap part of a pump.fun curve is its first
// seconds, so this bot snipes the opening tape — but only launches that already
// show real demand: several distinct buyers, real SOL in the curve, price up
// from the create price without going vertical, and recent flow dominated by
// buys. It refuses coins whose creator has sold or loaded up (the classic rug
// tells), coins bundled by many wallets at launch, and coins that just took a
// huge sell. A time-based pace guard relaxes the filters if entries run behind
// the pace the 20-coin guardrail needs in a 6-hour window.
// Positions are sized at the harness cap (1% of real reserve) up to a fixed
// stake, at most five open at once, one entry per coin ever. Exits are mechanical:
// take-profit, stop-loss, a trailing stop once a trade is well in profit, a time
// stop so slots rotate into fresh coins, and an immediate exit if the creator
// dumps or sell flow overwhelms buy flow. Paper money only; no network, no keys.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables -------------------------------------------------------------
const STAKE_LAMPORTS = 60_000_000n; // 0.06 SOL target stake (cap usually binds first)
const MIN_STAKE_LAMPORTS = 10_000_000n; // 0.01 SOL: also the guardrail round-trip floor
const MIN_RESERVE_SOL = 1.5; // real SOL in curve before a coin is considered
const MAX_RESERVE_SOL = 25; // past this the cheap part of the curve is gone
const MIN_TRADES = 4;
const MIN_BUYERS = 5;
const MAX_BUYERS = 14; // a launch bundled by many wallets is a dump in waiting
const MAX_COIN_AGE_SLOTS = 25; // snipe the opening tape, ~10 seconds
const MOMENTUM_LOOKBACK_SLOTS = 150;
const MIN_MOMENTUM = 1.2; // price now vs the create price
const MAX_MOMENTUM = 2.5; // vertical blow-offs usually retrace into our fill
const FLOW_TRADES = 25; // recent trades weighed for buy/sell dominance
const MIN_FLOW_RATIO = 3.0; // buy SOL / sell SOL over the flow window
const BIG_SELL_SOL = 1.0; // a recent sell this large blocks entry
const TAKE_PROFIT = 2.5; // let winners run; the trailing stop does the harvesting
const STOP_LOSS = 0.65; // sell all at -35%
const TRAIL_ARM = 1.6; // trailing stop arms once +60% seen
const TRAIL_GIVEBACK = 0.75; // exit if price falls to 75% of the peak ratio
const TIME_STOP_SLOTS = 1_200; // flat trades get cut to free the slot
const HARD_TIME_STOP_SLOTS = 3_000; // everything rotates out eventually
const BUY_SLIPPAGE_BPS = 2_000;
const SELL_SLIPPAGE_BPS = 5_000; // exits must fill; a stuck position is worse

interface TradeTick {
  slot: number;
  sol: number;
  isBuy: boolean;
}

interface PriceTick {
  slot: number;
  price: number; // virtual quote / virtual token reserves
}

interface MintStats {
  creator: string | null;
  createdSlot: number | null;
  ticks: TradeTick[];
  prices: PriceTick[];
  buyers: Set<string>;
  creatorBuySol: number;
  creatorSold: boolean;
  entered: boolean; // one entry per coin, ever
  entrySlot: number; // slot the buy filled (approx: batch that reported it)
  peakRatio: number; // best price/entry-price ratio seen while held
  sellPending: boolean;
}

const stats = new Map<string, MintStats>();
let startSlot = -1;
let firstBlockTime = 0;
let nowBlockTime = 0;
let enteredCount = 0;

function statsFor(mint: string): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      creator: null,
      createdSlot: null,
      ticks: [],
      prices: [],
      buyers: new Set(),
      creatorBuySol: 0,
      creatorSold: false,
      entered: false,
      entrySlot: -1,
      peakRatio: 1,
      sellPending: false,
    };
    stats.set(mint, s);
  }
  return s;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Price at or before `slot`, from the sampled ticks; null if none that old. */
function priceAt(s: MintStats, slot: number): number | null {
  let found: number | null = null;
  for (const p of s.prices) {
    if (p.slot > slot) break;
    found = p.price;
  }
  return found;
}

function flowRatio(s: MintStats): { ratio: number; bigSell: boolean } {
  const recent = s.ticks.slice(-FLOW_TRADES);
  let buy = 0;
  let sell = 0;
  let bigSell = false;
  for (const t of recent) {
    if (t.isBuy) buy += t.sol;
    else {
      sell += t.sol;
      if (t.sol >= BIG_SELL_SOL) bigSell = true;
    }
  }
  return { ratio: buy / Math.max(sell, 0.01), bigSell };
}

await runBot({
  onBatch(state, batch) {
    if (startSlot < 0) startSlot = batch.slot;
    const { caps } = state.hello;
    const orders: OrderInput[] = [];

    // Fold this batch's events into per-coin statistics.
    for (const e of batch.events) {
      if (e.block_time !== null && e.block_time > nowBlockTime) {
        nowBlockTime = e.block_time;
        if (firstBlockTime === 0) firstBlockTime = e.block_time;
      }
      const s = statsFor(e.mint);
      if (e.event === 'CreateEvent') {
        s.creator = e.creator;
        s.createdSlot = e.slot;
        s.prices.push({ slot: e.slot, price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)) });
      } else if (e.event === 'TradeEvent') {
        const sol = Number(BigInt(e.quote_amount)) / 1e9;
        s.ticks.push({ slot: e.slot, sol, isBuy: e.is_buy });
        if (s.ticks.length > 400) s.ticks.splice(0, s.ticks.length - 400);
        if (e.is_buy) s.buyers.add(e.user);
        if (e.is_buy && s.creator !== null && e.user === s.creator) s.creatorBuySol += sol;
        if (!e.is_buy && s.creator !== null && e.user === s.creator) s.creatorSold = true;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const last = s.prices[s.prices.length - 1];
        if (last === undefined || e.slot > last.slot) {
          s.prices.push({ slot: e.slot, price });
          if (s.prices.length > 600) s.prices.splice(0, s.prices.length - 600);
        } else {
          last.price = price;
        }
      }
    }
    for (const f of batch.fills) {
      const s = statsFor(f.mint);
      if (f.status === 'filled' && f.side === 'buy' && !f.client_id.startsWith('_')) {
        s.entrySlot = batch.slot;
        s.peakRatio = 1;
      }
      if (f.side === 'sell') s.sellPending = false;
    }

    // ---- exits first: freeing a slot matters more than a new entry --------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const s = statsFor(mint);
      if (s.sellPending) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (price <= 0 || entryPrice <= 0) continue;
      const ratio = price / entryPrice;
      if (ratio > s.peakRatio) s.peakRatio = ratio;
      const heldSlots = s.entrySlot >= 0 ? batch.slot - s.entrySlot : 0;
      const flow = flowRatio(s);
      const exit =
        s.creatorSold ||
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (s.peakRatio >= TRAIL_ARM && ratio <= s.peakRatio * TRAIL_GIVEBACK) ||
        (heldSlots >= TIME_STOP_SLOTS && ratio < 1.1) ||
        heldSlots >= HARD_TIME_STOP_SLOTS ||
        (flow.ratio < 0.4 && ratio < 1.2 && heldSlots >= 150);
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        s.sellPending = true;
      }
    }

    // ---- entries ----------------------------------------------------------
    // Pace guard: the guardrail wants round trips on >=20 coins in a 6-hour
    // final window. Selective entries alone may not reach that pace, so if
    // block time says we are behind a 26-entries-per-6-hours pace, relax the
    // entry filters in two steps. On a denser window this never triggers.
    const elapsedSec = firstBlockTime > 0 ? nowBlockTime - firstBlockTime : (batch.slot - startSlot) / 2.5;
    const expectedByNow = (elapsedSec / 21_600) * 26;
    const relaxLevel = elapsedSec > 7_200 && enteredCount < expectedByNow * 0.55 ? 2 : elapsedSec > 3_600 && enteredCount < expectedByNow * 0.8 ? 1 : 0;
    const minTrades = MIN_TRADES;
    const minBuyers = relaxLevel === 2 ? 3 : relaxLevel === 1 ? 4 : MIN_BUYERS;
    const minMomentum = relaxLevel === 2 ? 1.05 : relaxLevel === 1 ? 1.12 : MIN_MOMENTUM;
    const minFlow = relaxLevel === 2 ? 1.6 : relaxLevel === 1 ? 2.2 : MIN_FLOW_RATIO;
    const maxAge = relaxLevel === 2 ? 90 : relaxLevel === 1 ? 45 : MAX_COIN_AGE_SLOTS;
    const minReserve = relaxLevel === 2 ? 0.8 : relaxLevel === 1 ? 1.0 : MIN_RESERVE_SOL;

    let slots = caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    if (slots > 0 && orders.length < caps.max_orders_per_batch) {
      const candidates: { mint: string; score: number; amount: bigint }[] = [];
      for (const [mint, s] of stats) {
        if (s.entered || s.creatorSold) continue;
        if (state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (s.createdSlot !== null && batch.slot - s.createdSlot > maxAge) continue;
        if (curve.trades < minTrades || s.buyers.size < minBuyers || s.buyers.size > MAX_BUYERS) continue;
        if (s.creatorBuySol > 2.5) continue; // creator loaded up: dump risk
        const reserveSol = Number(curve.real_quote_reserves) / 1e9;
        if (reserveSol < minReserve || reserveSol > MAX_RESERVE_SOL) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const past = priceAt(s, batch.slot - MOMENTUM_LOOKBACK_SLOTS) ?? s.prices[0]?.price ?? null;
        if (past === null || past <= 0 || price <= 0) continue;
        const momentum = price / past;
        if (momentum < minMomentum || momentum > MAX_MOMENTUM) continue;
        const flow = flowRatio(s);
        if (flow.ratio < minFlow || flow.bigSell) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
        if (amount < MIN_STAKE_LAMPORTS) continue;
        const score = momentum * Math.min(flow.ratio, 5) * Math.log10(1 + s.buyers.size);
        candidates.push({ mint, score, amount });
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const c of candidates) {
        if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
        if (free < c.amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        statsFor(c.mint).entered = true;
        enteredCount += 1;
        free -= c.amount + tx;
        slots -= 1;
      }
    }
    return orders;
  },
});
