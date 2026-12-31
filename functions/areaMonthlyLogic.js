// areaMonthlyLogic.js
// 売り場ごとの「月の売上・原価・入庫」と「月末の在高」をまとめる純粋関数（2026-12-31）。
// ポータル（AKUTO Core）の分析で、月ごと・拠点ごと・売り場ごとの売上・仕入・在高と、
// 「商品の原価で出した粗利」「棚の期首・期末から出した粗利」を出すため。Firestore には触れない。
//
// 売り場の決め方（売上）: 明細の salesAreaId → 明細の売り場名を売り場マスタで引く → 商品の売り場 → 無ければ
//   商品のある明細は「売り場未設定」(salesarea_999。在高と同じ)、商品の無い明細（メニュー・飲食）は _menu
// ネット（Shopify の注文）は明細を商品に結べた分だけ商品の売り場へ、結べない分は _ec（ネット・売り場不明）
// 売上は税抜・値引き後。会計全体の値引き・販促費は明細の税込額の比で割り振る（会計金額＋端数調整＝日計の売上合計）。
// 原価は会計時に明細へ控えた costTaxExcludedAmount（日計・POS の分析と同じ）。控えの無い明細は「原価なし売上」に別掲する。
//
// 在高（月末）: 在庫1以上の商品（在庫管理しない・アーカイブを除く）× 税抜定価 / 今の原価（在高確認と同じ順:
//   商品原価 > 商品掛け率 > ブランド > ブランドの仕入先 > カテゴリー > カテゴリーグループ > 売り場）。原価が決まらない商品は0円で数だけ数える。

// Firestore は __名前__ のフィールド名を使えないので、特別な売り場は _ で始める
export const NO_AREA_ID = "salesarea_999";
export const MENU_AREA_ID = "_menu";
export const EC_AREA_ID = "_ec";
export const SPECIAL_AREA_NAMES = {
  [NO_AREA_ID]: "売り場未設定",
  [MENU_AREA_ID]: "メニュー・飲食",
  [EC_AREA_ID]: "ネット（売り場不明）",
};

const str = (v) => String(v ?? "").trim();
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const positiveRate = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const hasNumber = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));

/** 'YYYY-MM' の月初（JST 0:00）の ms */
export function monthStartMs(ym) {
  return Date.parse(`${ym}-01T00:00:00+09:00`);
}
/** 'YYYY-MM' の翌月 */
export function nextYm(ym) {
  let [y, m] = ym.split("-").map(Number);
  m += 1;
  if (m > 12) { m = 1; y += 1; }
  return `${y}-${String(m).padStart(2, "0")}`;
}
/** 'YYYY-MM' の前月 */
export function prevYm(ym) {
  let [y, m] = ym.split("-").map(Number);
  m -= 1;
  if (m < 1) { m = 12; y -= 1; }
  return `${y}-${String(m).padStart(2, "0")}`;
}
/** ms → JST の 'YYYY-MM' */
export function jstYm(ms) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit" }).format(new Date(ms)).slice(0, 7);
}
export const isYm = (v) => typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

/** 売り場マスタなどの一覧から引き表を作る */
export function buildMaps({ salesAreas = [], brands = [], suppliers = [], categories = [], categoryGroups = [] } = {}) {
  return {
    areaById: new Map(salesAreas.map((a) => [str(a.id), a])),
    areaIdByName: new Map(salesAreas.filter((a) => str(a.name)).map((a) => [str(a.name), str(a.id)])),
    brandMap: new Map(brands.map((b) => [str(b.id), b])),
    supplierMap: new Map(suppliers.map((s) => [str(s.id), s])),
    categoryRateMap: new Map(categories.map((c) => [str(c.id), positiveRate(c.costRate)])),
    groupRateMap: new Map(categoryGroups.map((g) => [str(g.id), positiveRate(g.costRate)])),
  };
}

export function areaNameOf(areaId, maps) {
  return SPECIAL_AREA_NAMES[areaId] || str(maps.areaById.get(areaId)?.name) || "売り場未設定";
}

/** 今の原価（税抜・1個）。在高確認（src/features/inventory/services/stocktakeValuation.js）と同じ順。null = 決まらない */
export function currentUnitCostExcl(product, unitPrice, maps) {
  const direct = Number(product?.costTaxExcluded);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const brand = product?.brandId ? maps.brandMap.get(str(product.brandId)) : null;
  const supplier = brand?.supplierId ? maps.supplierMap.get(str(brand.supplierId)) : null;
  let rate = positiveRate(product?.supplierCostRate) ?? positiveRate(brand?.defaultCostRate) ?? positiveRate(supplier?.defaultCostRate);
  if (rate == null && product?.categoryId) rate = maps.categoryRateMap.get(str(product.categoryId)) ?? null;
  if (rate == null && product?.categoryGroupId) rate = maps.groupRateMap.get(str(product.categoryGroupId)) ?? null;
  if (rate == null && product?.salesAreaId) rate = positiveRate(maps.areaById.get(str(product.salesAreaId))?.costRate);
  if (rate != null && Number.isFinite(unitPrice)) return (unitPrice * Math.min(100, rate)) / 100;
  return null;
}

const quantityOf = (p) => Number(p?.inventoryQuantity ?? p?.quantity ?? 0) || 0;

/**
 * 今の在庫数から、asOfMs 以降の入出庫（stockMovements の増減 quantity）を差し引いて、asOfMs 時点の数に戻す。
 * @returns Map<productId, quantity>
 */
export function rollbackQuantities(products, movements, asOfMs) {
  const out = new Map(products.map((p) => [str(p.id), quantityOf(p)]));
  for (const m of movements || []) {
    const id = str(m.productId).replace(/^product:/, "");
    if (!id || !out.has(id)) continue;
    if (!(num(m.createdAtMs) >= asOfMs)) continue;
    // 前後の数があればその差を正とする（quantity が増減でない種類があっても狂わないように）
    const delta = hasNumber(m.beforeQuantity) && hasNumber(m.afterQuantity)
      ? Number(m.afterQuantity) - Number(m.beforeQuantity)
      : num(m.quantity);
    out.set(id, out.get(id) - delta);
  }
  return out;
}

const emptyStock = () => ({ qty: 0, retail: 0, cost: 0, itemCount: 0, noCostItems: 0 });

/**
 * 月末の在高を売り場ごとに。quantities を渡すとその数で数える（巻き戻した数）。金額は円に丸める。
 * @returns { areas: { [areaId]: {name, qty, retail, cost, itemCount, noCostItems} }, total }
 */
export function summarizeEndStock(products, maps, quantities = null) {
  const areas = {};
  const total = emptyStock();
  for (const p of products) {
    if (!p || p.inventoryUnmanaged === true || p.isArchived === true) continue;
    const qty = quantities ? num(quantities.get(str(p.id))) : quantityOf(p);
    if (!(qty > 0)) continue; // マイナス在庫は在高に含めない（在高確認と同じ）
    const unitPrice = Number(p.priceTaxExcluded ?? p.price ?? 0) || 0;
    const unitCost = currentUnitCostExcl(p, unitPrice, maps);
    const areaId = str(p.salesAreaId) || NO_AREA_ID;
    const a = areas[areaId] || (areas[areaId] = { name: areaNameOf(areaId, maps), ...emptyStock() });
    for (const agg of [a, total]) {
      agg.qty += qty;
      agg.retail += unitPrice * qty;
      agg.cost += unitCost === null ? 0 : unitCost * qty;
      agg.itemCount += 1;
      if (unitCost === null) agg.noCostItems += 1;
    }
  }
  const round = (o) => ({ ...o, retail: Math.round(o.retail), cost: Math.round(o.cost) });
  return { areas: Object.fromEntries(Object.entries(areas).map(([k, v]) => [k, round(v)])), total: round(total) };
}

const lineInTax = (it) => {
  const direct = it?.totalPrice ?? it?.salesTaxIncludedAmount ?? it?.taxIncludedAmount;
  if (hasNumber(direct)) return Number(direct);
  return num(it?.unitPrice ?? it?.price) * (num(it?.quantity) || 1);
};
const lineExTax = (it) => {
  if (hasNumber(it?.salesTaxExcludedAmount)) return Number(it.salesTaxExcludedAmount);
  const rate = hasNumber(it?.salesTaxRate) ? Number(it.salesTaxRate) : hasNumber(it?.taxRate) ? Number(it.taxRate) : 10;
  return lineInTax(it) / (1 + rate / 100);
};

/** 会計の明細の売り場。productById は Map(productId → {salesAreaId}) */
export function resolveSaleArea(item, maps, productById) {
  const direct = str(item?.salesAreaId);
  if (direct) return direct;
  const byName = maps.areaIdByName.get(str(item?.salesAreaName));
  if (byName) return byName;
  const productId = str(item?.productId).replace(/^product:/, "");
  if (productId) return str(productById?.get(productId)?.salesAreaId) || NO_AREA_ID;
  return MENU_AREA_ID;
}

const emptyFlow = () => ({ sales: 0, salesInTax: 0, cogs: 0, costedSales: 0, noCostSales: 0, qty: 0, stockIn: 0, stockInUnknown: 0 });

/**
 * 月の売上・原価（売り場ごと）。
 * @param transactions POS の会計（isPaid:false・支払方法の付替えは除く。締め後の返品・取消のマイナス伝票は含める）
 * @param ecOrders Shopify の注文（取消・未払いは除く。返金は注文の比で差し引く）
 * @param ecProductOf (line) => productId | ''（ネットの明細を商品に結ぶ）
 */
export function summarizeSales({ transactions = [], ecOrders = [], maps, productById, ecProductOf = () => "" }) {
  const areas = {};
  const at = (areaId) => areas[areaId] || (areas[areaId] = emptyFlow());
  for (const tx of transactions) {
    if (!tx || tx.isPaid === false || tx.isMethodAdjustment === true) continue;
    const items = Array.isArray(tx.items) ? tx.items : [];
    if (items.length === 0) continue;
    const gross = items.reduce((s, it) => s + lineInTax(it), 0);
    const net = num(tx.totalAmount ?? tx.totalPrice) + num(tx.settlementAdjustmentTotal);
    const ratio = gross !== 0 ? net / gross : 0;
    for (const it of items) {
      const a = at(resolveSaleArea(it, maps, productById));
      const exTax = lineExTax(it) * ratio;
      a.sales += exTax;
      a.salesInTax += lineInTax(it) * ratio;
      a.qty += num(it.quantity);
      if (hasNumber(it.costPrice) && (hasNumber(it.costTaxExcludedAmount) || hasNumber(it.costTaxIncludedAmount))) {
        a.cogs += num(it.costTaxExcludedAmount ?? it.costTaxIncludedAmount);
        a.costedSales += exTax;
      } else {
        a.noCostSales += exTax;
      }
    }
  }
  for (const o of ecOrders) {
    if (!o || o.isCancelled === true || o.isPaid !== true) continue;
    const items = Array.isArray(o.items) ? o.items : [];
    const total = num(o.totalAmount) - num(o.totalRefunded);
    const gross = items.reduce((s, it) => s + lineInTax(it), 0);
    if (gross === 0 || total === 0) continue;
    const ratio = total / gross;
    for (const it of items) {
      const productId = str(ecProductOf(it));
      const product = productId ? productById?.get(productId) : null;
      const areaId = product ? str(product.salesAreaId) || NO_AREA_ID : EC_AREA_ID;
      const a = at(areaId);
      const inTax = lineInTax(it) * ratio;
      const rate = hasNumber(product?.taxRate) ? Number(product.taxRate) : 10;
      const exTax = inTax / (1 + rate / 100);
      a.sales += exTax;
      a.salesInTax += inTax;
      a.qty += num(it.quantity);
      // ネットの明細には原価の控えが無いので、今の原価で出す（決まらなければ原価なし売上）
      const unitPrice = Number(product?.priceTaxExcluded ?? product?.price ?? NaN);
      const unitCost = product ? currentUnitCostExcl(product, unitPrice, maps) : null;
      if (unitCost !== null && Number.isFinite(unitCost)) {
        a.cogs += unitCost * num(it.quantity);
        a.costedSales += exTax;
      } else {
        a.noCostSales += exTax;
      }
    }
  }
  return areas;
}

/** 入庫（stockInMonths.summarizeStockIns の1か月分）を売り場ごとに足す */
export function addStockIns(areas, stockInMonth, maps, productAreaFallback = NO_AREA_ID) {
  for (const row of stockInMonth?.rows || []) {
    const id = str(row.areaId) || productAreaFallback;
    const a = areas[id] || (areas[id] = emptyFlow());
    a.stockIn += num(row.amount);
  }
  if (num(stockInMonth?.unknownCount) > 0) {
    // 原価不明の入庫は売り場が分からない形で届くので、件数だけ合計に載せる
    areas.__unknownStockIns = num(stockInMonth.unknownCount);
  }
  return areas;
}

/** 丸めて名前を付け、合計を足す */
export function finalizeFlow(areas, maps) {
  const unknownStockIns = num(areas.__unknownStockIns);
  const out = {};
  const total = emptyFlow();
  for (const [id, a] of Object.entries(areas)) {
    if (id.startsWith("__") && !SPECIAL_AREA_NAMES[id]) continue;
    const row = { name: areaNameOf(id, maps) };
    for (const k of Object.keys(emptyFlow())) {
      row[k] = k === "qty" ? a[k] : Math.round(a[k]);
      total[k] += row[k];
    }
    if (Object.keys(emptyFlow()).some((k) => row[k] !== 0)) out[id] = row;
  }
  return { areas: out, total, unknownStockIns };
}

/**
 * 棚の期首・期末から出す粗利（売り場ごと）。売上 −（期首在高＋入庫 − 期末在高）。どれかが無ければ null。
 * flow / opening / closing は上の形（opening = 前月の endStock）。
 */
export function shelfGrossProfit(flowRow, openingRow, closingRow) {
  if (!flowRow && !openingRow && !closingRow) return null;
  const sales = num(flowRow?.sales);
  const cogs = num(openingRow?.cost) + num(flowRow?.stockIn) - num(closingRow?.cost);
  return { sales, cogs, gross: sales - cogs };
}

/** 月の doc を古くなったら作り直すか（月が終わって3日たつまでは1時間ごと、それ以降は作った後なら使う） */
export function flowIsFresh(flow, ym, now = Date.now()) {
  if (!flow || !Number.isFinite(Number(flow.computedAtMs))) return false;
  const settleMs = monthStartMs(nextYm(ym)) + 3 * 86400000;
  if (Number(flow.computedAtMs) >= settleMs) return true;
  return now - Number(flow.computedAtMs) < 60 * 60 * 1000;
}

/** Core からの依頼 { tenantId, spaceIds: [..], months: ['YYYY-MM'..] } を確かめる */
export function parseAreaMonthlyRequest(body) {
  const b = body && typeof body === "object" ? body : {};
  const tenantId = str(b.tenantId);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(tenantId)) return null;
  const spaceIds = [...new Set((Array.isArray(b.spaceIds) ? b.spaceIds : []).map(str).filter((s) => /^[A-Za-z0-9_-]{1,128}$/.test(s)))].slice(0, 50);
  const months = [...new Set((Array.isArray(b.months) ? b.months : []).filter(isYm))].sort().slice(-25);
  if (spaceIds.length === 0 || months.length === 0) return null;
  return { tenantId, spaceIds, months };
}
