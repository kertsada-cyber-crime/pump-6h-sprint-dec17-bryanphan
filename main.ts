// DipTrail + Rider — Pump.fun 6H Paper Sprint (Dec 17)
// hello — bot paper-trading untuk harness pumpfun-replay/v2.
//
// Strategi: beli saat koin memantul dari jurang (dip-rebound) lalu keluar
// dengan stop + trailing stop; pemenang besar dibiarkan lari (rider).
// Setiap batch orders diputuskan dari satu slot itu saja: tidak ada jam,
// tidak ada random, tidak ada float — semua hitungan uang memakai BigInt,
// jadi dua eksekusi grader menghasilkan action log byte-identik.
//
// Aturan pasar (dari kit): modal paper 10 SOL, maks 5 posisi terbuka,
// maks 16 orders per batch, latensi 2 slot, fee protokol 95 bps +
// fee kreator 30 bps, base fee 5.000 lamports + priority fee 100.000
// lamports per order. Guardrail: minimal 20 round trip koin berbeda
// (ukuran >= 0,01 SOL), max drawdown <= 50%, PnL > 0 syarat hadiah.
//
// Entry (dip-rebound): harga sekarang <= 90% harga 10 slot lalu
// (harga ~ virtual_quote_reserves / virtual_token_reserves) DAN ada
// >= 5 pembeli berbeda dengan net flow positif dalam 5 slot terakhir,
// umur koin >= 20 slot, cadangan riil >= 5 SOL, ukuran 0,015 SOL.
// Exit: stop bila proceeds <= 97% biaya, trailing bila proceeds <= 96%
// puncak proceeds, tahan maks 120 slot. Rider: bila cadangan riil
// >= 25 SOL dan posisi untung, trail lebar 75% dan tahan 5.000 slot.
// Probe guardrail: bila round trip tertinggal setelah 60.000 slot sejak
// batch pertama, beli satu tiket 0,02 SOL pada koin cadangan riil
// terbesar yang belum pernah dibeli, lalu jual di batch berikutnya.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- konstanta
// Semua nominal uang dalam lamports; 1 SOL = 1_000_000_000n.
const LAMPORTS_PER_SOL = 1_000_000_000n;

// Entry dip-rebound.
const DUMP_WIN = 10; // slot — jendela melihat ke belakang untuk mengukur dip
const DUMP_PCT = 10; // persen — beli bila harga turun >= 10% dalam jendela
const RET_WIN = 5; // slot — jendela pembeli kembali
const BUYERS_MIN = 5; // pembeli berbeda minimum dalam jendela kembali
const AGE_MIN = 20; // slot — umur minimum koin sejak CreateEvent
const RQ_MIN = 5n * LAMPORTS_PER_SOL; // cadangan riil minimum
const SIZE = 15_000_000n; // 0,015 SOL per beli
const MIN_SIZE = 10_000_000n; // 0,01 SOL — ambang hitung round trip
const SLIP_BPS = 1500;

// Exit.
const STOP_NUM = 97; // jual bila proceeds <= 97% biaya
const TRAIL_NUM = 96; // jual bila proceeds <= 96% puncak proceeds
const HOLD = 120; // slot — tahan maksimum posisi biasa

// Rider: pemenang besar dibiarkan lari.
const RIDER_RQ = 25n * LAMPORTS_PER_SOL; // cadangan riil pemicu rider
const RIDER_TRAIL_NUM = 75; // trail lebar: jual bila proceeds <= 75% puncak
const RIDER_HOLD = 5000; // slot — tahan maksimum posisi rider

// Probe guardrail: kejar bar 20 round trip bila tertinggal.
const PROBE_AFTER = 60000; // slot sejak batch pertama
const PROBE_SIZE = 20_000_000n; // 0,02 SOL per tiket probe
const ROUNDTRIPS_NEEDED = 20;

const MAX_ORDERS = 16;
const MAX_POSITIONS = 5;
const TAPE_CAP = 600; // simpan 600 slot terakhir saja per mint

// ---------------------------------------------------------------- tipe lokal
interface TapeNote {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface PriceNote {
  slot: number;
  vq: bigint; // virtual_quote_reserves
  vt: bigint; // virtual_token_reserves
}

interface TrackedPosition {
  entrySlot: number;
  cost: bigint;
  peak: bigint; // puncak proceeds sejauh ini
  probe: boolean; // posisi probe: jual di batch berikutnya
}

// ---------------------------------------------------------------- state bot
// Semua state diturunkan dari slot dan urutan batch saja — deterministik.
const tapeByMint = new Map<string, TapeNote[]>();
const priceByMint = new Map<string, PriceNote[]>();
const createdSlotByMint = new Map<string, number>();
const completeMints = new Set<string>();
const positions = new Map<string, TrackedPosition>();
const boughtMints = new Set<string>(); // pernah dibeli (termasuk yang pending)
const sellingMints = new Set<string>(); // sell sudah dikirim, menunggu fill
const probePending = new Set<string>(); // buy probe dikirim, menunggu fill
let firstSlot: number | null = null;
let roundtrips = 0;

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

// Proceeds jual: keluaran kurva dikurangi fee protokol 95 bps + kreator 30 bps.
// q = tokens * vq / (vt + tokens); fee memakai ceil per komponen.
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vq <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  const fee = ceilDiv(q * 95n, 10000n) + ceilDiv(q * 30n, 10000n);
  const net = q - fee;
  return net > 0n ? net : 0n;
}

function pushCapped<T>(arr: T[], note: T): void {
  arr.push(note);
  if (arr.length > TAPE_CAP) arr.splice(0, arr.length - TAPE_CAP);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const orders: OrderInput[] = [];
  const txFee = state.txFeeLamports();
  let freeCash = state.freeCashLamports();

  // 1. Lipat event batch ini ke tape dan histori harga.
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      createdSlotByMint.set(e.mint, e.slot);
    } else if (e.event === 'TradeEvent') {
      const tape = tapeByMint.get(e.mint) ?? [];
      tapeByMint.set(e.mint, tape);
      pushCapped(tape, {
        slot: e.slot,
        isBuy: e.is_buy,
        sol: BigInt(e.sol_amount),
        user: e.user,
      });
      const prices = priceByMint.get(e.mint) ?? [];
      priceByMint.set(e.mint, prices);
      pushCapped(prices, {
        slot: e.slot,
        vq: BigInt(e.virtual_quote_reserves),
        vt: BigInt(e.virtual_token_reserves),
      });
    } else if (e.event === 'CompleteEvent') {
      completeMints.add(e.mint);
    }
  }

  // 2. Lipat fills: buka posisi baru, tutup posisi yang terjual,
  //    dan bebaskan mint yang sell/buy-nya ditolak atau gagal.
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled') {
      const holding = state.positions.get(f.mint);
      if (holding !== undefined && !positions.has(f.mint)) {
        positions.set(f.mint, {
          entrySlot: f.slot,
          cost: holding.cost_lamports,
          peak: 0n,
          probe: probePending.has(f.mint),
        });
      }
      probePending.delete(f.mint);
    } else if (f.side === 'buy' && (f.status === 'rejected' || f.status === 'failed')) {
      boughtMints.delete(f.mint);
      probePending.delete(f.mint);
    } else if (f.side === 'sell' && f.status === 'filled') {
      const tracked = positions.get(f.mint);
      if (tracked !== undefined && tracked.cost >= MIN_SIZE) roundtrips += 1;
      positions.delete(f.mint);
      sellingMints.delete(f.mint);
    } else if (f.side === 'sell' && (f.status === 'rejected' || f.status === 'failed')) {
      // Sell gagal/ditolak: coba lagi di batch berikutnya.
      sellingMints.delete(f.mint);
    }
  }

  // 3. Bersihkan posisi yang sudah tertutup (mis. harness menutupnya).
  for (const mint of [...positions.keys()]) {
    if (!state.positions.has(mint)) positions.delete(mint);
  }

  // 4. Exit tiap posisi yang masih dipegang.
  for (const [mint, tracked] of [...positions.entries()]) {
    if (orders.length >= MAX_ORDERS) break;
    if (sellingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || completeMints.has(mint)) continue;
    const holding = state.positions.get(mint);
    if (holding === undefined || holding.token_amount <= 0n) continue;
    const proceeds = sellProceeds(
      holding.token_amount,
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
    );
    if (proceeds > tracked.peak) tracked.peak = proceeds;
    const rider =
      curve.real_quote_reserves >= RIDER_RQ && proceeds > tracked.cost;
    const trailNum = rider ? RIDER_TRAIL_NUM : TRAIL_NUM;
    const holdMax = rider ? RIDER_HOLD : HOLD;
    const hitStop = proceeds * 100n <= tracked.cost * BigInt(STOP_NUM);
    const hitTrail = proceeds * 100n <= tracked.peak * BigInt(trailNum);
    const hitHold = slot - tracked.entrySlot >= holdMax;
    const probeDue = tracked.probe && slot > tracked.entrySlot;
    if (hitStop || hitTrail || hitHold || probeDue) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SLIP_BPS,
      });
      sellingMints.add(mint);
    }
  }

  // 5. Entry dip-rebound: satu buy per TradeEvent yang lolos semua saring.
  const committed = state.committedPositionCount();
  let openCount = committed;
  for (const e of batch.events) {
    if (orders.length >= MAX_ORDERS) break;
    if (e.event !== 'TradeEvent') continue;
    const mint = e.mint;
    if (boughtMints.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    if (completeMints.has(mint)) continue;
    if (openCount >= MAX_POSITIONS) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const created = createdSlotByMint.get(mint);
    const age = created === undefined ? slot : slot - created;
    if (age < AGE_MIN) continue;
    if (curve.real_quote_reserves < RQ_MIN) continue;
    // Cek dump: bandingkan harga sekarang dengan note pertama yang
    // slot-nya >= slot - DUMP_WIN. Bukan dump bila
    // vq * then.vt * 100 > then.vq * vt * (100 - DUMP_PCT).
    const prices = priceByMint.get(mint) ?? [];
    let thenNote: PriceNote | null = null;
    for (const note of prices) {
      if (note.slot >= slot - DUMP_WIN) {
        thenNote = note;
        break;
      }
    }
    if (thenNote === null) continue;
    const vq = BigInt(e.virtual_quote_reserves);
    const vt = BigInt(e.virtual_token_reserves);
    const notDump =
      vq * thenNote.vt * 100n >
      thenNote.vq * vt * BigInt(100 - DUMP_PCT);
    if (notDump) continue;
    // Cek pembeli kembali: >= BUYERS_MIN pembeli berbeda dan net flow
    // positif dalam RET_WIN slot terakhir.
    const tape = tapeByMint.get(mint) ?? [];
    const buyers = new Set<string>();
    let net = 0n;
    for (const note of tape) {
      if (note.slot < slot - RET_WIN) continue;
      if (note.isBuy) {
        buyers.add(note.user);
        net += note.sol;
      } else {
        net -= note.sol;
      }
    }
    if (buyers.size < BUYERS_MIN) continue;
    if (net <= 0n) continue;
    // Ukuran: min(SIZE, cap harness), dan kas bebas harus cukup.
    let size = SIZE;
    const cap = state.maxBuyLamports(mint);
    if (cap < size) size = cap;
    if (size < MIN_SIZE) continue;
    if (freeCash < size + txFee) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: size,
      max_slippage_bps: SLIP_BPS,
    });
    boughtMints.add(mint);
    freeCash -= size + txFee;
    openCount += 1;
  }

  // 6. Probe guardrail: bila round trip tertinggal setelah PROBE_AFTER
  //    slot sejak batch pertama, beli satu tiket pada koin cadangan riil
  //    terbesar yang belum pernah dibeli; posisi probe dijual di batch
  //    berikutnya (lihat langkah exit).
  if (
    firstSlot !== null &&
    slot - firstSlot >= PROBE_AFTER &&
    roundtrips + state.positions.size < ROUNDTRIPS_NEEDED &&
    orders.length < MAX_ORDERS &&
    openCount < MAX_POSITIONS &&
    probePending.size === 0 &&
    ![...positions.values()].some((p) => p.probe)
  ) {
    let bestMint: string | null = null;
    let bestRq = 0n;
    for (const [mint, curve] of state.curves) {
      if (boughtMints.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      if (curve.complete || completeMints.has(mint)) continue;
      if (curve.real_quote_reserves > bestRq) {
        bestRq = curve.real_quote_reserves;
        bestMint = mint;
      }
    }
    if (bestMint !== null) {
      let size = PROBE_SIZE;
      const cap = state.maxBuyLamports(bestMint);
      if (cap < size) size = cap;
      if (size >= MIN_SIZE && freeCash >= size + txFee) {
        orders.push({
          side: 'buy',
          mint: bestMint,
          quote_lamports: size,
          max_slippage_bps: SLIP_BPS,
        });
        boughtMints.add(bestMint);
        probePending.add(bestMint);
        freeCash -= size + txFee;
      }
    }
  }

  return orders.slice(0, MAX_ORDERS);
}

await runBot({ onBatch });

