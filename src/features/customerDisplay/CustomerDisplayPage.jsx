// お客様モニター: レジの横に置き、お客様に合計・お預かり・おつりを見せる画面。
// iPhone などの小さい画面は金額だけ。iPad など大きい画面は、お会計していない間に広告画像を流す。
// アプリではなくブラウザ（Safari）でログインして開く前提。iOS の版に左右されない。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Maximize, Settings, X } from 'lucide-react';

import { useStoreSettings } from '../store/hooks';
import { getAvailableRegisters } from '../pos/utils/registerContext';
import {
  CART_STALE_MS,
  CUSTOMER_DISPLAY_MODE_NAME,
  MONITOR_HEARTBEAT_MS,
  PAID_HOLD_MS,
  getDeviceDisplayConfig,
  setDeviceDisplayConfig,
  subscribeCustomerDisplay,
  subscribeCustomerDisplayAds,
  touchMonitorHeartbeat
} from './customerDisplayService';

const AD_INTERVAL_MS = 8000;
const DEFAULT_ACCENT = '#3B6E8F';

const formatYen = (value) => `¥${Math.max(0, Math.round(Number(value) || 0)).toLocaleString('ja-JP')}`;

const useViewport = () => {
  const read = () => ({
    width: typeof window === 'undefined' ? 1024 : window.innerWidth,
    height: typeof window === 'undefined' ? 768 : window.innerHeight
  });
  const [size, setSize] = useState(read);
  useEffect(() => {
    const onResize = () => setSize(read());
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
  }, []);
  return size;
};

// 画面を消さない（Safari 16.4 以降）。タブに戻ったら取り直す。
const useWakeLock = () => {
  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.wakeLock?.request) return undefined;
    let lock = null;
    let cancelled = false;
    const acquire = async () => {
      try {
        if (document.visibilityState !== 'visible') return;
        lock = await navigator.wakeLock.request('screen');
        if (cancelled) lock?.release?.();
      } catch {
        // 省電力モードなどで断られたときは何もしない
      }
    };
    acquire();
    const onVisible = () => { if (document.visibilityState === 'visible') acquire(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      lock?.release?.();
    };
  }, []);
};

// 「ホーム画面に追加」したときに全画面のアプリとして開くための印。この画面にいる間だけ付ける
// （レジ用に追加したショートカットの開き方は変えない）。
const useStandaloneMeta = (title) => {
  useEffect(() => {
    const added = [];
    const put = (name, content) => {
      if (document.querySelector(`meta[name="${name}"]`)) return;
      const meta = document.createElement('meta');
      meta.name = name;
      meta.content = content;
      document.head.appendChild(meta);
      added.push(meta);
    };
    put('apple-mobile-web-app-capable', 'yes');
    put('mobile-web-app-capable', 'yes');
    put('apple-mobile-web-app-status-bar-style', 'black-translucent');
    put('apple-mobile-web-app-title', title);
    const prevTitle = document.title;
    document.title = title;
    return () => {
      added.forEach((meta) => meta.remove());
      document.title = prevTitle;
    };
  }, [title]);
};

const isStandalone = () => (
  (typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches)
  || (typeof navigator !== 'undefined' && navigator.standalone === true)
);

const fullscreenSupported = () => {
  if (typeof document === 'undefined') return false;
  const el = document.documentElement;
  return Boolean(el.requestFullscreen || el.webkitRequestFullscreen);
};

const isFullscreenNow = () => Boolean(document.fullscreenElement || document.webkitFullscreenElement);

const requestFullscreen = () => {
  const el = document.documentElement;
  try {
    const result = el.requestFullscreen ? el.requestFullscreen() : el.webkitRequestFullscreen?.();
    if (result?.catch) result.catch(() => {});
  } catch {
    // 対応していない端末では何もしない
  }
};

// 表示する状態を決める（会計完了は一定時間で、放置されたカートは古くなったら消す）。
const resolveScreen = (screen, now) => {
  if (!screen || !screen.state) return { state: 'idle' };
  const age = now - (Number(screen.at) || 0);
  if (screen.state === 'paid' && age > PAID_HOLD_MS) return { state: 'idle' };
  if (screen.state === 'cart' && age > CART_STALE_MS) return { state: 'idle' };
  return screen;
};

const AdSlideshow = ({ ads, className = '' }) => {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (ads.length <= 1) return undefined;
    const timer = window.setInterval(() => setIndex((current) => (current + 1) % ads.length), AD_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [ads.length]);
  const safeIndex = ads.length ? index % ads.length : 0;

  return (
    <div className={`relative h-full w-full overflow-hidden bg-black ${className}`}>
      {ads.map((ad, i) => (
        <img
          key={ad.id}
          src={ad.imageDataUrl}
          alt=""
          className={`absolute inset-0 h-full w-full object-contain transition-opacity duration-700 motion-reduce:transition-none ${i === safeIndex ? 'opacity-100' : 'opacity-0'}`}
        />
      ))}
    </div>
  );
};

const Welcome = ({ storeName, logoUrl, compact }) => (
  <div className="flex h-full w-full flex-col items-center justify-center gap-6 bg-gray-50 px-8 text-center">
    {logoUrl ? (
      <img src={logoUrl} alt="" className={`${compact ? 'h-20' : 'h-32'} w-auto max-w-[70%] object-contain`} />
    ) : null}
    <div>
      <p className={`${compact ? 'text-3xl' : 'text-5xl'} font-black tracking-tight text-gray-900`}>いらっしゃいませ</p>
      {storeName ? (
        <p className={`${compact ? 'mt-3 text-base' : 'mt-5 text-2xl'} font-bold text-gray-500`}>{storeName}</p>
      ) : null}
    </div>
  </div>
);

const ItemList = ({ screen }) => {
  const listRef = useRef(null);
  // 新しく入った商品が見えるよう、いつも一番下を出す
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [screen.items]);

  return (
    <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-8 py-4">
      {screen.hiddenCount > 0 ? (
        <p className="py-2 text-sm font-bold text-gray-500">ほか {screen.hiddenCount} 点</p>
      ) : null}
      {(screen.items || []).map((item, index) => (
        <div key={`${index}-${item.n}`} className="flex items-baseline justify-between gap-4 border-b border-gray-100 py-3">
          <div className="min-w-0">
            <p className="truncate text-xl font-bold text-gray-900">{item.n}</p>
            {item.d ? (
              <p className="mt-0.5 text-sm font-bold text-gray-500 tabular-nums">値引き -{formatYen(item.d)}</p>
            ) : null}
          </div>
          <div className="flex shrink-0 items-baseline gap-5 tabular-nums">
            <span className="text-lg font-bold text-gray-500">×{item.q}</span>
            <span className="w-32 text-right text-xl font-black text-gray-900">{formatYen(item.a)}</span>
          </div>
        </div>
      ))}
    </div>
  );
};

const AmountRow = ({ label, value, big = false, accent }) => (
  <div className="flex items-baseline justify-between gap-4">
    <span className={`${big ? 'text-2xl' : 'text-xl'} font-bold text-gray-500`}>{label}</span>
    <span
      className={`${big ? 'text-6xl' : 'text-3xl'} font-black tabular-nums text-gray-900`}
      style={accent ? { color: accent } : undefined}
    >
      {value}
    </span>
  </div>
);

const TotalsPanel = ({ screen, accent }) => (
  <div className="space-y-4 border-t border-gray-100 bg-white px-8 py-6">
    {screen.discount > 0 ? (
      <>
        <AmountRow label="小計" value={formatYen(screen.subtotal)} />
        <AmountRow label="お値引き" value={`-${formatYen(screen.discount)}`} />
      </>
    ) : null}
    <AmountRow label={`合計（${screen.itemCount || 0}点）`} value={formatYen(screen.total)} big accent={accent} />
    {screen.received > 0 ? (
      <>
        <AmountRow label="お預かり" value={formatYen(screen.received)} />
        <AmountRow label="おつり" value={formatYen(screen.change)} />
      </>
    ) : null}
  </div>
);

const PaidPanel = ({ screen, compact, accent }) => {
  const isCash = screen.method === 'cash' && screen.received > 0;
  return (
    <div className="flex h-full w-full flex-col items-center justify-center bg-white px-8">
      <div className={`w-full ${compact ? 'max-w-sm space-y-5' : 'max-w-2xl space-y-8'}`}>
        <div className="flex items-baseline justify-between gap-4">
          <span className={`${compact ? 'text-lg' : 'text-3xl'} font-bold text-gray-500`}>合計</span>
          <span className={`${compact ? 'text-3xl' : 'text-5xl'} font-black tabular-nums text-gray-900`}>{formatYen(screen.total)}</span>
        </div>
        {isCash ? (
          <>
            <div className="flex items-baseline justify-between gap-4">
              <span className={`${compact ? 'text-lg' : 'text-3xl'} font-bold text-gray-500`}>お預かり</span>
              <span className={`${compact ? 'text-3xl' : 'text-5xl'} font-black tabular-nums text-gray-900`}>{formatYen(screen.received)}</span>
            </div>
            <div className="flex items-baseline justify-between gap-4 border-t border-gray-100 pt-6">
              <span className={`${compact ? 'text-xl' : 'text-4xl'} font-black text-gray-900`}>おつり</span>
              <span
                className={`${compact ? 'text-5xl' : 'text-8xl'} font-black tabular-nums`}
                style={{ color: accent }}
              >
                {formatYen(screen.change)}
              </span>
            </div>
          </>
        ) : screen.methodLabel ? (
          <div className="flex items-baseline justify-between gap-4">
            <span className={`${compact ? 'text-lg' : 'text-3xl'} font-bold text-gray-500`}>お支払い</span>
            <span className={`${compact ? 'text-xl' : 'text-4xl'} font-black text-gray-900`}>{screen.methodLabel}</span>
          </div>
        ) : null}
        <p className={`${compact ? 'pt-4 text-2xl' : 'pt-8 text-4xl'} text-center font-black text-gray-900`}>
          ありがとうございました
        </p>
      </div>
    </div>
  );
};

// 小さい画面（iPhone）のお会計中: 合計を大きく、最後に入った商品を1行。
const CompactCart = ({ screen, accent }) => {
  const last = (screen.items || [])[screen.items?.length - 1];
  return (
    <div className="flex h-full w-full flex-col justify-center gap-6 bg-white px-6">
      {last ? (
        <div className="flex items-baseline justify-between gap-3 border-b border-gray-100 pb-4">
          <p className="min-w-0 truncate text-lg font-bold text-gray-900">{last.n}</p>
          <p className="shrink-0 text-lg font-black tabular-nums text-gray-900">×{last.q} {formatYen(last.a)}</p>
        </div>
      ) : null}
      <div>
        <p className="text-lg font-bold text-gray-500">合計（{screen.itemCount || 0}点）</p>
        <p className="mt-1 text-right text-6xl font-black tabular-nums" style={{ color: accent }}>{formatYen(screen.total)}</p>
      </div>
      {screen.discount > 0 ? (
        <p className="text-right text-base font-bold text-gray-500 tabular-nums">お値引き -{formatYen(screen.discount)}</p>
      ) : null}
      {screen.received > 0 ? (
        <div className="space-y-2 border-t border-gray-100 pt-4">
          <div className="flex items-baseline justify-between">
            <span className="text-lg font-bold text-gray-500">お預かり</span>
            <span className="text-3xl font-black tabular-nums text-gray-900">{formatYen(screen.received)}</span>
          </div>
          <div className="flex items-baseline justify-between">
            <span className="text-lg font-bold text-gray-500">おつり</span>
            <span className="text-3xl font-black tabular-nums text-gray-900">{formatYen(screen.change)}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
};

const MonitorMenu = ({ registerName, onClose, onExit, canFullscreen, standalone }) => (
  <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6" onClick={onClose}>
    <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-sm" onClick={(event) => event.stopPropagation()}>
      <div className="mb-4 flex items-start justify-between gap-3">
        <div>
          <p className="text-xl font-black text-gray-900">{CUSTOMER_DISPLAY_MODE_NAME}</p>
          <p className="mt-1 text-sm font-bold text-gray-500">連動中のレジ: {registerName}</p>
        </div>
        <button type="button" onClick={onClose} aria-label="閉じる" className="flex h-11 w-11 items-center justify-center rounded-full bg-gray-100 text-gray-700">
          <X size={20} strokeWidth={1.5} />
        </button>
      </div>
      <div className="space-y-3">
        {canFullscreen ? (
          <button
            type="button"
            onClick={() => { requestFullscreen(); onClose(); }}
            className="flex h-14 w-full items-center justify-center gap-2 rounded-2xl bg-gray-900 text-base font-black text-white"
          >
            <Maximize size={18} strokeWidth={1.5} />
            全画面にする
          </button>
        ) : null}
        {!standalone ? (
          <p className="rounded-2xl bg-gray-50 px-4 py-3 text-sm font-bold leading-relaxed text-gray-500">
            Safari の共有ボタン →「ホーム画面に追加」で、次からはアドレスバーの無い全画面で開けます。
          </p>
        ) : null}
        <button
          type="button"
          onClick={onExit}
          className="flex h-14 w-full items-center justify-center rounded-2xl bg-gray-100 text-base font-black text-gray-900"
        >
          この端末をレジに戻す
        </button>
      </div>
    </div>
  </div>
);

// 画面の中身（状態ごとの表示）。データの読み込みとは分けておく。
export const CustomerDisplayBody = ({ screen, ads = [], compact, accent, storeName, logoUrl }) => {
  const hasAds = !compact && ads.length > 0;
  if (screen.state === 'paid') {
    return <PaidPanel screen={screen} compact={compact} accent={accent} />;
  }
  if (screen.state === 'cart') {
    if (compact) return <CompactCart screen={screen} accent={accent} />;
    return (
      <div className="flex h-full w-full">
        {hasAds ? (
          <div className="h-full w-[55%] shrink-0">
            <AdSlideshow ads={ads} />
          </div>
        ) : null}
        <div className="flex h-full min-w-0 flex-1 flex-col bg-white">
          <div className="px-8 pb-2 pt-6">
            <p className="text-2xl font-black text-gray-900">お会計</p>
          </div>
          <ItemList screen={screen} />
          <TotalsPanel screen={screen} accent={accent} />
        </div>
      </div>
    );
  }
  if (hasAds) return <AdSlideshow ads={ads} />;
  return <Welcome storeName={storeName} logoUrl={logoUrl} compact={compact} />;
};

export const CustomerDisplayPage = ({ storeId }) => {
  const { settings } = useStoreSettings(storeId);
  const config = useMemo(() => getDeviceDisplayConfig(storeId), [storeId]);
  const registerId = config?.registerId || '';
  const { width, height } = useViewport();
  const compact = Math.min(width, height) < 600;
  const accent = settings?.customerThemeColor || DEFAULT_ACCENT;

  const [docData, setDocData] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [ads, setAds] = useState([]);
  const [now, setNow] = useState(() => Date.now());
  const [menuOpen, setMenuOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(() => (typeof document !== 'undefined' ? isFullscreenNow() : false));
  const standalone = isStandalone();

  useWakeLock();
  useStandaloneMeta(CUSTOMER_DISPLAY_MODE_NAME);

  const registerName = useMemo(() => {
    const registers = getAvailableRegisters(settings?.registers, settings?.departments);
    return registers.find((register) => register.id === registerId)?.name || registerId;
  }, [registerId, settings?.registers, settings?.departments]);

  useEffect(() => {
    if (!storeId || !registerId) return undefined;
    return subscribeCustomerDisplay(
      storeId,
      registerId,
      (data) => { setDocData(data); setLoadError(''); },
      (error) => {
        console.error('[customerDisplay] subscribe failed', error);
        setLoadError('レジの画面を読み込めませんでした。このアカウントが店舗のメンバーか確認してください。');
      }
    );
  }, [storeId, registerId]);

  // 大きい画面だけ広告を読む（iPhone では読まない）
  useEffect(() => {
    if (!storeId || compact) return undefined;
    return subscribeCustomerDisplayAds(
      storeId,
      (list) => setAds(list.filter((ad) => ad.isActive !== false && ad.imageDataUrl)),
      (error) => console.warn('[customerDisplay] ads subscribe failed', error?.code || error)
    );
  }, [storeId, compact]);

  // レジに「モニターが見ている」と知らせる
  useEffect(() => {
    if (!storeId || !registerId) return undefined;
    const info = { compact, width, height };
    const beat = () => {
      touchMonitorHeartbeat(storeId, registerId, info).catch((error) => {
        console.warn('[customerDisplay] heartbeat failed', error?.code || error);
      });
    };
    beat();
    const timer = window.setInterval(beat, MONITOR_HEARTBEAT_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') beat(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // 画面サイズが少し変わるたびに書かない
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeId, registerId, compact]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const onChange = () => setFullscreen(isFullscreenNow());
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      document.removeEventListener('webkitfullscreenchange', onChange);
    };
  }, []);

  const exitMonitor = () => {
    setDeviceDisplayConfig(storeId, null);
    window.location.replace('/?mode=admin&admin_tab=settings');
  };

  if (!config) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-gray-50 p-6 text-center">
        <p className="text-xl font-black text-gray-900">この端末は{CUSTOMER_DISPLAY_MODE_NAME}に設定されていません</p>
        <p className="max-w-md text-sm font-bold leading-relaxed text-gray-500">
          設定 → 基本設定 → レジ設定 の「{CUSTOMER_DISPLAY_MODE_NAME}」で、連動するレジを選んでください。
        </p>
        <button
          type="button"
          onClick={() => window.location.replace('/?mode=admin&admin_tab=settings')}
          className="h-14 rounded-2xl bg-gray-900 px-6 text-base font-black text-white"
        >
          設定を開く
        </button>
      </div>
    );
  }

  const screen = resolveScreen(docData?.screen, now);
  const hasAds = !compact && ads.length > 0; // iPhone では広告を出さない（読まない）
  const showFullscreenHint = !compact && !fullscreen && !standalone && fullscreenSupported();

  const body = (
    <CustomerDisplayBody
      screen={screen}
      ads={hasAds ? ads : []}
      compact={compact}
      accent={accent}
      storeName={settings?.name && settings.name !== 'My Store' ? settings.name : ''}
      logoUrl={settings?.customerLogoUrl}
    />
  );

  return (
    <div
      className="fixed inset-0 select-none overflow-hidden bg-gray-50 text-gray-900"
      style={{
        paddingTop: 'env(safe-area-inset-top)',
        paddingBottom: 'env(safe-area-inset-bottom)',
        paddingLeft: 'env(safe-area-inset-left)',
        paddingRight: 'env(safe-area-inset-right)'
      }}
    >
      {body}

      {loadError ? (
        <div className="absolute inset-x-4 top-4 rounded-2xl bg-amber-50 px-4 py-3 text-sm font-bold text-amber-900">
          {loadError}
        </div>
      ) : null}

      {showFullscreenHint ? (
        <button
          type="button"
          onClick={requestFullscreen}
          className="absolute bottom-4 left-4 flex h-11 items-center gap-2 rounded-full bg-white/90 px-4 text-sm font-bold text-gray-700 shadow-sm"
        >
          <Maximize size={16} strokeWidth={1.5} />
          全画面にする
        </button>
      ) : null}

      {/* スタッフ用の設定ボタン。お客様の目に付かないよう薄く */}
      <button
        type="button"
        onClick={() => setMenuOpen(true)}
        aria-label="モニターの設定"
        className="absolute right-2 top-2 flex h-11 w-11 items-center justify-center rounded-full text-gray-300 opacity-60"
        style={{ marginTop: 'env(safe-area-inset-top)' }}
      >
        <Settings size={18} strokeWidth={1.5} />
      </button>

      {menuOpen ? (
        <MonitorMenu
          registerName={registerName}
          onClose={() => setMenuOpen(false)}
          onExit={exitMonitor}
          canFullscreen={fullscreenSupported() && !fullscreen}
          standalone={standalone}
        />
      ) : null}
    </div>
  );
};

export default CustomerDisplayPage;
