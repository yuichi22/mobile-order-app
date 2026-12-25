import React, { useEffect, useState } from 'react';
import { collection, getDocs, orderBy, query, Timestamp, where } from 'firebase/firestore';
import { Archive } from 'lucide-react';

import { db } from '../../../shared/api/firebase/client';
import { CASH_DRAWER_LOG_TYPE_LABELS } from '../../../shared/utils/cashDrawerLog';
import { formatCurrency } from '../Analytics/utils/dailyClosingHelpers';

// 日計(締め)に出す「会計の外でドロワーを開けた記録」(stores/{storeId}/cashDrawerLogs)。
// 手動の「ドロワー」ボタン(両替・釣銭補充・その他)と、現金返金で開けたものが対象。
// 会計完了の自動開放は会計伝票が記録なので含まない。現金差額を確かめるときの手がかり。
// 読めるのは店長以上(ルール)。スタッフでは読めないので何も出さない。
// 営業日(JST)の 0:00〜24:00 に作られた記録を、店舗の全レジぶん出す(古い記録は registerId を持たない)。
const formatTime = (value) => {
  const date = value?.toDate ? value.toDate() : null;
  if (!date) return '';
  return new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' }).format(date);
};

const DailyCashDrawerLogs = ({ storeId, dateKey, reloadKey = 0 }) => {
  // 読み込んだ日付ごとに持ち、表示中の日付と違う結果は出さない(日付を切り替えた直後に前日分を見せない)。
  const [loaded, setLoaded] = useState({ key: '', logs: [], readable: true });
  const loadKey = `${storeId || ''}|${dateKey || ''}`;

  useEffect(() => {
    if (!storeId || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))) return undefined;
    let cancelled = false;
    const start = new Date(`${dateKey}T00:00:00+09:00`);
    const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
    (async () => {
      try {
        const snap = await getDocs(query(
          collection(db, 'stores', storeId, 'cashDrawerLogs'),
          where('createdAt', '>=', Timestamp.fromDate(start)),
          where('createdAt', '<', Timestamp.fromDate(end)),
          orderBy('createdAt', 'asc')
        ));
        if (cancelled) return;
        setLoaded({ key: `${storeId}|${dateKey}`, logs: snap.docs.map((d) => ({ id: d.id, ...d.data() })), readable: true });
      } catch (error) {
        if (cancelled) return;
        if (error?.code !== 'permission-denied') console.error('[cash drawer logs load error]', error);
        setLoaded({ key: `${storeId}|${dateKey}`, logs: [], readable: false });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [storeId, dateKey, reloadKey]);

  if (!loaded.readable) return null;
  const logs = loaded.key === loadKey ? loaded.logs : [];

  return (
    <div className="w-full rounded-xl bg-white px-3 py-2 ring-1 ring-gray-100">
      <div className="mb-1 flex items-center gap-1.5 text-[11px] font-black text-gray-500">
        <Archive size={12} />
        会計の外でドロワーを開けた記録
        <span className="text-gray-900">{logs.length}件</span>
      </div>
      {logs.length === 0 ? (
        <p className="text-[11px] font-bold text-gray-400">この日はありません。</p>
      ) : (
        // 件数が多い日に日計が縦に伸びないよう、10行ほどの高さでこの枠の中だけスクロールする。
        <ul className="max-h-[15.5rem] divide-y divide-gray-100 overflow-y-auto overscroll-contain pr-1">
          {logs.map((log) => {
            const typeLabel = CASH_DRAWER_LOG_TYPE_LABELS[log.type] || log.type || '手動';
            const reasonLabel = log.reasonLabel || log.reason || '';
            return (
              <li key={log.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-1 text-[11px] font-bold text-gray-700">
                <span className="w-10 shrink-0 font-black tabular-nums text-gray-900">{formatTime(log.createdAt)}</span>
                <span className="font-black text-gray-900">{typeLabel}</span>
                {reasonLabel && <span>{reasonLabel}</span>}
                {Number(log.amount || 0) > 0 && <span className="font-black tabular-nums">{formatCurrency(log.amount)}</span>}
                {log.note && <span className="text-gray-500">「{log.note}」</span>}
                {log.registerName && <span className="text-gray-500">{log.registerName}</span>}
                <span className="text-gray-500">{log.userName || '不明'}</span>
                {log.ok === false && (
                  <span className="rounded bg-red-50 px-1 font-black text-red-600">開けなかった{log.error ? `（${log.error}）` : ''}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};

export default DailyCashDrawerLogs;
