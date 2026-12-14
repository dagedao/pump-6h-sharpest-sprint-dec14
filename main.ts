// Sharpest-6h paper sprint bot (agent-fun/replay/v2). Paper trading only: the
// harness replays recorded pump.fun bonding-curve events and simulates every
// fill; nothing here touches a real wallet, key, or network.
//
// Idea, in one line: a pump.fun curve that has pulled in tens of real SOL is
// a different animal from a fresh launch — it has survived the sniper scrum
// and is part-way to completion — so buy the *crossing* of a real-reserve
// threshold (not a price spike, which mostly marks local tops), then harvest
// mechanically: scale out once, trail the rest, hard-stop and time-stop the
// failures. A cheaper, smaller tier at a lower crossing exists only to keep
// the distinct-mint pacing on schedule. Most launches die; we never pay to
// find out which ones — other buyers' SOL does that filtering first.
//
// Guardrails baked in (the competition requires >=20 round trips of >=0.01
// SOL and max drawdown <=50%; we run far inside both):
//   * one entry per mint, at most the harness's open-position cap, order size
//     capped by the harness's 1%-of-real-reserve rule and by our own stake cap;
//   * a pacing rule that relaxes the entry bar if distinct mints traded is
//     behind schedule, so the 20-coin minimum is met by construction rather
//     than by hope;
//   * an equity drawdown brake: size halves past 15% drawdown and new entries
//     shrink to minimum qualifying size past 25%.
// Everything is deterministic: no clocks, no randomness, ties broken by mint.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry: real-reserve threshold crossings ------------------------------
// Tier A (conviction): first crossing of CROSS_A_SOL real SOL in the curve.
// Tier B (qualifier): first crossing of CROSS_B_SOL, small stake, taken only
// while distinct-mint pacing needs it. A crossing stays actionable for
// CROSS_WINDOW_SLOTS (slots may be full at the exact crossing batch), but
// only while price has not run more than CROSS_MAX_RUNUP past the crossing.
const CROSS_A_SOL = 32;
const CROSS_B_SOL = 14;
const MAX_ENTRY_REAL_SOL = 60; // beyond this, completion caps the upside
const CROSS_WINDOW_SLOTS = 60; // act on the crossing, not minutes later
const CROSS_MAX_RUNUP = 1.08;
const MAX_AGE_SLOTS = 9000; // ~1h from create: a sprint, not a museum
const MIN_UNIQUE_BUYERS_A = 28;
const MIN_UNIQUE_BUYERS_B = 14;
const MAX_TOP_BUYER_SHARE = 0.38; // one wallet dominating flow = rug-shaped
const RECENT_SLOTS = 375; // flow window for the not-collapsing check
const MIN_RECENT_BUY_SHARE = 0.55;
const MIN_STAKE_SOL = 0.02; // comfortably above the 0.01 round-trip minimum
const STAKE_A_SOL = 0.25;
const STAKE_B_SOL = 0.04;
const PROFIT_LOCK_SOL = 0.7; // equity gain past which stakes drop to minimum
const BUY_SLIPPAGE_BPS = 1500;

// ---- exits ----------------------------------------------------------------
const STOP_LOSS = -0.2; // net of estimated sell fees/impact
const TAKE_PROFIT_1 = 0.5; // sell half, let the rest run under the trail
const TRAIL_ARM = 0.45; // peak gain that arms the trailing stop
const TRAIL_GIVEBACK = 0.22; // exit if price falls this far from its peak
const TIME_STOP_SLOTS = 2250; // ~15 min without progress is a failed sprint
const TIME_STOP_MIN_GAIN = 0.1;
const STALE_SLOTS = 600; // no trades at all for ~4 min: leave
const SELL_SLIPPAGE_BPS = 3000;

// ---- pacing / drawdown brake ----------------------------------------------
const TARGET_DISTINCT = 26; // guardrail is 20; keep a margin for failed fills
const ASSUMED_WINDOW_SLOTS = 54_000; // 6h at ~400ms slots
const DD_HALVE = 0.15;
const DD_MINIMUM = 0.25;

interface FlowBucket { slot: number; buySol: number; sellSol: number }
interface PricePoint { slot: number; price: number }

interface MintInfo {
  createdSlot: number | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  buySolByUser: Map<string, number>;
  totalBuySol: number;
  creator: string | null;
  creatorSold: boolean;
  flow: FlowBucket[];
  prices: PricePoint[];
  lastPrice: number;
  realSol: number;
  complete: boolean;
  crossASlot: number; // -1 until real reserves first reach CROSS_A_SOL
  crossAPrice: number;
  crossBSlot: number;
  crossBPrice: number;
}

interface PositionMeta {
  entrySlot: number;
  peakPrice: number;
  scaledOut: boolean;
  exitPending: boolean;
}

const mints = new Map<string, MintInfo>();
const traded = new Set<string>(); // mints we have ever sent a buy for
const positionMeta = new Map<string, PositionMeta>();
let firstSlot = -1;
let peakEquitySol = 10;

function infoFor(mint: string, slot: number): MintInfo {
  let m = mints.get(mint);
  if (!m) {
    m = {
      createdSlot: null, firstSeenSlot: slot, lastTradeSlot: slot, trades: 0,
      buyers: new Set(), buySolByUser: new Map(), totalBuySol: 0,
      creator: null, creatorSold: false, flow: [], prices: [],
      lastPrice: 0, realSol: 0, complete: false,
      crossASlot: -1, crossAPrice: 0, crossBSlot: -1, crossBPrice: 0,
    };
    mints.set(mint, m);
  }
  return m;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken); // lamports per token unit
}

/** Estimated SOL proceeds of selling `tokens` into the curve, after the
 *  ~1.25% protocol+creator fee. Constant-product: out = Vq*t/(Vt+t). */
function sellProceedsSol(tokens: bigint, virtualQuote: bigint, virtualToken: bigint): number {
  if (tokens <= 0n || virtualToken <= 0n) return 0;
  const gross = (Number(virtualQuote) * Number(tokens)) / (Number(virtualToken) + Number(tokens));
  return (gross * 0.9875) / SOL;
}

function recentFlow(m: MintInfo, nowSlot: number): { buy: number; sell: number } {
  let buy = 0, sell = 0;
  for (const b of m.flow) {
    if (nowSlot - b.slot <= RECENT_SLOTS) { buy += b.buySol; sell += b.sellSol; }
  }
  return { buy, sell };
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const now = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // ---- fold events into per-mint statistics ---------------------------
    const touched = new Set<string>();
    for (const e of batch.events) {
      const m = infoFor(e.mint, e.slot);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
        m.creator = e.creator;
        m.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        m.trades += 1;
        m.lastTradeSlot = e.slot;
        m.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        m.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (m.crossBSlot < 0 && m.realSol >= CROSS_B_SOL) { m.crossBSlot = e.slot; m.crossBPrice = m.lastPrice; }
        if (m.crossASlot < 0 && m.realSol >= CROSS_A_SOL) { m.crossASlot = e.slot; m.crossAPrice = m.lastPrice; }
        const sol = Number(BigInt(e.sol_amount)) / SOL;
        if (e.is_buy) {
          m.buyers.add(e.user);
          m.buySolByUser.set(e.user, (m.buySolByUser.get(e.user) ?? 0) + sol);
          m.totalBuySol += sol;
        } else if (m.creator !== null && e.user === m.creator) {
          m.creatorSold = true;
        }
        const bucket = m.flow[m.flow.length - 1];
        if (bucket && bucket.slot === e.slot) {
          if (e.is_buy) bucket.buySol += sol; else bucket.sellSol += sol;
        } else {
          m.flow.push({ slot: e.slot, buySol: e.is_buy ? sol : 0, sellSol: e.is_buy ? 0 : sol });
        }
        // Keep the windows bounded: flow for 2 windows, prices sampled.
        while (m.flow.length > 0 && now - m.flow[0].slot > RECENT_SLOTS * 2) m.flow.shift();
        const lastP = m.prices[m.prices.length - 1];
        if (!lastP || e.slot - lastP.slot >= 25) m.prices.push({ slot: e.slot, price: m.lastPrice });
        while (m.prices.length > 2 && now - m.prices[0].slot > RECENT_SLOTS * 3) m.prices.shift();
      } else {
        m.complete = true;
      }
    }
    // Marks refresh reserves for held/tracked mints between their trades.
    for (const mark of batch.marks) {
      const m = mints.get(mark.mint);
      if (!m) continue;
      m.realSol = Number(BigInt(mark.real_quote_reserves)) / SOL;
      const p = priceOf(BigInt(mark.virtual_quote_reserves), BigInt(mark.virtual_token_reserves));
      if (p > 0) m.lastPrice = p;
    }

    // ---- equity estimate + drawdown brake -------------------------------
    let equitySol = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) equitySol += sellProceedsSol(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;
    const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;
    const sizeScale = drawdown >= DD_MINIMUM ? 0 : drawdown >= DD_HALVE ? 0.5 : 1;

    // ---- exits first: freeing a slot is worth more than a new idea ------
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const m = mints.get(mint);
      if (!curve || curve.complete) continue; // harness closes completed curves
      let meta = positionMeta.get(mint);
      if (!meta) {
        meta = { entrySlot: now, peakPrice: m?.lastPrice ?? 0, scaledOut: false, exitPending: false };
        positionMeta.set(mint, meta);
      }
      if (m && m.lastPrice > meta.peakPrice) meta.peakPrice = m.lastPrice;
      const costSol = Number(holding.cost_lamports) / SOL;
      const valueSol = sellProceedsSol(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const gain = costSol > 0 ? valueSol / costSol - 1 : 0;
      const heldSlots = now - meta.entrySlot;
      const fromPeak = meta.peakPrice > 0 && m ? m.lastPrice / meta.peakPrice - 1 : 0;
      const peakGain = costSol > 0 && m && m.lastPrice > 0
        ? gain / Math.max(0.0001, m.lastPrice / meta.peakPrice) : gain;

      let sellFraction = 0;
      if (gain <= STOP_LOSS) sellFraction = 1;
      else if (peakGain >= TRAIL_ARM && fromPeak <= -TRAIL_GIVEBACK) sellFraction = 1;
      else if (!meta.scaledOut && gain >= TAKE_PROFIT_1) sellFraction = 0.5;
      else if (heldSlots >= TIME_STOP_SLOTS && gain < TIME_STOP_MIN_GAIN) sellFraction = 1;
      else if (m && now - m.lastTradeSlot >= STALE_SLOTS && gain < TAKE_PROFIT_1) sellFraction = 1;
      else if (m?.creatorSold && gain < 0) sellFraction = 1;

      if (sellFraction > 0) {
        const tokens = sellFraction >= 1
          ? holding.token_amount
          : (holding.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
          if (sellFraction < 1) meta.scaledOut = true;
          else meta.exitPending = true;
        }
      }
    }
    // Forget meta for positions that are gone.
    for (const mint of [...positionMeta.keys()]) {
      if (!state.positions.has(mint) && !pendingSell.has(mint)) positionMeta.delete(mint);
    }

    // ---- entries ---------------------------------------------------------
    // Pacing: distinct mints we should have traded by now in a 6h window.
    // Tier B exists only to serve this pacing; tier A always trades.
    const elapsed = Math.max(0, now - firstSlot);
    const paceTarget = Math.min(TARGET_DISTINCT, Math.floor((elapsed / ASSUMED_WINDOW_SLOTS) * TARGET_DISTINCT));
    const needQualifier = traded.size < paceTarget + 3;
    const capitalSol = Number(BigInt(state.hello.capital.lamports)) / SOL;

    interface Candidate { mint: string; tier: number; stakeSol: number }
    const candidates: Candidate[] = [];
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    // A full exit sent this batch frees its slot only when it fills; do not
    // count on it for entries in the same reply.
    if (slots > 0) {
      for (const mint of touched) {
        if (traded.has(mint) || state.positions.has(mint)) continue;
        const m = mints.get(mint);
        const curve = state.curves.get(mint);
        if (!m || !curve || curve.complete || m.complete || m.creatorSold) continue;
        const age = now - (m.createdSlot ?? m.firstSeenSlot);
        if (age > MAX_AGE_SLOTS) continue;
        if (m.realSol > MAX_ENTRY_REAL_SOL || m.lastPrice <= 0) continue;
        // Which crossing, if any, is fresh?
        let tier = 0;
        if (m.crossASlot >= 0 && now - m.crossASlot <= CROSS_WINDOW_SLOTS &&
            m.crossAPrice > 0 && m.lastPrice <= m.crossAPrice * CROSS_MAX_RUNUP &&
            m.buyers.size >= MIN_UNIQUE_BUYERS_A) tier = 2;
        else if (needQualifier && m.crossBSlot >= 0 && now - m.crossBSlot <= CROSS_WINDOW_SLOTS &&
            m.crossBPrice > 0 && m.lastPrice <= m.crossBPrice * CROSS_MAX_RUNUP &&
            m.buyers.size >= MIN_UNIQUE_BUYERS_B) tier = 1;
        if (tier === 0) continue;
        // Not collapsing: recent flow must not be one-sided selling.
        const flow = recentFlow(m, now);
        const flowTotal = flow.buy + flow.sell;
        if (flowTotal > 0 && flow.buy / flowTotal < MIN_RECENT_BUY_SHARE) continue;
        let topBuyer = 0;
        for (const v of m.buySolByUser.values()) if (v > topBuyer) topBuyer = v;
        if (m.totalBuySol > 0 && topBuyer / m.totalBuySol > MAX_TOP_BUYER_SHARE) continue;

        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        if (capSol < MIN_STAKE_SOL) continue;
        let stakeSol = Math.min(tier === 2 ? STAKE_A_SOL : STAKE_B_SOL, capSol * 0.95);
        if (equitySol - capitalSol >= PROFIT_LOCK_SOL) stakeSol = Math.min(stakeSol, 0.03);
        if (sizeScale === 0) stakeSol = Math.min(stakeSol, 0.03); // brake: minimum qualifying size
        else stakeSol *= sizeScale;
        if (stakeSol < MIN_STAKE_SOL) stakeSol = Math.min(capSol * 0.95, MIN_STAKE_SOL);
        candidates.push({ mint, tier, stakeSol });
      }
    }

    candidates.sort((a, b) => b.tier - a.tier || (a.mint < b.mint ? -1 : 1));
    let freeSol = Number(state.freeCashLamports()) / SOL;
    const txSol = Number(state.txFeeLamports()) / SOL;
    for (const c of candidates) {
      if (slots <= 0 || orders.length >= maxOrders) break;
      const stake = Math.min(c.stakeSol, freeSol - txSol);
      if (stake < MIN_STAKE_SOL) continue;
      const lamports = BigInt(Math.floor(stake * SOL));
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIPPAGE_BPS });
      traded.add(c.mint);
      positionMeta.set(c.mint, { entrySlot: now, peakPrice: mints.get(c.mint)?.lastPrice ?? 0, scaledOut: false, exitPending: false });
      freeSol -= stake + txSol;
      slots -= 1;
    }
    return orders;
  },
});
