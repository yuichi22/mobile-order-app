import React, { useEffect, useState } from 'react';

// 顧客ロード経路(起動→認証→ルート→入場→コンテンツ)で共通に使う全画面ローディング。
// index.html の起動ローダー(#app-boot-loader)と「同じ位置・同じデザイン」に揃えることで、
// 初回ロード中にスピナーがブレず・途切れず1つに見えるようにする。
// デザイン: 全画面中央 / 白背景 / 34px のグレー円スピナー(border top を濃いグレー)。
//
// 読み込みが長く終わらないときは「読み込み直す」を出す。iPad アプリには再読み込みの操作が無く、
// 回線の瞬断などでスピナーのまま止まるとアプリを終了して開き直すしかなかったため。
const STUCK_AFTER_MS = 15000;

const AppLoading = () => {
  const [stuck, setStuck] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setStuck(true), STUCK_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div className="fixed inset-0 flex flex-col items-center justify-center bg-white">
      <div className="h-[34px] w-[34px] animate-spin rounded-full border-[3px] border-gray-200 border-t-gray-400" />
      {stuck && (
        <div className="mt-6 flex flex-col items-center text-center">
          <p className="text-sm font-bold text-gray-500">時間がかかっています</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-3 min-h-[44px] rounded-xl bg-gray-100 px-5 text-sm font-black text-gray-900"
          >
            読み込み直す
          </button>
        </div>
      )}
    </div>
  );
};

export default AppLoading;
