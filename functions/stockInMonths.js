// stockInMonths.js
// 入庫(stockIns)を「月 × 売り場 × ブランド」の仕入れ額(税抜)にまとめる純粋関数。
// 資金繰りの「仕入れ予算」の表に、実際に入庫した額を出すために送る（cashflowSync.js の sendStockInMonths）。
// Firestore には触れない。読み込みは呼び出し側がまとめて行い、ここへ Map で渡す。
//
// 単価(税抜)の決め方は buildStockInPayload と同じ順:
//   入庫ロットの原価(costLayers/{stockInId}) → 商品の原価 → 掛け率(商品 > ブランド > 仕入先 > 売り場) × 税抜定価
//   どれも 0 以下・未設定なら「原価不明」として数だけ数える
// 売り場は商品の売り場、無ければブランドのデフォルト売り場。ブランドは商品のブランド。どちらも無ければ空文字

const toNum = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const positive = (v) => {
  const n = toNum(v);
  return n !== null && n > 0 ? n : null;
};
const str = (v) => String(v ?? "").trim();

/** 商品の今の原価(税抜)。原価が無ければ掛け率 × 税抜定価。出せなければ null */
export function currentUnitCost(product, brand, supplier, area, group = null, category = null) {
  const taxRate = toNum(product?.taxRate) ?? 10;
  const excl = positive(product?.costTaxExcluded);
  if (excl !== null) return Math.round(excl);
  const incl = positive(product?.costTaxIncluded);
  if (incl !== null) return Math.round(incl / (1 + taxRate / 100));
  const rate =
    positive(product?.supplierCostRate) ??
    positive(brand?.defaultCostRate) ??
    positive(supplier?.defaultCostRate) ??
    positive(category?.costRate) ??
    positive(group?.costRate) ??
    positive(area?.costRate);
  if (rate === null) return null;
  const price =
    positive(product?.priceTaxExcluded) ??
    (positive(product?.priceTaxIncluded) !== null ? Math.round(positive(product.priceTaxIncluded) / (1 + taxRate / 100)) : null);
  return price === null ? null : Math.round((price * Math.min(rate, 100)) / 100);
}

/**
 * @param stockIns [{ id, productId, quantity, month: 'YYYY-MM' }]（入庫のみ。type の絞り込みは呼び出し側）
 * @param ctx { products: Map, layers: Map<stockInId, layer>, brands: Map, suppliers: Map, areas: Map }
 * @returns [{ month, count, unknownCount, unknownQty, rows: [{ areaId, brandId, amount, qty }] }]（月の昇順・行は額の大きい順）
 */
export function summarizeStockIns(stockIns, ctx) {
  const months = new Map();
  for (const s of stockIns) {
    const qty = toNum(s.quantity);
    if (!s.month || qty === null || qty <= 0) continue;
    const productId = str(s.productId).replace(/^product:/, "");
    const product = ctx.products.get(productId) || {};
    const brandId = str(product.brandId);
    const brand = brandId ? ctx.brands.get(brandId) : null;
    const supplierId = str(product.supplierId) || str(brand?.supplierId);
    const areaId = str(product.salesAreaId) || str(brand?.defaultSalesAreaId);
    const unit =
      positive(ctx.layers.get(s.id)?.unitCostTaxExcluded) ??
      currentUnitCost(
        product,
        brand,
        supplierId ? ctx.suppliers.get(supplierId) : null,
        areaId ? ctx.areas.get(areaId) : null,
        str(product.categoryGroupId) && ctx.groups ? ctx.groups.get(str(product.categoryGroupId)) : null,
        str(product.categoryId) && ctx.categories ? ctx.categories.get(str(product.categoryId)) : null,
      );

    let m = months.get(s.month);
    if (!m) {
      m = { month: s.month, count: 0, unknownCount: 0, unknownQty: 0, rows: new Map() };
      months.set(s.month, m);
    }
    m.count += 1;
    if (unit === null) {
      m.unknownCount += 1;
      m.unknownQty += qty;
      continue;
    }
    const key = `${areaId}|${brandId}`;
    const row = m.rows.get(key) || { areaId, brandId, amount: 0, qty: 0 };
    row.amount += Math.round(unit * qty);
    row.qty += qty;
    m.rows.set(key, row);
  }
  return [...months.values()]
    .sort((a, b) => a.month.localeCompare(b.month))
    .map((m) => ({ ...m, rows: [...m.rows.values()].sort((a, b) => b.amount - a.amount) }));
}

/** 'YYYY-MM' から 'YYYY-MM' まで（両端を含む）の月の一覧 */
export function monthRange(from, to) {
  const out = [];
  let [y, mo] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  while (y < ty || (y === ty && mo <= tm)) {
    out.push(`${y}-${String(mo).padStart(2, "0")}`);
    mo += 1;
    if (mo > 12) {
      mo = 1;
      y += 1;
    }
    if (out.length > 120) break;
  }
  return out;
}
