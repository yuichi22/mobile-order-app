import React, { useState } from 'react';
import { AlertTriangle } from 'lucide-react';

import { useStoreDisplayName } from '../hooks/useStoreDisplayName';

// 棚卸し QR(/stocktake?store_id=…)の店舗と、ログイン中のアカウントの店舗が違うときの画面。
// アカウントは1店舗にひも付くため、そのまま開くとログイン中の店舗の棚卸しに数えてしまう。
// 黙って切り替えず、ログインし直すか、今の店舗のまま開くかを選んでもらう(2026-12-20)。
const StocktakeStoreMismatch = ({ qrStoreId, currentStoreId, onRelogin, onUseCurrent }) => {
  const qrStoreName = useStoreDisplayName(qrStoreId);
  const currentStoreName = useStoreDisplayName(currentStoreId);
  const [busy, setBusy] = useState(false);

  const handleRelogin = async () => {
    setBusy(true);
    try {
      await onRelogin();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-gray-50 p-4">
      <div className="mx-auto max-w-md space-y-4 pt-6">
        <h1 className="text-xl font-black text-gray-900">棚卸し</h1>
        <div className="space-y-3 rounded-3xl border border-amber-200 bg-amber-50 p-5">
          <div className="flex items-start gap-2">
            <AlertTriangle size={20} className="mt-0.5 shrink-0 text-amber-600" aria-hidden="true" />
            <p className="text-sm font-bold leading-relaxed text-gray-900">
              この QR は「{qrStoreName || '…'}」の棚卸しです。
              今は「{currentStoreName || '…'}」のアカウントでログインしています。
            </p>
          </div>
          <p className="text-xs font-bold leading-relaxed text-gray-600">
            「{qrStoreName || '…'}」の商品を数えるには、その店舗のアカウントでログインし直してください。
            ログアウトすると、この端末の「{currentStoreName || '…'}」のログインも外れます。
          </p>
        </div>
        <button
          type="button"
          onClick={handleRelogin}
          disabled={busy}
          className="flex h-14 w-full items-center justify-center rounded-2xl bg-gray-900 text-base font-black text-white disabled:opacity-60"
        >
          {busy ? 'ログアウト中…' : `「${qrStoreName || '…'}」でログインし直す`}
        </button>
        <button
          type="button"
          onClick={onUseCurrent}
          className="flex h-12 w-full items-center justify-center rounded-2xl border border-gray-200 bg-white text-sm font-bold text-gray-700"
        >
          「{currentStoreName || '…'}」の棚卸しを開く
        </button>
      </div>
    </div>
  );
};

export default StocktakeStoreMismatch;
