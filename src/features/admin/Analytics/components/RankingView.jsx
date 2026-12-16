import React, { useMemo, useState } from 'react';
import ProductMetricTabs from './ProductMetricTabs';
import { costRateOf, sortProducts } from '../utils/productMetrics';

const yen = (v) => `¥${Math.round(Number(v) || 0).toLocaleString()}`;
const STEP = 20;

// 商品ランキング。基準（数量・売上・粗利）で順位が入れ替わる。原価率・粗利は原価登録済みの明細だけで計算（税抜）
const RankingView = ({ ranking, metric: metricProp, onMetricChange }) => {
  const [metricState, setMetricState] = useState('count');
  const metric = metricProp || metricState;
  const [visible, setVisible] = useState(STEP);
  const setMetric = (m) => { setVisible(STEP); (onMetricChange || setMetricState)(m); };
  const sorted = useMemo(() => sortProducts(ranking || [], metric), [ranking, metric]);
  const shown = sorted.slice(0, visible);

  return (
    <div className="animate-in fade-in duration-300">
      <ProductMetricTabs value={metric} onChange={setMetric} className="mb-3" />
      <div className="overflow-x-auto rounded-xl border bg-white">
        <table className="w-full text-left">
          <thead className="bg-gray-100 text-xs text-gray-600">
            <tr>
              <th className="p-3">順位</th>
              <th className="p-3">商品名</th>
              <th className={`p-3 text-right ${metric === 'count' ? 'text-gray-900' : ''}`}>数量</th>
              <th className={`p-3 text-right ${metric === 'sales' ? 'text-gray-900' : ''}`}>売上（税込）</th>
              <th className="p-3 text-right">原価率</th>
              <th className={`p-3 text-right ${metric === 'gross' ? 'text-gray-900' : ''}`}>粗利（税抜）</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {sorted.length === 0 && <tr><td colSpan="6" className="p-4 text-center text-gray-500">対象データがありません</td></tr>}
            {shown.map((item, idx) => {
              const rate = costRateOf(item);
              return (
                <tr key={`${item.name}-${idx}`} className="hover:bg-gray-50">
                  <td className="w-16 p-3 font-bold text-gray-500">{idx + 1}</td>
                  <td className="p-3 font-bold text-gray-800">{item.name}</td>
                  <td className="p-3 text-right font-mono tabular-nums">{Number(item.count || 0).toLocaleString()}</td>
                  <td className="p-3 text-right font-mono tabular-nums text-gray-700">{yen(item.sales)}</td>
                  <td className="p-3 text-right font-mono tabular-nums text-gray-700">{rate == null ? '—' : `${rate.toFixed(1)}%`}</td>
                  <td className="p-3 text-right font-mono tabular-nums text-gray-700">{rate == null ? '—' : yen(item.gross)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {sorted.length > shown.length && (
        <div className="mt-3 flex justify-center">
          <button type="button" onClick={() => setVisible((v) => v + STEP)} className="rounded-full bg-gray-100 px-4 py-2 text-xs font-black text-gray-700 hover:bg-gray-200">
            もっと見る（残り {sorted.length - shown.length}件）
          </button>
        </div>
      )}
      <div className="mt-2 text-right text-xs text-gray-500">原価率・粗利は原価が登録されている明細だけで計算しています（原価が無い商品は「—」）。</div>
    </div>
  );
};

export default RankingView;
