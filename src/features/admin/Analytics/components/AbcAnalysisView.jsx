import React, { useEffect, useMemo, useState } from 'react';
import ProductMetricTabs from './ProductMetricTabs';
import { buildAbcAnalysis, PRODUCT_METRICS } from '../utils/productMetrics';

const formatCurrency = (value) => `¥${(Number(value) || 0).toLocaleString()}`;

// 長期間で商品が大量になってもDOMが膨らまないよう、段階表示する初期件数。
const PAGE_STEP = 100;

const RANK_META = {
  A: {
    title: '主力商品',
    summary: '売上を維持しながら、いちばん強く伸ばしたい商品です。',
    action: '維持',
    cardClassName: 'bg-amber-100 border-amber-200 text-amber-800',
    badgeClassName: 'bg-amber-500',
    chipClassName: 'bg-amber-100 text-amber-800',
    barClassName: 'bg-amber-500'
  },
  B: {
    title: '育成候補',
    summary: '販促や導線改善で、次の主力に育てたい商品です。',
    action: '強化',
    cardClassName: 'bg-ui-50 border-ui-100 text-ui',
    badgeClassName: 'bg-gray-900',
    chipClassName: 'bg-ui-50 text-ui',
    barClassName: 'bg-gray-900'
  },
  C: {
    title: '見直し候補',
    summary: '価格や見せ方、内容の見直し候補として確認したい商品です。',
    action: '見直し',
    cardClassName: 'bg-gray-50 border-gray-200 text-gray-600',
    badgeClassName: 'bg-gray-400',
    chipClassName: 'bg-gray-100 text-gray-600',
    barClassName: 'bg-gray-400'
  }
};

const AbcAnalysisView = ({
  abcAnalysis,
  abcThresholds,
  setAbcThresholds,
  showSettings,
  // 画面によってランクのまとめと商品の表を離して置けるよう、片方だけ描画できるようにする。
  showSummary = true,
  showTable = true,
  pageStep = PAGE_STEP,
  // 基準（数量・売上・粗利。2026-12-16）。親が持つと、まとめと表で同じ基準になる。無ければこの中で持つ
  metric: metricProp,
  onMetricChange,
  showMetricTabs = true
}) => {
  const [metricState, setMetricState] = useState('sales');
  const metric = metricProp || metricState;
  const setMetric = onMetricChange || setMetricState;
  const metricLabel = PRODUCT_METRICS.find((m) => m.key === metric)?.label || '売上';
  // 選んだ基準でランクを付け直す（集計は analyticsHelpers の商品別の数字をそのまま使う）
  const analysis = useMemo(
    () => buildAbcAnalysis(abcAnalysis?.items || [], { metric, thresholds: abcThresholds }),
    [abcAnalysis, metric, abcThresholds]
  );
  const items = analysis.items;
  const summary = analysis.summary;
  const abcTotalSales = analysis.totalValue;
  const fmtValue = (v) => (metric === 'count' ? `${Math.round(Number(v) || 0).toLocaleString()}点` : formatCurrency(Math.round(Number(v) || 0)));

  // ランク絞り込み＋段階表示。全件見られるが、大量時はDOMを抑えて必要な分だけ描画する。
  const [rankFilter, setRankFilter] = useState('all');
  const [visibleCount, setVisibleCount] = useState(pageStep);
  // 期間変更(件数変化)や絞り込み変更で先頭に戻す。
  useEffect(() => { setVisibleCount(pageStep); }, [rankFilter, items.length, pageStep]);

  const filteredItems = rankFilter === 'all' ? items : items.filter((item) => item.rank === rankFilter);
  const shownItems = filteredItems.slice(0, visibleCount);
  const hasMore = filteredItems.length > shownItems.length;

  const rankTabs = [
    { key: 'all', label: 'すべて', count: items.length },
    { key: 'A', label: 'A', count: summary.A?.items?.length || 0 },
    { key: 'B', label: 'B', count: summary.B?.items?.length || 0 },
    { key: 'C', label: 'C', count: summary.C?.items?.length || 0 }
  ];

  const settingCards = [
    {
      key: 'A',
      title: 'Aランク',
      value: `上位 ${abcThresholds.a}% まで`,
      sub: `${summary.A?.items?.length || 0}商品`,
      className: 'border-amber-200 bg-amber-50 text-amber-800'
    },
    {
      key: 'B',
      title: 'Bランク',
      value: `${abcThresholds.a}% 〜 ${abcThresholds.b}%`,
      sub: `${summary.B?.items?.length || 0}商品`,
      className: 'border-ui-100 bg-ui-50 text-ui'
    },
    {
      key: 'C',
      title: 'Cランク',
      value: `${abcThresholds.b}% 〜 100%`,
      sub: `${summary.C?.items?.length || 0}商品`,
      className: 'border-gray-200 bg-gray-50 text-gray-600'
    }
  ];

  return (
    <div className="animate-in slide-in-from-bottom-2 fade-in duration-300">
      {showSettings && (
        <div className="mb-6 rounded-xl border border-ui-100 bg-ui-50 p-4 animate-in slide-in-from-top-2 duration-200">
          <div className="mb-3">
            <div className="text-lg font-bold text-ui">ランク基準</div>
            <div className="mt-1 text-xs text-ui">
              {metricLabel}構成比の境目を調整して、A・B・Cランクの分類基準を決めます。
            </div>
          </div>

          <div className="mb-4 grid grid-cols-3 gap-2">
            {settingCards.map((card) => (
              <div key={card.key} className={`rounded-lg border px-3 py-2 ${card.className}`}>
                <div className="text-[11px] font-bold">{card.title}</div>
                <div className="mt-1 text-sm font-bold">{card.value}</div>
                <div className="mt-1 text-[11px] opacity-70">{card.sub}</div>
              </div>
            ))}
          </div>

          <div className="mb-0 flex items-stretch gap-4">
            <div className="flex-1 max-w-[660px] space-y-4 py-1">
              <div className="flex items-center gap-3">
                <span className="w-16 text-[11px] font-bold text-gray-600">Aランク</span>
                <input
                  type="range"
                  min="1"
                  max="98"
                  value={abcThresholds.a}
                  onChange={(event) => {
                    const value = Number(event.target.value);
                    setAbcThresholds({
                      ...abcThresholds,
                      a: value,
                      b: Math.max(value + 1, abcThresholds.b)
                    });
                  }}
                  className="h-2 flex-grow cursor-pointer appearance-none rounded-lg bg-ui-100 accent-ui"
                />
                <span className="w-10 text-right text-xs font-bold text-ui">{abcThresholds.a}%</span>
              </div>
              <div className="flex items-center gap-3">
                <span className="w-16 text-[11px] font-bold text-gray-600">Bランク</span>
                <input
                  type="range"
                  min="2"
                  max="99"
                  value={abcThresholds.b}
                  onChange={(event) => {
                    const value = Number(event.target.value);
                    setAbcThresholds({
                      ...abcThresholds,
                      b: value,
                      a: Math.min(value - 1, abcThresholds.a)
                    });
                  }}
                  className="h-2 flex-grow cursor-pointer appearance-none rounded-lg bg-ui-100 accent-ui"
                />
                <span className="w-10 text-right text-xs font-bold text-ui">{abcThresholds.b}%</span>
              </div>
            </div>
            <div className="flex items-center py-1">
              <button
                type="button"
                onClick={() => setAbcThresholds({ a: 70, b: 90 })}
                className="inline-flex items-center justify-center whitespace-nowrap rounded-md bg-gray-900 px-4 py-3 text-[12px] font-bold text-white shadow-sm transition-colors hover:bg-gray-800"
              >
                既定値に戻す
              </button>
            </div>
          </div>

        </div>
      )}

      {showSummary && (
        <>
          <div className="mb-6 grid grid-cols-3 gap-4">
            {(['A', 'B', 'C']).map((rank) => {
              const meta = RANK_META[rank];
              const data = summary[rank] || { count: 0, sales: 0, value: 0, items: [] };
              const share = abcTotalSales > 0 ? (data.value / abcTotalSales) * 100 : 0;

              return (
                <div key={rank} className={`flex flex-col justify-between rounded-xl border p-4 ${meta.cardClassName}`}>
                  <div className="mb-3 flex items-start justify-between">
                    <div>
                      <div className="text-lg font-bold opacity-80">{meta.title}</div>
                    </div>
                    <div className={`${meta.badgeClassName} rounded px-2 py-0.5 text-xs font-bold text-white`}>{rank}ランク</div>
                  </div>

                  <div className="space-y-2">
                    <div className="text-2xl font-bold">
                      {data.items.length}
                      <span className="ml-1 text-sm font-normal opacity-70">商品</span>
                      <span className="mx-2 opacity-40">/</span>
                      {fmtValue(data.value)}
                    </div>
                    <div className="mt-1 text-sm opacity-70">{metricLabel}構成比 {share.toFixed(1)}%</div>
                    <div className="rounded-lg bg-white/60 px-3 py-2 text-[11px] leading-relaxed text-gray-600">
                      {meta.summary}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="mb-6 flex h-6 w-full overflow-hidden rounded-full bg-gray-100 shadow-inner">
            {(['A', 'B', 'C']).map((rank) => {
              const data = summary[rank];
              const width = abcTotalSales > 0 && data ? (data.value / abcTotalSales) * 100 : 0;
              if (width === 0) return null;

              return (
                <div
                  key={rank}
                  title={`${rank}ランク: ${width.toFixed(1)}%`}
                  style={{ width: `${width}%` }}
                  className={`${RANK_META[rank].barClassName} h-full transition-all duration-500 hover:opacity-90`}
                />
              );
            })}
          </div>
        </>
      )}

      {showTable && (
        <>
          {showMetricTabs && <ProductMetricTabs value={metric} onChange={setMetric} className="mb-3" />}
          {/* ランク絞り込み＋表示件数 */}
          <div className="mb-3 flex flex-wrap items-center gap-2">
            {rankTabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                onClick={() => setRankFilter(tab.key)}
                className={`rounded-full px-3 py-1.5 text-xs font-black transition-colors ${
                  rankFilter === tab.key
                    ? 'bg-gray-900 text-white shadow-sm'
                    : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
                }`}
              >
                {tab.label} {tab.count}
              </button>
            ))}
            <span className="ml-auto text-xs font-bold text-gray-500">
              全{filteredItems.length.toLocaleString()}件中 {shownItems.length.toLocaleString()}件表示
            </span>
          </div>

          <div className="overflow-x-auto rounded-xl border bg-white print:overflow-visible">
            <table className="relative w-full text-left">
              <thead className="sticky top-0 z-10 bg-gray-100 text-xs text-gray-600 uppercase shadow-sm">
                <tr>
                  <th className="p-3">ランク</th>
                  <th className="p-3">商品名</th>
                  <th className="p-3 text-right">数量</th>
                  <th className="p-3 text-right">売上（税込）</th>
                  <th className="p-3 text-right">原価率</th>
                  <th className="p-3 text-right">粗利（税抜）</th>
                  <th className="p-3 text-right">{metricLabel}構成比</th>
                  <th className="p-3 text-right">累計構成比</th>
                  <th className="p-3 text-right">推奨アクション</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {filteredItems.length === 0 && (
                  <tr>
                    <td colSpan="9" className="p-4 text-center text-gray-500">
                      対象データがありません
                    </td>
                  </tr>
                )}

                {shownItems.map((item, idx) => {
                  const meta = RANK_META[item.rank] || RANK_META.C;
                  const rankColor =
                    item.rank === 'A'
                      ? 'bg-amber-100 text-amber-800'
                      : item.rank === 'B'
                        ? 'bg-ui-50 text-ui'
                        : 'bg-gray-100 text-gray-600';
                  const share = item.share;

                  return (
                    <tr key={`${item.name}-${idx}`} className="hover:bg-gray-50">
                      <td className="p-3">
                        <span className={`inline-block w-8 rounded py-0.5 text-center text-xs font-bold ${rankColor}`}>{item.rank}</span>
                      </td>
                      <td className="p-3 text-sm font-bold text-gray-800">
                        {item.name}
                        {rankFilter === 'all' && idx < 3 && (
                          <span className="ml-2 text-[10px] font-normal text-amber-500">
                            上位 {idx + 1}
                          </span>
                        )}
                      </td>
                      <td className="p-3 text-right font-mono text-sm tabular-nums text-gray-700">{Number(item.count || 0).toLocaleString()}</td>
                      <td className="p-3 text-right font-mono text-sm tabular-nums">{formatCurrency(item.sales)}</td>
                      <td className="p-3 text-right font-mono text-sm tabular-nums text-gray-700">{item.costRate == null ? '—' : `${item.costRate.toFixed(1)}%`}</td>
                      <td className="p-3 text-right font-mono text-sm tabular-nums text-gray-700">{item.costRate == null ? '—' : formatCurrency(Math.round(item.gross || 0))}</td>
                      <td className="p-3 text-right font-mono text-xs text-gray-500">{share.toFixed(1)}%</td>
                      <td className="p-3 text-right font-mono text-xs">
                        <div className="flex items-center justify-end gap-2">
                          <span className="w-12">{item.percentage.toFixed(1)}%</span>
                          <div className="h-1.5 w-16 overflow-hidden rounded-full bg-gray-200">
                            <div
                              className={`h-full ${meta.barClassName}`}
                              style={{ width: `${item.percentage}%` }}
                            />
                          </div>
                        </div>
                      </td>
                      <td className="p-3 text-right">
                        <span className={`inline-flex rounded-full px-2.5 py-1 text-[10px] font-bold ${meta.chipClassName}`}>
                          {meta.action}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {hasMore && (
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2 print:hidden">
              <button
                type="button"
                onClick={() => setVisibleCount((current) => current + pageStep)}
                className="rounded-full bg-gray-100 px-4 py-2 text-xs font-black text-gray-700 transition-colors hover:bg-gray-200"
              >
                さらに{pageStep}件表示
              </button>
              <button
                type="button"
                onClick={() => setVisibleCount(filteredItems.length)}
                className="rounded-full bg-gray-900 px-4 py-2 text-xs font-black text-white transition-colors hover:bg-gray-800"
              >
                全{filteredItems.length.toLocaleString()}件表示
              </button>
            </div>
          )}
        </>
      )}

      {showSummary && (
        <div className="mt-2 text-right text-xs text-gray-500">
          Aランクは {abcThresholds.a}% まで、Bランクは {abcThresholds.b}% までの累計{metricLabel}構成比で判定しています。原価率・粗利は原価が登録されている明細だけで計算しています。
        </div>
      )}
    </div>
  );
};

export default AbcAnalysisView;
