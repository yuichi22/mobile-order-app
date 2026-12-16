// productMetrics.js
// 商品ランキング・ABC分析の「並べ替えの基準」と原価率・粗利（2026-12-16）。
// - 基準は 数量(count)・売上(sales)・粗利(gross) の3つ。ランキングの順位も ABC のランクもこの基準で決める
// - 原価・粗利は「原価が登録済みの明細」だけで積む（日計・分析の粗利と同じ基準）。
//   原価率 = 原価(税抜) / 原価登録済みの売上(税抜)。原価が1件も無い商品は null（画面は「—」）
// ポータル（suomi-admin）の分析も同じ規則で並べる（getPosAnalyticsForCore が返す商品の数字をここと同じ形にしている）。

export const PRODUCT_METRICS = [
  { key: 'count', label: '数量' },
  { key: 'sales', label: '売上' },
  { key: 'gross', label: '粗利' }
];

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** 明細1行を商品の集計に足す。stats は { count, sales, salesExcl, cost, gross, trackedSales } */
export const addItemToProductStats = (stats, { quantity, total, item }) => {
  stats.count += quantity;
  stats.sales += total;
  const hasCost = item?.costPrice !== null && item?.costPrice !== undefined
    && item?.costPrice !== '' && Number.isFinite(Number(item.costPrice));
  if (hasCost) {
    const sExcl = num(item.salesTaxExcludedAmount ?? item.totalPrice ?? total);
    const cExcl = num(item.costTaxExcludedAmount ?? item.costTaxIncludedAmount ?? 0);
    const gExcl = num(item.grossProfitTaxExcluded ?? (sExcl - cExcl));
    stats.cost += cExcl;
    stats.gross += gExcl;
    stats.trackedSales += sExcl;
  }
  return stats;
};

export const emptyProductStats = () => ({ count: 0, sales: 0, cost: 0, gross: 0, trackedSales: 0 });

/** 原価率（%・小数1桁）。原価の記録が無ければ null */
export const costRateOf = (item) => (num(item?.trackedSales) > 0
  ? Math.round((num(item.cost) / num(item.trackedSales)) * 1000) / 10
  : null);

export const metricValue = (item, metric) => {
  if (metric === 'count') return num(item?.count);
  if (metric === 'gross') return num(item?.gross);
  return num(item?.sales);
};

/** 基準で並べる（同じ値は売上→名前の順） */
export const sortProducts = (items, metric = 'sales') => [...(items || [])].sort((a, b) =>
  metricValue(b, metric) - metricValue(a, metric)
  || num(b.sales) - num(a.sales)
  || String(a.name).localeCompare(String(b.name), 'ja'));

/**
 * ABC分析。基準の値を大きい順に積み上げ、累計構成比が a% まで=A、b% まで=B、残り=C。
 * 粗利がマイナス・0 の商品は積み上げに入れず C（構成比 0）。
 */
export const buildAbcAnalysis = (items, { metric = 'sales', thresholds = { a: 70, b: 90 } } = {}) => {
  const sorted = sortProducts(items, metric);
  const total = sorted.reduce((sum, item) => sum + Math.max(0, metricValue(item, metric)), 0);
  let cumulative = 0;
  const abcItems = sorted.map((item) => {
    const value = Math.max(0, metricValue(item, metric));
    cumulative += value;
    const percentage = total > 0 ? (cumulative / total) * 100 : 0;
    let rank = 'C';
    if (value > 0 && percentage <= thresholds.a) rank = 'A';
    else if (value > 0 && percentage <= thresholds.b) rank = 'B';
    // 先頭の1商品だけで a% を超えるときも A にする（主力が1つも無い表にしない）
    if (value > 0 && cumulative === value && rank === 'C' && total > 0) rank = 'A';
    return { ...item, value, share: total > 0 ? (value / total) * 100 : 0, cumulativeValue: cumulative, percentage, rank, costRate: costRateOf(item) };
  });
  const summary = {
    A: { count: 0, sales: 0, value: 0, gross: 0, items: [] },
    B: { count: 0, sales: 0, value: 0, gross: 0, items: [] },
    C: { count: 0, sales: 0, value: 0, gross: 0, items: [] }
  };
  abcItems.forEach((item) => {
    const s = summary[item.rank];
    s.count += 1;
    s.sales += num(item.sales);
    s.value += item.value;
    s.gross += num(item.gross);
    s.items.push(item);
  });
  return { metric, items: abcItems, summary, totalValue: total, totalSales: abcItems.reduce((a, i) => a + num(i.sales), 0) };
};
