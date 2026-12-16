// ポータル（AKUTO Core）の「分析」に埋め込む閲覧専用の分析画面（/embed/analytics）。
// ログインは無し。ポータルが発行した入場券（URL の #ticket=…）で、見てよい店舗の分析だけを
// POS の関数 getEmbedAnalytics から受け取って、POS の分析画面と同じ部品で表示する。
// お客様・スタッフを特定できる項目は関数側で外してある。書き込みはしない。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { httpsCallable } from 'firebase/functions';

import { functionsApi } from '../../../../shared/api/firebase/client';
import { AuthContext } from '../../../../app/providers/AuthContext';
import AnalyticsDashboard from '../AnalyticsDashboard';
import { AnalyticsEmbedContext } from './analyticsEmbedContext';

const TICKET_KEY = 'akuto-embed-analytics-ticket';
const callEmbed = httpsCallable(functionsApi, 'getEmbedAnalytics', { timeout: 120000 });

// 入場券は URL の # から受け取り、アドレス欄からは消す（再読み込み用にこのタブだけに残す）
const readTicket = () => {
  const params = new URLSearchParams(String(window.location.hash || '').replace(/^#/, ''));
  const fromHash = params.get('ticket');
  if (fromHash) {
    try { window.sessionStorage.setItem(TICKET_KEY, fromHash); } catch { /* 保存できなくても続ける */ }
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    return { ticket: fromHash, storeId: params.get('store') || '' };
  }
  let saved = '';
  try { saved = window.sessionStorage.getItem(TICKET_KEY) || ''; } catch { saved = ''; }
  return { ticket: saved, storeId: '' };
};

// 埋め込みでは店舗・ログインの状態を持たない（分析画面は embed の店舗だけを見る）
const EMBED_AUTH = { currentUser: null, storeId: null, role: null, loading: false };

const sortPeriods = (list) => [...(Array.isArray(list) ? list : [])]
  .sort((left, right) => String(left?.start || '').localeCompare(String(right?.start || '')));

const messageOf = (error) => String(error?.message || '').replace(/^.*?:\s*/, '') || '読み込めませんでした。';

const Notice = ({ children }) => (
  <div className="flex min-h-screen items-center justify-center bg-gray-50 p-6">
    <div className="max-w-md rounded-3xl bg-white p-8 text-center text-sm font-bold text-gray-500 shadow-sm">
      {children}
    </div>
  </div>
);

// ポータルの中では iframe の高さを中身に合わせてもらう（スクロールを画面に1つにする）
const useReportHeight = (ref) => {
  useEffect(() => {
    const el = ref.current;
    if (!el || window.parent === window || typeof ResizeObserver === 'undefined') return undefined;
    // 枠の中ではスクロールさせず、ホイール・スワイプをそのままポータルのページへ渡す。
    // POS 全体の overscroll-behavior: none（index.css）は枠の外へのスクロールの受け渡しも止めるので、ここでは戻す。
    const roots = [document.documentElement, document.body];
    const saved = roots.map((node) => [node.style.overscrollBehavior, node.style.overflowY]);
    roots.forEach((node) => { node.style.overscrollBehavior = 'auto'; node.style.overflowY = 'hidden'; });
    const report = () => {
      const height = Math.ceil(Math.max(el.scrollHeight, el.getBoundingClientRect().height)) + 2;
      window.parent.postMessage({ type: 'akuto:embed-height', height }, '*');
    };
    const observer = new ResizeObserver(report);
    observer.observe(el);
    report();
    return () => {
      observer.disconnect();
      roots.forEach((node, index) => {
        [node.style.overscrollBehavior, node.style.overflowY] = saved[index];
      });
    };
  }, [ref]);
};

const EmbedAnalyticsPage = () => {
  const rootRef = useRef(null);
  useReportHeight(rootRef);
  const [{ ticket, storeId: initialStoreId }] = useState(readTicket);
  const [stores, setStores] = useState(null);
  const [storeId, setStoreId] = useState(initialStoreId);
  // { storeId, data }。店舗を切り替えた直後は前の店舗の分を使わない
  const [loadedMasters, setLoadedMasters] = useState(null);
  const masters = loadedMasters?.storeId === storeId ? loadedMasters.data : null;
  const [error, setError] = useState(ticket ? '' : 'ポータルの「分析」から開いてください。');

  useEffect(() => {
    if (!ticket) return undefined;
    let cancelled = false;
    callEmbed({ ticket, kind: 'stores' })
      .then(({ data }) => {
        if (cancelled) return;
        const list = Array.isArray(data?.stores) ? data.stores : [];
        setStores(list);
        setStoreId((current) => (list.some((s) => s.storeId === current) ? current : list[0]?.storeId || ''));
        if (list.length === 0) setError('見られる店舗がありません。');
      })
      .catch((e) => { if (!cancelled) setError(messageOf(e)); });
    return () => { cancelled = true; };
  }, [ticket]);

  useEffect(() => {
    if (!ticket || !storeId) return undefined;
    let cancelled = false;
    callEmbed({ ticket, storeId, kind: 'masters' })
      .then(({ data }) => {
        if (cancelled) return;
        setLoadedMasters({ storeId, data: { ...data, periods: sortPeriods(data?.periods) } });
      })
      .catch((e) => { if (!cancelled) setError(messageOf(e)); });
    return () => { cancelled = true; };
  }, [ticket, storeId]);

  const load = useCallback(
    async (kind, payload = {}) => (await callEmbed({ ...payload, ticket, storeId, kind })).data || {},
    [ticket, storeId]
  );

  const embedValue = useMemo(
    () => (masters ? { storeId, masters, load } : null),
    [storeId, masters, load]
  );

  if (error) return <Notice>{error}</Notice>;

  return (
    <AuthContext.Provider value={EMBED_AUTH}>
      <div ref={rootRef} className={`bg-gray-50 ${window.parent === window ? 'min-h-screen p-4 sm:p-6' : 'p-1'}`}>
        {Array.isArray(stores) && stores.length > 1 && (
          <div className="mb-5 flex flex-wrap gap-2">
            {stores.map((store) => (
              <button
                key={store.storeId}
                type="button"
                onClick={() => setStoreId(store.storeId)}
                aria-pressed={store.storeId === storeId}
                className={`min-h-[44px] rounded-full px-5 text-sm font-black transition-colors ${
                  store.storeId === storeId
                    ? 'bg-[#3B6E8F] text-white'
                    : 'border-2 border-gray-200 bg-white text-gray-700 hover:border-gray-300'
                }`}
              >
                {store.name}
              </button>
            ))}
          </div>
        )}
        {embedValue ? (
          <AnalyticsEmbedContext.Provider value={embedValue}>
            <AnalyticsDashboard key={storeId} mode="analytics" />
          </AnalyticsEmbedContext.Provider>
        ) : (
          <div className="rounded-3xl bg-white p-10 text-center text-sm font-bold text-gray-500 shadow-sm">
            読み込んでいます
          </div>
        )}
      </div>
    </AuthContext.Provider>
  );
};

export default EmbedAnalyticsPage;
