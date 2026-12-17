// Cohort-Dispersion & Decentralized Graduation-Sprint Convexity Engine
// for agent-fun/replay/v2 (pump.fun SOL bonding curves).
//
// Strictly causal, deterministic, zero-dependency TypeScript for Node 22.
//
// Microstructure architecture:
//   1. Live Cohort & Sybil-Overhang Ledger: tracks per-wallet net token balances,
//      slot 0..2 Jito-bundle overhang (bundle2Share), top-1 holder concentration
//      (top1Share), effective independent holder count (1 / HHI), curve fee bps
//      (blocking high-fee regimes), and legacy `buy_exact_sol_in` instruction
//      share (blocking staggered multi-wallet sybil-farm atomic rugs).
//   2. Decentralized Graduation-Sprint Engine: enters curves in the high-convexity
//      migration approach zone (rq in [minRqSol, maxRqSol]) when bundle and sybil
//      overhang are cleared, holder ownership is genuinely decentralized, and an
//      active multi-wallet organic crowd sprints the curve toward 85 SOL with zero
//      large-ticket whale distribution. Failed sprints cut cleanly via stop-loss or
//      stagnation timeout while real graduates settle at CompleteEvent with zero
//      exit self-impact.
//   3. Confirmation Pyramiding & Risk Controls: adds confirmation tranches only
//      when price is strictly green (+scaleConfirmGain..+scaleMaxGain) with fresh
//      multi-buyer order flow, zero whale selling, and clean instruction hygiene,
//      bounded by per-batch, per-coin, and curve-relative self-impact caps plus
//      equity drawdown throttling.
//   4. Strictly Causal Compliance Pacer: tracks elapsed slots and qualified round
//      trips (>= 0.01005 SOL), gently adding tiny low-rq micro-trades only when a
//      quiet 6h window lags the >= 20 distinct-mint guardrail.

import {
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type TradeEventRecord,
} from './vendor/makefun-bot.ts';

const SOL_NUM = 1_000_000_000;
const MIN_QUALIFIED_BUY_LAMPORTS = 10_050_000n;

export type SleeveTag = 'SPRINT' | 'COMP';

export interface StrategyConfig {
  // Fee & slippage hygiene
  maxFeeBps: number;
  entrySlippageBps: number;
  exitSlippageBps: number;

  // Decentralized Graduation-Sprint Entry
  minRqSol: number;
  maxRqSol: number;
  maxBundle2: number;
  maxTop1: number;
  minNeff: number;
  maxMeanBuySol: number;
  maxSolInShare: number;
  maxRecentSolInShare: number;
  recentHygieneWindow: number;
  sprintWindowSlots: number;
  minSprintBuyers: number;
  minBuySellRatio: number;
  maxSingleSellSol: number;

  // Asymmetric Graduation-Hold & Stagnation Exit
  stopLoss: number;
  staleSlots: number;
  staleMaxGain: number;
  maxHoldSlots: number;

  // Confirmation Pyramiding & Drawdown Throttle
  maxBatchBuySol: number;
  maxCoinBuySol: number;
  maxCoinPctOfRq: number;
  scaleTranches: number;
  scaleMinDelaySlots: number;
  scaleConfirmGain: number;
  scaleMaxGain: number;
  scaleMinBuyers: number;
  ddThrottleStart: number;
  ddThrottleDeep: number;

  // Strictly Causal Compliance Pacer (6h ~ 54,000 slots)
  targetQualifiedMints: number;
  pacerStartSlots: number;
  pacerHorizonSlots: number;
  pacerTier3Slots: number;
  compBuyLamports: bigint;
  compTp: number;
  compSl: number;
  compMaxHoldSlots: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  maxFeeBps: 150,
  entrySlippageBps: 10_000,
  exitSlippageBps: 10_000,

  minRqSol: 48.0,
  maxRqSol: 78.0,
  maxBundle2: 0.20,
  maxTop1: 0.15,
  minNeff: 16.0,
  maxMeanBuySol: 1.50,
  maxSolInShare: 0.20,
  maxRecentSolInShare: 0.20,
  recentHygieneWindow: 20,
  sprintWindowSlots: 5,
  minSprintBuyers: 5,
  minBuySellRatio: 2.5,
  maxSingleSellSol: 1.5,

  stopLoss: 0.14,
  staleSlots: 180,
  staleMaxGain: 0.15,
  maxHoldSlots: 2500,

  maxBatchBuySol: 0.75,
  maxCoinBuySol: 2.25,
  maxCoinPctOfRq: 0.050,
  scaleTranches: 3,
  scaleMinDelaySlots: 2,
  scaleConfirmGain: 0.04,
  scaleMaxGain: 0.35,
  scaleMinBuyers: 3,
  ddThrottleStart: 0.15,
  ddThrottleDeep: 0.28,

  targetQualifiedMints: 24,
  pacerStartSlots: 8_000,
  pacerHorizonSlots: 36_000,
  pacerTier3Slots: 26_000,
  compBuyLamports: 11_000_000n,
  compTp: 0.18,
  compSl: 0.12,
  compMaxHoldSlots: 90,
};

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  qSol: number;
  uid: number;
  isSolIn: boolean;
}

interface MintLedger {
  mint: string;
  createSlot: number;
  complete: boolean;
  lastFeeBps: number;
  balances: Map<number, bigint>;
  earlyBuyers: Set<number>;
  totalTokensHeld: bigint;
  buyCount: number;
  solInBuyCount: number;
  buyVolSol: number;
  recent: RecentTrade[];
  recentHead: number;
  enteredPrimary: boolean;
  enteredAny: boolean;
}

interface OpenPosition {
  mint: string;
  sleeve: SleeveTag;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  peakSlot: number;
  sl: number;
  tp: number;
  staleSlots: number;
  staleMaxGain: number;
  maxHold: number;
  tranchesSent: number;
  lastBuySlot: number;
  totalSpentLamports: bigint;
  pendingSell: boolean;
}

interface CohortMetrics {
  bundle2Share: number;
  top1Share: number;
  nEff: number;
}

function spotPrice(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function computeCohortMetrics(m: MintLedger): CohortMetrics {
  if (m.totalTokensHeld <= 0n || m.balances.size === 0) {
    return { bundle2Share: 1, top1Share: 1, nEff: 0 };
  }
  const tot = Number(m.totalTokensHeld);
  let top1 = 0;
  let bundle2 = 0;
  let hhi = 0;
  for (const [uid, bal] of m.balances) {
    if (bal <= 0n) continue;
    const b = Number(bal);
    if (b > top1) top1 = b;
    if (m.earlyBuyers.has(uid)) bundle2 += b;
    const sh = b / tot;
    hhi += sh * sh;
  }
  return {
    bundle2Share: bundle2 / tot,
    top1Share: top1 / tot,
    nEff: hhi > 0 ? 1 / hhi : 0,
  };
}

export class CohortConvexitySprintStrategy implements Bot {
  readonly cfg: StrategyConfig;
  private mints = new Map<string, MintLedger>();
  private userIds = new Map<string, number>();
  private nextUid = 1;
  private active = new Map<string, OpenPosition>();
  private pendingMeta = new Map<string, {
    mint: string;
    sleeve: SleeveTag;
    decPrice: number;
    sl: number;
    tp: number;
    staleSlots: number;
    staleMaxGain: number;
    maxHold: number;
  }>();
  private qualifiedMints = new Set<string>();
  private openBought = new Map<string, bigint>();
  private firstSlot: number | null = null;
  private peakEquityLamports = 10_000_000_000n;

  constructor(overrides: Partial<StrategyConfig> = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...overrides };
  }

  private getUid(addr: string): number {
    let id = this.userIds.get(addr);
    if (id === undefined) {
      id = this.nextUid++;
      this.userIds.set(addr, id);
    }
    return id;
  }

  onHello(state: BotState): void {
    this.peakEquityLamports = BigInt(state.hello.capital.lamports);
  }

  private processFills(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      const meta = this.pendingMeta.get(f.client_id);
      if (meta !== undefined) this.pendingMeta.delete(f.client_id);

      if (f.side === 'buy') {
        if (f.status === 'filled') {
          const paid = BigInt(f.quote_lamports);
          const totalBought = (this.openBought.get(f.mint) ?? 0n) + paid;
          this.openBought.set(f.mint, totalBought);
          if (totalBought >= MIN_QUALIFIED_BUY_LAMPORTS) {
            this.qualifiedMints.add(f.mint);
          }

          const curve = state.curves.get(f.mint);
          const fillPrice = curve ? spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves) : (meta?.decPrice ?? 0);
          const ex = this.active.get(f.mint);
          if (ex === undefined) {
            this.active.set(f.mint, {
              mint: f.mint,
              sleeve: meta?.sleeve ?? 'SPRINT',
              entrySlot: f.slot,
              entryPrice: fillPrice,
              peakPrice: fillPrice,
              peakSlot: f.slot,
              sl: meta?.sl ?? this.cfg.stopLoss,
              tp: meta?.tp ?? 99.0,
              staleSlots: meta?.staleSlots ?? this.cfg.staleSlots,
              staleMaxGain: meta?.staleMaxGain ?? this.cfg.staleMaxGain,
              maxHold: meta?.maxHold ?? this.cfg.maxHoldSlots,
              tranchesSent: 1,
              lastBuySlot: f.decided_slot,
              totalSpentLamports: paid,
              pendingSell: false,
            });
          } else {
            const oldW = Number(ex.totalSpentLamports);
            const newW = Number(paid);
            if (oldW + newW > 0 && fillPrice > 0) {
              ex.entryPrice = (ex.entryPrice * oldW + fillPrice * newW) / (oldW + newW);
            }
            if (fillPrice > ex.peakPrice) {
              ex.peakPrice = fillPrice;
              ex.peakSlot = f.slot;
            }
            ex.totalSpentLamports += paid;
          }
        }
      } else {
        const tr = this.active.get(f.mint);
        if (f.status === 'filled') {
          const held = state.positions.get(f.mint);
          if (held === undefined || held.token_amount === 0n) {
            this.active.delete(f.mint);
            this.openBought.delete(f.mint);
          } else if (tr) {
            tr.pendingSell = false;
          }
        } else if (tr) {
          tr.pendingSell = false;
        }
      }
    }

    for (const mint of [...this.active.keys()]) {
      const held = state.positions.get(mint);
      if (held === undefined || held.token_amount === 0n) {
        this.active.delete(mint);
        this.openBought.delete(mint);
      }
    }
  }

  private ingestEvents(batch: Batch): Set<string> {
    const touched = new Set<string>();
    const retainWin = Math.max(this.cfg.sprintWindowSlots, this.cfg.recentHygieneWindow, 10) + 2;
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        this.mints.set(ev.mint, {
          mint: ev.mint,
          createSlot: ev.slot,
          complete: false,
          lastFeeBps: Number(BigInt(ev.creator_fee_bps) + 95n),
          balances: new Map(),
          earlyBuyers: new Set(),
          totalTokensHeld: 0n,
          buyCount: 0,
          solInBuyCount: 0,
          buyVolSol: 0,
          recent: [],
          recentHead: 0,
          enteredPrimary: false,
          enteredAny: false,
        });
      } else if (ev.event === 'TradeEvent') {
        const m = this.mints.get(ev.mint);
        if (m === undefined || m.complete) continue;
        this.applyTrade(m, ev, retainWin);
        touched.add(ev.mint);
      } else {
        const m = this.mints.get(ev.mint);
        if (m !== undefined) {
          m.complete = true;
          m.balances.clear();
          m.earlyBuyers.clear();
          m.recent.length = 0;
          m.recentHead = 0;
        }
      }
    }
    return touched;
  }

  private applyTrade(m: MintLedger, ev: TradeEventRecord, retainWin: number): void {
    const uid = this.getUid(ev.user);
    const t = BigInt(ev.token_amount);
    const qSol = Number(ev.quote_amount) / SOL_NUM;
    const fb = Number(ev.fee_basis_points);
    const cb = Number(ev.creator_fee_basis_points);
    if (fb > 0) m.lastFeeBps = fb + cb;

    const isSolIn = ev.is_buy && ev.ix_name === 'buy_exact_sol_in';
    const prev = m.balances.get(uid) ?? 0n;
    if (ev.is_buy) {
      m.balances.set(uid, prev + t);
      m.totalTokensHeld += t;
      if (ev.slot <= m.createSlot + 2) m.earlyBuyers.add(uid);
      m.buyCount++;
      if (isSolIn) m.solInBuyCount++;
      m.buyVolSol += qSol;
    } else {
      const dec = t > prev ? prev : t;
      const next = prev - dec;
      if (next === 0n) m.balances.delete(uid);
      else m.balances.set(uid, next);
      m.totalTokensHeld -= dec;
    }

    m.recent.push({ slot: ev.slot, isBuy: ev.is_buy, qSol, uid, isSolIn });
    const cutoff = ev.slot - retainWin;
    while (m.recentHead < m.recent.length && m.recent[m.recentHead]!.slot < cutoff) {
      m.recentHead++;
    }
    if (m.recentHead > 64 && m.recentHead * 2 >= m.recent.length) {
      m.recent = m.recent.slice(m.recentHead);
      m.recentHead = 0;
    }
  }

  private estimateEquity(state: BotState): bigint {
    let eq = state.cash;
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (c && c.virtual_token_reserves > 0n) {
        const gross = (pos.token_amount * c.virtual_quote_reserves) / (c.virtual_token_reserves + pos.token_amount);
        const capped = gross > c.real_quote_reserves ? c.real_quote_reserves : gross;
        const net = (capped * 9875n) / 10_000n;
        if (net > 0n) eq += net;
      }
    }
    return eq;
  }

  private drawdownMultiplier(state: BotState): number {
    const eq = this.estimateEquity(state);
    if (eq > this.peakEquityLamports) this.peakEquityLamports = eq;
    const dd = this.peakEquityLamports > 0n ? Number(this.peakEquityLamports - eq) / Number(this.peakEquityLamports) : 0;
    if (dd >= this.cfg.ddThrottleDeep) return 0.30;
    if (dd >= this.cfg.ddThrottleStart) return 0.60;
    return 1.0;
  }

  private hasPendingBuy(state: BotState, mint: string): boolean {
    for (const p of state.pending.values()) if (p.order.side === 'buy' && p.order.mint === mint) return true;
    return false;
  }

  private hasPendingSell(state: BotState, mint: string): boolean {
    for (const p of state.pending.values()) if (p.order.side === 'sell' && p.order.mint === mint) return true;
    return false;
  }

  private windowStats(m: MintLedger, slot: number, win: number) {
    let buySol = 0;
    let sellSol = 0;
    let maxSellSol = 0;
    let buyCnt = 0;
    let solInCnt = 0;
    const buyers = new Set<number>();
    const cutoff = slot - win;
    for (let i = m.recentHead; i < m.recent.length; i++) {
      const r = m.recent[i]!;
      if (r.slot < cutoff) continue;
      if (r.isBuy) {
        buySol += r.qSol;
        buyCnt++;
        if (r.isSolIn) solInCnt++;
        buyers.add(r.uid);
      } else {
        sellSol += r.qSol;
        if (r.qSol > maxSellSol) maxSellSol = r.qSol;
      }
    }
    return {
      buySol,
      sellSol,
      maxSellSol,
      buyers: buyers.size,
      solInShare: buyCnt > 0 ? solInCnt / buyCnt : 0,
    };
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.firstSlot === null) this.firstSlot = batch.slot;
    const slot = batch.slot;

    this.processFills(state, batch);
    const touched = this.ingestEvents(batch);

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    // 1. Manage exits on open positions FIRST
    for (const [mint, tr] of this.active) {
      if (orders.length >= maxOrders) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || pos.token_amount === 0n || !curve || curve.complete) continue;
      if (tr.pendingSell || this.hasPendingSell(state, mint)) continue;

      const curPrice = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (curPrice <= 0) continue;
      if (curPrice > tr.peakPrice * 1.015) {
        tr.peakPrice = curPrice;
        tr.peakSlot = slot;
      } else if (curPrice > tr.peakPrice) {
        tr.peakPrice = curPrice;
      }

      const gain = tr.entryPrice > 0 ? curPrice / tr.entryPrice - 1 : 0;
      const heldSlots = slot - tr.entrySlot;

      let shouldSell = false;
      if (gain <= -tr.sl) shouldSell = true;
      else if (gain >= tr.tp) shouldSell = true;
      else if (slot - tr.peakSlot >= tr.staleSlots && gain < tr.staleMaxGain) shouldSell = true;
      else if (heldSlots >= tr.maxHold) shouldSell = true;

      if (shouldSell && freeCash >= txFee) {
        const cid = state.clientId();
        orders.push({
          side: 'sell',
          client_id: cid,
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: this.cfg.exitSlippageBps,
        });
        tr.pendingSell = true;
        freeCash -= txFee;
      }
    }

    const ddMult = this.drawdownMultiplier(state);
    const maxBatchLamports = BigInt(Math.floor(this.cfg.maxBatchBuySol * ddMult * SOL_NUM));
    const maxCoinLamports = BigInt(Math.floor(this.cfg.maxCoinBuySol * ddMult * SOL_NUM));

    // 2. Confirmation pyramiding on green, active graduation sprints
    if (this.cfg.scaleTranches > 1) {
      for (const [mint, tr] of this.active) {
        if (orders.length >= maxOrders) break;
        if (tr.sleeve !== 'SPRINT' || tr.pendingSell || this.hasPendingSell(state, mint)) continue;
        if (tr.tranchesSent >= this.cfg.scaleTranches) continue;
        if (slot - tr.lastBuySlot < this.cfg.scaleMinDelaySlots) continue;
        if (this.hasPendingBuy(state, mint)) continue;

        const m = this.mints.get(mint);
        const curve = state.curves.get(mint);
        if (!m || !curve || curve.complete) continue;
        const rqSol = Number(curve.real_quote_reserves) / SOL_NUM;
        if (rqSol > 81.0) continue;

        const curPrice = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const gain = tr.entryPrice > 0 ? curPrice / tr.entryPrice - 1 : -1;
        if (gain < this.cfg.scaleConfirmGain || gain > this.cfg.scaleMaxGain) continue;

        const ws = this.windowStats(m, slot, 3);
        if (
          ws.buySol <= ws.sellSol * 1.5 ||
          ws.maxSellSol >= this.cfg.maxSingleSellSol ||
          ws.buyers < this.cfg.scaleMinBuyers ||
          ws.solInShare > this.cfg.maxRecentSolInShare
        ) {
          continue;
        }

        const rqCapLamports = BigInt(Math.floor(Number(curve.real_quote_reserves) * this.cfg.maxCoinPctOfRq));
        const effCoinCap = rqCapLamports < maxCoinLamports ? rqCapLamports : maxCoinLamports;
        if (tr.totalSpentLamports >= effCoinCap) continue;

        const cap = state.maxBuyLamports(mint);
        const remCoin = effCoinCap - tr.totalSpentLamports;
        let spend = cap < maxBatchLamports ? cap : maxBatchLamports;
        if (remCoin < spend) spend = remCoin;
        if (spend < MIN_QUALIFIED_BUY_LAMPORTS || freeCash < spend + txFee) continue;

        const cid = state.clientId();
        orders.push({
          side: 'buy',
          client_id: cid,
          mint,
          quote_lamports: spend,
          max_slippage_bps: this.cfg.entrySlippageBps,
        });
        this.pendingMeta.set(cid, {
          mint,
          sleeve: 'SPRINT',
          decPrice: curPrice,
          sl: tr.sl,
          tp: tr.tp,
          staleSlots: tr.staleSlots,
          staleMaxGain: tr.staleMaxGain,
          maxHold: tr.maxHold,
        });
        tr.tranchesSent++;
        tr.lastBuySlot = slot;
        freeCash -= spend + txFee;
      }
    }

    // 3. Evaluate new entry candidates
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (openSlots <= 0 || orders.length >= maxOrders) return orders;

    const elapsed = slot - this.firstSlot;
    let inflightQualified = 0;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && BigInt(p.order.quote_lamports) >= MIN_QUALIFIED_BUY_LAMPORTS && !this.qualifiedMints.has(p.order.mint)) {
        inflightQualified++;
      }
    }
    const effectiveQualified = this.qualifiedMints.size + inflightQualified;
    const pacedTarget =
      elapsed >= this.cfg.pacerStartSlots
        ? Math.min(this.cfg.targetQualifiedMints, Math.ceil((this.cfg.targetQualifiedMints * elapsed) / this.cfg.pacerHorizonSlots))
        : 0;
    const needCompTier2 = elapsed >= this.cfg.pacerStartSlots && effectiveQualified < pacedTarget;
    const needCompTier3 = elapsed >= this.cfg.pacerTier3Slots && effectiveQualified < this.cfg.targetQualifiedMints - 1;

    interface Candidate {
      mint: string;
      sleeve: SleeveTag;
      priority: number;
      spend: bigint;
      decPrice: number;
      sl: number;
      tp: number;
      staleSlots: number;
      staleMaxGain: number;
      maxHold: number;
    }

    const candidates: Candidate[] = [];

    for (const mint of touched) {
      const m = this.mints.get(mint);
      const curve = state.curves.get(mint);
      if (!m || !curve || curve.complete) continue;
      if (state.positions.has(mint) || this.hasPendingBuy(state, mint)) continue;
      if (m.lastFeeBps > this.cfg.maxFeeBps) continue;

      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_QUALIFIED_BUY_LAMPORTS) continue;

      const rqSol = Number(curve.real_quote_reserves) / SOL_NUM;
      const curPrice = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (curPrice <= 0) continue;

      const meanBuySol = m.buyCount > 0 ? m.buyVolSol / m.buyCount : 999;
      const solInShare = m.buyCount > 0 ? m.solInBuyCount / m.buyCount : 0;

      const couldSprint =
        !m.enteredPrimary &&
        rqSol >= this.cfg.minRqSol &&
        rqSol <= this.cfg.maxRqSol &&
        meanBuySol <= this.cfg.maxMeanBuySol &&
        solInShare <= this.cfg.maxSolInShare;

      const couldComp =
        (needCompTier2 || needCompTier3) &&
        !m.enteredAny &&
        !this.qualifiedMints.has(mint) &&
        cap >= this.cfg.compBuyLamports &&
        rqSol >= 1.15;

      if (!couldSprint && !couldComp) continue;

      let matched: Candidate | null = null;

      if (couldSprint) {
        const ws = this.windowStats(m, slot, this.cfg.sprintWindowSlots);
        const wh = this.windowStats(m, slot, this.cfg.recentHygieneWindow);
        if (
          ws.buyers >= this.cfg.minSprintBuyers &&
          ws.buySol > ws.sellSol * this.cfg.minBuySellRatio &&
          ws.maxSellSol < this.cfg.maxSingleSellSol &&
          wh.solInShare <= this.cfg.maxRecentSolInShare
        ) {
          const cohort = computeCohortMetrics(m);
          if (
            cohort.bundle2Share <= this.cfg.maxBundle2 &&
            cohort.top1Share <= this.cfg.maxTop1 &&
            cohort.nEff >= this.cfg.minNeff
          ) {
            let spend = cap < maxBatchLamports ? cap : maxBatchLamports;
            if (spend < MIN_QUALIFIED_BUY_LAMPORTS) spend = MIN_QUALIFIED_BUY_LAMPORTS;
            if (spend <= cap) {
              matched = {
                mint,
                sleeve: 'SPRINT',
                priority: 500 + ws.buyers * 10 + cohort.nEff,
                spend,
                decPrice: curPrice,
                sl: this.cfg.stopLoss,
                tp: 99.0,
                staleSlots: this.cfg.staleSlots,
                staleMaxGain: this.cfg.staleMaxGain,
                maxHold: this.cfg.maxHoldSlots,
              };
            }
          }
        }
      }

      if (matched === null && couldComp) {
        const ws = this.windowStats(m, slot, 5);
        const cohort = computeCohortMetrics(m);
        let ok = false;
        if (needCompTier2 && rqSol <= 5.0 && cohort.bundle2Share <= 0.30 && cohort.top1Share <= 0.25 && ws.buySol > ws.sellSol && ws.buyers >= 1) {
          ok = true;
        }
        if (!ok && needCompTier3 && cohort.bundle2Share <= 0.45 && cohort.top1Share <= 0.40 && ws.buySol > 0) {
          ok = true;
        }
        if (ok) {
          const spend = this.cfg.compBuyLamports;
          if (spend <= cap) {
            matched = {
              mint,
              sleeve: 'COMP',
              priority: 50 + (rqSol <= 3.0 ? 20 : 0) + cohort.nEff,
              spend,
              decPrice: curPrice,
              sl: this.cfg.compSl,
              tp: this.cfg.compTp,
              staleSlots: 999_999,
              staleMaxGain: 99.0,
              maxHold: this.cfg.compMaxHoldSlots,
            };
          }
        }
      }

      if (matched !== null) candidates.push(matched);
    }

    candidates.sort((a, b) => (b.priority !== a.priority ? b.priority - a.priority : a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

    for (const c of candidates) {
      if (openSlots <= 0 || orders.length >= maxOrders) break;
      if (c.sleeve === 'COMP' && openSlots <= 2 && !needCompTier3) continue;
      if (freeCash < c.spend + txFee) continue;

      const cid = state.clientId();
      orders.push({
        side: 'buy',
        client_id: cid,
        mint: c.mint,
        quote_lamports: c.spend,
        max_slippage_bps: this.cfg.entrySlippageBps,
      });
      this.pendingMeta.set(cid, {
        mint: c.mint,
        sleeve: c.sleeve,
        decPrice: c.decPrice,
        sl: c.sl,
        tp: c.tp,
        staleSlots: c.staleSlots,
        staleMaxGain: c.staleMaxGain,
        maxHold: c.maxHold,
      });
      const m = this.mints.get(c.mint)!;
      m.enteredAny = true;
      if (c.sleeve === 'SPRINT') m.enteredPrimary = true;

      freeCash -= c.spend + txFee;
      openSlots--;
    }

    return orders;
  }
}
