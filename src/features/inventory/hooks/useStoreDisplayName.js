import { useStoreSettings } from '../../store/hooks';

// 店舗名(settings/basic の name)。読み込み中は空、未設定なら店舗 ID。
export const useStoreDisplayName = (storeId) => {
  const { settings, loading } = useStoreSettings(storeId || null);
  if (!storeId || loading) return '';
  const name = String(settings?.name || '').trim();
  return name && name !== 'My Store' ? name : storeId;
};
