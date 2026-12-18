import React from 'react';

// 画面の描画中に例外が起きると React は画面全体を外すため、iPad アプリ(WKWebView)では
// 何も出ない真っ白のまま固まり、アプリを終了して開き直すしかなくなる
// (2026-12-18 新しい iPad の初回ログイン直後に発生)。
// ここで受け止めて「読み込み直す」ボタンと原因の手がかりを出す。
const LAST_ERROR_KEY = 'akuto:lastClientError';

const saveLastError = (error, info) => {
  try {
    const record = {
      at: new Date().toISOString(),
      path: `${window.location.pathname}${window.location.search}`,
      build: window.__AKUTO_BUILD || '',
      message: String(error?.message || error || ''),
      stack: String(error?.stack || '').split('\n').slice(0, 8).join('\n'),
      componentStack: String(info?.componentStack || '').split('\n').slice(0, 8).join('\n')
    };
    window.localStorage.setItem(LAST_ERROR_KEY, JSON.stringify(record));
  } catch {
    // 保存できなくても画面は出す
  }
};

class AppErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('[AppErrorBoundary]', error, info?.componentStack);
    saveLastError(error, info);
  }

  handleReload = () => {
    window.location.reload();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const detail = String(error?.message || error || '').slice(0, 200);

    return (
      <div className="fixed inset-0 flex items-center justify-center bg-gray-50 p-6">
        <div className="w-full max-w-md rounded-3xl bg-white p-8 text-center shadow-sm">
          <h1 className="text-xl font-black text-gray-900">画面を表示できませんでした</h1>
          <p className="mt-3 text-sm font-bold leading-relaxed text-gray-500">
            下のボタンで読み込み直してください。データは消えていません。
          </p>
          <button
            type="button"
            onClick={this.handleReload}
            className="mt-6 inline-flex min-h-[56px] w-full items-center justify-center rounded-xl bg-gray-900 px-6 text-base font-black text-white"
          >
            読み込み直す
          </button>
          {detail && (
            <p className="mt-6 break-all text-left text-xs leading-relaxed text-gray-500">
              問い合わせ用: {detail}
            </p>
          )}
        </div>
      </div>
    );
  }
}

export default AppErrorBoundary;
