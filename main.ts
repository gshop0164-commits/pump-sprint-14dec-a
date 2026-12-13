// Momentum sniper for the Pump.fun 6h paper sprint (agent-fun/replay/v2).
// Idea: fresh bonding-curve coins that are already attracting a one-sided
// stream of buyers tend to keep running for a few minutes. We join that
// stream early, ride it with a trailing exit, and cut quickly when the
// stream dries up. Paper money only: orders go to the replay harness.
//
// Wire protocol: read hello, then one batch per slot; answer every batch
// with exactly one reply line holding our orders for that slot.

import { createInterface } from "node:readline";

const SOL = 1_000_000_000;

// Strategy knobs (lamports / slots / ratios).
// Local dev grading taught the shape: capping winners at +55% while
// losers stop at -20% is negative asymmetry on pump curves, where the
// money is in rare multi-x runners. So: small stakes, many shots, no
// profit cap, a multiplicative trailing stop that lets a runner run,
// and a wide stop so ordinary shakeouts do not end the trade.
const STAKE = 30_000_000; // 0.03 SOL per entry: many shots, small tickets
const MIN_BUY = 12_000_000; // stay above the 0.01 SOL round-trip guardrail
const MAX_AGE_SLOTS = 300; // only snipe coins younger than ~2 minutes
const FLOW_WINDOW = 150; // slots of trade flow we judge momentum on
const MIN_NET_FLOW = 500_000_000; // 0.5 SOL more buys than sells in window
const MIN_BUY_SHARE = 0.8; // buys must dominate the window's volume
const MIN_BUYERS = 3; // a small crowd: one or two wallets is a bundle dump
const MAX_BUYERS = 9; // a huge crowd in 2 minutes is already late
const MAX_AVG_BUY = 1_200_000_000; // whale-sized average buys dump hardest
const MIN_PRICE_LIFT = 1.02;
const MAX_PRICE_LIFT = 1.6; // early: latency punishes chasing vertical coins
const MIN_REAL_RESERVE = 2_000_000_000; // curve must hold >=2 SOL real
const MAX_REAL_RESERVE = 10_000_000_000; // still early in the curve
const TAKE_PROFIT = 4.0; // only bank outright at +400%
const TRAIL_ARM = 0.25; // trailing stop arms after +25%
const TRAIL_KEEP = 0.78; // exit when value falls to 78% of its peak value
const STOP_LOSS = -0.18;
const MAX_HOLD_SLOTS = 6000; // ~40 minutes: runners need room
const STALE_SLOTS = 450; // no trades for ~3 min while held -> exit
const SLIPPAGE_BPS = 900;

type Trade = { slot: number; sol: number; buy: boolean; user: string };
type Coin = {
  mint: string;
  firstSlot: number;
  firstPrice: number;
  price: number;
  realQuote: number;
  virtQuote: number;
  virtToken: number;
  complete: boolean;
  lastTradeSlot: number;
  trades: Trade[];
};
type Held = { tokens: number; cost: number; sinceSlot: number; peak: number };

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pending = new Map<string, { side: string; slot: number }>();
const traded = new Set<string>();
let caps = { max_open_positions: 5, max_orders_per_batch: 16, max_order_bps_of_real_reserve: 100 };
let cash = 10 * SOL;
let orderSeq = 0;
let roundTrips = 0;

function priceOf(vq: number, vt: number): number {
  return vt > 0 ? vq / vt : 0;
}

function touchCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, firstSlot: slot, firstPrice: 0, price: 0, realQuote: 0,
      virtQuote: 0, virtToken: 0, complete: false, lastTradeSlot: slot, trades: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function setReserves(c: Coin, vq: string, vt: string, rq: string): void {
  c.virtQuote = Number(vq);
  c.virtToken = Number(vt);
  c.realQuote = Number(rq);
  const p = priceOf(c.virtQuote, c.virtToken);
  if (p > 0) {
    c.price = p;
    if (c.firstPrice === 0) c.firstPrice = p;
  }
}

// Estimated SOL we would net selling `tokens` into the curve right now,
// after the ~1.25% protocol+creator fee. Constant-product impact included.
function exitValue(c: Coin, tokens: number): number {
  if (tokens <= 0 || c.virtToken <= 0) return 0;
  const gross = (c.virtQuote * tokens) / (c.virtToken + tokens);
  return gross * 0.9875;
}

function flowStats(c: Coin, slot: number): { net: number; share: number; buyers: number; avgBuy: number } {
  let buyVol = 0;
  let sellVol = 0;
  let buyCount = 0;
  const buyers = new Set<string>();
  for (const t of c.trades) {
    if (slot - t.slot > FLOW_WINDOW) continue;
    if (t.buy) {
      buyVol += t.sol;
      buyCount += 1;
      buyers.add(t.user);
    } else {
      sellVol += t.sol;
    }
  }
  const total = buyVol + sellVol;
  return {
    net: buyVol - sellVol,
    share: total > 0 ? buyVol / total : 0,
    buyers: buyers.size,
    avgBuy: buyCount > 0 ? buyVol / buyCount : 0,
  };
}

function prune(c: Coin, slot: number): void {
  while (c.trades.length > 0 && slot - c.trades[0].slot > FLOW_WINDOW * 2) c.trades.shift();
  if (c.trades.length > 400) c.trades.splice(0, c.trades.length - 400);
}

function decide(slot: number, touched: Set<string>): object[] {
  const orders: object[] = [];
  const room = caps.max_orders_per_batch;

  // Exits first: freeing a slot matters more than a fresh entry.
  for (const [mint, h] of held) {
    if (orders.length >= room) break;
    if (pending.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.complete) continue;
    const ratio = h.cost > 0 ? exitValue(c, h.tokens) / h.cost - 1 : 0;
    if (ratio > h.peak) h.peak = ratio;
    const age = slot - h.sinceSlot;
    const stale = slot - c.lastTradeSlot > STALE_SLOTS;
    const exit =
      ratio >= TAKE_PROFIT ||
      ratio <= STOP_LOSS ||
      (h.peak >= TRAIL_ARM && 1 + ratio <= (1 + h.peak) * TRAIL_KEEP) ||
      age >= MAX_HOLD_SLOTS ||
      (stale && age > 300);
    if (exit && h.tokens > 0) {
      orders.push({
        side: "sell", client_id: `s${++orderSeq}`, mint,
        token_amount: String(Math.floor(h.tokens)), max_slippage_bps: SLIPPAGE_BPS,
      });
      pending.set(mint, { side: "sell", slot });
    }
  }

  // Entries: rank this batch's touched coins by net buy flow, take the best.
  const openCount = new Set([...held.keys(), ...[...pending].filter(([, p]) => p.side === "buy").map(([m]) => m)]).size;
  let slotsFree = caps.max_open_positions - openCount;
  if (slotsFree <= 0) return orders;

  const candidates: { c: Coin; score: number }[] = [];
  for (const mint of touched) {
    if (held.has(mint) || pending.has(mint) || traded.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.complete || c.price <= 0 || c.firstPrice <= 0) continue;
    if (slot - c.firstSlot > MAX_AGE_SLOTS) continue;
    if (c.realQuote < MIN_REAL_RESERVE || c.realQuote > MAX_REAL_RESERVE) continue;
    const lift = c.price / c.firstPrice;
    if (lift < MIN_PRICE_LIFT || lift > MAX_PRICE_LIFT) continue;
    const f = flowStats(c, slot);
    if (f.net < MIN_NET_FLOW || f.share < MIN_BUY_SHARE) continue;
    if (f.buyers < MIN_BUYERS || f.buyers > MAX_BUYERS || f.avgBuy > MAX_AVG_BUY) continue;
    candidates.push({ c, score: f.net * f.share });
  }
  candidates.sort((x, y) => y.score - x.score);

  for (const { c } of candidates) {
    if (slotsFree <= 0 || orders.length >= room) break;
    const cap = Math.floor((c.realQuote * caps.max_order_bps_of_real_reserve) / 10_000);
    const amount = Math.min(STAKE, Math.floor(cap * 0.95), Math.floor(cash * 0.25));
    if (amount < MIN_BUY) continue;
    orders.push({
      side: "buy", client_id: `b${++orderSeq}`, mint: c.mint,
      quote_lamports: String(amount), max_slippage_bps: SLIPPAGE_BPS,
    });
    pending.set(c.mint, { side: "buy", slot });
    traded.add(c.mint);
    cash -= amount + 105_000;
    slotsFree -= 1;
  }
  return orders;
}

function onBatch(batch: any): object[] {
  const slot: number = batch.slot;
  cash = Number(batch.account.cash_lamports);

  for (const fill of batch.fills ?? []) {
    pending.delete(fill.mint);
    if (fill.side === "sell" && fill.status === "filled") roundTrips += 1;
  }
  // Pending orders that never reported back: forget them after a while.
  for (const [mint, p] of pending) if (slot - p.slot > 60) pending.delete(mint);

  // Sync held positions with the account snapshot.
  const seen = new Set<string>();
  for (const pos of batch.account.positions ?? []) {
    seen.add(pos.mint);
    const tokens = Number(pos.token_amount);
    const cost = Number(pos.cost_lamports);
    const prev = held.get(pos.mint);
    if (prev) {
      prev.tokens = tokens;
      if (cost > 0) prev.cost = cost;
    } else if (tokens > 0) {
      held.set(pos.mint, { tokens, cost, sinceSlot: slot, peak: 0 });
    }
  }
  for (const mint of [...held.keys()]) if (!seen.has(mint)) held.delete(mint);

  const touched = new Set<string>();
  for (const mark of batch.marks ?? []) {
    const c = touchCoin(mark.mint, slot);
    setReserves(c, mark.virtual_quote_reserves, mark.virtual_token_reserves, mark.real_quote_reserves);
  }
  for (const e of batch.events ?? []) {
    const c = touchCoin(e.mint, e.slot ?? slot);
    if (e.event === "CreateEvent") {
      c.firstSlot = e.slot ?? slot;
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, "0");
    } else if (e.event === "TradeEvent") {
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
      c.lastTradeSlot = e.slot ?? slot;
      c.trades.push({ slot: e.slot ?? slot, sol: Number(e.sol_amount), buy: !!e.is_buy, user: e.user });
      prune(c, slot);
      touched.add(e.mint);
    } else if (e.event === "CompleteEvent") {
      c.complete = true;
    }
  }
  return decide(slot, touched);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    caps = msg.caps;
    cash = Number(msg.capital.lamports);
  } else if (msg.type === "batch") {
    let orders: object[] = [];
    try {
      orders = onBatch(msg);
    } catch (err) {
      process.stderr.write(`batch ${msg.seq} failed: ${String(err)}\n`);
      orders = [];
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
});
