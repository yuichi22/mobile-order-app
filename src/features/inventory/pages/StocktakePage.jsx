import React, { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Camera, Check, ChevronLeft, History, Keyboard, ListChecks, RefreshCw, Search, Store, Truck, Warehouse, X } from 'lucide-react';

import LoadingSpinner from '../../../shared/components/feedback/LoadingSpinner';
import BarcodeScanner from '../components/BarcodeScanner';
import StocktakeStoreBar from '../components/StocktakeStoreBar';
import {
  addToRecountList,
  findProductByBarcode,
  getStocktakeItem,
  recordStocktakeCount,
  recordStocktakeRecount,
  recordStocktakeWarehouseOverwrite,
  recordWarehouseToStorefrontTransfer,
  subscribeToActiveStocktake,
  subscribeToStocktakeItems
} from '../services/stocktakeDataService';

const calcPriceTaxIncluded = (product) => {
  if (product.priceTaxIncluded != null) return Number(product.priceTaxIncluded);
  const excluded = product.priceTaxExcluded ?? product.price ?? null;
  if (excluded == null) return null;
  const rate = Number(product.taxRate ?? 10);
  return Math.floor(Number(excluded) * (100 + rate) / 100);
};

// 店頭の確定内訳「確定 X / 販売 −Y / 現在 Z」。確定スナップショットが無い(機能導入前に
// 確定された)商品は null を返す。
const formatStorefrontBreakdown = (item) => {
  const confirmedRaw = item?.storefrontConfirmedQuantity;
  if (confirmedRaw == null) return null;
  const confirmed = Math.max(Number(confirmedRaw) || 0, 0);
  const current = Math.max(Number(item.storefrontShelfQuantity || 0), 0);
  // 販売数は「確定数 − 現在数」で導出する。現在数は販売のたびに減算済みのため、
  // POS側の集計フィールド(soldDuringStocktake)に依存せず正しく出せる。
  // (品出し等で現在 > 確定 になった場合は 0 扱い)
  const sold = Math.max(confirmed - current, 0);
  return `確定 ${confirmed.toLocaleString()} / 販売 −${sold.toLocaleString()} / 現在 ${current.toLocaleString()}`;
};

const LOCATION_THEME = {
  warehouse: {
    label: '倉庫',
    icon: Warehouse,
    buttonClass: 'bg-gray-900 hover:bg-gray-800',
    panelClass: 'border-ui-100 bg-ui-50/50',
    textClass: 'text-ui',
    lightTextClass: 'text-ui',
    focusClass: 'focus:border-ui'
  },
  storefront: {
    label: '店頭',
    icon: Store,
    buttonClass: 'bg-gray-900 hover:bg-gray-900',
    panelClass: 'border-gray-200 bg-gray-100/50',
    textClass: 'text-gray-900',
    lightTextClass: 'text-gray-900',
    focusClass: 'focus:border-ui'
  }
};

const RecountItemRow = ({ storeId, stocktakeId, item }) => {
  const [quantityInput, setQuantityInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const handleSave = async () => {
    if (quantityInput === '') return;
    const quantity = Number(quantityInput);
    // 数え直しは棚の実数で上書きするため 0(棚が空)も有効な入力として扱う。
    if (!Number.isFinite(quantity) || quantity < 0) return;

    setSaving(true);
    setError('');

    try {
      await recordStocktakeRecount(storeId, stocktakeId, {
        id: item.productId,
        name: item.name,
        sku: item.sku,
        barcode: item.barcode,
        productGroupName: item.productGroupName
      }, { quantity });

      setQuantityInput('');
    } catch (err) {
      console.error('failed to save recount', err);
      setError('保存に失敗しました');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-3xl border border-ui-100 bg-ui-50 p-4">
      <p className="text-sm font-black text-gray-900">{item.name || '名称未設定'}</p>
      <p className="mt-1 text-xs font-bold text-gray-500">
        品番: {item.sku || '-'} / バーコード: {item.barcode || '-'}
      </p>
      {(item.size || item.colorName) && (
        <p className="mt-1 text-xs font-bold text-gray-500">
          {item.size ? `サイズ: ${item.size}` : ''}
          {item.size && item.colorName ? ' / ' : ''}
          {item.colorName ? `色: ${item.colorName}` : ''}
        </p>
      )}
      <p className="mt-1 text-xs font-bold text-gray-500">
        価格: {item.priceTaxExcluded != null ? `¥${Number(item.priceTaxExcluded).toLocaleString()}` : '-'}
        {' '}(税込 {item.priceTaxIncluded != null ? `¥${Number(item.priceTaxIncluded).toLocaleString()}` : item.priceTaxExcluded != null ? `¥${Math.floor(Number(item.priceTaxExcluded) * (100 + Number(item.taxRate ?? 10)) / 100).toLocaleString()}` : '-'})
      </p>
      <p className="mt-1 text-xs font-bold text-ui">
        倉庫: {Number(item.warehouseQuantity || 0).toLocaleString()} / 店頭: {Number(item.storefrontShelfQuantity || 0).toLocaleString()}
      </p>
      {formatStorefrontBreakdown(item) ? (
        <p className="mt-1 text-[11px] font-bold text-gray-500">{formatStorefrontBreakdown(item)}</p>
      ) : null}
      {item.recountReason === 'sold_before_storefront' ? (
        <p className="mt-1 text-[11px] font-bold text-amber-700">
          店頭を数える前に{Number(item.soldBeforeStorefront || 0).toLocaleString()}点売れました。店頭を数えたあと、倉庫の数も確かめてください。
        </p>
      ) : null}
      <div className="mt-3 flex items-center gap-2">
        <input
          type="number"
          inputMode="numeric"
          min="0"
          value={quantityInput}
          onChange={(event) => setQuantityInput(event.target.value)}
          placeholder="店頭の実数(上書き)"
          className="border-2 border-gray-200 bg-white hover:border-gray-300 h-11 w-1/2 rounded-2xl border-white px-4 text-base font-black text-gray-900 transition outline-none focus:border-ui"
        />
        <button
          type="button"
          onClick={handleSave}
          disabled={saving || quantityInput === '' || Number(quantityInput) < 0}
          className="inline-flex h-11 flex-1 items-center justify-center gap-2 rounded-2xl bg-gray-900 px-4 text-sm font-black text-white shadow-sm transition hover:bg-gray-900 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {saving ? <LoadingSpinner size={16} /> : <Check size={16} />}
          カウント
        </button>
      </div>
      {error ? <p className="mt-2 text-xs font-bold text-red-500">{error}</p> : null}
    </div>
  );
};

const StocktakePageBody = ({ storeId }) => {
  const [activeStocktake, setActiveStocktake] = useState(undefined);
  const [stocktakeItems, setStocktakeItems] = useState([]);
  const [view, setView] = useState('home');
  const [scanning, setScanning] = useState(false);
  const [lookupState, setLookupState] = useState('idle');
  const [scannedProduct, setScannedProduct] = useState(null);
  const [scannedBarcode, setScannedBarcode] = useState('');
  const [existingItem, setExistingItem] = useState(undefined);
  const [quantityInput, setQuantityInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saveMessage, setSaveMessage] = useState('');
  const [transferQuantityInput, setTransferQuantityInput] = useState('');
  const [transferSaving, setTransferSaving] = useState(false);
  const [transferError, setTransferError] = useState('');
  const [transferMessage, setTransferMessage] = useState('');
  const [recountSaving, setRecountSaving] = useState(false);
  const [recountMessage, setRecountMessage] = useState('');
  const [recountConfirmOpen, setRecountConfirmOpen] = useState(false);
  const [manualEntryOpen, setManualEntryOpen] = useState(false);
  const [manualBarcode, setManualBarcode] = useState('');
  const [localHistory, setLocalHistory] = useState([]);
  const [historyShowAll, setHistoryShowAll] = useState(false);
  const hasDetectedRef = useRef(false);
  const manualInputRef = useRef(null);

  useEffect(() => {
    if (!storeId) return undefined;

    return subscribeToActiveStocktake(storeId, setActiveStocktake, () => setActiveStocktake(null));
  }, [storeId]);

  useEffect(() => {
    if (!storeId || !activeStocktake?.id) {
      return undefined;
    }

    return subscribeToStocktakeItems(storeId, activeStocktake.id, setStocktakeItems, () => setStocktakeItems([]));
  }, [storeId, activeStocktake?.id]);

  // スキャンされた商品が確定したら、現在の棚卸しカウントを取得する。
  useEffect(() => {
    if (lookupState !== 'found' || !storeId || !activeStocktake?.id || !scannedProduct?.id) {
      return undefined;
    }

    let cancelled = false;

    getStocktakeItem(storeId, activeStocktake.id, scannedProduct.id)
      .then((item) => {
        if (!cancelled) setExistingItem(item || null);
      })
      .catch((error) => {
        console.error('failed to load stocktake item', error);
        if (!cancelled) setExistingItem(null);
      });

    return () => {
      cancelled = true;
    };
  }, [lookupState, storeId, activeStocktake?.id, scannedProduct?.id]);

  // 手入力画面を開いたら入力欄へ自動でカーソルを移動する。
  // (カメラ停止後にレンダリングされるため rAF で描画後にフォーカスする)
  useEffect(() => {
    if (!manualEntryOpen) return undefined;
    const id = requestAnimationFrame(() => {
      manualInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [manualEntryOpen]);

  const displayItems = activeStocktake?.id ? stocktakeItems : [];
  const recountItems = displayItems.filter((item) => item.needsRecount);

  const resetScanResultState = () => {
    setExistingItem(undefined);
    setQuantityInput('');
    setSaveMessage('');
    setSaveError('');
    setTransferQuantityInput('');
    setTransferMessage('');
    setTransferError('');
    setRecountMessage('');
    setRecountConfirmOpen(false);
  };

  const resetScanState = () => {
    hasDetectedRef.current = false;
    setScannedProduct(null);
    setScannedBarcode('');
    setLookupState('idle');
    setScanning(false);
    resetScanResultState();
  };

  const handleSelectLocation = (location) => {
    resetScanState();
    setView(location);
  };

  const handleBackToHome = () => {
    resetScanState();
    setView('home');
  };

  // カメラ検出・手入力の共通商品検索。
  const runProductLookup = (code) => {
    const trimmed = String(code || '').trim();
    if (!trimmed) return;

    setScanning(false);
    setManualEntryOpen(false);
    setManualBarcode('');
    setScannedBarcode(trimmed);
    setLookupState('loading');
    resetScanResultState();

    findProductByBarcode(storeId, trimmed)
      .then((product) => {
        if (product) {
          setScannedProduct(product);
          setLookupState('found');
        } else {
          setScannedProduct(null);
          setLookupState('not_found');
        }
      })
      .catch((error) => {
        console.error('failed to look up product', error);
        setScannedProduct(null);
        setLookupState('error');
      });
  };

  const handleDetected = (code) => {
    if (hasDetectedRef.current) return;
    hasDetectedRef.current = true;
    runProductLookup(code);
  };

  // 手入力モードを開く。iOS WebView ではカメラ起動中だと入力欄にキーボードが
  // 出ないため、先にスキャナー(カメラ)を止めてから入力欄を表示する。
  const openManualEntry = () => {
    hasDetectedRef.current = false;
    // iOS WebView はタップのジェスチャー内で同期フォーカスしないとカーソル/キーボードが
    // 出ない。flushSync で入力欄を同期的に描画してから、その場で focus する。
    flushSync(() => {
      setScanning(false);
      setManualBarcode('');
      setManualEntryOpen(true);
    });
    manualInputRef.current?.focus();
  };

  const closeManualEntry = () => {
    setManualEntryOpen(false);
    setManualBarcode('');
  };

  // スキャンが読み取れない時のフォールバック: 手入力したバーコードで検索する。
  const handleManualLookup = () => {
    const code = manualBarcode.trim();
    if (!code) return;
    hasDetectedRef.current = true;
    runProductLookup(code);
  };

  const startScanning = () => {
    hasDetectedRef.current = false;
    setScannedProduct(null);
    setScannedBarcode('');
    setLookupState('idle');
    setManualEntryOpen(false);
    setManualBarcode('');
    resetScanResultState();
    setScanning(true);
  };

  const cancelScanning = () => {
    setScanning(false);
  };

  const handleSaveCount = async ({ skipConfirm = false } = {}) => {
    const quantity = Number(quantityInput);
    if (!Number.isFinite(quantity) || quantity <= 0) return;
    if (!storeId || !activeStocktake?.id || !scannedProduct?.id) return;

    // カウント済みの場所をもう一度カウントすると increment で二重計上になるため確認する。
    // 店頭=確定済み(storefrontConfirmedAt) / 倉庫=カウント済み(warehouseCountedAt)。
    const alreadyCounted = view === 'warehouse'
      ? Boolean(existingItem?.warehouseCountedAt)
      : Boolean(existingItem?.storefrontConfirmedAt);
    if (!skipConfirm && alreadyCounted) {
      setRecountConfirmOpen(true);
      return;
    }

    setRecountConfirmOpen(false);
    setSaving(true);
    setSaveError('');
    setSaveMessage('');

    try {
      await recordStocktakeCount(storeId, activeStocktake.id, scannedProduct, {
        location: view,
        quantity
      });

      setExistingItem((prev) => {
        const base = prev || {};
        if (view === 'warehouse') {
          return {
            ...base,
            warehouseQuantity: Number(base.warehouseQuantity || 0) + quantity
          };
        }
        return {
          ...base,
          storefrontShelfQuantity: Number(base.storefrontShelfQuantity || 0) + quantity,
          storefrontConfirmedQuantity: Number(base.storefrontShelfQuantity || 0) + quantity,
          soldDuringStocktake: 0,
          needsRecount: false
        };
      });

      setSaveMessage(`保存しました(追加: ${quantity}個)`);
      setQuantityInput('');
      setLocalHistory((prev) => [
        {
          id: `${scannedProduct.id}_${Date.now()}`,
          productId: scannedProduct.id,
          name: scannedProduct.name || '名称未設定',
          sku: scannedProduct.sku || scannedProduct.productCode || '',
          barcode: scannedProduct.barcode || '',
          size: scannedProduct.size || '',
          colorName: scannedProduct.colorName || '',
          priceTaxExcluded: scannedProduct.priceTaxExcluded ?? scannedProduct.price ?? null,
          priceTaxIncluded: calcPriceTaxIncluded(scannedProduct),
          location: view,
          countedQuantity: quantity,
          countedAt: Date.now()
        },
        ...prev
      ]);
    } catch (error) {
      console.error('failed to save stocktake count', error);
      setSaveError(`保存に失敗しました: ${error?.message || error}`);
    } finally {
      setSaving(false);
    }
  };

  // カウント済みの数を「上書き(訂正/数え直し)」する。入力した実数で置き換える。
  // 店頭=storefrontShelfQuantity、倉庫=warehouseQuantity を上書きする。
  const handleOverwriteCount = async () => {
    const quantity = Number(quantityInput);
    if (!Number.isFinite(quantity) || quantity < 0) return; // 上書きは0(棚が空)も有効
    if (!storeId || !activeStocktake?.id || !scannedProduct?.id) return;

    setRecountConfirmOpen(false);
    setSaving(true);
    setSaveError('');
    setSaveMessage('');

    try {
      if (view === 'warehouse') {
        await recordStocktakeWarehouseOverwrite(storeId, activeStocktake.id, scannedProduct, { quantity });
        setExistingItem((prev) => ({ ...(prev || {}), warehouseQuantity: quantity }));
      } else {
        await recordStocktakeRecount(storeId, activeStocktake.id, scannedProduct, { quantity });
        setExistingItem((prev) => ({
          ...(prev || {}),
          storefrontShelfQuantity: quantity,
          storefrontConfirmedQuantity: quantity,
          soldDuringStocktake: 0,
          needsRecount: false
        }));
      }

      setSaveMessage(`上書きしました(${view === 'warehouse' ? '倉庫' : '店頭'}: ${quantity}個)`);
      setQuantityInput('');
      setLocalHistory((prev) => [
        {
          id: `${scannedProduct.id}_${Date.now()}`,
          productId: scannedProduct.id,
          name: scannedProduct.name || '名称未設定',
          sku: scannedProduct.sku || scannedProduct.productCode || '',
          barcode: scannedProduct.barcode || '',
          size: scannedProduct.size || '',
          colorName: scannedProduct.colorName || '',
          priceTaxExcluded: scannedProduct.priceTaxExcluded ?? scannedProduct.price ?? null,
          priceTaxIncluded: calcPriceTaxIncluded(scannedProduct),
          location: view,
          countedQuantity: quantity,
          overwrite: true,
          countedAt: Date.now()
        },
        ...prev
      ]);
    } catch (error) {
      console.error('failed to overwrite stocktake count', error);
      setSaveError(`上書きに失敗しました: ${error?.message || error}`);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveTransfer = async () => {
    const quantity = Number(transferQuantityInput);
    if (!Number.isFinite(quantity) || quantity <= 0) return;
    if (!storeId || !activeStocktake?.id || !scannedProduct?.id) return;

    setTransferSaving(true);
    setTransferError('');
    setTransferMessage('');

    try {
      await recordWarehouseToStorefrontTransfer(storeId, activeStocktake.id, scannedProduct, quantity);

      setExistingItem((prev) => {
        const base = prev || {};
        const wasStorefrontConfirmed = Boolean(base.storefrontConfirmedAt);

        return {
          ...base,
          warehouseQuantity: Number(base.warehouseQuantity || 0) - quantity,
          transferToStorefront: Number(base.transferToStorefront || 0) + quantity,
          ...(wasStorefrontConfirmed
            ? { storefrontShelfQuantity: Number(base.storefrontShelfQuantity || 0) + quantity }
            : {})
        };
      });

      setTransferMessage(`出庫しました(${quantity}個)`);
      setTransferQuantityInput('');
    } catch (error) {
      console.error('failed to record transfer', error);
      const warehouseCount = Number(existingItem?.warehouseQuantity || 0);
      const msg = error?.message === 'warehouse_not_counted'
        ? 'この商品は倉庫でカウントされていません。先に倉庫でカウントしてください。'
        : error?.message === 'transfer_exceeds_warehouse'
          ? `倉庫のカウント数(${warehouseCount.toLocaleString()}個)を超えて出庫することはできません。`
          : `出庫の記録に失敗しました: ${error?.message || error}`;
      setTransferError(msg);
    } finally {
      setTransferSaving(false);
    }
  };

  const handleAddToRecount = async () => {
    if (!storeId || !activeStocktake?.id || !scannedProduct?.id) return;

    setRecountSaving(true);
    setRecountMessage('');

    try {
      await addToRecountList(storeId, activeStocktake.id, scannedProduct);
      setExistingItem((prev) => (prev ? { ...prev, needsRecount: true } : prev));
      setRecountMessage('数え直しリストに追加しました。');
    } catch (error) {
      console.error('failed to add to recount list', error);
      setRecountMessage('追加に失敗しました。');
    } finally {
      setRecountSaving(false);
    }
  };

  if (activeStocktake === undefined) {
    return (
      <div className="min-h-screen bg-gray-50 p-4">
        <div className="mx-auto max-w-md pt-6">
          <div className="flex items-center justify-center rounded-3xl border border-gray-200 bg-white p-10">
            <LoadingSpinner />
          </div>
        </div>
      </div>
    );
  }

  if (activeStocktake === null) {
    return (
      <div className="min-h-screen bg-gray-50 p-4">
        <div className="mx-auto max-w-md space-y-4 pt-6">
          <div>
            <h1 className="text-xl font-black text-gray-900">棚卸し</h1>
          </div>
          <div className="rounded-3xl border border-dashed border-gray-200 bg-white p-6 text-center text-sm font-bold text-gray-500">
            現在進行中の棚卸しはありません。管理画面の「在庫管理 &gt; 棚卸」から開始してください。
          </div>
        </div>
      </div>
    );
  }

  if (view === 'home') {
    return (
      <div className="min-h-screen bg-gray-50 p-4">
        <div className="mx-auto max-w-md space-y-5 pt-6">
          <div>
            <h1 className="text-xl font-black text-gray-900">棚卸し</h1>
            <p className="mt-1 text-sm font-bold text-gray-500">カウントする場所を選んでください。</p>
          </div>

          <div>
            <p className="text-xs font-black uppercase tracking-[0.2em] text-gray-500">カウントする</p>
            <div className="mt-2 grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => handleSelectLocation('warehouse')}
                className="flex h-24 flex-col items-center justify-center gap-2 rounded-3xl bg-gray-900 text-white shadow-sm transition hover:bg-gray-800"
              >
                <Warehouse size={24} />
                <span className="text-base font-black">倉庫</span>
              </button>
              <button
                type="button"
                onClick={() => handleSelectLocation('storefront')}
                className="flex h-24 flex-col items-center justify-center gap-2 rounded-3xl bg-gray-900 text-white shadow-sm transition hover:bg-gray-900"
              >
                <Store size={24} />
                <span className="text-base font-black">店頭</span>
              </button>
            </div>
          </div>

          <div>
            <p className="text-xs font-black uppercase tracking-[0.2em] text-ui">店頭の数え直しリスト ({recountItems.length})</p>
            <div className="mt-2 space-y-3">
              {recountItems.length === 0 ? (
                <div className="rounded-3xl border border-dashed border-gray-200 bg-white p-6 text-center text-sm font-bold text-gray-500">
                  数え直し対象の商品はありません。
                </div>
              ) : (
                recountItems.map((item) => (
                  <RecountItemRow key={item.id} storeId={storeId} stocktakeId={activeStocktake.id} item={item} />
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const theme = LOCATION_THEME[view];
  const ThemeIcon = theme.icon;
  const visibleHistoryItems = historyShowAll ? localHistory : localHistory.slice(0, 50);
  const hasMoreHistory = !historyShowAll && localHistory.length > 50;
  const existingCountForLocation = view === 'warehouse'
    ? Number(existingItem?.warehouseQuantity || 0)
    : Number(existingItem?.storefrontShelfQuantity || 0);
  const existingTransferToStorefront = Number(existingItem?.transferToStorefront || 0);
  const locationAlreadyCounted = view === 'warehouse'
    ? Boolean(existingItem?.warehouseCountedAt)
    : Boolean(existingItem?.storefrontConfirmedAt);

  return (
    <div className="min-h-screen bg-gray-50 p-4">
      <div className="mx-auto max-w-md space-y-4 pt-6">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handleBackToHome}
            className="flex h-10 w-10 items-center justify-center rounded-2xl bg-gray-100 text-gray-500 transition hover:bg-gray-200"
            aria-label="場所選択に戻る"
          >
            <ChevronLeft size={20} />
          </button>
          <div>
            <p className={`text-xs font-black uppercase tracking-[0.2em] ${theme.lightTextClass}`}>Counting</p>
            <h1 className={`flex items-center gap-2 text-xl font-black ${theme.textClass}`}>
              <ThemeIcon size={20} />
              {theme.label}
            </h1>
          </div>
        </div>

        {scanning ? (
          <div className="space-y-3">
            <BarcodeScanner active={scanning} onDetected={handleDetected} />
            <button
              type="button"
              onClick={cancelScanning}
              className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-2xl bg-gray-200 text-sm font-black text-gray-600 transition hover:bg-gray-300"
            >
              <X size={16} />
              スキャンをやめる
            </button>

            <button
              type="button"
              onClick={openManualEntry}
              className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-2xl bg-gray-100 text-sm font-black text-gray-600 transition hover:bg-gray-200"
            >
              <Keyboard size={16} />
              バーコードを手入力
            </button>
          </div>
        ) : manualEntryOpen ? (
          <div className="space-y-3">
            <div className="space-y-2 rounded-3xl border border-gray-200 bg-white p-4">
              <p className="text-xs font-bold text-gray-500">読み取れない時は、バーコードの数字を入力してください。</p>
              <input
                ref={manualInputRef}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                value={manualBarcode}
                onChange={(event) => setManualBarcode(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') handleManualLookup(); }}
                placeholder="バーコードを入力"
                className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-2xl px-4 text-base font-black text-gray-900 transition outline-none focus:border-ui"
              />
              <button
                type="button"
                onClick={handleManualLookup}
                disabled={!manualBarcode.trim()}
                className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-gray-900 text-sm font-black text-white shadow-sm transition hover:bg-gray-900 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Search size={16} />
                この番号で検索
              </button>
            </div>
            <button
              type="button"
              onClick={startScanning}
              className={`inline-flex h-12 w-full items-center justify-center gap-2 rounded-2xl text-sm font-black text-white shadow-sm transition ${theme.buttonClass}`}
            >
              <Camera size={18} />
              カメラでスキャンに戻る
            </button>
            <button
              type="button"
              onClick={closeManualEntry}
              className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-2xl bg-gray-100 text-sm font-black text-gray-600 transition hover:bg-gray-200"
            >
              <X size={16} />
              手入力をやめる
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            <button
              type="button"
              onClick={startScanning}
              className={`inline-flex h-14 w-full items-center justify-center gap-2 rounded-2xl text-base font-black text-white shadow-sm transition ${theme.buttonClass}`}
            >
              <Camera size={20} />
              バーコードをスキャン
            </button>
            <button
              type="button"
              onClick={openManualEntry}
              className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-2xl bg-gray-100 text-sm font-black text-gray-600 transition hover:bg-gray-200"
            >
              <Keyboard size={16} />
              バーコードを手入力
            </button>
          </div>
        )}

        {lookupState === 'loading' && (
          <div className="flex items-center justify-center rounded-3xl border border-gray-200 bg-white p-8">
            <LoadingSpinner />
          </div>
        )}

        {lookupState === 'found' && scannedProduct && (
          <div className="rounded-3xl border border-gray-200 bg-white p-5">
            <h2 className="mt-1 text-lg font-black text-gray-900">{scannedProduct.name || '名称未設定'}</h2>
            <div className="mt-3 space-y-1 text-sm font-bold text-gray-500">
              <p>品番: {scannedProduct.sku || scannedProduct.productCode || '-'}</p>
              <p>バーコード: {scannedProduct.barcode || scannedBarcode}</p>
              {scannedProduct.size ? <p>サイズ: {scannedProduct.size}</p> : null}
              {scannedProduct.colorName ? <p>色: {scannedProduct.colorName}</p> : null}
              <p>現在の在庫数: {Number(scannedProduct.inventoryQuantity ?? scannedProduct.quantity ?? 0).toLocaleString()}</p>
            </div>

            <div className={`mt-5 rounded-2xl border p-4 ${theme.panelClass}`}>
              <p className={`text-sm font-black ${theme.textClass}`}>追加する数</p>
              <p className={`mt-1 text-xs font-bold ${theme.lightTextClass}`}>
                {view === 'warehouse' ? '倉庫での在庫カウントを加算します。' : '店頭での在庫カウントを加算し、確定します。'}
              </p>

              {existingItem === undefined ? (
                <div className="mt-2 flex items-center justify-center rounded-2xl bg-white/60 p-3">
                  <LoadingSpinner size={16} />
                </div>
              ) : locationAlreadyCounted ? (
                <div className="mt-2 rounded-2xl bg-gray-100 px-4 py-3 text-xs font-bold leading-relaxed text-gray-900">
                  この商品は{view === 'warehouse' ? '倉庫で' : '店頭で'}<strong>{view === 'warehouse' ? 'カウント済み' : '確定済み'}</strong>です(現在 {existingCountForLocation.toLocaleString()}個)。もう一度カウントすると確認が表示されます。
                  {view === 'storefront' && formatStorefrontBreakdown(existingItem) ? (
                    <span className="mt-1 block font-bold text-gray-900/80">内訳: {formatStorefrontBreakdown(existingItem)}</span>
                  ) : null}
                </div>
              ) : existingCountForLocation > 0 ? (
                <p className="mt-2 rounded-2xl bg-ui-50 px-4 py-3 text-xs font-bold leading-relaxed text-ui">
                  すでに{existingCountForLocation.toLocaleString()}個カウント済みです。
                </p>
              ) : null}

              <div className="mt-3 flex items-center gap-2">
                <input
                  type="number"
                  inputMode="numeric"
                  min="1"
                  value={quantityInput}
                  onChange={(event) => setQuantityInput(event.target.value)}
                  placeholder="追加する数"
                  className={`h-12 w-1/2 rounded-2xl border-2 border-gray-200 bg-white px-4 text-base font-black text-gray-900 outline-none transition ${theme.focusClass}`}
                />
                <button
                  type="button"
                  onClick={() => handleSaveCount()}
                  disabled={saving || existingItem === undefined || !quantityInput || Number(quantityInput) <= 0}
                  className={`inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-2xl px-5 text-sm font-black text-white shadow-sm transition disabled:cursor-not-allowed disabled:opacity-50 ${theme.buttonClass}`}
                >
                  {saving ? <LoadingSpinner size={16} /> : <Check size={16} />}
                  カウント
                </button>
              </div>

              {saveMessage ? (
                <p className={`mt-2 text-xs font-bold ${theme.textClass}`}>{saveMessage}</p>
              ) : null}
              {saveError ? (
                <p className="mt-2 text-xs font-bold text-red-500">{saveError}</p>
              ) : null}
            </div>

            {view === 'warehouse' && (
              <div className="mt-3 rounded-2xl border border-amber-100 bg-amber-50/50 p-4">
                <div className="flex items-center gap-2">
                  <Truck size={16} className="text-amber-600" />
                  <p className="text-sm font-black text-amber-700">出庫する数(店頭への品出し)</p>
                </div>
                <p className="mt-1 text-xs font-bold text-amber-500">
                  倉庫から店頭へ移動した分を入力してください。
                </p>

                {existingItem === undefined ? (
                  <div className="mt-2 flex items-center justify-center rounded-2xl bg-white/60 p-3">
                    <LoadingSpinner size={16} />
                  </div>
                ) : existingTransferToStorefront > 0 ? (
                  <p className="mt-2 rounded-2xl bg-white px-4 py-3 text-xs font-bold leading-relaxed text-amber-600">
                    すでに{existingTransferToStorefront.toLocaleString()}個出庫済みです。追加で出庫する分だけ入力してください。
                  </p>
                ) : null}

                <div className="mt-3 flex items-center gap-2">
                  <input
                    type="number"
                    inputMode="numeric"
                    min="1"
                    value={transferQuantityInput}
                    onChange={(event) => setTransferQuantityInput(event.target.value)}
                    placeholder="出庫する数"
                    className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-1/2 rounded-2xl border-white px-4 text-base font-black text-gray-900 transition outline-none focus:border-ui"
                  />
                  <button
                    type="button"
                    onClick={handleSaveTransfer}
                    disabled={transferSaving || existingItem === undefined || !transferQuantityInput || Number(transferQuantityInput) <= 0}
                    className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-2xl bg-amber-500 px-5 text-sm font-black text-white shadow-sm transition hover:bg-amber-600 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {transferSaving ? <LoadingSpinner size={16} /> : <Truck size={16} />}
                    出庫
                  </button>
                </div>

                {transferMessage ? (
                  <p className="mt-2 text-xs font-bold text-amber-600">{transferMessage}</p>
                ) : null}
                {transferError ? (
                  <p className="mt-2 text-xs font-bold text-red-500">{transferError}</p>
                ) : null}
              </div>
            )}

            {existingItem ? (
              <div className="mt-4 border-t border-gray-100 pt-4">
                <button
                  type="button"
                  onClick={handleAddToRecount}
                  disabled={recountSaving || existingItem?.needsRecount}
                  className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-2xl bg-ui-50 text-sm font-black text-ui transition hover:bg-ui-50 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {recountSaving ? <LoadingSpinner size={16} /> : <ListChecks size={16} />}
                  {existingItem?.needsRecount ? '数え直し対象に登録済み' : '数え直し対象に追加'}
                </button>
                {recountMessage ? (
                  <p className="mt-2 text-center text-xs font-bold text-ui">{recountMessage}</p>
                ) : null}
              </div>
            ) : null}

            <button
              type="button"
              onClick={startScanning}
              className="mt-4 inline-flex h-11 w-full items-center justify-center gap-2 rounded-2xl bg-gray-900 text-sm font-black text-white transition hover:bg-gray-700"
            >
              <RefreshCw size={16} />
              次をスキャン
            </button>
          </div>
        )}

        {lookupState === 'not_found' && (
          <div className="rounded-3xl border border-red-100 bg-red-50 p-5 text-center">
            <p className="text-sm font-black text-red-600">商品が見つかりませんでした</p>
            <p className="mt-1 text-xs font-bold text-red-400">バーコード: {scannedBarcode}</p>
            <button
              type="button"
              onClick={startScanning}
              className="mt-4 inline-flex h-11 w-full items-center justify-center gap-2 rounded-2xl bg-gray-900 text-sm font-black text-white transition hover:bg-gray-700"
            >
              <RefreshCw size={16} />
              再スキャン
            </button>
          </div>
        )}

        {lookupState === 'error' && (
          <div className="rounded-3xl border border-red-100 bg-red-50 p-5 text-center">
            <p className="text-sm font-black text-red-600">商品の検索に失敗しました</p>
            <button
              type="button"
              onClick={startScanning}
              className="mt-4 inline-flex h-11 w-full items-center justify-center gap-2 rounded-2xl bg-gray-900 text-sm font-black text-white transition hover:bg-gray-700"
            >
              <RefreshCw size={16} />
              再スキャン
            </button>
          </div>
        )}

        <div>
          <div className="flex items-center gap-2">
            <History size={16} className="text-gray-500" />
            <p className="text-xs font-black uppercase tracking-[0.2em] text-gray-500">
              カウント履歴 ({localHistory.length})
            </p>
          </div>

          {visibleHistoryItems.length === 0 ? (
            <div className="mt-2 rounded-3xl border border-dashed border-gray-200 bg-white p-6 text-center text-sm font-bold text-gray-500">
              まだカウントした商品はありません。
            </div>
          ) : (
            <div className="mt-2 space-y-2">
              {visibleHistoryItems.map((entry) => (
                <div key={entry.id} className="rounded-2xl border border-gray-200 bg-white p-3">
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-sm font-black text-gray-900">{entry.name}</p>
                    <button
                      type="button"
                      onClick={() => setLocalHistory((prev) => prev.filter((h) => h.id !== entry.id))}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gray-100 text-gray-500 transition hover:bg-red-50 hover:text-red-500"
                      aria-label="履歴から削除"
                    >
                      <X size={14} />
                    </button>
                  </div>
                  <p className="mt-1 text-xs font-bold text-gray-500">
                    品番: {entry.sku || '-'} / バーコード: {entry.barcode || '-'}
                  </p>
                  {(entry.size || entry.colorName) && (
                    <p className="mt-1 text-xs font-bold text-gray-500">
                      {entry.size ? `サイズ: ${entry.size}` : ''}
                      {entry.size && entry.colorName ? ' / ' : ''}
                      {entry.colorName ? `色: ${entry.colorName}` : ''}
                    </p>
                  )}
                  <p className="mt-1 text-xs font-bold text-gray-500">
                    価格: {entry.priceTaxExcluded != null ? `¥${Number(entry.priceTaxExcluded).toLocaleString()}` : '-'}
                    {' '}(税込 {entry.priceTaxIncluded != null ? `¥${Number(entry.priceTaxIncluded).toLocaleString()}` : '-'})
                  </p>
                  <div className="mt-1 flex items-center gap-2">
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-black text-white ${
                      entry.location === 'warehouse' ? 'bg-ui' : 'bg-gray-900'
                    }`}>
                      {entry.location === 'warehouse' ? '倉庫' : '店頭'}
                    </span>
                    <p className="text-xs font-black text-gray-700">
                      今回カウント: {Number(entry.countedQuantity).toLocaleString()}個
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}

          {hasMoreHistory && (
            <button
              type="button"
              onClick={() => setHistoryShowAll(true)}
              className="mt-2 inline-flex h-11 w-full items-center justify-center gap-2 rounded-2xl bg-gray-100 text-sm font-black text-gray-600 transition hover:bg-gray-200"
            >
              続きを見る
            </button>
          )}
        </div>
      </div>

      {recountConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 sm:items-center">
          <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-xl">
            <h3 className="text-base font-black text-gray-900">
              {view === 'warehouse' ? '倉庫でカウント済みの商品です' : '店頭で確定済みの商品です'}
            </h3>
            <p className="mt-2 text-sm font-bold leading-relaxed text-gray-600">
              「{scannedProduct?.name || '名称未設定'}」は{view === 'warehouse' ? '倉庫で' : '店頭で'}<strong>{view === 'warehouse' ? 'カウント済み' : '確定済み'}</strong>(現在 {existingCountForLocation.toLocaleString()}個)です。
              入力した<strong>{quantityInput || 0}個</strong>をどう反映しますか？
            </p>

            <div className="mt-5 space-y-2">
              <button
                type="button"
                onClick={() => handleSaveCount({ skipConfirm: true })}
                disabled={saving}
                className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-gray-900 px-4 text-sm font-black text-white shadow-sm transition hover:bg-gray-900 disabled:cursor-not-allowed disabled:opacity-50"
              >
                追加でカウント(現在の数に＋{quantityInput || 0})
              </button>
              <button
                type="button"
                onClick={handleOverwriteCount}
                disabled={saving}
                className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-amber-500 px-4 text-sm font-black text-white shadow-sm transition hover:bg-amber-600 disabled:cursor-not-allowed disabled:opacity-50"
              >
                数え直し(この数で上書き → {quantityInput || 0}個)
              </button>
              <button
                type="button"
                onClick={() => setRecountConfirmOpen(false)}
                disabled={saving}
                className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-2xl bg-gray-100 px-4 text-sm font-black text-gray-600 transition hover:bg-gray-200 disabled:opacity-50"
              >
                キャンセル
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// どの画面でも上端に棚卸し中の店舗名を出す。
const StocktakePage = ({ storeId }) => (
  <>
    <StocktakeStoreBar storeId={storeId} />
    <StocktakePageBody storeId={storeId} />
  </>
);

export default StocktakePage;
