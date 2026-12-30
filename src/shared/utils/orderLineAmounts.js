// ORDER レジの会計明細（同じ商品の注文行をまとめた1行）の売上・原価・粗利の金額を、
// 数量と単価から作り直す。
//
// 注文行は createPostpayOrder / createPrepayOrder が「その行の数量」で原価・粗利を入れている。
// レジは同じ商品の行を数量だけ足して1行にまとめるため、金額を作り直さないと最初の行の金額のままになる
// （数量選択で分けた行も元の数量の金額を持っている）。日計・分析は明細の金額をそのまま足すので、
// ここで単価×数量に揃える。2026-12-30
//
// details: まとめた注文行ごとの { quantity, unitCostTaxIncluded, unitCostTaxExcluded, unitCostTaxAmount, hasCost }

import { splitTaxIncludedAmount } from './tax';

const toNum = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

export const hasLineCost = (item) => (
  item?.costPrice !== null
  && item?.costPrice !== undefined
  && item?.costPrice !== ''
  && Number.isFinite(Number(item.costPrice))
);

// 注文行1つぶんの原価の単価（税込・税抜・税）。注文時のスナップに単価が無ければ null。
export const pickUnitCost = (item) => {
  if (!hasLineCost(item)) return null;
  const incl = toNum(item.unitCostTaxIncluded);
  const excl = toNum(item.unitCostTaxExcluded);
  if (incl === null && excl === null) return null;
  const inclValue = incl ?? excl;
  const exclValue = excl ?? incl;
  const tax = toNum(item.unitCostTaxAmount) ?? (inclValue - exclValue);
  return { incl: inclValue, excl: exclValue, tax };
};

export const rebuildOrderLineAmounts = (line, { details = [], roundingMode } = {}) => {
  if (!line) return line;
  const quantity = Math.max(Number(line.quantity) || 0, 0);
  const unitPrice = Number(line.unitPrice) || 0;
  const salesIncluded = unitPrice * quantity;
  const next = { ...line, taxIncludedAmount: salesIncluded };

  const salesRate = toNum(line.salesTaxRate);
  let salesExcluded = null;
  if (salesRate !== null) {
    const split = splitTaxIncludedAmount(salesIncluded, salesRate, roundingMode);
    salesExcluded = split.baseAmount;
    next.salesTaxIncludedAmount = salesIncluded;
    next.salesTaxExcludedAmount = split.baseAmount;
    next.salesTaxAmount = split.taxAmount;
  }

  if (!hasLineCost(line)) return next;

  // まとめた行ごとの単価×数量を足す。単価が取れない行が1つでもあれば作り直さない（元の金額のまま）。
  const sources = details.length > 0 ? details : [{ quantity, unitCost: pickUnitCost(line) }];
  let costIncl = 0;
  let costExcl = 0;
  let costTax = 0;
  for (const detail of sources) {
    const unit = detail.unitCost;
    if (!unit) return next;
    const qty = Math.max(Number(detail.quantity) || 0, 0);
    costIncl += unit.incl * qty;
    costExcl += unit.excl * qty;
    costTax += unit.tax * qty;
  }

  next.costTaxIncludedAmount = costIncl;
  next.costTaxExcludedAmount = costExcl;
  next.costTaxAmount = costTax;
  const salesIncl = salesIncluded;
  const salesExcl = salesExcluded ?? salesIncluded;
  next.grossProfitTaxIncluded = salesIncl - costIncl;
  next.grossProfitTaxExcluded = salesExcl - costExcl;
  next.grossProfitRate = salesIncl > 0
    ? Math.round(((salesIncl - costIncl) / salesIncl) * 1000) / 10
    : null;
  return next;
};
