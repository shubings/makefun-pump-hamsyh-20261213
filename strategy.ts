// Sharpest-bot entry for the pump.fun 6h paper sprint.
//
// The strategy in brief: never chase a curve that has already run.
// Entries come from four calmer patterns — accumulation (steady net
// inflow, many distinct buyers, price barely moved), reclaim (a coin
// down 55-85% from its recent peak that has started turning up on
// positive flow), a creator re-buy after launch, and a quiet launch
// (creator bought in the create slot, almost no one else yet). Fees
// are about 1.25% per side plus a fixed tx fee, so the first ticket
// is 0.3 SOL and adds of 0.2 SOL pyramid into strength up to a 1.4 SOL
// position cap, under a tight 150bps buy-slippage guard. Exits: 12%
// stop, 6% scalp, trailing stop once up 12%, flow-fade and stale-tape
// exits, a 20-slot time stop, and riding curves whose real reserves
// pass 55 SOL toward completion. Paced 0.011 SOL probes keep at least
// 20 coins with a qualifying round trip.
//
// Fully deterministic: no clock reads, no randomness, no I/O; ties
// break by mint string, so repeat runs emit identical orders.
// Paper trading only — no real funds are ever moved.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

// Every threshold in one table so the shape of the strategy is easy
// to audit. Units: SOL for sizes and reserves, slots for ages and
// windows, fractions for price moves.
const CFG = {
  // accumulation pattern
  accumEnabled: true,
  flowSlots: 40,
  accumNetMin: 2,
  accumBuyersMin: 5,
  accumBuysMin: 4,
  driftMin: -0.25,
  driftMax: 0.1,
  topBuyerShareMax: 0.5,
  sellShareMax: 0.45,
  // shared reserve / age band
  reserveMin: 3,
  reserveMax: 60,
  ageMin: 60,
  // reclaim pattern
  reclaimEnabled: true,
  peakSlots: 1500,
  drawdownMin: 0.55,
  drawdownMax: 0.85,
  turnAgoSlots: 8,
  reclaimReserveMin: 5,
  reclaimFlowMin: 1,
  // creator re-buy pattern
  devRebuyEnabled: true,
  devRebuySolMin: 0.5,
  devRebuyAgeMin: 5,
  // quiet-launch pattern
  launchEnabled: true,
  launchAgeMax: 8,
  launchDevBuyMin: 1.5,
  launchOthersMax: 1,
  launchReserveMin: 0.5,
  launchRunupMax: 6,
  // sizing
  positionSolMax: 1.4,
  openingSol: 0.3,
  addSol: 0.2,
  addRiseFrac: 0.03,
  minTicketSol: 0.011,
  buySlipBps: 150,
  sellSlipBps: 300,
  mainPositionsMax: 4,
  exposureSolMax: 2,
  entriesPerCoinMax: 2,
  cooldownSlots: 250,
  // exits
  stopFrac: 0.12,
  scalpFrac: 0.06,
  trailArmFrac: 0.12,
  trailGivebackFrac: 0.18,
  fadeSlots: 20,
  fadeNetMax: -0.6,
  bigSellSol: 1000,
  devSellExits: true,
  holdSlotsMax: 20,
  staleSlots: 400,
  rideReserveSol: 55,
  // guardrail probes
  probeCoinsWanted: 30,
  probeTicketSol: 0.011,
  probeReserveMin: 3,
  probePaceSeconds: 18_000,
} as const;

type Cfg = typeof CFG;

const LAMPORTS_PER_SOL = 1_000_000_000;
const FEE_SHARE = 0.0125; // protocol 95bps + creator 30bps, approximated
const TAPE_RETENTION_SLOTS = 2600;
const TAPE_PRINTS_MAX = 400;

interface TapePrint {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinTrack {
  createdAt: number | null;
  creator: string | null;
  creationPrice: number;
  creatorCreationBuySol: number;
  creatorHasSold: boolean;
  buyers: Set<string>;
  lastPrintSlot: number;
  tape: TapePrint[];
  entriesUsed: number;
  exitedAt: number;
}

interface OpenTrade {
  openedAtSlot: number;
  committedSol: number;
  fillSeen: boolean;
  exitQueued: boolean;
  peakValueSol: number;
  latestValueSol: number;
  lastAddPrice: number;
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  buyCount: number;
  buyerCount: number;
  netSol: number;
  referencePrice: number;
  highestPrice: number;
  latestPrice: number;
  largestBuyerSol: number;
}

const curvePrice = (quote: number, tokens: number): number =>
  tokens > 0 ? quote / tokens : 0;

export function buildStrategy(cfg: Cfg = CFG): Bot {
  const tracks = new Map<Pubkey, CoinTrack>();
  const trades = new Map<Pubkey, OpenTrade>();
  const liveProbes = new Set<Pubkey>();
  const roundTripCoins = new Set<Pubkey>();
  const qualifyingBuys = new Set<Pubkey>();
  let windowStartTime: number | null = null;
  let latestBlockTime: number | null = null;

  const trackOf = (mint: Pubkey): CoinTrack => {
    const existing = tracks.get(mint);
    if (existing) return existing;
    const fresh: CoinTrack = {
      createdAt: null,
      creator: null,
      creationPrice: 0,
      creatorCreationBuySol: 0,
      creatorHasSold: false,
      buyers: new Set<string>(),
      lastPrintSlot: -1,
      tape: [],
      entriesUsed: 0,
      exitedAt: -1e12,
    };
    tracks.set(mint, fresh);
    return fresh;
  };

  // Aggregate the trailing flow window; the reference price is the
  // last print at or before the window edge (or the first print
  // inside it when the tape begins within the window).
  const flowStats = (track: CoinTrack, nowSlot: number): FlowStats => {
    const boundary = nowSlot - cfg.flowSlots;
    let referencePrice = -1;
    const recent: TapePrint[] = [];
    for (const print of track.tape) {
      if (print.slot <= boundary) referencePrice = print.price;
      else recent.push(print);
    }
    if (referencePrice < 0 && recent.length > 0) referencePrice = recent[0]!.price;

    let buySol = 0;
    let sellSol = 0;
    let buyCount = 0;
    let highestPrice = 0;
    let latestPrice = 0;
    const spentByBuyer = new Map<string, number>();
    for (const print of recent) {
      if (print.isBuy) {
        buySol += print.sol;
        buyCount += 1;
        spentByBuyer.set(print.user, (spentByBuyer.get(print.user) ?? 0) + print.sol);
      } else {
        sellSol += print.sol;
      }
      highestPrice = Math.max(highestPrice, print.price);
      latestPrice = print.price;
    }
    let largestBuyerSol = 0;
    for (const spent of spentByBuyer.values()) {
      largestBuyerSol = Math.max(largestBuyerSol, spent);
    }
    return {
      buySol,
      sellSol,
      buyCount,
      buyerCount: spentByBuyer.size,
      netSol: buySol - sellSol,
      referencePrice,
      highestPrice,
      latestPrice,
      largestBuyerSol,
    };
  };

  const trailingNetFlow = (track: CoinTrack, nowSlot: number, slots: number): number => {
    let sum = 0;
    for (let i = track.tape.length - 1; i >= 0; i -= 1) {
      const print = track.tape[i]!;
      if (print.slot <= nowSlot - slots) break;
      sum += print.isBuy ? print.sol : -print.sol;
    }
    return sum;
  };

  const priceAsOf = (track: CoinTrack, nowSlot: number, slotsAgo: number): number => {
    let price = -1;
    for (const print of track.tape) {
      if (print.slot > nowSlot - slotsAgo) break;
      price = print.price;
    }
    return price;
  };

  // Pattern scores; -1 means the pattern does not fire. Precedence in
  // scoreEntry is launch, creator re-buy, accumulation, reclaim.
  const launchScore = (track: CoinTrack, age: number, reserve: number, price: number): number => {
    if (!cfg.launchEnabled || age > cfg.launchAgeMax) return -1;
    const creatorInBuyers =
      track.creator !== null && track.buyers.has(track.creator) ? 1 : 0;
    const otherBuyers = track.buyers.size - creatorInBuyers;
    const runup = track.creationPrice > 0 ? price / track.creationPrice : 0;
    const qualifies =
      track.creatorCreationBuySol >= cfg.launchDevBuyMin &&
      otherBuyers <= cfg.launchOthersMax &&
      reserve >= cfg.launchReserveMin &&
      runup > 0 &&
      runup <= cfg.launchRunupMax &&
      !track.creatorHasSold;
    return qualifies ? 1 + track.creatorCreationBuySol : -1;
  };

  const devRebuyScore = (
    age: number,
    reserve: number,
    stats: FlowStats,
    rebuyThisBatch: boolean,
  ): number => {
    if (!cfg.devRebuyEnabled || !rebuyThisBatch) return -1;
    if (age < cfg.devRebuyAgeMin) return -1;
    if (reserve < cfg.reserveMin || reserve > cfg.reserveMax) return -1;
    return 2 + stats.netSol;
  };

  const accumulationScore = (age: number, reserve: number, stats: FlowStats): number => {
    if (!cfg.accumEnabled) return -1;
    if (age < cfg.ageMin || reserve < cfg.reserveMin || reserve > cfg.reserveMax) return -1;
    if (stats.referencePrice <= 0) return -1;
    const drift = stats.latestPrice / stats.referencePrice - 1;
    const gross = stats.buySol + stats.sellSol;
    const sellShare = gross > 0 ? stats.sellSol / gross : 1;
    const qualifies =
      stats.netSol >= cfg.accumNetMin &&
      stats.buyerCount >= cfg.accumBuyersMin &&
      stats.buyCount >= cfg.accumBuysMin &&
      drift >= cfg.driftMin &&
      drift <= cfg.driftMax &&
      sellShare <= cfg.sellShareMax &&
      stats.largestBuyerSol <= cfg.topBuyerShareMax * stats.buySol;
    return qualifies
      ? 1 + stats.netSol + 0.05 * stats.buyerCount - Math.max(0, drift)
      : -1;
  };

  const reclaimScore = (
    track: CoinTrack,
    nowSlot: number,
    age: number,
    reserve: number,
    price: number,
  ): number => {
    if (!cfg.reclaimEnabled) return -1;
    if (age < cfg.ageMin || reserve < cfg.reclaimReserveMin || reserve > cfg.reserveMax) {
      return -1;
    }
    let peak = 0;
    for (const print of track.tape) {
      if (print.slot > nowSlot - cfg.peakSlots) peak = Math.max(peak, print.price);
    }
    if (peak <= 0) return -1;
    const drawdown = 1 - price / peak;
    const earlier = priceAsOf(track, nowSlot, cfg.turnAgoSlots);
    const qualifies =
      drawdown >= cfg.drawdownMin &&
      drawdown <= cfg.drawdownMax &&
      earlier > 0 &&
      price > earlier &&
      trailingNetFlow(track, nowSlot, cfg.flowSlots) >= cfg.reclaimFlowMin;
    return qualifies ? 1.5 + drawdown : -1;
  };

  const scoreEntry = (
    track: CoinTrack,
    nowSlot: number,
    reserve: number,
    price: number,
    rebuyThisBatch: boolean,
  ): number => {
    if (track.createdAt === null) return -1;
    const age = nowSlot - track.createdAt;
    const stats = flowStats(track, nowSlot);
    const launch = launchScore(track, age, reserve, price);
    if (launch >= 0) return launch;
    const rebuy = devRebuyScore(age, reserve, stats, rebuyThisBatch);
    if (rebuy >= 0) return rebuy;
    const accumulation = accumulationScore(age, reserve, stats);
    if (accumulation >= 0) return accumulation;
    return reclaimScore(track, nowSlot, age, reserve, price);
  };

  interface ExitSignals {
    liquidationSol: number;
    costSol: number;
    ridingToCompletion: boolean;
    fadeNetSol: number;
    bigSellThisBatch: boolean;
    devSellThisBatch: boolean;
    tapeStale: boolean;
    heldTooLong: boolean;
  }

  const exitTriggered = (trade: OpenTrade, signals: ExitSignals): boolean => {
    if (trade.exitQueued) return true;
    const stopWidth = signals.ridingToCompletion ? cfg.stopFrac * 2 : cfg.stopFrac;
    if (signals.liquidationSol < signals.costSol * (1 - stopWidth)) return true;
    if (signals.ridingToCompletion) {
      // Near completion only the wider stop, a creator sell, or a
      // stale tape cuts the ride short.
      if (cfg.devSellExits && signals.devSellThisBatch) return true;
      return signals.tapeStale;
    }
    if (
      cfg.scalpFrac < 99 &&
      signals.liquidationSol >= signals.costSol * (1 + cfg.scalpFrac)
    ) {
      return true;
    }
    const trailingArmed = trade.peakValueSol >= signals.costSol * (1 + cfg.trailArmFrac);
    if (
      trailingArmed &&
      signals.liquidationSol < trade.peakValueSol * (1 - cfg.trailGivebackFrac)
    ) {
      return true;
    }
    if (signals.fadeNetSol < cfg.fadeNetMax) return true;
    if (signals.bigSellThisBatch) return true;
    if (cfg.devSellExits && signals.devSellThisBatch) return true;
    if (signals.tapeStale) return true;
    return signals.heldTooLong;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const nowSlot = batch.slot;
      const activeMints = new Set<Pubkey>();
      const bigSellMints = new Set<Pubkey>();
      const devSellMints = new Set<Pubkey>();
      const devRebuyMints = new Set<Pubkey>();

      for (const fill of batch.fills) {
        if (fill.status !== 'filled' || fill.client_id.startsWith('_')) continue;
        if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= 10_000_000n) {
          qualifyingBuys.add(fill.mint);
        }
        if (fill.side === 'sell' && qualifyingBuys.has(fill.mint)) {
          roundTripCoins.add(fill.mint);
        }
      }

      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (windowStartTime === null) windowStartTime = event.block_time;
          if (latestBlockTime === null || event.block_time > latestBlockTime) {
            latestBlockTime = event.block_time;
          }
        }
        if (event.event === 'CreateEvent') {
          const track = trackOf(event.mint);
          track.createdAt = event.slot;
          track.creator = event.creator;
          track.creationPrice = curvePrice(
            Number(event.virtual_quote_reserves),
            Number(event.virtual_token_reserves),
          );
        } else if (event.event === 'TradeEvent') {
          const track = trackOf(event.mint);
          const sol = Number(event.sol_amount) / LAMPORTS_PER_SOL;
          const price = curvePrice(
            Number(event.virtual_quote_reserves),
            Number(event.virtual_token_reserves),
          );
          track.tape.push({
            slot: event.slot,
            isBuy: event.is_buy,
            sol,
            user: event.user,
            price,
          });
          track.lastPrintSlot = event.slot;
          activeMints.add(event.mint);
          if (event.is_buy) {
            track.buyers.add(event.user);
            if (track.creator !== null && event.user === track.creator) {
              if (event.slot === track.createdAt) {
                track.creatorCreationBuySol += sol;
              } else if (sol >= cfg.devRebuySolMin) {
                devRebuyMints.add(event.mint);
              }
            }
          } else {
            if (sol >= cfg.bigSellSol) bigSellMints.add(event.mint);
            if (track.creator !== null && event.user === track.creator) {
              track.creatorHasSold = true;
              devSellMints.add(event.mint);
            }
          }
        }
      }

      for (const mint of activeMints) {
        const track = tracks.get(mint)!;
        let expired = 0;
        while (
          expired < track.tape.length &&
          track.tape[expired]!.slot <= nowSlot - TAPE_RETENTION_SLOTS
        ) {
          expired += 1;
        }
        if (expired > 0) track.tape.splice(0, expired);
        if (track.tape.length > TAPE_PRINTS_MAX) {
          track.tape.splice(0, track.tape.length - TAPE_PRINTS_MAX);
        }
      }

      const markByMint = new Map(batch.marks.map((mark) => [mark.mint, mark] as const));
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const pending of state.pending.values()) {
        const flags = pendingByMint.get(pending.order.mint) ?? { buy: false, sell: false };
        if (pending.order.side === 'buy') flags.buy = true;
        else flags.sell = true;
        pendingByMint.set(pending.order.mint, flags);
      }

      const orders: OrderInput[] = [];
      const batchOrderLimit = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
      let cashSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;

      // Main-position exits, oldest trade first.
      for (const [mint, trade] of trades) {
        const position = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (position === undefined) {
          if (!pendingByMint.has(mint)) {
            trades.delete(mint);
            const track = trackOf(mint);
            if (trade.fillSeen) {
              track.exitedAt = nowSlot;
            } else {
              track.entriesUsed -= 1;
              track.exitedAt = nowSlot - cfg.cooldownSlots + 60;
            }
          }
          continue;
        }
        trade.fillSeen = true;
        if (curve === undefined || curve.complete) continue;

        const mark = markByMint.get(mint);
        const virtualQuote = mark
          ? Number(mark.virtual_quote_reserves)
          : Number(curve.virtual_quote_reserves);
        const virtualTokens = mark
          ? Number(mark.virtual_token_reserves)
          : Number(curve.virtual_token_reserves);
        const reserveSol =
          (mark ? Number(mark.real_quote_reserves) : Number(curve.real_quote_reserves)) /
          LAMPORTS_PER_SOL;
        const tokenAmount = Number(position.token_amount);
        const liquidationSol =
          virtualTokens + tokenAmount > 0
            ? ((tokenAmount * virtualQuote) / (virtualTokens + tokenAmount) /
                LAMPORTS_PER_SOL) *
                (1 - FEE_SHARE) -
              txFeeSol
            : 0;
        const costSol = Number(position.cost_lamports) / LAMPORTS_PER_SOL;
        trade.peakValueSol = Math.max(trade.peakValueSol, liquidationSol);
        trade.latestValueSol = liquidationSol;

        const track = trackOf(mint);
        const shouldExit = exitTriggered(trade, {
          liquidationSol,
          costSol,
          ridingToCompletion: reserveSol >= cfg.rideReserveSol,
          fadeNetSol: trailingNetFlow(track, nowSlot, cfg.fadeSlots),
          bigSellThisBatch: bigSellMints.has(mint),
          devSellThisBatch: devSellMints.has(mint),
          tapeStale:
            track.lastPrintSlot >= 0 && nowSlot - track.lastPrintSlot >= cfg.staleSlots,
          heldTooLong: nowSlot - trade.openedAtSlot > cfg.holdSlotsMax,
        });
        if (!shouldExit) continue;
        trade.exitQueued = true;
        if (pendingByMint.get(mint)?.sell) continue;
        if (orders.length >= batchOrderLimit) break;
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: cfg.sellSlipBps,
        });
        pendingByMint.set(mint, {
          buy: pendingByMint.get(mint)?.buy ?? false,
          sell: true,
        });
      }

      // Probe positions are sold whole once their buy lands.
      for (const mint of liveProbes) {
        const position = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (position === undefined) {
          if (!pendingByMint.has(mint)) liveProbes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= batchOrderLimit) break;
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: 10_000,
        });
        pendingByMint.set(mint, { buy: false, sell: true });
      }

      // Fresh entries and adds, ranked by pattern score.
      let freePositionSlots =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      let freeMainSlots = cfg.mainPositionsMax - trades.size;
      let exposureSol = 0;
      for (const [mint, trade] of trades) {
        const ledgerCost =
          Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS_PER_SOL;
        exposureSol += Math.max(trade.committedSol, ledgerCost);
      }

      interface BuyIdea {
        mint: Pubkey;
        score: number;
        ticketSol: number;
        isAdd: boolean;
        price: number;
      }
      const ideas: BuyIdea[] = [];
      for (const mint of activeMints) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || liveProbes.has(mint)) continue;
        const track = tracks.get(mint)!;
        const trade = trades.get(mint);
        const price = curvePrice(
          Number(curve.virtual_quote_reserves),
          Number(curve.virtual_token_reserves),
        );
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        if (trade === undefined) {
          if (track.entriesUsed >= cfg.entriesPerCoinMax) continue;
          if (nowSlot - track.exitedAt < cfg.cooldownSlots) continue;
          const score = scoreEntry(track, nowSlot, reserveSol, price, devRebuyMints.has(mint));
          if (score < 0) continue;
          ideas.push({
            mint,
            score,
            ticketSol: Math.min(cfg.openingSol, cfg.positionSolMax),
            isAdd: false,
            price,
          });
        } else {
          if (trade.exitQueued || !trade.fillSeen) continue;
          if (trade.committedSol >= cfg.positionSolMax - cfg.minTicketSol) continue;
          const position = state.positions.get(mint);
          if (position === undefined) continue;
          if (price < trade.lastAddPrice * (1 + cfg.addRiseFrac)) continue;
          if (trade.latestValueSol < (Number(position.cost_lamports) / LAMPORTS_PER_SOL) * 0.98) {
            continue;
          }
          if (trailingNetFlow(track, nowSlot, cfg.flowSlots) < 0) continue;
          if (reserveSol > cfg.reserveMax && reserveSol < cfg.rideReserveSol) continue;
          ideas.push({
            mint,
            score: 3,
            ticketSol: Math.min(cfg.addSol, cfg.positionSolMax - trade.committedSol),
            isAdd: true,
            price,
          });
        }
      }
      ideas.sort((left, right) =>
        right.score !== left.score
          ? right.score - left.score
          : left.mint < right.mint
            ? -1
            : left.mint > right.mint
              ? 1
              : 0,
      );

      for (const idea of ideas) {
        if (orders.length >= batchOrderLimit) break;
        if (!idea.isAdd && (freePositionSlots <= 0 || freeMainSlots <= 0)) continue;
        const curveTicketCap =
          (Number(state.maxBuyLamports(idea.mint)) * 97) / 100 / LAMPORTS_PER_SOL;
        let ticket = Math.min(curveTicketCap, idea.ticketSol, cfg.exposureSolMax - exposureSol);
        if (ticket > cashSol - txFeeSol) ticket = cashSol - txFeeSol;
        if (ticket < cfg.minTicketSol) continue;
        orders.push({
          side: 'buy',
          mint: idea.mint,
          quote_lamports: BigInt(Math.floor(ticket * LAMPORTS_PER_SOL)),
          max_slippage_bps: cfg.buySlipBps,
        });
        cashSol -= ticket + txFeeSol;
        exposureSol += ticket;
        if (!idea.isAdd) {
          trades.set(idea.mint, {
            openedAtSlot: nowSlot,
            committedSol: ticket,
            fillSeen: false,
            exitQueued: false,
            peakValueSol: 0,
            latestValueSol: 0,
            lastAddPrice: idea.price,
          });
          tracks.get(idea.mint)!.entriesUsed += 1;
          freePositionSlots -= 1;
          freeMainSlots -= 1;
        } else {
          const trade = trades.get(idea.mint)!;
          trade.committedSol += ticket;
          trade.lastAddPrice = idea.price;
        }
      }

      // Guardrail probes, spread over the window by block time.
      const probeWindowOpen =
        liveProbes.size === 0 &&
        freePositionSlots > 0 &&
        windowStartTime !== null &&
        latestBlockTime !== null &&
        roundTripCoins.size < cfg.probeCoinsWanted;
      if (probeWindowOpen) {
        const elapsedShare = Math.min(
          1,
          (latestBlockTime! - windowStartTime!) / cfg.probePaceSeconds,
        );
        if (roundTripCoins.size < Math.ceil(cfg.probeCoinsWanted * elapsedShare)) {
          for (const mint of activeMints) {
            if (orders.length >= batchOrderLimit) break;
            if (trades.has(mint) || liveProbes.has(mint)) continue;
            if (pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (roundTripCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < cfg.probeReserveMin) {
              continue;
            }
            const curveTicketCap =
              (Number(state.maxBuyLamports(mint)) * 97) / 100 / LAMPORTS_PER_SOL;
            if (curveTicketCap < cfg.probeTicketSol) continue;
            if (cashSol < cfg.probeTicketSol + 2 * txFeeSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(cfg.probeTicketSol * LAMPORTS_PER_SOL)),
              max_slippage_bps: 3000,
            });
            liveProbes.add(mint);
            cashSol -= cfg.probeTicketSol + txFeeSol;
            break;
          }
        }
      }
      return orders;
    },
  };
}

export { CFG as STRATEGY_CONFIG };
