// Pump.fun paper-sprint bot: established-curve traction entries, fast disciplined exits.
// Deterministic: no randomness, clock or network. BigInt lamports, floats only for ratios.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey, TradeEventRecord } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- parameters ----
const P = {
  window: 100, // slots for flow/traction window
  fadeWindow: 40, // slots for momentum-fade check
  minReserve: 3n * SOL, // real SOL reserve to consider
  maxReserve: 70n * SOL, // avoid curves near completion
  exitReserve: 78n * SOL, // sell when curve near completion
  maxAgeSlots: 9000, // ~1h since first seen / created
  minAgeSlots: 150, // not launch sniping
  minNetFlow: 3, // SOL net buy in window
  minBuys: 12,
  minBuyers: 8,
  minBuyShare: 0.7, // buy SOL / total SOL in window
  minRise: 0.04, // price change over window
  maxRise: 0.2, // not parabolic
  nearPeak: 0.9, // price >= nearPeak * peak
  baseStake: 0.02,
  maxStake: 0.05,
  minStake: 0.012,
  cashFrac: 0.03, // stake <= 3% of free cash
  buySlip: 1500,
  sellSlip: 10000,
  takeProfit: 0.3,
  trailArm: 0.15,
  trailKeep: 0.5, // keep at least half of the peak gain
  stopLoss: -0.1,
  timeStop: 200, // slots without progress
  timeStopMinGain: 0.05,
  fadeNetFlow: -1.0, // SOL net sell in fade window
  reserveDrop: 0.2, // reserve down 20% from max since entry
  cooldown: 600,
  sellFeeFrac: 0.0125,
};

interface Tr { slot: number; sol: number; buy: boolean; user: string }
interface MintInfo {
  firstSlot: number;
  trades: Tr[];
  peakPrice: number;
  lastExitSlot: number;
}
interface Hold { entrySlot: number; peakGain: number; maxReserve: bigint }

const mints = new Map<Pubkey, MintInfo>();
const holds = new Map<Pubkey, Hold>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function info(mint: Pubkey, slot: number): MintInfo {
  let m = mints.get(mint);
  if (!m) {
    m = { firstSlot: slot, trades: [], peakPrice: 0, lastExitSlot: -1e12 };
    mints.set(mint, m);
  }
  return m;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      info(e.mint, e.slot).firstSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const t = e as TradeEventRecord;
      const m = info(t.mint, t.slot);
      m.trades.push({ slot: t.slot, sol: Number(BigInt(t.sol_amount)) / 1e9, buy: t.is_buy, user: t.user });
      const p = priceOf(BigInt(t.virtual_sol_reserves), BigInt(t.virtual_token_reserves));
      if (p > m.peakPrice) m.peakPrice = p;
    }
  }
  const cutoff = batch.slot - Math.max(P.window, P.fadeWindow) - 5;
  for (const m of mints.values()) {
    if (m.trades.length && m.trades[0].slot < cutoff) {
      let i = 0;
      while (i < m.trades.length && m.trades[i].slot < cutoff) i++;
      m.trades.splice(0, i);
    }
  }
}

interface Flow { buySol: number; sellSol: number; buys: number; buyers: number; firstPriceIdx: number }
function flow(m: MintInfo, from: number): Flow {
  let buySol = 0, sellSol = 0, buys = 0;
  const users = new Set<string>();
  let first = -1;
  for (let i = 0; i < m.trades.length; i++) {
    const t = m.trades[i];
    if (t.slot < from) continue;
    if (first < 0) first = i;
    if (t.buy) { buySol += t.sol; buys++; users.add(t.user); } else sellSol += t.sol;
  }
  return { buySol, sellSol, buys, buyers: users.size, firstPriceIdx: first };
}

// Price at window start, reconstructed from reserves history we keep per mint.
const priceHist = new Map<Pubkey, { slot: number; price: number }[]>();
function recordPrices(state: BotState, batch: Batch): void {
  const touched = new Set<Pubkey>();
  for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);
  for (const mint of touched) {
    const c = state.curves.get(mint);
    if (!c) continue;
    let h = priceHist.get(mint);
    if (!h) { h = []; priceHist.set(mint, h); }
    h.push({ slot: batch.slot, price: priceOf(c.virtual_quote_reserves, c.virtual_token_reserves) });
    const cutoff = batch.slot - P.window - 20;
    let i = 0;
    while (i < h.length - 1 && h[i + 1].slot <= cutoff) i++;
    if (i > 0) h.splice(0, i);
  }
}
function priceAt(mint: Pubkey, slot: number): number {
  const h = priceHist.get(mint);
  if (!h || !h.length) return 0;
  let p = h[0].price;
  for (const x of h) { if (x.slot <= slot) p = x.price; else break; }
  return p;
}

function pendingMints(state: BotState): Set<Pubkey> {
  const s = new Set<Pubkey>();
  for (const p of state.pending.values()) s.add(p.order.mint);
  return s;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  ingest(batch);
  recordPrices(state, batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const busy = pendingMints(state);

  // forget holds that are gone
  for (const mint of [...holds.keys()]) {
    if (!state.positions.has(mint) && !busy.has(mint)) {
      holds.delete(mint);
      info(mint, slot).lastExitSlot = slot;
    }
  }

  // ---- exits ----
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (busy.has(mint)) continue;
    const c = state.curves.get(mint);
    if (!c || c.complete) continue;
    let h = holds.get(mint);
    if (!h) { h = { entrySlot: slot, peakGain: 0, maxReserve: c.real_quote_reserves }; holds.set(mint, h); }
    if (c.real_quote_reserves > h.maxReserve) h.maxReserve = c.real_quote_reserves;
    const out = c.virtual_token_reserves + pos.token_amount === 0n ? 0n
      : (c.virtual_quote_reserves * pos.token_amount) / (c.virtual_token_reserves + pos.token_amount);
    const value = Number(out) * (1 - P.sellFeeFrac) - Number(state.txFeeLamports());
    const cost = Number(pos.cost_lamports);
    const gain = cost > 0 ? value / cost - 1 : 0;
    if (gain > h.peakGain) h.peakGain = gain;
    const m = info(mint, slot);
    const f = flow(m, slot - P.fadeWindow);
    let exit = false;
    if (gain >= P.takeProfit) exit = true;
    else if (h.peakGain >= P.trailArm && gain <= h.peakGain * P.trailKeep) exit = true;
    else if (gain <= P.stopLoss) exit = true;
    else if (slot - h.entrySlot >= P.timeStop && gain < P.timeStopMinGain) exit = true;
    else if (f.buySol - f.sellSol <= P.fadeNetFlow) exit = true;
    else if (h.maxReserve > 0n && Number(c.real_quote_reserves) < Number(h.maxReserve) * (1 - P.reserveDrop)) exit = true;
    else if (c.real_quote_reserves >= P.exitReserve) exit = true;
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlip });
      busy.add(mint);
    }
  }

  // ---- entries ----
  let open = state.committedPositionCount();
  const maxOpen = state.hello.caps.max_open_positions;
  let free = state.freeCashLamports() - BigInt(orders.length) * state.txFeeLamports();
  const cands: { mint: Pubkey; score: number }[] = [];
  if (open < maxOpen) {
    const touched = new Set<Pubkey>();
    for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);
    for (const mint of touched) {
      if (busy.has(mint) || state.positions.has(mint)) continue;
      const c = state.curves.get(mint);
      if (!c || c.complete) continue;
      if (c.real_quote_reserves < P.minReserve || c.real_quote_reserves > P.maxReserve) continue;
      const m = info(mint, slot);
      const born = c.created_slot ?? m.firstSlot;
      const age = slot - born;
      if (age > P.maxAgeSlots || age < P.minAgeSlots) continue;
      if (slot - m.lastExitSlot < P.cooldown) continue;
      const f = flow(m, slot - P.window);
      const net = f.buySol - f.sellSol;
      const tot = f.buySol + f.sellSol;
      if (net < P.minNetFlow || f.buys < P.minBuys || f.buyers < P.minBuyers) continue;
      if (tot <= 0 || f.buySol / tot < P.minBuyShare) continue;
      const pNow = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      const p0 = priceAt(mint, slot - P.window);
      if (p0 <= 0) continue;
      const rise = pNow / p0 - 1;
      if (rise < P.minRise || rise > P.maxRise) continue;
      if (pNow < m.peakPrice * P.nearPeak) continue;
      const score = Math.min(1, (net / P.minNetFlow - 1) / 3) * 0.5 + Math.min(1, (f.buyers - P.minBuyers) / 10) * 0.5;
      cands.push({ mint, score });
    }
  }
  cands.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
  for (const cd of cands) {
    if (open >= maxOpen || orders.length >= maxOrders) break;
    const stakeSol = P.baseStake + (P.maxStake - P.baseStake) * Math.max(0, Math.min(1, cd.score));
    let stake = BigInt(Math.floor(stakeSol * 1e9));
    const cap = state.maxBuyLamports(cd.mint);
    if (stake > cap) stake = cap;
    const cashCap = (free * BigInt(Math.floor(P.cashFrac * 10000))) / 10000n;
    if (stake > cashCap) stake = cashCap;
    if (stake < BigInt(Math.floor(P.minStake * 1e9))) continue;
    if (free - stake - state.txFeeLamports() < 0n) continue;
    orders.push({ side: 'buy', mint: cd.mint, quote_lamports: stake, max_slippage_bps: P.buySlip });
    free -= stake + state.txFeeLamports();
    open++;
    holds.set(cd.mint, { entrySlot: slot + 2, peakGain: 0, maxReserve: state.curves.get(cd.mint)!.real_quote_reserves });
  }
  return orders;
}

await runBot({ onBatch });
