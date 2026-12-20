import React from 'react';
import { Store } from 'lucide-react';

import { useStoreDisplayName } from '../hooks/useStoreDisplayName';

// 棚卸しアプリの上端に「どの店舗の棚卸しか」を常に出す帯。
// スタッフが店舗をまたいで棚卸しを手伝うので、数えている店を取り違えないようにする(2026-12-20)。
const StocktakeStoreBar = ({ storeId }) => {
  const storeName = useStoreDisplayName(storeId);

  return (
    <div className="sticky top-0 z-40 border-b border-gray-200 bg-white/95 px-4 pb-2 pt-[calc(env(safe-area-inset-top)+0.5rem)] backdrop-blur">
      <div className="mx-auto flex max-w-md items-center gap-2">
        <Store size={16} className="shrink-0 text-gray-500" aria-hidden="true" />
        <span className="text-xs font-bold text-gray-500">棚卸し中の店舗</span>
        <span className="min-w-0 truncate text-base font-black text-gray-900">
          {storeName || '読み込み中…'}
        </span>
      </div>
    </div>
  );
};

export default StocktakeStoreBar;
