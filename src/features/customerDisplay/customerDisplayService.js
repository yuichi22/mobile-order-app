// お客様モニター（レジの横に置く、お客様に向けた画面）。
//
// 仕組み:
//   レジ端末 → stores/{storeId}/customerDisplays/{registerId} の screen に「今のお会計」を書く
//   お客様モニター端末 → 同じ doc を購読して表示する（別の端末・ブラウザでよい）
// モニターは数分おきに monitorSeenAt を書く。レジは「最近モニターが見ている」ときだけ書くので、
// モニターを置いていない店では書き込みが発生しない。
// 端末の役割（レジ / お客様モニター）は端末ごとなので localStorage に置く（レジ選択と同じ）。
import {
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc
} from 'firebase/firestore';

import { db } from '../../shared/api/firebase/client';
import { DEFAULT_REGISTER_ID } from '../pos/utils/registerContext';

export const CUSTOMER_DISPLAY_MODE_NAME = 'お客様モニター';
export const CUSTOMER_DISPLAY_PATH = '/display';

// モニターが見ている印の間隔と、レジが「見ている」とみなす長さ。
export const MONITOR_HEARTBEAT_MS = 4 * 60 * 1000;
const MONITOR_ALIVE_MS = 15 * 60 * 1000;
// 会計完了の表示をどれだけ残すか（次のお客様のカートが始まれば、その時点で切り替わる）。
export const PAID_HOLD_MS = 40 * 1000;
// レジが閉じられたままカートが残った場合に、いつまでも金額を出さない。
export const CART_STALE_MS = 30 * 60 * 1000;
const MAX_ITEMS = 40;
const PUBLISH_DEBOUNCE_MS = 200;

// ---------------------------------------------------------------------------
// 端末の役割（この端末をお客様モニターにするか）
// ---------------------------------------------------------------------------

const storageKey = (storeId, suffix) => `akuto:${storeId || 'default'}:${suffix}`;

export const getDeviceDisplayConfig = (storeId) => {
  if (typeof window === 'undefined' || !storeId) return null;
  try {
    const raw = window.localStorage.getItem(storageKey(storeId, 'customerDisplay'));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.enabled !== true || !parsed.registerId) return null;
    return { enabled: true, registerId: String(parsed.registerId) };
  } catch {
    return null;
  }
};

export const setDeviceDisplayConfig = (storeId, config) => {
  if (typeof window === 'undefined' || !storeId) return;
  try {
    if (!config || !config.enabled) {
      window.localStorage.removeItem(storageKey(storeId, 'customerDisplay'));
    } else {
      window.localStorage.setItem(
        storageKey(storeId, 'customerDisplay'),
        JSON.stringify({ enabled: true, registerId: String(config.registerId || DEFAULT_REGISTER_ID) })
      );
    }
  } catch {
    // localStorage が使えない環境では保存しない
  }
};

const getActiveRegisterId = (storeId) => {
  if (typeof window === 'undefined') return DEFAULT_REGISTER_ID;
  try {
    return window.localStorage.getItem(storageKey(storeId, 'activeRegisterId')) || DEFAULT_REGISTER_ID;
  } catch {
    return DEFAULT_REGISTER_ID;
  }
};

const displayDocRef = (storeId, registerId) => doc(db, 'stores', storeId, 'customerDisplays', registerId);

// ---------------------------------------------------------------------------
// レジ側: 今のお会計を書く
// ---------------------------------------------------------------------------

const toMillis = (value) => {
  if (!value) return 0;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (typeof value === 'number') return value;
  return 0;
};

const channels = new Map();

const getChannel = (storeId, registerId) => {
  const key = `${storeId}/${registerId}`;
  let channel = channels.get(key);
  if (channel) return channel;

  channel = {
    storeId,
    registerId,
    monitorSeenAt: 0,
    disabled: false,
    lastJson: '',
    lastState: 'idle',
    pending: null,
    timer: null,
    unsubscribe: null
  };
  channels.set(key, channel);

  try {
    channel.unsubscribe = onSnapshot(
      displayDocRef(storeId, registerId),
      (snap) => {
        const wasAlive = isMonitorAlive(channel);
        channel.monitorSeenAt = toMillis(snap.data()?.monitorSeenAt);
        // モニターが今つながった → 手元の最新状態をすぐ送る
        if (!wasAlive && isMonitorAlive(channel) && channel.pending) {
          channel.lastJson = '';
          flush(channel);
        }
      },
      (error) => {
        // ルール未反映などで読めないときは、レジの操作を邪魔しないよう黙って止める
        channel.disabled = true;
        console.warn('[customerDisplay] subscribe failed', error?.code || error);
      }
    );
  } catch {
    channel.disabled = true;
  }

  return channel;
};

const isMonitorAlive = (channel) => (
  channel.monitorSeenAt > 0 && Date.now() - channel.monitorSeenAt < MONITOR_ALIVE_MS
);

const flush = (channel) => {
  if (channel.timer) {
    window.clearTimeout(channel.timer);
    channel.timer = null;
  }
  const screen = channel.pending;
  if (!screen || channel.disabled || !isMonitorAlive(channel)) return;

  const json = JSON.stringify(screen);
  if (json === channel.lastJson) return;
  channel.lastJson = json;

  setDoc(
    displayDocRef(channel.storeId, channel.registerId),
    { screen: { ...screen, at: Date.now() }, updatedAt: serverTimestamp() },
    { merge: true }
  ).catch((error) => {
    channel.lastJson = '';
    if (error?.code === 'permission-denied') channel.disabled = true;
    console.warn('[customerDisplay] publish failed', error?.code || error);
  });
};

const queue = (storeId, screen, { immediate = false } = {}) => {
  if (!storeId || typeof window === 'undefined') return;
  const registerId = getActiveRegisterId(storeId);
  const channel = getChannel(storeId, registerId);

  // 会計完了の表示中は、カートが空になった通知(=会計直後の片付け)で消さない。
  if (screen.state === 'idle' && channel.lastState === 'paid') return;
  channel.lastState = screen.state;
  channel.pending = screen;

  if (immediate) {
    flush(channel);
    return;
  }
  if (channel.timer) window.clearTimeout(channel.timer);
  channel.timer = window.setTimeout(() => flush(channel), PUBLISH_DEBOUNCE_MS);
};

const yen = (value) => Math.max(0, Math.round(Number(value) || 0));

/**
 * カートの状態を送る。
 * lines: [{ name, quantity, amount(税込・個別割引後), discount(税込) }]
 */
export const publishCustomerDisplayCart = (storeId, {
  lines = [],
  subtotal = 0,
  discount = 0,
  total = 0,
  received = 0
} = {}) => {
  const cleanLines = (Array.isArray(lines) ? lines : [])
    .filter((line) => line && Number(line.quantity) > 0)
    .map((line) => ({
      n: String(line.name || '').slice(0, 60),
      q: Number(line.quantity) || 0,
      a: yen(line.amount),
      ...(yen(line.discount) > 0 ? { d: yen(line.discount) } : {})
    }));

  if (cleanLines.length === 0) {
    queue(storeId, { state: 'idle' });
    return;
  }

  const totalYen = yen(total);
  const receivedYen = yen(received);
  queue(storeId, {
    state: 'cart',
    items: cleanLines.slice(-MAX_ITEMS),
    hiddenCount: Math.max(0, cleanLines.length - MAX_ITEMS),
    itemCount: cleanLines.reduce((sum, line) => sum + line.q, 0),
    subtotal: yen(subtotal),
    discount: yen(discount),
    total: totalYen,
    ...(receivedYen > 0 ? { received: receivedYen, change: Math.max(0, receivedYen - totalYen) } : {})
  });
};

/** 会計完了（AdminApp の会計結果から呼ぶ）。 */
export const publishCustomerDisplayPaid = (storeId, payload) => {
  if (!payload) return;
  const method = payload.paymentMethod || payload.method || '';
  const total = yen(payload.totalAmount ?? payload.total);
  const isCash = method === 'cash';
  const received = isCash ? yen(payload.receivedAmount ?? payload.paymentAmount) : 0;
  const change = isCash ? yen(payload.changeAmount ?? payload.change) : 0;
  queue(storeId, {
    state: 'paid',
    total,
    method,
    methodLabel: String(payload.paymentMethodLabel || '').slice(0, 30),
    ...(isCash ? { received, change } : {})
  }, { immediate: true });
};

// ---------------------------------------------------------------------------
// モニター側
// ---------------------------------------------------------------------------

export const subscribeCustomerDisplay = (storeId, registerId, onData, onError) => (
  onSnapshot(
    displayDocRef(storeId, registerId),
    (snap) => onData(snap.exists() ? snap.data() : null),
    onError
  )
);

export const touchMonitorHeartbeat = (storeId, registerId, info = {}) => (
  setDoc(
    displayDocRef(storeId, registerId),
    { monitorSeenAt: serverTimestamp(), monitorInfo: info },
    { merge: true }
  )
);

// ---------------------------------------------------------------------------
// 広告（iPad など大きい画面のモニターで、お会計していない間に流す画像）
// 画像は縮小した JPEG を doc に直接持つ（Storage のルールでは店のメンバーを確かめられないため）。
// ---------------------------------------------------------------------------

const adsCollection = (storeId) => collection(db, 'stores', storeId, 'customerDisplayAds');

export const subscribeCustomerDisplayAds = (storeId, onData, onError) => (
  onSnapshot(
    query(adsCollection(storeId), orderBy('sortOrder', 'asc')),
    (snap) => onData(snap.docs.map((d) => ({ id: d.id, ...d.data() }))),
    onError
  )
);

const MAX_AD_EDGE = 1600;
const MAX_AD_BYTES = 850 * 1024; // Firestore の1件 1MB 制限に余裕を持たせる

const loadImage = (file) => new Promise((resolve, reject) => {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
  img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('画像を読み込めませんでした。JPEG か PNG を選んでください。')); };
  img.src = url;
});

/** 画像ファイルを広告用に縮小して data URL にする。 */
export const compressAdImage = async (file) => {
  const img = await loadImage(file);
  let edge = MAX_AD_EDGE;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const scale = Math.min(1, edge / Math.max(img.naturalWidth, img.naturalHeight));
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    for (const quality of [0.85, 0.75, 0.65]) {
      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      // base64 は元の約 4/3
      if (dataUrl.length * 0.75 <= MAX_AD_BYTES) {
        return { dataUrl, width, height };
      }
    }
    edge = Math.round(edge * 0.8);
  }
  throw new Error('画像が大きすぎます。小さめの画像を選んでください。');
};

export const addCustomerDisplayAd = async (storeId, { dataUrl, width, height, sortOrder }) => {
  const ref = doc(adsCollection(storeId));
  await setDoc(ref, {
    imageDataUrl: dataUrl,
    width,
    height,
    sortOrder: Number(sortOrder) || Date.now(),
    isActive: true,
    createdAt: serverTimestamp()
  });
  return ref.id;
};

export const updateCustomerDisplayAd = (storeId, adId, patch) => (
  updateDoc(doc(adsCollection(storeId), adId), { ...patch, updatedAt: serverTimestamp() })
);

export const deleteCustomerDisplayAd = (storeId, adId) => deleteDoc(doc(adsCollection(storeId), adId));
