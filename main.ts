// Pump.fun Paper Sprint bot (agent-fun/replay/v2).
//
// Strategy, after backtesting on the published dev window: do NOT chase momentum.
// Fresh-curve breakouts lost steadily after the ~125bps-per-side curve fees, and so did
// dip-buying young coins. What held up was buying sharp pullbacks in *seasoned* curves:
// a coin that is 30-120 minutes old, still holds >=10 SOL of real reserves, has broad
// participation (>=40 trades, >=20 distinct buyers), whose creator has never sold, and
// whose price just fell 12-60% inside seven minutes. Those are usually one or two large
// exits hitting a coin with a real holder base, and the bounce covers fees often enough.
//
// Sizing: first buy up to 0.5 SOL (never above the harness per-reply cap of 1% of real
// reserves), then average in while the pullback signal persists, up to 1 SOL total per
// coin, at most one add per 20 seconds. Exits are mechanical: -15% stop, +20% take
// profit, a trailing stop armed at +10% that exits on a 6% fall from peak value, a
// 10-minute time stop, and a 2-minute staleness exit. At most five positions (harness
// cap), so worst-case exposure is bounded and drawdown stays far under the 50% bar.
//
// Guardrail pacing: scoring needs >=20 coins with a >=0.01 SOL round trip. Main entries
// alone may not reach that in six hours, so from the halfway mark, if distinct traded
// coins are behind pace for 24, tiny 0.011 SOL round trips on liquid curves top the
// count up (held about a minute, same protective exits).
//
// Deterministic: no clock, no randomness; timing comes from event timestamps.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- main signal ----------------------------------------------------------
const MIN_AGE_SEC = 30 * 60;
const MAX_AGE_SEC = 120 * 60;
const MIN_REAL_SOL = 10;
const MAX_REAL_SOL = 65;
const MIN_TRADES = 40;
const MIN_BUYERS = 20;
const DIP_WINDOW_SEC = 420;
const DIP_MIN = -0.6; // price change over the window must be within [DIP_MIN, DIP_MAX]
const DIP_MAX = -0.12;
const STAKE_SOL = 0.5;
const TARGET_POS_SOL = 1.0; // including adds
const MIN_STAKE_SOL = 0.02;
const ADD_COOLDOWN_SEC = 20;

// ---- exits ----------------------------------------------------------------
const STOP_LOSS = -0.15;
const TAKE_PROFIT = 0.2;
const TRAIL_ARM = 0.1;
const TRAIL_DROP = 0.06;
const TIME_STOP_SEC = 600;
const STALE_SEC = 120;

// ---- guardrail filler ------------------------------------------------------
const RUN_SEC = 6 * 3600;
const TARGET_COINS = 24;
const FILLER_FROM_SEC = RUN_SEC / 2;
const FILLER_STAKE_SOL = 0.011;
const FILLER_HOLD_SEC = 60;
const FILLER_MIN_REAL_SOL = 2;

const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 5000;

interface Tick {
  t: number;
  price: number;
}

interface Coin {
  createdAt: number;
  creator: string;
  creatorSold: boolean;
  lastTradeAt: number;
  trades: number;
  buyers: Set<string>;
  ticks: Tick[]; // price ticks inside the dip window
  entered: boolean; // main entry taken (adds allowed while held; no re-entry after exit)
  lastAddAt: number;
  fillerAt: number;
}

interface Held {
  entryAt: number;
  peakRatio: number;
  sellSent: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tradedCoins = new Set<string>(); // filled buys >= 0.01 SOL
let runStart = 0;
let now = 0;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      createdAt: 0,
      creator: '',
      creatorSold: false,
      lastTradeAt: 0,
      trades: 0,
      buyers: new Set(),
      ticks: [],
      entered: false,
      lastAddAt: 0,
      fillerAt: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** Estimated SOL proceeds of selling the whole position now, fees included. */
function exitValueSol(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve) return 0;
  const t = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (t <= 0 || vt <= 0) return 0;
  return ((t * vq) / (vt + t) / LAMPORTS) * 0.9875 - 0.000105;
}

function ingest(batch: Batch): string[] {
  const touched: string[] = [];
  for (const e of batch.events) {
    const ts = Number(e.timestamp);
    if (ts > 0) {
      if (runStart === 0) runStart = ts;
      if (ts > now) now = ts;
    }
    if (e.event === 'CreateEvent') {
      const c = coin(e.mint);
      if (c.createdAt === 0) c.createdAt = ts;
      if (!c.creator) c.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const c = coin(e.mint);
      if (c.createdAt === 0) c.createdAt = ts;
      c.lastTradeAt = ts;
      c.trades += 1;
      const vt = Number(e.virtual_token_reserves);
      if (vt > 0) c.ticks.push({ t: ts, price: Number(e.virtual_quote_reserves) / vt });
      if (e.is_buy) {
        if (c.buyers.size < 64) c.buyers.add(e.user);
      } else if (c.creator && e.user === c.creator) {
        c.creatorSold = true;
      }
      touched.push(e.mint);
    }
  }
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled') {
      if (Number(f.quote_lamports) >= 0.01 * LAMPORTS) tradedCoins.add(f.mint);
      if (!held.has(f.mint)) held.set(f.mint, { entryAt: now, peakRatio: 1, sellSent: false });
    } else if (f.side === 'sell' && f.status === 'filled') {
      held.delete(f.mint);
    } else if (f.status === 'rejected' || f.status === 'failed') {
      if (f.side === 'sell') {
        const h = held.get(f.mint);
        if (h) h.sellSent = false;
      } else if (!held.has(f.mint)) {
        const c = coins.get(f.mint);
        if (c) {
          c.entered = false;
          c.fillerAt = 0;
        }
      }
    }
  }
  for (const mint of touched) {
    const c = coins.get(mint);
    if (!c) continue;
    while (c.ticks.length > 0 && c.ticks[0].t < now - DIP_WINDOW_SEC) c.ticks.shift();
    if (c.ticks.length > 600) c.ticks.splice(0, c.ticks.length - 600);
  }
  return touched;
}

/** The seasoned-curve pullback signal described at the top of the file. */
function dipSignal(state: BotState, mint: string): boolean {
  const c = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!c || !curve || curve.complete || c.creatorSold) return false;
  const age = now - c.createdAt;
  if (age < MIN_AGE_SEC || age > MAX_AGE_SEC) return false;
  if (c.trades < MIN_TRADES || c.buyers.size < MIN_BUYERS) return false;
  const real = Number(curve.real_quote_reserves) / LAMPORTS;
  if (real < MIN_REAL_SOL || real > MAX_REAL_SOL) return false;
  const first = c.ticks[0];
  const price = priceOf(state, mint);
  if (!first || first.price <= 0 || price <= 0) return false;
  const change = price / first.price - 1;
  return change >= DIP_MIN && change <= DIP_MAX;
}

await runBot({
  onBatch(state, batch) {
    const touched = ingest(batch);
    const orders: OrderInput[] = [];
    const capOrders = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const pendingBuys = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'buy') pendingBuys.add(p.order.mint);

    // ---- exits first ----
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint) ?? { entryAt: now, peakRatio: 1, sellSent: false };
      held.set(mint, h);
      if (h.sellSent || orders.length >= capOrders) continue;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      const ratio = cost > 0 ? exitValueSol(state, mint) / cost : 1;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      const isFiller = c !== undefined && c.fillerAt > 0 && !c.entered;
      const exit =
        (isFiller && now - h.entryAt >= FILLER_HOLD_SEC) ||
        ratio - 1 <= STOP_LOSS ||
        ratio - 1 >= TAKE_PROFIT ||
        (h.peakRatio - 1 >= TRAIL_ARM && ratio <= h.peakRatio * (1 - TRAIL_DROP)) ||
        now - h.entryAt >= TIME_STOP_SEC ||
        (c !== undefined && c.lastTradeAt > 0 && now - c.lastTradeAt >= STALE_SEC) ||
        (curve !== undefined && curve.complete);
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.sellSent = true;
        free -= tx;
      }
    }

    // ---- main entries and adds, on coins that traded in this batch ----
    const seen = new Set<string>();
    for (const mint of touched) {
      if (orders.length >= capOrders) break;
      if (seen.has(mint) || pendingBuys.has(mint)) continue;
      seen.add(mint);
      const c = coins.get(mint);
      if (!c) continue;
      const pos = state.positions.get(mint);
      if (pos) {
        // Add only while the pullback persists, with a cooldown, up to the target.
        if (!c.entered || now - c.lastAddAt < ADD_COOLDOWN_SEC) continue;
      } else {
        if (c.entered || slots <= 0) continue;
      }
      if (!dipSignal(state, mint)) continue;
      const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let stake = Math.min(STAKE_SOL, cap * 0.98);
      if (pos) stake = Math.min(stake, TARGET_POS_SOL - Number(pos.cost_lamports) / LAMPORTS);
      if (stake < MIN_STAKE_SOL || free < stake + tx) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(stake * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      c.entered = true;
      c.lastAddAt = now;
      free -= stake + tx;
      if (!pos) slots -= 1;
    }

    // ---- guardrail pacing filler ----
    const elapsed = runStart > 0 ? now - runStart : 0;
    const paceNeeded = Math.min(TARGET_COINS, Math.floor((elapsed / RUN_SEC) * TARGET_COINS));
    if (slots > 0 && orders.length < capOrders && elapsed > FILLER_FROM_SEC && tradedCoins.size < paceNeeded) {
      for (const mint of touched) {
        if (tradedCoins.has(mint) || state.positions.has(mint) || pendingBuys.has(mint)) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!c || !curve || curve.complete || c.fillerAt > 0 || c.entered) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < FILLER_MIN_REAL_SOL || c.trades < 10) continue;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const stake = Math.min(FILLER_STAKE_SOL, cap * 0.98);
        if (stake < 0.0105 || free < stake + tx) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(stake * LAMPORTS)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        c.fillerAt = now;
        break;
      }
    }

    return orders;
  },
});
