/**
 * HAUS ORDER 会計の原価・粗利の後直し（prod / 名前付きDB "main"）。2026-12-30
 *
 * 1) 原価が無かった明細に今の原価を入れる（クスミの紅茶 750円・ティーセット・ランチのハーフパフェセット）
 * 2) セットの原価の持たせ方（--mode）
 *    A: セット商品にまとめる。ランチ【ハーフパフェセット】= ランチ原価 + 430、ティー&タルト 270・ティー&パフェ 480。
 *       セットの中身（セットのフローで入った0円明細）は原価0。
 *    B: 中身の明細ごと。セット商品はランチ原価だけ（ティーセットは0）。中身の0円明細に今のメニュー原価を入れる。
 * 2b) ほかの原価が無かった明細も、今のメニュー原価（同じID→同じ名前・価格）で埋める
 * 3) まとめた明細・数量で分けた明細の原価・税抜売上・粗利を、原価単価×数量に作り直す（全 ORDER 明細）。
 *
 * 売上・税・支払いは変えない。明細の原価・粗利の項目だけ書く。印 costRepairedAt / costRepairMode。
 * 既定はドライラン。本実行は --apply（書く前に変わる会計をまるごと控えに出す）。
 *   node scripts/repairHausOrderCostsProd.cjs --mode=A [--apply] [--backup=/path/backup.json]
 */
const fs = require('fs');
const admin = require('../functions/node_modules/firebase-admin');
const { getFirestore } = require('../functions/node_modules/firebase-admin/lib/firestore');

const PROJECT_ID = 'mobile-order-prod';
const STORE_ID = 'store_ar2y9';
const APPLY = process.argv.includes('--apply');
const MODE = (process.argv.find((a) => a.startsWith('--mode=')) || '').slice(7);
const BACKUP = (process.argv.find((a) => a.startsWith('--backup=')) || '').slice(9);
if (!['A', 'B'].includes(MODE)) { console.error('--mode=A か --mode=B を付けてください'); process.exit(1); }
if (APPLY && !BACKUP) { console.error('--apply には --backup=<控えのパス> が要ります'); process.exit(1); }

const SET_EXTRA_COST = 430; // ハーフパフェ＋ドリンク（石原さん 2026-12-30）
const LUNCH_SET_IDS = ['IcexM8M9VmYTPgPvQ4pJ', 'KKPZvZqvq2DpHnkVFsxx', '3xymj6G7YfPHlhkN0Sr8', 'MBiwXGKeYmIKKRUZdc8V', 'b8BAJzC7NIJVwMv2OXoY'];
// 12-30 時点のランチ原価（330・265・350・442・310）＋430。これと同じ原価の明細は足し済み
const NEW_LUNCH_SET_COSTS = [760, 695, 780, 872, 740];
const TEA_SET_IDS = ['LQEweyYl9gvZaf5ehHUZ', 'DylPBtfcBidied95wRwy']; // ティー& タルトセット・ティー& パフェセット
const SET_FLOW_IDS = ['flow_mrvr8g7c_yc4nj6', 'flow_mwouzne9_6fenps', 'flow_mxsklmh7_e8ynwo']; // ランチパフェセット・ティーカフェセット・ティーパフェセット
const KUSMI_NAMES = ['アナスタシア', 'エクスピュア アディクト', 'プリンス ウラディミル', 'フィールゼン', 'ルイボスバニラ'];
const normName = (s) => String(s || '').replace(/\s+/g, '');
const KUSMI_SET = new Set(KUSMI_NAMES.map(normName));

if (!admin.apps.length) admin.initializeApp({ projectId: PROJECT_ID });
const db = getFirestore('main');

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const hasCost = (it) => it.costPrice !== null && it.costPrice !== undefined && it.costPrice !== '' && Number.isFinite(Number(it.costPrice));
const floorMode = (v, mode) => (mode === 'ceil' ? Math.ceil(v) : mode === 'round' ? Math.round(v) : Math.floor(v));

(async () => {
  const base = db.collection('stores').doc(STORE_ID);
  const [menuSnap, basicSnap] = await Promise.all([base.collection('menuItems').get(), base.collection('settings').doc('basic').get()]);
  const basic = basicSnap.data() || {};
  const rounding = basic.taxRounding || 'floor';
  const costMode = basic.defaultCostTaxMode || 'tax_included';
  const costRateType = basic.defaultCostTaxRateType || 'standard';
  const costRate = costRateType === 'exempt' ? 0 : costRateType === 'reduced' ? Number(basic.taxRateReduced ?? 8) : Number(basic.taxRate ?? 10);
  const menuById = new Map(menuSnap.docs.map((d) => [d.id, d.data()]));
  const menuByName = new Map();
  const menuByNameOnly = new Map();
  menuSnap.docs.forEach((d) => {
    const m = d.data(); if (!hasCost(m)) return;
    menuByName.set(normName(m.name) + '@' + Number(m.price || 0), m);
    const k = normName(m.name); menuByNameOnly.set(k, menuByNameOnly.has(k) ? null : m); // 同名が2つ以上なら使わない
  });
  console.log(`settings: costMode=${costMode} costRate=${costRate} rounding=${rounding} menu=${menuById.size}`);

  // 原価（入力値）から単価の税込・税抜・税を作る（resolveCostSnapshot と同じ。メニューの costTaxMode は inherit 前提）
  const unitFromCost = (cost) => {
    const c = Math.max(Number(cost) || 0, 0);
    if (costRate <= 0) return { incl: c, excl: c, tax: 0 };
    if (costMode === 'tax_excluded') { const incl = floorMode(c * (1 + costRate / 100), rounding); return { incl, excl: c, tax: incl - c }; }
    const excl = floorMode(c / (1 + costRate / 100), rounding); return { incl: c, excl, tax: c - excl };
  };
  const unitOf = (it) => {
    const incl = num(it.unitCostTaxIncluded); const excl = num(it.unitCostTaxExcluded);
    if (incl === null && excl === null) return hasCost(it) ? unitFromCost(it.costPrice) : null;
    const i = incl ?? excl; const e = excl ?? incl; return { incl: i, excl: e, tax: num(it.unitCostTaxAmount) ?? (i - e) };
  };
  const menuCostFor = (it) => {
    const m = menuById.get(String(it.id || '')) || menuByName.get(normName(it.name) + '@' + Number(it.unitPrice || 0))
      || menuByNameOnly.get(normName(it.name));
    if (m && hasCost(m)) return Number(m.costPrice);
    if (KUSMI_SET.has(normName(it.name))) return 85;
    return null;
  };

  const txSnap = await base.collection('transactions').get();
  const stats = { tx: 0, txChanged: 0, lines: 0, changedLines: 0, costBefore: 0, costAfter: 0, gpBefore: 0, gpAfter: 0, filledNoCost: 0, unresolvedNoCost: 0 };
  const byReason = {}; const byMonth = {}; const samples = []; const unresolved = {};
  const updates = []; const backup = [];
  const bump = (r, d) => { const e = byReason[r] ||= { lines: 0, costDelta: 0 }; e.lines += 1; e.costDelta += d; };

  for (const doc of txSnap.docs) {
    const t = doc.data();
    if (t.isPaid === false) continue;
    if (!(t.salesChannel === 'order_register' || t.registerMode === 'order')) continue;
    stats.tx += 1;
    if (t.costRepairMode) { stats.skippedRepaired = (stats.skippedRepaired || 0) + 1; continue; } // 二度かけない
    const items = Array.isArray(t.items) ? t.items : [];
    const txHasSet = items.some((i) => LUNCH_SET_IDS.includes(String(i.id)) || TEA_SET_IDS.includes(String(i.id)) || /ハーフパフェセット|ランチパフェセット|ティー&|ティーカフェセット|ティーパフェセット/.test(normName(i.name)));
    let changed = false; let txDelta = 0;
    const nextItems = items.map((it) => {
      if (!it || it.isOrderRetailExtra || it.sourceType === 'retail') return it;
      stats.lines += 1;
      const id = String(it.id || '');
      const qty = Math.max(Number(it.quantity) || 0, 0);
      const zeroLine = Number(it.unitPrice) === 0;
      const flow = String(it.crossSellSourceFlowId || '');
      const isComponent = zeroLine && (SET_FLOW_IDS.includes(flow) || (!flow && txHasSet));
      let unitCost = null; // 入力値ベースの原価（null=今の単価のまま）
      let reason = 'amount_fix';
      if (LUNCH_SET_IDS.includes(id)) {
        const lunch = hasCost(it) ? Number(it.costPrice) : menuCostFor(it);
        // 430円はランチだけの原価の明細にだけ足す（メニューを ランチ＋430 に直した後の注文は、もう足してある）
        const already = hasCost(it) && NEW_LUNCH_SET_COSTS.includes(Number(it.costPrice));
        const masterHas430 = !hasCost(it) && lunch !== null && NEW_LUNCH_SET_COSTS.includes(Number(lunch)); // メニューを直した後は今の原価に430が入っている
        if (lunch === null) { reason = null; } else if (MODE === 'A' && already) { unitCost = null; } else if (MODE === 'A' && masterHas430) { unitCost = lunch; reason = 'lunch_set_plus_430'; } else if (MODE === 'A') { unitCost = lunch + SET_EXTRA_COST; reason = 'lunch_set_plus_430'; } else if (!hasCost(it)) { unitCost = lunch; reason = 'lunch_set_fill'; }
      } else if (TEA_SET_IDS.includes(id)) {
        unitCost = MODE === 'A' ? (id === TEA_SET_IDS[0] ? 270 : 480) : 0; reason = 'tea_set';
      } else if (isComponent) {
        if (MODE === 'A') { unitCost = 0; reason = 'component_zero'; } else if (!hasCost(it)) { unitCost = menuCostFor(it); reason = unitCost === null ? null : 'component_fill'; }
      } else if (!hasCost(it)) {
        if (KUSMI_SET.has(normName(it.name))) { unitCost = 85; reason = 'kusmi_tea'; } else {
          // 会計のときに原価が無かった明細は、今のメニュー原価（同じID、無ければ同じ名前・価格）で埋める
          unitCost = menuCostFor(it); reason = unitCost === null ? null : 'menu_fill';
        }
      }
      if (!hasCost(it) && unitCost === null) {
        const k = normName(it.name) + '@' + it.unitPrice; unresolved[k] = (unresolved[k] || 0) + 1; stats.unresolvedNoCost += 1;
        return it;
      }
      const unit = unitCost !== null ? unitFromCost(unitCost) : unitOf(it);
      if (!unit) return it;
      const salesIncl = Number(it.totalPrice ?? it.salesTaxIncludedAmount ?? (Number(it.unitPrice || 0) * qty)) || 0;
      const salesExcl = num(it.salesTaxRate) !== null
        ? floorMode(salesIncl / (1 + Number(it.salesTaxRate) / 100), rounding)
        : (num(it.salesTaxExcludedAmount) ?? salesIncl);
      const next = {
        costPrice: unitCost !== null ? unitCost : Number(it.costPrice),
        unitCostTaxIncluded: unit.incl, unitCostTaxExcluded: unit.excl, unitCostTaxAmount: unit.tax,
        costTaxIncludedAmount: unit.incl * qty, costTaxExcludedAmount: unit.excl * qty, costTaxAmount: unit.tax * qty,
        salesTaxIncludedAmount: salesIncl, salesTaxExcludedAmount: salesExcl,
        grossProfitTaxIncluded: salesIncl - unit.incl * qty, grossProfitTaxExcluded: salesExcl - unit.excl * qty,
        grossProfitRate: salesIncl > 0 ? Math.round(((salesIncl - unit.incl * qty) / salesIncl) * 1000) / 10 : null
      };
      if (unitCost !== null && !hasCost(it)) { next.costTaxMode = costMode; next.costTaxRateType = costRateType; next.costTaxRate = costRate; }
      const beforeCost = hasCost(it) ? Number(it.costTaxExcludedAmount ?? 0) : 0;
      const beforeGp = hasCost(it) ? Number(it.grossProfitTaxExcluded ?? 0) : 0;
      const same = hasCost(it) && Object.entries(next).every(([k, v]) => Number(it[k]) === Number(v) || (it[k] ?? null) === v);
      if (same) return it;
      if (!hasCost(it)) stats.filledNoCost += 1;
      stats.changedLines += 1; changed = true;
      const d = next.costTaxExcludedAmount - beforeCost; txDelta += d;
      stats.costBefore += beforeCost; stats.costAfter += next.costTaxExcludedAmount; stats.gpBefore += beforeGp; stats.gpAfter += next.grossProfitTaxExcluded;
      bump(reason, d);
      if (samples.length < 12 && reason !== 'amount_fix') samples.push(`${doc.id} ${normName(it.name)} x${qty} ${reason}: 原価税抜 ${hasCost(it) ? it.costTaxExcludedAmount : '-'} → ${next.costTaxExcludedAmount}`);
      return { ...it, ...next };
    });
    if (!changed) continue;
    stats.txChanged += 1;
    const m = new Date(((t.paidAt || t.timestamp)?._seconds || 0) * 1000 + 9 * 3600e3).toISOString().slice(0, 7);
    const bm = byMonth[m] ||= { tx: 0, costDelta: 0 }; bm.tx += 1; bm.costDelta += txDelta;
    backup.push({ id: doc.id, items, costRepairedAt: t.costRepairedAt ?? null, costRepairMode: t.costRepairMode ?? null });
    updates.push({ ref: doc.ref, items: nextItems });
  }

  console.log(`\n=== ${APPLY ? '本実行' : 'ドライラン'} mode=${MODE} ===`);
  console.log(JSON.stringify(stats));
  console.log('理由別（行数・原価税抜の増減）:', JSON.stringify(byReason, null, 1));
  console.log('月別（会計数・原価税抜の増減、JST）:', JSON.stringify(byMonth));
  console.log('サンプル:'); samples.forEach((s) => console.log('  ', s));
  console.log('原価が決まらない明細（上位）:'); Object.entries(unresolved).sort((a, b) => b[1] - a[1]).slice(0, 30).forEach(([k, v]) => console.log('  ', v, k));

  if (APPLY) {
    fs.writeFileSync(BACKUP, JSON.stringify({ store: STORE_ID, mode: MODE, at: new Date().toISOString(), transactions: backup }));
    console.log('控え', BACKUP, backup.length);
    let batch = db.batch(); let n = 0; let total = 0;
    for (const u of updates) {
      batch.update(u.ref, { items: u.items, costRepairedAt: admin.firestore.FieldValue.serverTimestamp(), costRepairMode: `haus_order_20261230_${MODE}` });
      n += 1; if (n >= 300) { await batch.commit(); total += n; batch = db.batch(); n = 0; }
    }
    if (n) { await batch.commit(); total += n; }
    console.log('書いた会計', total);
  }
  process.exit(0);
})().catch((e) => { console.error('ERROR', e.code || '', e.message); process.exit(1); });
