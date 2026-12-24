// 在庫管理 → 在高確認 / 長期在庫。
// 売り場ごとの在高を出し、売り場を押すとブランドが在高の多い順に、ブランドを押すと商品が並ぶ。
// 集計は inventoryOverview.js(純粋関数)。読み込みは在庫1以上の商品だけ(押したときに1回)。
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import LoadingSpinner from '../../../../shared/components/feedback/LoadingSpinner';
import SearchField from '../../../../shared/components/SearchField';
import { loadInventoryOverviewData } from '../../../inventory/services/inventoryOverviewDataService';
import { NO_AREA_ID, summarizeCurrentStock, summarizeLongTermStock } from '../../../inventory/services/inventoryOverview';

const yen = (value) => `¥${Math.round(Number(value) || 0).toLocaleString()}`;
const num = (value) => Math.round(Number(value) || 0).toLocaleString();
const dateText = (ms) => {
  if (!ms) return '-';
  const d = new Date(ms);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
};
const timeText = (ms) => (ms ? new Date(ms).toLocaleString('ja-JP', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');

const csvEscape = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
const downloadCsv = (lines, filename) => {
  const content = lines.map((cols) => cols.map(csvEscape).join(',')).join('\r\n');
  const blob = new Blob([`\uFEFF${content}`], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
};
const todayStamp = () => {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
};

const SORT_OPTIONS = [
  { id: 'retail', label: '上代の多い順' },
  { id: 'cost', label: '原価の多い順' }
];
const DAY_OPTIONS = [60, 90, 180, 365];
const PRODUCT_ROW_LIMIT = 200;

// 在庫データの読み込み(両タブ共通・開いたときに1回、「読み込み直す」で更新)。
const LOAD_ERROR = '在庫を読み込めませんでした。通信を確かめて、もう一度「読み込み直す」を押してください。';
const useInventoryOverviewData = (storeId) => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(Boolean(storeId));
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    if (!storeId) return undefined;
    let alive = true;
    loadInventoryOverviewData(storeId)
      .then((result) => { if (alive) { setData(result); setError(''); } })
      .catch((e) => {
        console.error('[InventoryOverview] load failed', e);
        if (alive) setError(LOAD_ERROR);
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [storeId, reloadKey]);
  const reload = useCallback(() => {
    setLoading(true);
    setReloadKey((k) => k + 1);
  }, []);
  return { data, loading, error, reload };
};

const Chip = ({ active, onClick, children }) => (
  <button
    type="button"
    onClick={onClick}
    className={`inline-flex h-10 items-center rounded-full px-4 text-xs font-black transition ${
      active ? 'bg-ui text-white shadow-sm' : 'border-2 border-gray-200 bg-white text-gray-700 hover:border-gray-300'
    }`}
  >
    {children}
  </button>
);

const textMatcher = (text) => {
  const q = text.trim().toLowerCase();
  if (!q) return null;
  const hit = (s) => String(s || '').toLowerCase().includes(q);
  return (row) => hit(row.name) || hit(row.sku) || hit(row.barcode) || hit(row.brandName) || hit(row.areaName);
};

// 売り場 → ブランド → 商品 の表。
const StockTree = ({ summary, showIdle }) => {
  const [openAreas, setOpenAreas] = useState(() => new Set());
  const [openBrands, setOpenBrands] = useState(() => new Set());
  const toggle = (setter, key) => setter((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  if (!summary.areas.length) {
    return <p className="py-6 text-center text-sm font-bold text-gray-500">該当する在庫はありません。</p>;
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-sm">
        <thead>
          <tr className="border-b-2 border-gray-100 text-xs font-black text-gray-500">
            <th className="py-2 text-left">売り場 / ブランド</th>
            <th className="py-2 text-right">商品数</th>
            <th className="py-2 text-right">点数</th>
            <th className="py-2 text-right">上代（税抜）</th>
            <th className="py-2 text-right">原価（税抜）</th>
            {showIdle ? <th className="py-2 text-right">最終販売</th> : null}
          </tr>
        </thead>
        <tbody>
          {summary.areas.map((area) => {
            const areaOpen = openAreas.has(area.areaId);
            return (
              <React.Fragment key={area.areaId}>
                <tr
                  className="cursor-pointer border-b border-gray-100 font-black text-gray-900 hover:bg-gray-50"
                  onClick={() => toggle(setOpenAreas, area.areaId)}
                >
                  <td className="py-3 text-left">
                    <span className="inline-flex items-center gap-1.5">
                      {areaOpen ? <ChevronDown size={16} strokeWidth={1.5} /> : <ChevronRight size={16} strokeWidth={1.5} />}
                      {area.name}
                      <span className="text-xs font-bold text-gray-500">{area.brands.length}ブランド</span>
                    </span>
                  </td>
                  <td className="py-3 text-right tabular-nums">{num(area.itemCount)}</td>
                  <td className="py-3 text-right tabular-nums">{num(area.qty)}</td>
                  <td className="py-3 text-right tabular-nums">{yen(area.retail)}</td>
                  <td className="py-3 text-right tabular-nums">{yen(area.cost)}</td>
                  {showIdle ? <td /> : null}
                </tr>
                {areaOpen ? area.brands.map((brand) => {
                  const brandKey = `${area.areaId}::${brand.brandId}`;
                  const brandOpen = openBrands.has(brandKey);
                  return (
                    <React.Fragment key={brandKey}>
                      <tr
                        className="cursor-pointer border-b border-gray-50 font-bold text-gray-700 hover:bg-gray-50"
                        onClick={() => toggle(setOpenBrands, brandKey)}
                      >
                        <td className="py-2 pl-7 text-left">
                          <span className="inline-flex items-center gap-1.5">
                            {brandOpen ? <ChevronDown size={14} strokeWidth={1.5} /> : <ChevronRight size={14} strokeWidth={1.5} />}
                            {brand.name}
                            {brand.noCostItems ? <span className="text-[11px] font-bold text-ui">原価不明 {brand.noCostItems}件</span> : null}
                          </span>
                        </td>
                        <td className="py-2 text-right tabular-nums">{num(brand.itemCount)}</td>
                        <td className="py-2 text-right tabular-nums">{num(brand.qty)}</td>
                        <td className="py-2 text-right tabular-nums">{yen(brand.retail)}</td>
                        <td className="py-2 text-right tabular-nums">{yen(brand.cost)}</td>
                        {showIdle ? <td /> : null}
                      </tr>
                      {brandOpen ? (
                        <>
                          {brand.rows.slice(0, PRODUCT_ROW_LIMIT).map((row) => (
                            <tr key={row.productId} className="border-b border-gray-50 text-xs font-bold text-gray-500">
                              <td className="py-1.5 pl-14 text-left text-gray-700">
                                {row.name}
                                {[row.colorName, row.size].filter(Boolean).length ? ` ${[row.colorName, row.size].filter(Boolean).join(' / ')}` : ''}
                                <span className="ml-2 text-gray-500 tabular-nums">{row.sku || row.barcode}</span>
                              </td>
                              <td />
                              <td className="py-1.5 text-right tabular-nums">{num(row.qty)}</td>
                              <td className="py-1.5 text-right tabular-nums">{yen(row.retail)}</td>
                              <td className="py-1.5 text-right tabular-nums">{row.noCost ? '原価不明' : yen(row.cost)}</td>
                              {showIdle ? (
                                <td className="py-1.5 text-right tabular-nums">
                                  {row.lastSoldMs ? dateText(row.lastSoldMs) : '販売なし'}
                                  <span className="ml-1 text-gray-500">({num(row.idleDays)}日)</span>
                                </td>
                              ) : null}
                            </tr>
                          ))}
                          {brand.rows.length > PRODUCT_ROW_LIMIT ? (
                            <tr><td colSpan={showIdle ? 6 : 5} className="py-1.5 pl-14 text-xs font-bold text-gray-500">ほか {num(brand.rows.length - PRODUCT_ROW_LIMIT)} 商品（CSV で全件を出せます）</td></tr>
                          ) : null}
                        </>
                      ) : null}
                    </React.Fragment>
                  );
                }) : null}
              </React.Fragment>
            );
          })}
          <tr className="border-t-2 border-gray-200 font-black text-gray-900">
            <td className="py-3 text-left">合計</td>
            <td className="py-3 text-right tabular-nums">{num(summary.total.itemCount)}</td>
            <td className="py-3 text-right tabular-nums">{num(summary.total.qty)}</td>
            <td className="py-3 text-right tabular-nums">{yen(summary.total.retail)}</td>
            <td className="py-3 text-right tabular-nums">{yen(summary.total.cost)}</td>
            {showIdle ? <td /> : null}
          </tr>
        </tbody>
      </table>
    </div>
  );
};

const PanelHeader = ({ title, description, loading, loadedAt, onReload }) => (
  <div className="flex flex-wrap items-start justify-between gap-3">
    <div>
      <p className="text-sm font-black text-gray-900">{title}</p>
      <p className="mt-1 text-xs font-bold leading-relaxed text-gray-500">{description}</p>
    </div>
    <button
      type="button"
      onClick={onReload}
      disabled={loading}
      className="inline-flex h-11 items-center justify-center gap-2 rounded-2xl bg-gray-100 px-4 text-xs font-black text-gray-700 transition hover:bg-gray-200 disabled:opacity-50"
    >
      {loading ? <LoadingSpinner size={14} /> : <RefreshCw size={14} strokeWidth={1.5} />}
      読み込み直す{loadedAt ? `（${timeText(loadedAt)}）` : ''}
    </button>
  </div>
);

const brandLevelCsv = (summary) => {
  const lines = [['売り場', 'ブランド', '商品数', '点数', '上代合計(税抜)', '原価合計(税抜)', '原価不明件数']];
  summary.areas.forEach((area) => {
    lines.push([area.name, '(売り場計)', area.itemCount, area.qty, Math.round(area.retail), Math.round(area.cost), area.noCostItems]);
    area.brands.forEach((b) => lines.push([area.name, b.name, b.itemCount, b.qty, Math.round(b.retail), Math.round(b.cost), b.noCostItems]));
  });
  lines.push(['合計', '', summary.total.itemCount, summary.total.qty, Math.round(summary.total.retail), Math.round(summary.total.cost), summary.total.noCostItems]);
  return lines;
};

const productLevelCsv = (summary) => {
  const lines = [['売り場', 'ブランド', '商品名', 'カラー', 'サイズ', '品番', 'バーコード', '在庫数', '売価(税抜)', '上代合計(税抜)', '原価合計(税抜)', '最終販売日', '最終入庫日', '登録日', '動きのない日数']];
  summary.areas.forEach((area) => area.brands.forEach((b) => b.rows.forEach((r) => lines.push([
    area.name, b.name, r.name, r.colorName, r.size, r.sku, r.barcode, r.qty, Math.round(r.unitPrice),
    Math.round(r.retail), r.noCost ? '' : Math.round(r.cost),
    r.lastSoldMs ? dateText(r.lastSoldMs) : '', r.lastStockInMs ? dateText(r.lastStockInMs) : '', r.createdMs ? dateText(r.createdMs) : '',
    r.idleDays ?? ''
  ]))));
  return lines;
};

const CsvButton = ({ onClick, children = 'CSVを保存' }) => (
  <button
    type="button"
    onClick={onClick}
    className="inline-flex h-10 items-center justify-center gap-2 rounded-2xl bg-gray-900 px-4 text-xs font-black text-white shadow-sm transition hover:bg-gray-700"
  >
    {children}
  </button>
);

// 検索語で商品を絞る(売り場・ブランドは絞った商品で組み直す)。
const useFilteredProducts = (data, text) => useMemo(() => {
  if (!data) return null;
  const match = textMatcher(text);
  if (!match) return data.products;
  return data.products.filter((p) => match({
    name: p.name || p.productGroupName,
    sku: p.sku || p.productCode,
    barcode: p.barcode,
    brandName: data.maps.brandMap.get(String(p.brandId || ''))?.name || p.brandName,
    areaName: data.maps.areaNameMap.get(String(p.salesAreaId || '')) || p.salesAreaName
  }));
}, [data, text]);

export const StockValuePanel = ({ storeId, onOpenSalesAreas = null }) => {
  const { data, loading, error, reload } = useInventoryOverviewData(storeId);
  const [sortKey, setSortKey] = useState('retail');
  const [text, setText] = useState('');
  const products = useFilteredProducts(data, text);
  const summary = useMemo(
    () => (products ? summarizeCurrentStock(products, data.maps, { sortKey }) : null),
    [products, data, sortKey]
  );
  // 原価不明の商品がある売り場のうち、売り場の原価率(掛け率)が空のところ。
  // 売り場の原価率は原価の最後の受け皿なので、ここが入れば原価不明はほぼ無くなる。
  const areasWithoutRate = useMemo(() => {
    if (!summary || !data?.maps) return [];
    return summary.areas.filter((area) => (
      area.areaId !== NO_AREA_ID
      && Number(area.noCostItems || 0) > 0
      && !data.maps.areaRateMap.get(String(area.areaId))
    ));
  }, [summary, data]);

  return (
    <div className="rounded-3xl border border-gray-200 bg-white p-6">
      <PanelHeader
        title="在高確認（売り場別・税抜）"
        description="いまの在庫を売り場ごとに集計します。売り場を押すとブランドが在高の多い順に、ブランドを押すと商品が並びます。原価は現在の原価（商品原価 > 掛け率 > ブランド > 仕入先 > カテゴリー > カテゴリーグループ > 売り場）で計算します。"
        loading={loading}
        loadedAt={data?.loadedAt}
        onReload={reload}
      />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {SORT_OPTIONS.map((opt) => (
          <Chip key={opt.id} active={sortKey === opt.id} onClick={() => setSortKey(opt.id)}>{opt.label}</Chip>
        ))}
        <SearchField value={text} onChange={setText} placeholder="商品名・品番・ブランドで絞り込む" className="min-w-[240px] flex-1" />
      </div>
      {error ? <p className="mt-3 text-xs font-bold text-red-500">{error}</p> : null}
      {!summary && loading ? <div className="flex justify-center py-10"><LoadingSpinner size={24} /></div> : null}
      {summary ? (
        <div className="mt-4">
          <StockTree key={`${sortKey}:${text}`} summary={summary} showIdle={false} />
          {summary.total.noCostItems > 0 ? (
            <div className="mt-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3">
              <p className="text-xs font-black leading-relaxed text-amber-800">
                原価（掛け率）が未設定の商品が {num(summary.total.noCostItems)} 件あり、その分の原価は0で集計しています。
              </p>
              {areasWithoutRate.length > 0 ? (
                <>
                  <p className="mt-1 text-xs font-bold leading-relaxed text-amber-700">
                    原価率が未設定の売り場：{areasWithoutRate.map((area) => `${area.name}（${num(area.noCostItems)}件）`).join('、')}
                  </p>
                  <p className="mt-1 text-[11px] font-bold leading-relaxed text-amber-700">
                    売り場の原価率を入れると、商品・ブランド・仕入先に掛け率が無い商品も原価が出ます。
                  </p>
                  {onOpenSalesAreas ? (
                    <button
                      type="button"
                      onClick={onOpenSalesAreas}
                      className="mt-2 inline-flex min-h-[40px] items-center justify-center rounded-xl border-2 border-amber-300 bg-white px-4 text-xs font-black text-amber-800 hover:border-amber-400"
                    >
                      売場の原価率を設定する
                    </button>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            <CsvButton onClick={() => downloadCsv(productLevelCsv(summary), `stock_items_${storeId}_${todayStamp()}.csv`)}>商品ごとのCSV</CsvButton>
            <CsvButton onClick={() => downloadCsv(brandLevelCsv(summary), `stock_value_${storeId}_${todayStamp()}.csv`)} />
          </div>
        </div>
      ) : null}
    </div>
  );
};

export const LongTermStockPanel = ({ storeId }) => {
  const { data, loading, error, reload } = useInventoryOverviewData(storeId);
  const [sortKey, setSortKey] = useState('retail');
  const [minDays, setMinDays] = useState(90);
  const [text, setText] = useState('');
  const products = useFilteredProducts(data, text);
  const summary = useMemo(
    () => (products ? summarizeLongTermStock(products, data.maps, { sortKey, minDays }) : null),
    [products, data, sortKey, minDays]
  );
  const share = summary && summary.stockTotal.retail > 0 ? Math.round((summary.total.retail / summary.stockTotal.retail) * 1000) / 10 : 0;

  return (
    <div className="rounded-3xl border border-gray-200 bg-white p-6">
      <PanelHeader
        title="長期在庫（売り場別・税抜）"
        description="最後に売れた日・最後に入庫した日の新しい方から、選んだ日数以上動いていない在庫です（どちらも無い商品は登録日から数えます）。売れた日はレジ・注文レジの会計と、ネット（Shopify）で在庫が減った記録（11/30 以降）から取っています。"
        loading={loading}
        loadedAt={data?.loadedAt}
        onReload={reload}
      />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {DAY_OPTIONS.map((d) => (
          <Chip key={d} active={minDays === d} onClick={() => setMinDays(d)}>{d}日以上</Chip>
        ))}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {SORT_OPTIONS.map((opt) => (
          <Chip key={opt.id} active={sortKey === opt.id} onClick={() => setSortKey(opt.id)}>{opt.label}</Chip>
        ))}
        <SearchField value={text} onChange={setText} placeholder="商品名・品番・ブランドで絞り込む" className="min-w-[240px] flex-1" />
      </div>
      {error ? <p className="mt-3 text-xs font-bold text-red-500">{error}</p> : null}
      {!summary && loading ? <div className="flex justify-center py-10"><LoadingSpinner size={24} /></div> : null}
      {summary ? (
        <div className="mt-4">
          <p className="mb-3 text-xs font-bold text-gray-700">
            在庫全体（上代 {yen(summary.stockTotal.retail)}）のうち、{minDays}日以上動いていない在庫は
            <span className="font-black text-gray-900 tabular-nums"> {yen(summary.total.retail)}（{share}%）</span>です。
          </p>
          <StockTree key={`${sortKey}:${minDays}:${text}`} summary={summary} showIdle />
          <div className="mt-3 flex justify-end">
            <CsvButton onClick={() => downloadCsv(productLevelCsv(summary), `long_term_stock_${minDays}d_${storeId}_${todayStamp()}.csv`)} />
          </div>
        </div>
      ) : null}
    </div>
  );
};
