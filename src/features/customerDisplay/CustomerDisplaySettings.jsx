// 基本設定 → レジ設定 の「お客様モニター」欄。
// この端末をお客様モニターに切り替える操作（端末ごと）と、iPad で流す広告画像の管理（店舗共通）。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Eye, EyeOff, ImagePlus, MonitorSmartphone, Trash2 } from 'lucide-react';

import { appConfirm } from '../../shared/components/feedback/AppConfirmDialog';
import { getActiveRegisterContext } from '../pos/utils/registerContext';
import {
  CUSTOMER_DISPLAY_MODE_NAME,
  CUSTOMER_DISPLAY_PATH,
  addCustomerDisplayAd,
  compressAdImage,
  deleteCustomerDisplayAd,
  setDeviceDisplayConfig,
  subscribeCustomerDisplayAds,
  updateCustomerDisplayAd
} from './customerDisplayService';

const CustomerDisplaySettings = ({ storeId, registers = [], departments }) => {
  const [pickedRegisterId, setRegisterId] = useState(() => (
    getActiveRegisterContext(storeId, registers, departments)?.id || registers[0]?.id || ''
  ));
  const [ads, setAds] = useState([]);
  const [adsError, setAdsError] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const fileRef = useRef(null);

  // 選んでいたレジが削除されたら先頭のレジにする
  const registerId = registers.some((register) => register.id === pickedRegisterId)
    ? pickedRegisterId
    : (registers[0]?.id || '');

  useEffect(() => {
    if (!storeId) return undefined;
    return subscribeCustomerDisplayAds(
      storeId,
      (list) => { setAds(list); setAdsError(''); },
      (error) => {
        console.warn('[customerDisplay] ads load failed', error?.code || error);
        setAdsError('広告画像を読み込めませんでした。時間をおいて開き直してください。');
      }
    );
  }, [storeId]);

  const registerName = useMemo(
    () => registers.find((register) => register.id === registerId)?.name || '',
    [registers, registerId]
  );

  const startMonitor = async () => {
    if (!registerId) return;
    const ok = await appConfirm(
      `「${registerName}」のお会計を、この端末に表示します。レジに戻すときは、モニター右上の歯車から「この端末をレジに戻す」を押してください。`,
      { title: `この端末を${CUSTOMER_DISPLAY_MODE_NAME}にしますか？`, okLabel: 'モニターにする' }
    );
    if (!ok) return;
    setDeviceDisplayConfig(storeId, { enabled: true, registerId });
    window.location.assign(CUSTOMER_DISPLAY_PATH);
  };

  const handleFiles = async (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (files.length === 0) return;
    setBusy(true);
    setMessage('');
    try {
      let order = ads.reduce((max, ad) => Math.max(max, Number(ad.sortOrder) || 0), 0);
      for (const file of files) {
        const image = await compressAdImage(file);
        order += 1;
        await addCustomerDisplayAd(storeId, { ...image, sortOrder: order });
      }
      setMessage(`${files.length}枚追加しました。`);
    } catch (error) {
      console.error('[customerDisplay] ad upload failed', error);
      setMessage(
        error?.code === 'permission-denied'
          ? '広告画像を変えられるのは店長以上のメンバーです。'
          : (error?.message || '画像を追加できませんでした。')
      );
    } finally {
      setBusy(false);
    }
  };

  const move = async (index, direction) => {
    const target = index + direction;
    if (target < 0 || target >= ads.length) return;
    const a = ads[index];
    const b = ads[target];
    const aOrder = Number(a.sortOrder) || index;
    const bOrder = Number(b.sortOrder) || target;
    try {
      await Promise.all([
        updateCustomerDisplayAd(storeId, a.id, { sortOrder: bOrder === aOrder ? aOrder + direction : bOrder }),
        updateCustomerDisplayAd(storeId, b.id, { sortOrder: aOrder })
      ]);
    } catch {
      setMessage('並べ替えできませんでした。');
    }
  };

  const toggle = async (ad) => {
    try {
      await updateCustomerDisplayAd(storeId, ad.id, { isActive: ad.isActive === false });
    } catch {
      setMessage('切り替えできませんでした。');
    }
  };

  const remove = async (ad) => {
    const ok = await appConfirm('削除すると元に戻せません。', {
      title: 'この広告画像を削除しますか？',
      okLabel: '削除',
      tone: 'danger'
    });
    if (!ok) return;
    try {
      await deleteCustomerDisplayAd(storeId, ad.id);
    } catch {
      setMessage('削除できませんでした。');
    }
  };

  return (
    <div className="mt-5 rounded-2xl border border-gray-100 bg-gray-50 p-4">
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gray-900 text-white">
          <MonitorSmartphone size={18} strokeWidth={1.5} />
        </div>
        <div>
          <h3 className="text-sm font-black text-gray-900">{CUSTOMER_DISPLAY_MODE_NAME}</h3>
          <p className="mt-1 text-xs font-bold leading-relaxed text-gray-500">
            この端末を、お客様に合計・お預かり・おつりを見せる画面にします。iPhone は金額だけ、iPad はお会計していない間に下の広告画像を流します。
            アプリではなく Safari でログインして使えます。
          </p>
        </div>
      </div>

      <div className="mt-4 grid gap-3 md:grid-cols-[1fr_auto] md:items-end">
        <div>
          <label className="mb-2 block text-[11px] font-black text-gray-500">連動するレジ</label>
          <select
            value={registerId}
            onChange={(event) => setRegisterId(event.target.value)}
            className="h-12 w-full rounded-2xl border-2 border-gray-200 bg-white px-4 text-base font-bold text-gray-700 outline-none transition hover:border-gray-300 focus:border-ui"
          >
            {registers.map((register) => (
              <option key={register.id} value={register.id}>{register.name}</option>
            ))}
          </select>
        </div>
        <button
          type="button"
          onClick={startMonitor}
          disabled={!registerId}
          className="flex h-12 items-center justify-center rounded-2xl bg-gray-900 px-5 text-sm font-black text-white transition active:scale-95 disabled:opacity-50"
        >
          この端末を{CUSTOMER_DISPLAY_MODE_NAME}にする
        </button>
      </div>

      <ul className="mt-3 space-y-1 text-xs font-bold leading-relaxed text-gray-500">
        <li>・レジ側は今までどおり「この端末で使う」レジで会計します。同じレジを選んだモニターに表示されます。</li>
        <li>・モニターの Safari で共有ボタン →「ホーム画面に追加」すると、次からアドレスバーの無い全画面で開きます。</li>
        <li>・お客様に触られたくないときは、iPhone/iPad の「アクセスガイド」（設定 → アクセシビリティ）で画面を固定できます。</li>
      </ul>

      <div className="mt-5 rounded-2xl bg-white p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h4 className="text-sm font-black text-gray-900">広告画像（iPad）</h4>
            <p className="mt-1 text-xs font-bold leading-relaxed text-gray-500">
              お会計していない間は全画面で、お会計中は左側に 8 秒ずつ切り替えて流します。横長（4:3）の画像がきれいに収まります。店舗の全モニター共通です。
            </p>
          </div>
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={busy}
            className="flex h-11 shrink-0 items-center justify-center gap-2 rounded-2xl bg-gray-100 px-4 text-sm font-black text-gray-900 transition hover:bg-gray-200 active:scale-95 disabled:opacity-60"
          >
            <ImagePlus size={16} strokeWidth={1.5} />
            {busy ? '追加中…' : '画像を追加'}
          </button>
          <input ref={fileRef} type="file" accept="image/*" multiple className="hidden" onChange={handleFiles} />
        </div>

        {message ? <p className="mt-3 text-xs font-bold text-gray-900">{message}</p> : null}
        {adsError ? <p className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-xs font-bold text-amber-900">{adsError}</p> : null}

        {ads.length === 0 ? (
          <p className="mt-4 text-xs font-bold text-gray-500">まだ画像がありません。画像が無いときは、店名と「いらっしゃいませ」を出します。</p>
        ) : (
          <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4">
            {ads.map((ad, index) => (
              <div key={ad.id} className="overflow-hidden rounded-2xl border border-gray-100 bg-white">
                <div className={`aspect-[4/3] bg-gray-900 ${ad.isActive === false ? 'opacity-40' : ''}`}>
                  <img src={ad.imageDataUrl} alt="" className="h-full w-full object-contain" />
                </div>
                <div className="flex items-center justify-between gap-1 px-2 py-1.5">
                  <span className="text-xs font-bold tabular-nums text-gray-500">
                    {index + 1}{ad.isActive === false ? '（非表示）' : ''}
                  </span>
                  <div className="flex items-center">
                    <button type="button" onClick={() => move(index, -1)} disabled={index === 0} aria-label="前へ" className="flex h-9 w-9 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100 disabled:opacity-30">
                      <ArrowUp size={15} strokeWidth={1.5} />
                    </button>
                    <button type="button" onClick={() => move(index, 1)} disabled={index === ads.length - 1} aria-label="後ろへ" className="flex h-9 w-9 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100 disabled:opacity-30">
                      <ArrowDown size={15} strokeWidth={1.5} />
                    </button>
                    <button type="button" onClick={() => toggle(ad)} aria-label={ad.isActive === false ? '表示する' : '表示しない'} className="flex h-9 w-9 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100">
                      {ad.isActive === false ? <EyeOff size={15} strokeWidth={1.5} /> : <Eye size={15} strokeWidth={1.5} />}
                    </button>
                    <button type="button" onClick={() => remove(ad)} aria-label="削除" className="flex h-9 w-9 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100">
                      <Trash2 size={15} strokeWidth={1.5} />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default CustomerDisplaySettings;
