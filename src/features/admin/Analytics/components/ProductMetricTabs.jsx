import React from 'react';
import { PRODUCT_METRICS } from '../utils/productMetrics';

// 商品ランキング・ABC の並べ替えの基準（数量・売上・粗利）。丸ボタン（選択中=操作色）
const ProductMetricTabs = ({ value, onChange, className = '' }) => (
  <div className={`flex flex-wrap items-center gap-2 ${className}`}>
    <span className="text-xs font-black text-gray-500">並べ替え</span>
    {PRODUCT_METRICS.map((m) => (
      <button
        key={m.key}
        type="button"
        onClick={() => onChange(m.key)}
        aria-pressed={value === m.key}
        className={`inline-flex h-9 items-center rounded-full px-4 text-xs font-black transition active:scale-95 ${
          value === m.key ? 'bg-ui text-white' : 'border-2 border-gray-200 bg-white text-gray-700 hover:border-gray-300'
        }`}
      >
        {m.label}
      </button>
    ))}
  </div>
);

export default ProductMetricTabs;
