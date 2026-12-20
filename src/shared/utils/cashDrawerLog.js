import { addDoc, collection, serverTimestamp } from 'firebase/firestore';
import { getAuth } from 'firebase/auth';

import { db } from '../api/firebase/client';

// キャッシュドロワーを「会計の外で」開けた記録 stores/{storeId}/cashDrawerLogs。
// 手動の「ドロワー」ボタン(type=manual)と、現金返金(返品・取消)で開けたとき(type=refund)に書く。
// 会計完了の自動開放は会計伝票そのものが記録なので書かない。
// 日計(締め)の「ドロワーを開けた記録」で businessDate ごとに読む。ルールは create のみ・店長以上が読める。

export const CASH_DRAWER_MANUAL_REASONS = [
  { id: 'exchange', label: '両替' },
  { id: 'change_fund', label: '釣銭補充' },
  { id: 'other', label: 'その他' }
];

export const CASH_DRAWER_LOG_TYPE_LABELS = {
  manual: '手動',
  refund: '現金返金'
};

// JST の営業日 YYYY-MM-DD(会計・締めの businessDate と同じ表現)。
export const getCashDrawerBusinessDate = (date = new Date()) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
}).format(date);

// 記録に失敗してもドロワー操作・返金は止めない(呼び出し側の処理を人質にしない)。
export const recordCashDrawerLog = async (storeId, entry = {}) => {
  if (!storeId) return;
  const user = entry.user || getAuth().currentUser || null;
  try {
    await addDoc(collection(db, 'stores', storeId, 'cashDrawerLogs'), {
      type: entry.type || 'manual',
      reason: entry.reason || '',
      reasonLabel: entry.reasonLabel || '',
      note: entry.note || '',
      amount: Number(entry.amount || 0),
      transactionIds: Array.isArray(entry.transactionIds) ? entry.transactionIds.filter(Boolean) : [],
      ok: entry.ok !== false,
      error: entry.error || '',
      registerMode: entry.registerMode || '',
      registerId: entry.registerId || '',
      registerName: entry.registerName || '',
      uid: user?.uid || '',
      userName: user?.displayName || user?.email || '',
      role: entry.role || '',
      businessDate: getCashDrawerBusinessDate(),
      createdAt: serverTimestamp()
    });
  } catch (logError) {
    console.error('[cash drawer log error]', logError);
  }
};
