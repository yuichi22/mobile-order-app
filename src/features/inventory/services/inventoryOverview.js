// 在庫管理の「在高確認」「長期在庫」の集計(Firestore 非依存の純粋関数)。
//
// 対象: 今の在庫が1以上の商品(在庫管理をしない商品・アーカイブ済みは除く)。マイナス在庫は在高に含めない。
// 上代 = 税抜売価 × 在庫数。原価 = 現在の原価(商品原価 > 商品掛け率 > ブランド > 仕入先 > 売り場、
// stocktakeValuation.resolveCurrentUnitCost と同じ)× 在庫数。決まらない商品は0円で「原価不明」に数える。
// 並びは 売り場 → ブランド → 商品 の3段。どの段も在高(sortKey: 'retail' | 'cost')が多い順。
import { positiveRate, resolveCurrentUnitCost } from './stocktakeValuation';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const NO_AREA_ID = 'salesarea_999';
export const NO_BRAND_ID = '__no_brand__';

export const toMillis = (value) => {
  if (!value) return 0;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (typeof value.seconds === 'number') return value.seconds * 1000;
  if (value instanceof Date) return value.getTime();
  const n = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(n) ? n : 0;
};

// 最後に売れた日(レジ・注文レジ・ネットの発送のうち一番新しいもの)。0 = 記録なし。
export const lastSoldMs = (product) => Math.max(
  toMillis(product.lastPosSoldAt),
  toMillis(product.lastOrderRegisterSoldAt),
  toMillis(product.lastShopifySoldAt)
);

// 長期在庫の基準日: 最後に売れた日と最後に入庫した日の新しい方。どちらも無ければ商品の登録日。
export const lastMovedMs = (product) => {
  const moved = Math.max(lastSoldMs(product), toMillis(product.lastStockInAt));
  return moved || toMillis(product.createdAt);
};

export const isCountableStock = (product) => (
  product
  && product.inventoryUnmanaged !== true
  && product.isArchived !== true
  && Number(product.inventoryQuantity ?? product.quantity ?? 0) > 0
);

export const buildLookupMaps = ({ brands = [], suppliers = [], salesAreas = [], categoryGroups = [], categories = [] }) => ({
  categoryRateMap: new Map(categories.map((c) => [String(c.id), positiveRate(c.costRate)])),
  groupRateMap: new Map(categoryGroups.map((g) => [String(g.id), positiveRate(g.costRate)])),
  brandMap: new Map(brands.map((b) => [String(b.id), b])),
  supplierMap: new Map(suppliers.map((s) => [String(s.id), s])),
  areaNameMap: new Map(salesAreas.map((a) => [String(a.id), a.name || a.id])),
  areaRateMap: new Map(salesAreas.map((a) => [String(a.id), positiveRate(a.costRate)]))
});

// 1商品の行(在高・長期在庫で共通)。
export const buildStockRow = (product, maps, now = Date.now()) => {
  const qty = Number(product.inventoryQuantity ?? product.quantity ?? 0);
  const unitPrice = Number(product.priceTaxExcluded ?? product.price ?? 0) || 0;
  const unitCost = resolveCurrentUnitCost(product, unitPrice, { taxMode: 'excluded', ...maps });
  const areaId = String(product.salesAreaId || NO_AREA_ID);
  const brandId = product.brandId ? String(product.brandId) : NO_BRAND_ID;
  const brand = product.brandId ? maps.brandMap.get(String(product.brandId)) : null;
  const movedMs = lastMovedMs(product);
  return {
    productId: product.id,
    name: product.name || product.productGroupName || '',
    sku: product.sku || product.productCode || '',
    barcode: product.barcode || '',
    size: product.size || '',
    colorName: product.colorName || '',
    areaId,
    areaName: maps.areaNameMap.get(areaId) || product.salesAreaName || '未設定',
    brandId,
    brandName: brand?.name || product.brandName || (brandId === NO_BRAND_ID ? 'ブランドなし' : '未設定'),
    qty,
    unitPrice,
    unitCost,
    retail: unitPrice * qty,
    cost: unitCost === null ? 0 : unitCost * qty,
    noCost: unitCost === null,
    lastSoldMs: lastSoldMs(product),
    lastStockInMs: toMillis(product.lastStockInAt),
    createdMs: toMillis(product.createdAt),
    movedMs,
    idleDays: movedMs ? Math.floor((now - movedMs) / DAY_MS) : null
  };
};

const emptyAgg = () => ({ qty: 0, retail: 0, cost: 0, itemCount: 0, noCostItems: 0 });
const addRow = (agg, row) => {
  agg.qty += row.qty;
  agg.retail += row.retail;
  agg.cost += row.cost;
  agg.itemCount += 1;
  if (row.noCost) agg.noCostItems += 1;
};

// rows を 売り場 → ブランド にまとめる。どの段も sortKey が多い順(同じなら名前順)。
export const groupStockRows = (rows, { sortKey = 'retail' } = {}) => {
  const byValue = (a, b) => (b[sortKey] - a[sortKey]) || String(a.name).localeCompare(String(b.name), 'ja');
  const areaMap = new Map();
  const total = emptyAgg();
  rows.forEach((row) => {
    if (!areaMap.has(row.areaId)) areaMap.set(row.areaId, { areaId: row.areaId, name: row.areaName, ...emptyAgg(), brandMap: new Map() });
    const area = areaMap.get(row.areaId);
    if (!area.brandMap.has(row.brandId)) area.brandMap.set(row.brandId, { brandId: row.brandId, name: row.brandName, ...emptyAgg(), rows: [] });
    const brand = area.brandMap.get(row.brandId);
    addRow(brand, row);
    brand.rows.push(row);
    addRow(area, row);
    addRow(total, row);
  });
  const areas = [...areaMap.values()].map(({ brandMap, ...area }) => ({
    ...area,
    brands: [...brandMap.values()]
      .map((brand) => ({ ...brand, rows: [...brand.rows].sort((a, b) => (b[sortKey] - a[sortKey]) || (b.qty - a.qty)) }))
      .sort(byValue)
  })).sort(byValue);
  return { areas, total };
};

// 在高確認: 今の在庫を 売り場 → ブランド で集計。
export const summarizeCurrentStock = (products, maps, { sortKey = 'retail', now = Date.now() } = {}) => {
  const rows = products.filter(isCountableStock).map((p) => buildStockRow(p, maps, now));
  return groupStockRows(rows, { sortKey });
};

// 長期在庫: 基準日(最後に売れた日・入庫日の新しい方)から minDays 日以上たった在庫。
export const summarizeLongTermStock = (products, maps, { minDays = 90, sortKey = 'retail', now = Date.now() } = {}) => {
  const allRows = products.filter(isCountableStock).map((p) => buildStockRow(p, maps, now));
  const rows = allRows.filter((row) => row.idleDays !== null && row.idleDays >= minDays);
  const grouped = groupStockRows(rows, { sortKey });
  const stockTotal = allRows.reduce((agg, row) => { addRow(agg, row); return agg; }, emptyAgg());
  return { ...grouped, stockTotal, unknownDateItems: allRows.filter((row) => row.idleDays === null).length };
};
