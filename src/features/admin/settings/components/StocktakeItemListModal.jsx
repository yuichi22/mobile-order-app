import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, X } from 'lucide-react';

// 棚卸し中のカウント一覧（倉庫カウント済み / 店頭確定済み / 数え直し対象）をモーダルで見せ、CSV で出す。
// uncounted は「在庫ありなのにスキャンしていない商品」（items には商品データを渡す）。

const toDate = (value) => {
  if (!value) return null;
  const date = value?.toDate ? value.toDate() : value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const formatDateTime = (value) => {
  const date = toDate(value);
  if (!date) return '';
  return date.toLocaleString('ja-JP', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
};

const formatDateTimeFull = (value) => {
  const date = toDate(value);
  if (!date) return '';
  return date.toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
};

const num = (value) => Math.max(Number(value || 0), 0);

const STOCKTAKE_LIST_KINDS = {
  warehouse: {
    title: '倉庫カウント済み',
    filter: (item) => Boolean(item.warehouseCountedAt),
    timeLabel: '倉庫カウント',
    timeOf: (item) => item.warehouseCountedAt
  },
  storefront: {
    title: '店頭確定済み',
    filter: (item) => Boolean(item.storefrontConfirmedAt),
    timeLabel: '店頭確定',
    timeOf: (item) => item.storefrontConfirmedAt
  },
  recount: {
    title: '数え直し対象',
    filter: (item) => Boolean(item.needsRecount),
    timeLabel: '更新',
    timeOf: (item) => item.updatedAt
  },
  uncounted: {
    title: 'スキャンしなかった商品',
    note: '在庫あり・マイナス在庫なのに、この棚卸しで一度もスキャンされていない商品です。このまま「棚卸し終了」を押すと在庫が0になります。',
    csvName: 'スキャンしなかった商品_在庫ありとマイナス',
    filter: () => true,
    timeLabel: '商品の更新',
    timeOf: (item) => item.updatedAt
  },
  uncountedZero: {
    title: 'スキャンしなかった商品',
    note: '在庫0で、この棚卸しで一度もスキャンされていない商品です（アーカイブ済みは除く）。終了しても数は変わりません。棚にあるのに読めなかった・登録が漏れていた商品がないかの確認用です。',
    csvName: 'スキャンしなかった商品_在庫0',
    filter: () => true,
    timeLabel: '商品の更新',
    timeOf: (item) => item.updatedAt
  }
};

const csvEscape = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;

const buildCsv = (rows) => {
  const header = ['商品ID', '商品名', '品番', 'バーコード', '売り場', 'サイズ', '色', '倉庫数', '店頭数', '確定時の店頭数', '確定後の販売数', '数え直し対象', '倉庫カウント日時', '店頭確定日時', '更新日時'];
  const lines = [header.map(csvEscape).join(',')];
  rows.forEach((item) => {
    lines.push([
      item.productId || item.id,
      item.name,
      item.sku,
      item.barcode,
      item.productGroupName,
      item.size,
      item.colorName,
      num(item.warehouseQuantity),
      num(item.storefrontShelfQuantity),
      item.storefrontConfirmedAt ? num(item.storefrontConfirmedQuantity) : '',
      item.storefrontConfirmedAt ? num(item.soldDuringStocktake) : '',
      item.needsRecount ? '○' : '',
      formatDateTimeFull(item.warehouseCountedAt),
      formatDateTimeFull(item.storefrontConfirmedAt),
      formatDateTimeFull(item.updatedAt)
    ].map(csvEscape).join(','));
  });
  return lines.join('\r\n');
};

const buildUncountedCsv = (rows) => {
  const header = ['商品ID', '商品名', '品番', 'バーコード', '売り場', 'カテゴリー', 'ブランド', 'サイズ', '色', '現在の在庫数', '売価(税込)', '売価(税抜)', '商品の更新日時'];
  const lines = [header.map(csvEscape).join(',')];
  rows.forEach((item) => {
    lines.push([
      item.productId || item.id,
      item.name,
      item.sku,
      item.barcode,
      item.salesAreaName,
      item.categoryName,
      item.brandName,
      item.size,
      item.colorName,
      Number(item.inventoryQuantity || 0),
      item.priceTaxIncluded ?? '',
      item.priceTaxExcluded ?? '',
      formatDateTimeFull(item.updatedAt)
    ].map(csvEscape).join(','));
  });
  return lines.join('\r\n');
};

const downloadCsv = (content, filename) => {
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

const pad = (n) => String(n).padStart(2, '0');

const StocktakeItemListModal = ({ kind, items, storeId, onClose, tabs = null, loading = false }) => {
  const config = STOCKTAKE_LIST_KINDS[kind];
  const [keyword, setKeyword] = useState('');

  useEffect(() => {
    const onKey = (event) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const rows = useMemo(() => {
    if (!config) return [];
    return (items || [])
      .filter(config.filter)
      .slice()
      .sort((a, b) => (kind === 'uncounted' || kind === 'uncountedZero' ? String(a.salesAreaName || '').localeCompare(String(b.salesAreaName || ''), 'ja') : 0)
        || String(a.name || '').localeCompare(String(b.name || ''), 'ja') || String(a.sku || '').localeCompare(String(b.sku || ''), 'ja'));
  }, [items, config, kind]);

  const visibleRows = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((item) => [item.name, item.sku, item.barcode, item.productGroupName, item.salesAreaName, item.brandName, item.size, item.colorName]
      .some((v) => String(v || '').toLowerCase().includes(q)));
  }, [rows, keyword]);

  if (!config) return null;

  const isUncounted = kind === 'uncounted' || kind === 'uncountedZero';

  const handleDownload = () => {
    const now = new Date();
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
    downloadCsv(isUncounted ? buildUncountedCsv(rows) : buildCsv(rows), `棚卸し_${config.csvName || config.title}_${storeId || 'store'}_${stamp}.csv`);
  };

  const showStorefront = kind !== 'warehouse' && !isUncounted;

  return createPortal(
    <div
      className="fixed inset-0 z-[1500] flex items-center justify-center bg-slate-950/50 px-4 py-6"
      onClick={onClose}
      role="presentation"
    >
      <div
        className="flex max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-[1.5rem] bg-white shadow-2xl"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={config.title}
      >
        <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-6 py-4">
          <div>
            <p className="text-base font-black text-gray-900">{config.title}</p>
            <p className="mt-0.5 text-xs font-bold text-gray-500">
              {rows.length.toLocaleString()}件
              {isUncounted ? `（在庫 計${rows.reduce((sum, item) => sum + Math.max(Number(item.inventoryQuantity || 0), 0), 0).toLocaleString()}点）` : ''}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleDownload}
              disabled={loading || rows.length === 0}
              className="inline-flex h-10 items-center justify-center gap-1.5 rounded-xl border-2 border-gray-200 bg-white px-4 text-sm font-black text-gray-700 transition-colors hover:border-gray-300 hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Download size={16} />
              CSV
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="閉じる"
              className="inline-flex h-10 w-10 items-center justify-center rounded-xl text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-700"
            >
              <X size={20} />
            </button>
          </div>
        </div>

        {tabs ? (
          <div className="flex gap-2 px-6 pt-4">
            {tabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                onClick={tab.onSelect}
                className={`inline-flex h-9 items-center rounded-xl px-3 text-sm font-black transition-colors ${tab.key === kind ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        ) : null}

        {config.note ? (
          <p className="mx-6 mt-4 rounded-xl bg-amber-50 px-3 py-2 text-xs font-bold leading-relaxed text-amber-800">{config.note}</p>
        ) : null}

        {rows.length > 0 ? (
          <div className="px-6 pt-4">
            <input
              type="search"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder="商品名・品番・バーコードで絞り込み"
              className="h-10 w-full rounded-xl border border-gray-200 bg-gray-50 px-3 text-sm font-bold text-gray-900 outline-none focus:border-gray-400 focus:bg-white"
            />
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-auto px-6 pb-6 pt-3">
          {loading ? (
            <p className="py-10 text-center text-sm font-bold text-gray-400">読み込み中...</p>
          ) : rows.length === 0 ? (
            <p className="py-10 text-center text-sm font-bold text-gray-400">{kind === 'uncounted' ? '在庫あり・マイナスの商品はすべてスキャン済みです。' : kind === 'uncountedZero' ? '在庫0でスキャンしていない商品はありません。' : '該当する商品はありません。'}</p>
          ) : visibleRows.length === 0 ? (
            <p className="py-10 text-center text-sm font-bold text-gray-400">絞り込みに合う商品はありません。</p>
          ) : (
            <table className="w-full text-left text-sm">
              <thead className="sticky top-0 bg-white text-xs font-black text-gray-500">
                <tr className="border-b border-gray-200">
                  <th className="py-2 pr-3">商品</th>
                  {isUncounted ? <th className="py-2 pr-3">売り場</th> : null}
                  {isUncounted ? <th className="py-2 pr-3 text-right">現在の在庫</th> : <th className="py-2 pr-3 text-right">倉庫</th>}
                  {showStorefront ? <th className="py-2 pr-3 text-right">店頭</th> : null}
                  {showStorefront ? <th className="py-2 pr-3 text-right">確定後販売</th> : null}
                  <th className="py-2 text-right">{config.timeLabel}</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((item) => {
                  const sub = [item.sku, item.size, item.colorName].filter(Boolean).join(' / ');
                  return (
                    <tr key={item.id || item.productId} className="border-b border-gray-100 align-top">
                      <td className="py-2 pr-3">
                        <p className="font-bold text-gray-900">{item.name || '(名称なし)'}</p>
                        {sub || item.barcode ? (
                          <p className="mt-0.5 text-xs font-bold text-gray-400">
                            {[sub, item.barcode].filter(Boolean).join(' · ')}
                          </p>
                        ) : null}
                      </td>
                      {isUncounted ? (
                        <td className="py-2 pr-3 text-xs font-bold text-gray-500">{item.salesAreaName || '-'}</td>
                      ) : null}
                      <td className="py-2 pr-3 text-right font-bold tabular-nums text-gray-900">
                        {isUncounted ? num(item.inventoryQuantity) : item.warehouseCountedAt ? num(item.warehouseQuantity) : '-'}
                      </td>
                      {showStorefront ? (
                        <td className="py-2 pr-3 text-right font-bold tabular-nums text-gray-900">
                          {item.storefrontConfirmedAt ? num(item.storefrontShelfQuantity) : '-'}
                        </td>
                      ) : null}
                      {showStorefront ? (
                        <td className="py-2 pr-3 text-right font-bold tabular-nums text-gray-500">
                          {item.storefrontConfirmedAt ? num(item.soldDuringStocktake) : '-'}
                        </td>
                      ) : null}
                      <td className="whitespace-nowrap py-2 text-right text-xs font-bold tabular-nums text-gray-500">
                        {formatDateTime(config.timeOf(item))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};

export default StocktakeItemListModal;
