// Proven-demand momentum rider for pump.fun bonding-curve replay (paper money only).
//
// Idea, from the dev window's shape: most coins peak within minutes and then bleed to
// near zero, a minority keep climbing toward graduation (85 SOL of real reserves), and
// the per-batch buy cap (1% of real reserves) means size can only be built by adding
// repeatedly into a coin that keeps proving demand. So this bot:
//   1. enters only when real reserves, recent net buy flow, buyer breadth and a clean
//      sell ratio all confirm demand, with price still near its peak;
//   2. pyramids cap-sized adds while flow and price keep confirming, under a per-coin
//      budget and a portfolio exposure cap;
//   3. exits decisively: hard stop, trailing stop once in profit, partial take-profits
//      at multiples, flow-reversal / creator-sell / stale / reserve-collapse exits.
// A pace governor relaxes entry into small probes if the 20-coin guardrail is behind
// schedule, and equity-based de-risking shrinks budgets after losses so the book
// cannot blow up. Fully deterministic: no clock, no environment, no randomness.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  minRealSol: number; // entry: real reserves at least this
  maxRealEntrySol: number; // entry: and at most this (upside left before graduation)
  minNetFlowSol: number; // net buy flow over the recent window
  flowWindowSlots: number;
  maxSellRatio: number; // recent sell volume / recent buy volume ceiling
  minBuyers: number;
  budgetBaseSol: number; // per-coin budget at score 0
  budgetCapSol: number;
  maxExposureSol: number; // total open cost ceiling
  addCooldownSlots: number;
  hardStop: number; // fractional loss that forces a full exit
  trailFactor: number; // exit when price falls to this share of its peak (in profit)
  buySlippageBps: number;
  sellSlippageBps: number;
  minAgeSlots: number; // coin must survive this long before entry (bundle-dump filter)
  initialSizeSol: number;
  tp1Ratio: number; // first partial take-profit multiple
  staleSlots: number;
  addOnlyProfit: boolean; // pyramid only positions already in profit
  maxAddSol: number;
  budgetRealFrac: number; // per-coin budget ceiling as a share of real reserves at entry
  inactivityExitSlots: number; // exit a held coin with no trades for this long
  velocityMinRealSol: number; // fast-crossing entry: real reserves reached quickly
  velocityMaxAgeSlots: number;
  maxDevBuySol: number; // creator loading up is a negative signal
  maxTotalSellRatio: number;
  shockSellSol: number; // a single-batch sell this large while held forces an exit
  shockExitMaxRatio: number; // above this profit ratio a shock sell only trims
  shockFracOfReal: number; // shock threshold also scales with real reserves
  paceTarget: number; // distinct-coin pace target for relaxed probe entries
  probeSizeSol: number;
  maxSingleBuyShare: number; // one buyer dominating buy volume = bundle dump risk
  maxCreatorCoins: number; // serial creators with no prior success are skipped
}

export const DEFAULT_PARAMS: Params = {
  minRealSol: 26,
  maxRealEntrySol: 62,
  minNetFlowSol: 1.1,
  flowWindowSlots: 300,
  maxSellRatio: 0.32,
  minBuyers: 3,
  budgetBaseSol: 1.35,
  budgetCapSol: 2.6,
  maxExposureSol: 7.6,
  addCooldownSlots: 4,
  hardStop: 0.2,
  trailFactor: 0.8,
  buySlippageBps: 1200,
  sellSlippageBps: 2500,
  minAgeSlots: 80,
  initialSizeSol: 0.45,
  tp1Ratio: 2.2,
  staleSlots: 1400,
  addOnlyProfit: true,
  maxAddSol: 0.4,
  budgetRealFrac: 0.045,
  inactivityExitSlots: 150,
  velocityMinRealSol: 12,
  velocityMaxAgeSlots: 180,
  maxDevBuySol: 1.2,
  maxTotalSellRatio: 0.08,
  shockSellSol: 0.4,
  shockExitMaxRatio: 1.1,
  shockFracOfReal: 0.012,
  paceTarget: 24,
  probeSizeSol: 0.02,
  maxSingleBuyShare: 0.37,
  maxCreatorCoins: 4,
};

interface RecentTrade {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface Snap {
  slot: number;
  real: number;
}

interface MintInfo {
  creator: string;
  createdSlot: number;
  lastSlot: number;
  trades: number;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  devBuy: number;
  devSell: number;
  peakReal: number;
  peakPrice: number;
  lastPrice: number;
  lastReal: number;
  complete: boolean;
  recent: RecentTrade[];
  snaps: Snap[];
  maxSingleBuy: number;
}

interface Held {
  entrySlot: number;
  peakPrice: number;
  peakRatio: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  totalBoughtSol: number;
  budgetSol: number;
  partialStage: number;
  probe: boolean;
  entryPrice: number;
}

interface ExitRecord {
  slot: number;
  peakPrice: number;
  count: number;
}

const SOL = 1e9;
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL guardrail round-trip minimum

export class Strategy {
  params: Params;
  info = new Map<string, MintInfo>();
  held = new Map<string, Held>();
  traded = new Set<string>();
  exits = new Map<string, ExitRecord>();
  startSlot = -1;
  equityPeak = 10;
  lastPruneSlot = 0;
  devSellThisBatch = new Map<string, number>();
  sellThisBatch = new Map<string, number>();
  creatorCoins = new Map<string, Set<string>>();

  constructor(params: Params = DEFAULT_PARAMS) {
    this.params = params;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.startSlot < 0) this.startSlot = slot;
    this.devSellThisBatch.clear();
    this.sellThisBatch.clear();
    const touched = new Set<string>();
    for (const e of batch.events) {
      touched.add(e.mint);
      this.ingest(e, e.slot);
    }
    this.applyFills(state, batch, slot);
    this.reconcileHeld(state, slot);
    if (slot - this.lastPruneSlot > 6000) {
      this.lastPruneSlot = slot;
      this.prune(slot);
    }

    const equity = this.equitySol(state);
    if (equity > this.equityPeak) this.equityPeak = equity;

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= orderCap) break;
      if (pendingSell.has(mint)) continue;
      const sell = this.exitDecision(state, mint, pos.token_amount, pos.cost_lamports, slot);
      if (sell) orders.push(sell);
    }

    // ---- entries and pyramid adds ----
    const elapsed = slot - this.startSlot;
    const behind = this.traded.size + state.committedPositionCount() < this.desiredDistinct(elapsed);
    const candidates: { mint: string; score: number; budget: number; probe: boolean; add: boolean }[] = [];
    for (const mint of touched) {
      const inf = this.info.get(mint);
      if (!inf || inf.complete || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      const isHeld = state.positions.has(mint);
      if (isHeld) {
        const a = this.assessAdd(mint, inf, slot);
        if (a) candidates.push({ mint, score: a, budget: 0, probe: false, add: true });
      } else {
        const a = this.assessEntry(mint, inf, slot, false) ??
          (behind ? this.assessEntry(mint, inf, slot, true) : null);
        if (a) candidates.push({ mint, score: a.score, budget: a.budget, probe: a.probe, add: false });
      }
    }
    candidates.sort((x, y) => y.score - x.score || (x.mint < y.mint ? -1 : 1));

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells in this reply do not free a slot until they fill, so slotsFree stays as-is.
    let exposure = this.exposureSol(state);
    const exposureCap = Math.min(
      this.params.maxExposureSol,
      equity < 7.5 ? equity * 0.72 : this.params.maxExposureSol,
    );
    let freeCash = Number(state.freeCashLamports()) / SOL;
    const txSol = Number(state.txFeeLamports()) / SOL;

    for (const c of candidates) {
      if (orders.length >= orderCap) break;
      const capSol = Number(state.maxBuyLamports(c.mint)) / SOL;
      if (capSol * SOL < Number(MIN_BUY_LAMPORTS)) continue;
      let size: number;
      if (c.add) {
        const h = this.held.get(c.mint);
        if (!h) continue;
        size = Math.min(capSol, this.params.maxAddSol, h.budgetSol - h.totalBoughtSol);
      } else {
        if (slotsFree <= 0) continue;
        if (equity < 5.9 && !c.probe) continue; // de-risked: probes for the guardrail only
        size = Math.min(capSol, c.probe ? this.params.probeSizeSol : this.params.initialSizeSol, c.budget);
      }
      if (size * SOL < Number(MIN_BUY_LAMPORTS)) continue;
      if (exposure + size > exposureCap && !c.probe) continue;
      if (freeCash - size - txSol < 0.55 && !c.probe) continue;
      if (freeCash - size - txSol < 0.05) continue;
      const lamports = BigInt(Math.floor(size * SOL));
      if (lamports < MIN_BUY_LAMPORTS) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: lamports,
        max_slippage_bps: this.params.buySlippageBps,
      });
      exposure += size;
      freeCash -= size + txSol;
      if (!c.add) {
        slotsFree -= 1;
        const inf = this.info.get(c.mint);
        this.held.set(c.mint, {
          entrySlot: slot,
          peakPrice: inf ? inf.lastPrice : 0,
          peakRatio: 1,
          lastBuySlot: slot,
          lastBuyPrice: inf ? inf.lastPrice : 0,
          totalBoughtSol: 0,
          budgetSol: c.budget,
          partialStage: 0,
          probe: c.probe,
          entryPrice: inf ? inf.lastPrice : 0,
        });
      } else {
        const h = this.held.get(c.mint);
        if (h) {
          h.lastBuySlot = slot;
          const inf = this.info.get(c.mint);
          if (inf) h.lastBuyPrice = inf.lastPrice;
        }
      }
    }
    return orders;
  }

  // ------------------------------------------------------------- market state

  ingest(e: Batch['events'][number], slot: number): void {
    let inf = this.info.get(e.mint);
    if (!inf) {
      inf = {
        creator: '',
        createdSlot: slot,
        lastSlot: slot,
        trades: 0,
        buyers: new Set(),
        buyVol: 0,
        sellVol: 0,
        devBuy: 0,
        devSell: 0,
        peakReal: 0,
        peakPrice: 0,
        lastPrice: 0,
        lastReal: 0,
        complete: false,
        recent: [],
        snaps: [],
        maxSingleBuy: 0,
      };
      this.info.set(e.mint, inf);
    }
    inf.lastSlot = slot;
    if (e.event === 'CreateEvent') {
      inf.creator = e.creator;
      let set = this.creatorCoins.get(e.creator);
      if (!set) { set = new Set(); this.creatorCoins.set(e.creator, set); }
      set.add(e.mint);
      inf.createdSlot = e.slot;
      const vq = Number(e.virtual_quote_reserves);
      const vt = Number(e.virtual_token_reserves);
      if (vt > 0) inf.lastPrice = vq / vt;
      if (inf.peakPrice === 0) inf.peakPrice = inf.lastPrice;
      return;
    }
    if (e.event === 'CompleteEvent') {
      inf.complete = true;
      return;
    }
    // TradeEvent
    const sol = Number(e.quote_amount) / SOL;
    const real = Number(e.real_quote_reserves) / SOL;
    const vq = Number(e.virtual_quote_reserves);
    const vt = Number(e.virtual_token_reserves);
    const price = vt > 0 ? vq / vt : inf.lastPrice;
    inf.trades += 1;
    inf.lastReal = real;
    inf.lastPrice = price;
    if (real > inf.peakReal) inf.peakReal = real;
    if (price > inf.peakPrice) inf.peakPrice = price;
    if (!inf.creator && e.creator) inf.creator = e.creator;
    if (e.is_buy) {
      inf.buyVol += sol;
      if (sol > inf.maxSingleBuy) inf.maxSingleBuy = sol;
      if (inf.buyers.size < 4000) inf.buyers.add(e.user);
      if (e.user === inf.creator) inf.devBuy += sol;
    } else {
      inf.sellVol += sol;
      this.sellThisBatch.set(e.mint, (this.sellThisBatch.get(e.mint) ?? 0) + sol);
      if (e.user === inf.creator) {
        inf.devSell += sol;
        this.devSellThisBatch.set(e.mint, (this.devSellThisBatch.get(e.mint) ?? 0) + sol);
      }
    }
    inf.recent.push({ slot: e.slot, sol, isBuy: e.is_buy, user: e.user });
    if (inf.recent.length > 500) inf.recent.splice(0, inf.recent.length - 500);
    const lastSnap = inf.snaps[inf.snaps.length - 1];
    if (!lastSnap || e.slot - lastSnap.slot >= 25) {
      inf.snaps.push({ slot: e.slot, real });
      if (inf.snaps.length > 200) inf.snaps.splice(0, inf.snaps.length - 200);
    }
    const h = this.held.get(e.mint);
    if (h && price > h.peakPrice) h.peakPrice = price;
  }

  applyFills(state: BotState, batch: Batch, slot: number): void {
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const sol = Number(f.quote_lamports) / SOL;
      if (f.side === 'buy') {
        if (BigInt(f.quote_lamports) >= MIN_BUY_LAMPORTS) this.traded.add(f.mint);
        const h = this.held.get(f.mint);
        if (h) {
          h.totalBoughtSol += sol;
          if (h.entrySlot === 0) h.entrySlot = slot;
        } else {
          const inf = this.info.get(f.mint);
          this.held.set(f.mint, {
            entrySlot: slot,
            peakPrice: inf ? inf.lastPrice : 0,
            peakRatio: 1,
            lastBuySlot: slot,
            lastBuyPrice: inf ? inf.lastPrice : 0,
            totalBoughtSol: sol,
            budgetSol: this.params.budgetBaseSol,
            partialStage: 0,
            probe: false,
            entryPrice: inf ? inf.lastPrice : 0,
          });
        }
      }
    }
    void state;
  }

  reconcileHeld(state: BotState, slot: number): void {
    for (const mint of [...this.held.keys()]) {
      if (state.positions.has(mint)) continue;
      let pendingBuy = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint && p.order.side === 'buy') pendingBuy = true;
      }
      if (pendingBuy) continue;
      const h = this.held.get(mint);
      if (h && h.totalBoughtSol > 0) {
        const prev = this.exits.get(mint);
        this.exits.set(mint, {
          slot,
          peakPrice: Math.max(h.peakPrice, prev?.peakPrice ?? 0),
          count: (prev?.count ?? 0) + 1,
        });
      }
      this.held.delete(mint);
    }
  }

  prune(slot: number): void {
    for (const [mint, inf] of this.info) {
      if (this.held.has(mint)) continue;
      if (slot - inf.lastSlot > 40000) this.info.delete(mint);
    }
  }

  // ------------------------------------------------------------- flow helpers

  flow(inf: MintInfo, slot: number, window: number): { net: number; buy: number; sell: number; buyers: number } {
    let buy = 0;
    let sell = 0;
    const buyers = new Set<string>();
    for (let i = inf.recent.length - 1; i >= 0; i--) {
      const t = inf.recent[i];
      if (slot - t.slot > window) break;
      if (t.isBuy) {
        buy += t.sol;
        buyers.add(t.user);
      } else {
        sell += t.sol;
      }
    }
    return { net: buy - sell, buy, sell, buyers: buyers.size };
  }

  realAgo(inf: MintInfo, slot: number, ago: number): number {
    let best = inf.snaps.length ? inf.snaps[0].real : inf.lastReal;
    for (const s of inf.snaps) {
      if (s.slot <= slot - ago) best = s.real;
      else break;
    }
    return best;
  }

  desiredDistinct(elapsed: number): number {
    // Guardrail pace: 20 distinct coins, targeted well inside a 6h final (~54k slots),
    // with headroom to 24 so a few failed round trips do not miss the bar.
    if (elapsed > 42000) return this.params.paceTarget;
    return Math.min(this.params.paceTarget, 4 + Math.floor(elapsed / 1600));
  }

  equitySol(state: BotState): number {
    let eq = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const inf = this.info.get(mint);
      const curve = state.curves.get(mint);
      let price = inf?.lastPrice ?? 0;
      if (curve && curve.virtual_token_reserves > 0n) {
        price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      }
      eq += (Number(pos.token_amount) * price) / SOL;
    }
    return eq;
  }

  exposureSol(state: BotState): number {
    let x = 0;
    for (const pos of state.positions.values()) x += Number(pos.cost_lamports) / SOL;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') x += Number(p.order.quote_lamports) / SOL;
    }
    return x;
  }

  // ------------------------------------------------------------- decisions

  assessEntry(
    mint: string,
    inf: MintInfo,
    slot: number,
    relaxed: boolean,
  ): { score: number; budget: number; probe: boolean } | null {
    const p = this.params;
    const real = inf.lastReal;
    const age0 = slot - inf.createdSlot;
    const velocity =
      !relaxed &&
      real >= p.velocityMinRealSol &&
      age0 <= p.velocityMaxAgeSlots &&
      inf.buyVol > 0 &&
      inf.sellVol <= p.maxTotalSellRatio * inf.buyVol &&
      inf.devBuy <= p.maxDevBuySol &&
      inf.devSell <= 0.05;
    const minReal = relaxed ? 1.2 : velocity ? p.velocityMinRealSol : p.minRealSol;
    if (real < minReal || real > p.maxRealEntrySol) return null;
    if (inf.peakPrice > 0 && inf.lastPrice < 0.82 * inf.peakPrice) return null;
    if (inf.buyers.size < (relaxed ? 2 : p.minBuyers)) return null;
    const f = this.flow(inf, slot, p.flowWindowSlots);
    const minNet = relaxed ? 0.35 : p.minNetFlowSol;
    if (f.net < minNet) return null;
    const sellRatio = f.buy > 0 ? f.sell / f.buy : 1;
    if (sellRatio > (relaxed ? 0.5 : p.maxSellRatio)) return null;
    if (inf.buyVol > 0 && inf.sellVol > 0.5 * inf.buyVol && !relaxed) return null;
    if (inf.devSell > Math.max(0.4, 0.3 * inf.devBuy) && !relaxed) return null;
    if ((this.devSellThisBatch.get(mint) ?? 0) > 0.2) return null;
    if (!relaxed && inf.buyVol > 0 && inf.maxSingleBuy > p.maxSingleBuyShare * inf.buyVol) return null;
    if (!relaxed && inf.creator) {
      const coins = this.creatorCoins.get(inf.creator);
      if (coins && coins.size > p.maxCreatorCoins) {
        let priorSuccess = false;
        for (const other of coins) {
          if (other === mint) continue;
          const oi = this.info.get(other);
          if (oi && oi.peakReal >= 30) priorSuccess = true;
        }
        if (!priorSuccess) return null;
      }
    }
    const age = slot - inf.createdSlot;
    if (age > 22000 && f.net < 2.5 && !relaxed) return null;
    // Two entry paths (velocity computed above): reserves crossed a high band
    // within minutes of creation with almost no selling and no creator loading --
    // the dev window's strongest continuation signal; or slower proven demand.
    if (!velocity && age < p.minAgeSlots && !relaxed) return null;
    if (!relaxed && !velocity) {
      const f60 = this.flow(inf, slot, 60);
      if (f60.net < 0.15) return null; // demand must still be arriving now
      if (inf.devBuy > p.maxDevBuySol * 2) return null;
    }
    const grew = real >= 1.12 * this.realAgo(inf, slot, p.flowWindowSlots) || f.net >= 3;
    if (!grew && !relaxed) return null;
    const ex = this.exits.get(mint);
    if (ex) {
      if (ex.count >= 2) return null;
      if (slot - ex.slot < 800) return null;
      if (inf.lastPrice < 1.05 * ex.peakPrice) return null;
    }
    const score =
      f.net * 1.4 + Math.min(real, 40) * 0.06 + f.buyers * 0.22 - sellRatio * 2.5 +
      (age < 1500 ? 0.8 : 0) + (velocity ? 6 : 0);
    const budget = relaxed
      ? 0.09
      : Math.min(
          p.budgetCapSol,
          p.budgetBaseSol + Math.max(0, score) * 0.14,
          Math.max(0.3, real * p.budgetRealFrac),
        );
    return { score: relaxed ? score - 5 : score, budget, probe: relaxed };
  }

  assessAdd(mint: string, inf: MintInfo, slot: number): number | null {
    const h = this.held.get(mint);
    if (!h || h.probe) return null;
    if (slot - h.lastBuySlot < this.params.addCooldownSlots) return null;
    if (h.totalBoughtSol >= h.budgetSol - 0.01) return null;
    if (inf.lastReal > 78) return null;
    if (inf.peakPrice > 0 && inf.lastPrice < 0.96 * inf.peakPrice) return null;
    if (inf.peakReal > 0 && inf.lastReal < 0.92 * inf.peakReal) return null;
    if ((this.devSellThisBatch.get(mint) ?? 0) > 0.2) return null;
    const f = this.flow(inf, slot, this.params.flowWindowSlots);
    if (f.net < 0.25) return null;
    if (f.buy > 0 && f.sell / f.buy > 0.45) return null;
    // Pyramid into strength, or a shallow dip with flow still positive; never average
    // down hard into a falling coin.
    if (this.params.addOnlyProfit && h.entryPrice > 0 && inf.lastPrice < 1.04 * h.entryPrice) return null;
    const vsLast = h.lastBuyPrice > 0 ? inf.lastPrice / h.lastBuyPrice : 1;
    if (vsLast < 0.9) return null;
    if (vsLast < 0.97 && f.net < 1.5) return null;
    return 2 + f.net;
  }

  exitDecision(
    state: BotState,
    mint: string,
    tokens: bigint,
    costLamports: bigint,
    slot: number,
  ): OrderInput | null {
    const inf = this.info.get(mint);
    const h = this.held.get(mint);
    const cost = Number(costLamports) / SOL;
    if (cost <= 0 || tokens <= 0n) return null;
    let price = inf?.lastPrice ?? 0;
    const curve = state.curves.get(mint);
    if (curve && curve.virtual_token_reserves > 0n) {
      price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    }
    if (price <= 0) return null;
    const value = ((Number(tokens) * price) / SOL) * 0.987; // net of sell-side fees, approx
    const ratio = value / cost;
    const age = h ? slot - h.entrySlot : 0;
    const probe = h?.probe ?? false;
    if (h) {
      if (price > h.peakPrice) h.peakPrice = price;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
    }
    const peakPrice = h?.peakPrice ?? price;
    const peakRatio = h?.peakRatio ?? ratio;
    const devSellNow = this.devSellThisBatch.get(mint) ?? 0;
    const f150 = inf ? this.flow(inf, slot, 150) : { net: 0, buy: 0, sell: 0, buyers: 0 };

    const sellAll = (): OrderInput => ({
      side: 'sell',
      mint,
      token_amount: tokens,
      max_slippage_bps: this.params.sellSlippageBps,
    });
    const sellPart = (frac: number): OrderInput => ({
      side: 'sell',
      mint,
      token_amount: BigInt(Math.max(1, Math.floor(Number(tokens) * frac))),
      max_slippage_bps: this.params.sellSlippageBps,
    });

    if (inf?.complete) return null; // harness closes it
    if (ratio <= 1 - (probe ? 0.14 : this.params.hardStop)) return sellAll();
    if (devSellNow >= 0.15 && ratio < 1.8) return sellAll();
    if ((this.sellThisBatch.get(mint) ?? 0) >= Math.max(this.params.shockSellSol, this.params.shockFracOfReal * (inf?.lastReal ?? 0))) {
      if (ratio < this.params.shockExitMaxRatio) return sellAll();
      if (h && h.partialStage < 1) {
        h.partialStage = 1;
        return sellPart(0.5);
      }
    }
    if (devSellNow >= 0.5 && ratio >= 1.8 && h && h.partialStage < 2) {
      h.partialStage = 2;
      return sellPart(0.6);
    }
    if (inf && inf.peakReal > 0 && inf.lastReal < 0.5 * inf.peakReal && ratio < 1.2) return sellAll();
    if (f150.net <= -0.45 && price < 0.95 * peakPrice && ratio < 1.6) return sellAll();

    // Partial take-profits at multiples: bank the win, let the rest ride the trail.
    if (h && !probe) {
      if (ratio >= this.params.tp1Ratio * 1.5 && h.partialStage < 2) {
        h.partialStage = 2;
        return sellPart(0.5);
      }
      if (ratio >= this.params.tp1Ratio && h.partialStage < 1) {
        h.partialStage = 1;
        return sellPart(0.5);
      }
    }
    if (probe && ratio >= 1.4) return sellAll();

    // Trailing stop once meaningfully in profit; tighter near graduation.
    const nearGrad = (inf?.lastReal ?? 0) > 72;
    const trail = nearGrad ? 0.94 : peakRatio >= 1.5 ? 0.84 : peakRatio >= 1.2 ? 0.9 : this.params.trailFactor;
    if (peakRatio >= (probe ? 1.12 : 1.12) && price <= trail * peakPrice) return sellAll();

    // Momentum death: no trades, or buy flow gone while barely in profit.
    if (inf && slot - inf.lastSlot > this.params.inactivityExitSlots && ratio < 1.3) return sellAll();
    if (inf && age > 250 && ratio < 1.12) {
      const f60 = this.flow(inf, slot, 60);
      if (f60.net <= 0 && f60.buy < 0.2) return sellAll();
    }
    // Stale exits recycle the slot into fresher demand.
    if (probe && age > 1200 && ratio < 1.05) return sellAll();
    if (age > this.params.staleSlots && ratio < 1.06) return sellAll();
    if (age > this.params.staleSlots * 3 && ratio < 1.25) return sellAll();
    return null;
  }
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  return new Strategy(params);
}
