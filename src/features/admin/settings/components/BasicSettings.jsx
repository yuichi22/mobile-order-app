//basicSettings.jsx
import { ChangesBar } from './SaveControls';
import SettingsCard from './SettingsCard';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { QRCodeCanvas } from 'qrcode.react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Check,
  ChefHat,
  Copy,
  CreditCard,
  DollarSign,
  Edit2,
  Plus,
  Trash2,
  ScanQrCode,
  Receipt,
  Printer,
  Save,
  Smartphone,
  Star,
  Store,
  Palette,
  Layers
} from 'lucide-react';

import LoadingSpinner from '../../../../shared/components/feedback/LoadingSpinner';
import ReceiptModeSettingsSection from './ReceiptModeSettingsSection';
import LabelPrinterSettingsSection from './LabelPrinterSettingsSection';
import { httpsCallable } from 'firebase/functions';
import { functionsApi } from '../../../../shared/api/firebase/client';
import CardTerminalModal from './CardTerminalModal';
import CustomerDisplaySettings from '../../../customerDisplay/CustomerDisplaySettings';
import {
  REGISTER_MODE_OPTIONS,
  buildInitialDepartments,
  buildInitialRegisters,
  countBillablePosRegisters,
  getActiveRegisterContext,
  getAllowedRegisterModes,
  getAvailableDepartments,
  getAvailableRegisters,
  getDepartmentById,
  setActiveRegisterContext
} from '../../../pos/utils/registerContext';
import useCoreEntitlements from '../../../../shared/hooks/useCoreEntitlements';
import { appConfirm } from '../../../../shared/components/feedback/AppConfirmDialog';

const SettingSection = ({ title, desc, icon, children }) => {
  const SectionIcon = icon;

  return (
    <div className="grid grid-cols-1 gap-8 border-b border-gray-200 py-10 last:border-0 lg:grid-cols-12 lg:gap-12">


      <div className="space-y-2 lg:col-span-4">
        <div className="mb-1 flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-ui-50 text-ui">
            <SectionIcon size={16} strokeWidth={2.5} />
          </div>
          <h3 className="text-sm font-black text-gray-900">{title}</h3>
        </div>
        <p className="pl-10 text-sm font-medium leading-relaxed text-gray-500">{desc}</p>
      </div>

      <div className="lg:col-span-8">
        <div className="space-y-6 rounded-2xl border border-gray-200 bg-white p-6 shadow-sm lg:p-8">
          {children}
        </div>
      </div>
    </div>
  );
};

const DEFAULT_KITCHENS = [
  { id: 'k1', name: 'メインキッチン', isDefault: true }
];

const PAYMENT_METHOD_OPTIONS = [
  { id: 'cash', label: '現金', icon: DollarSign },
  { id: 'card', label: 'カード', icon: CreditCard },
  { id: 'qr', label: 'QR決済', icon: ScanQrCode }
];

// 顧客画面のテーマ色の候補(AKUTOブランド基準・2026-10-08)。
// テーマ色は「増やす」操作(カートボタン・カートに追加・追加注文)だけに使い、確定・進むは黒で固定。
// 基準: 白文字のコントラスト4.5以上 / 黒の確定ボタン(#111827)との差3以上 / 赤(取消・エラー)と黒系は除外
const DEFAULT_CUSTOMER_THEME_COLOR = '#3B6E8F';
const CUSTOMER_THEME_COLORS = [
  { value: '#3B6E8F', label: 'スチールブルー' },
  { value: '#15803D', label: 'グリーン' },
  { value: '#0F766E', label: 'ティール' },
  { value: '#2563EB', label: 'ブルー' },
  { value: '#9333EA', label: 'パープル' },
  { value: '#9A5B2E', label: 'ブロンズ' },
  { value: '#C2410C', label: 'テラコッタ' }
];

const relativeLuminance = (hex) => {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
};

const contrastRatio = (hexA, hexB) => {
  const a = relativeLuminance(hexA);
  const b = relativeLuminance(hexB);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
};

// 自由入力された色が基準に合うか。合わなければ理由を返す(保存は止めない)
const getThemeColorWarnings = (color) => {
  const hex = String(color || '').trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return ['#から始まる6桁の色コードで入力してください。'];
  const warnings = [];
  if (contrastRatio(hex, '#FFFFFF') < 4.5) warnings.push('明るすぎて、ボタンの白い文字が読みにくくなります。');
  if (contrastRatio(hex, '#111827') < 3) warnings.push('黒の「注文を確定」ボタンと見分けにくくなります。');
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  if (r > 150 && r > g * 1.8 && r > b * 1.8) warnings.push('取消・エラーの赤と紛らわしくなります。');
  return warnings;
};

const BasicSettingsInner = ({
  onDiscard,
  settings,
  onSave,
  storeId,
  cookingCategories = [],
  cookingCategoriesLoading = false,
  onSaveCookingCategories,
  onSaved
}) => {
  const formRef = useRef(null);
  const [activeRegisterContext, setActiveRegisterContextState] = useState(() => (
    getActiveRegisterContext(storeId, settings?.registers, settings?.departments)
  ));

  useEffect(() => {
    setActiveRegisterContextState(getActiveRegisterContext(storeId, settings?.registers, settings?.departments));
  }, [storeId, settings?.registers, settings?.departments]);

  const entitlements = useCoreEntitlements(storeId);
  const allowedRegisterModes = useMemo(
    () => getAllowedRegisterModes(entitlements),
    [entitlements]
  );
  // 契約が1種類なら部門のレジタイプは固定（選択肢は残すがグレーアウト）
  const registerModeLocked = allowedRegisterModes.length === 1;
  // ORDER専用の項目（テイクアウト切替・顧客画面・キッチン・調理分類・自動退席）は
  // POSのみの契約では表示しない。契約情報が取れないときは従来どおり表示する。
  const showOrderOnlySettings = allowedRegisterModes.includes('order');

  const departmentOptions = useMemo(
    () => (
      Array.isArray(settings?.departments) && settings.departments.length > 0
        ? getAvailableDepartments(settings.departments)
        : buildInitialDepartments(entitlements)
    ),
    [settings?.departments, entitlements]
  );

  const registerOptions = useMemo(
    () => (
      Array.isArray(settings?.registers) && settings.registers.length > 0
        ? getAvailableRegisters(settings.registers, departmentOptions)
        : buildInitialRegisters(departmentOptions)
    ).map((register) => {
      const department = getDepartmentById(register.departmentId, departmentOptions);
      return {
        ...register,
        departmentId: department.id,
        departmentName: department.name
      };
    }),
    [settings?.registers, departmentOptions]
  );

  const [departmentDrafts, setDepartmentDrafts] = useState(() => departmentOptions);
  const [registerDrafts, setRegisterDrafts] = useState(() => registerOptions);

  useEffect(() => {
    setDepartmentDrafts(departmentOptions);
  }, [departmentOptions]);

  useEffect(() => {
    setRegisterDrafts(registerOptions);
  }, [registerOptions]);

  // Stripe Terminal: この店舗に割り当て可能なリーダー一覧。
  // 店舗が Core に未連携(プラットフォーム側 settings/terminal 未設定)なら 'unlinked'。
  const [cardReaders, setCardReaders] = useState([]);
  const [cardReadersState, setCardReadersState] = useState('idle'); // idle|loading|ready|unlinked|error
  const [cardHasLocation, setCardHasLocation] = useState(true);
  const [showTerminalModal, setShowTerminalModal] = useState(false);

  // カード決済を受け付けない店舗では端末を照会しない（無駄な呼び出しとエラーを避ける）
  const acceptsCardPayment = Array.isArray(settings?.acceptedPaymentMethods)
    && settings.acceptedPaymentMethods.includes('card');

  const loadCardReaders = useCallback(async () => {
    if (!storeId || !acceptsCardPayment) {
      setCardReadersState('unlinked');
      return;
    }
    setCardReadersState('loading');
    try {
      const res = await httpsCallable(functionsApi, 'listCardReaders')({ storeId });
      setCardReaders(Array.isArray(res.data?.readers) ? res.data.readers : []);
      setCardHasLocation(res.data?.hasLocation !== false);
      setCardReadersState('ready');
    } catch (error) {
      // 未連携(failed-precondition)と、Core側の実行権限が未付与(permission-denied)は
      // どちらも「まだ使える状態ではない」なので同じ扱いにする
      const code = error?.code || '';
      setCardReadersState(
        code === 'functions/failed-precondition' || code === 'functions/permission-denied'
          ? 'unlinked'
          : 'error'
      );
    }
  }, [storeId, acceptsCardPayment]);

  useEffect(() => {
    loadCardReaders();
  }, [loadCardReaders]);

  const updateRegisterReaderDraft = async (registerId, readerId) => {
    const next = getAvailableRegisters(registerDrafts, departmentDrafts).map((register) =>
      register.id === registerId
        ? { ...register, stripeReaderId: readerId ? String(readerId) : null }
        : register
    );
    setRegisterDrafts(next);
    await saveRegisterDrafts(next, departmentDrafts);
  };

  const saveRegisterDrafts = async (nextRegisters = registerDrafts, nextDepartments = departmentDrafts) => {
    const normalizedDepartments = getAvailableDepartments(nextDepartments);
    const normalizedRegisters = getAvailableRegisters(nextRegisters, normalizedDepartments).map((register) => {
      const department = getDepartmentById(register.departmentId, normalizedDepartments);
      return {
        ...register,
        departmentId: department.id,
        departmentName: department.name
      };
    });

    await onSave({
      ...settings,
      departments: normalizedDepartments,
      registers: normalizedRegisters
    });
    // 即時保存の操作(レジの追加・削除・この端末のレジ選択など)は保存済み。下のバーの基準を取り直す
    setTouched(false);
    setTextEdited(false);

    return normalizedRegisters;
  };

  const updateDepartmentNameDraft = (departmentId, name) => {
    setDepartmentDrafts((current) => (
      getAvailableDepartments(current).map((department) => (
        department.id === departmentId
          ? { ...department, name, label: name }
          : department
      ))
    ));
  };

  const updateDepartmentRegisterModeDraft = (departmentId, registerMode) => {
    const normalizedRegisterMode = registerMode === 'order' ? 'order' : 'pos';

    setDepartmentDrafts((current) => (
      getAvailableDepartments(current).map((department) => (
        department.id === departmentId
          ? { ...department, registerMode: normalizedRegisterMode }
          : department
      ))
    ));

    setRegisterDrafts((current) => (
      getAvailableRegisters(current, departmentDrafts).map((register) => (
        register.departmentId === departmentId
          ? { ...register, registerMode: normalizedRegisterMode }
          : register
      ))
    ));
  };

  const addDepartmentDraft = () => {
    setDepartmentDrafts((current) => {
      const normalized = getAvailableDepartments(current);
      const nextNumber = normalized.length + 1;
      const nextId = `department_${Date.now()}`;

      return [
        ...normalized,
        {
          id: nextId,
          name: `部門${nextNumber}`,
          label: `部門${nextNumber}`,
          registerMode: allowedRegisterModes[0],
          isActive: true,
          sortOrder: nextNumber * 10
        }
      ];
    });
  };

  // レジ追加: POSレジは3台まで契約に含まれ、4台目以降は1台ごとに月額が加算される。
  // 台数と金額はポータルのカタログ(platform/billing appOptions.pos.terminal)と一致させること。
  const FREE_REGISTER_LIMIT = 3;
  const ADDITIONAL_REGISTER_MONTHLY_FEE = 1500;
  const [showAddRegisterModal, setShowAddRegisterModal] = useState(false);
  const [addingRegister, setAddingRegister] = useState(false);

  const buildNextRegister = (existingRegisters) => {
    const normalized = getAvailableRegisters(existingRegisters, departmentDrafts);
    const nextNumber = normalized.length + 1;
    const defaultDepartment = getAvailableDepartments(departmentDrafts)[0]
      || { id: 'retail', name: '物販', registerMode: 'pos' };
    return {
      id: `register_${Date.now()}`,
      name: `レジ${nextNumber}`,
      label: `レジ${nextNumber}`,
      departmentId: defaultDepartment.id,
      departmentName: defaultDepartment.name,
      registerMode: defaultDepartment.registerMode === 'order' ? 'order' : 'pos'
    };
  };

  const addRegisterNow = async () => {
    if (addingRegister) return;
    setAddingRegister(true);
    try {
      const normalized = getAvailableRegisters(registerDrafts, departmentDrafts);
      const next = [...normalized, buildNextRegister(registerDrafts)];
      setRegisterDrafts(next);
      await saveRegisterDrafts(next, departmentDrafts);
    } finally {
      setAddingRegister(false);
      setShowAddRegisterModal(false);
    }
  };

  const handleAddRegister = () => {
    const currentCount = countBillablePosRegisters(registerDrafts, departmentDrafts);
    // ORDERレジ（KDS課金）を追加する場合は台数課金の確認は出さない
    const nextIsPos = (getAvailableDepartments(departmentDrafts)[0]?.registerMode || 'pos') !== 'order';
    if (nextIsPos && currentCount >= FREE_REGISTER_LIMIT) {
      setShowAddRegisterModal(true); // 4台目以降は確認
    } else {
      addRegisterNow();
    }
  };

  // 部門の削除。最後の1件と、レジが紐づいている部門は消せない。
  const removeDepartmentDraft = async (department) => {
    const current = getAvailableDepartments(departmentDrafts);
    if (current.length <= 1) {
      window.alert('部門は1つ以上必要です。');
      return;
    }
    const attached = getAvailableRegisters(registerDrafts, departmentDrafts)
      .filter((register) => register.departmentId === department.id);
    if (attached.length > 0) {
      window.alert(
        `「${department.name}」には ${attached.map((r) => r.name).join('、')} が紐づいています。\n`
        + '先にレジの紐付け部門を変更するか、レジを削除してください。'
      );
      return;
    }
    const ok = await appConfirm(
      `部門「${department.name}」を削除します。よろしいですか？`,
      { title: '部門の削除', okLabel: '削除する', tone: 'danger' }
    );
    if (!ok) return;

    const next = current.filter((item) => item.id !== department.id);
    setDepartmentDrafts(next);
    await saveRegisterDrafts(registerDrafts, next);
  };

  // レジの削除。最後の1台は消せない。含み台数まで減るときは減額を案内する。
  const removeRegisterDraft = async (register) => {
    const current = getAvailableRegisters(registerDrafts, departmentDrafts);
    if (current.length <= 1) {
      window.alert('レジは1台以上必要です。');
      return;
    }
    const billableNow = countBillablePosRegisters(current, departmentDrafts);
    const rest = current.filter((item) => item.id !== register.id);
    const billableAfter = countBillablePosRegisters(rest, departmentDrafts);
    const overageNow = Math.max(0, billableNow - FREE_REGISTER_LIMIT);
    const overageAfter = Math.max(0, billableAfter - FREE_REGISTER_LIMIT);
    const reduced = overageNow - overageAfter;

    const message = `レジ「${register.name}」を削除します。よろしいですか？`
      + (reduced > 0
        ? `\n\n削除するとPOSレジは${billableAfter}台になり、`
          + `月額${(reduced * ADDITIONAL_REGISTER_MONTHLY_FEE).toLocaleString()}円（税別）の追加分がなくなります。`
          + (billableAfter <= FREE_REGISTER_LIMIT
            ? `\n（${FREE_REGISTER_LIMIT}台までは追加料金なしでご利用いただけます）`
            : '')
        : '');
    const ok = await appConfirm(message, { title: 'レジの削除', okLabel: '削除する', tone: 'danger' });
    if (!ok) return;

    setRegisterDrafts(rest);
    await saveRegisterDrafts(rest, departmentDrafts);
    // この端末で使用中のレジを消した場合は先頭のレジへ切り替える
    if (activeRegisterContext?.id === register.id) {
      const fallback = getAvailableRegisters(rest, departmentDrafts)[0];
      if (fallback) setActiveRegisterContextState(setActiveRegisterContext(storeId, fallback));
    }
  };

  const updateRegisterNameDraft = (registerId, name) => {
    setRegisterDrafts((current) => (
      getAvailableRegisters(current, departmentDrafts).map((register) => (
        register.id === registerId
          ? { ...register, name, label: name }
          : register
      ))
    ));
  };

  const updateRegisterDepartmentDraft = (registerId, departmentId) => {
    const department = getDepartmentById(departmentId, departmentDrafts);

    setRegisterDrafts((current) => (
      getAvailableRegisters(current, departmentDrafts).map((register) => (
        register.id === registerId
          ? {
              ...register,
              departmentId: department.id,
              departmentName: department.name,
              registerMode: department.registerMode
            }
          : register
      ))
    ));
  };

  const buildDepartmentRegisterSettingsPayload = () => {
    const normalizedDepartments = getAvailableDepartments(departmentDrafts);
    const normalizedRegisters = getAvailableRegisters(registerDrafts, normalizedDepartments).map((register) => {
      const department = getDepartmentById(register.departmentId, normalizedDepartments);

      return {
        ...register,
        departmentId: department.id,
        departmentName: department.name,
        registerMode: department.registerMode
      };
    });

    return {
      departments: normalizedDepartments,
      registers: normalizedRegisters
    };
  };

  const handleSelectActiveRegister = async (register) => {
    const departmentRegisterSettings = buildDepartmentRegisterSettingsPayload();
    const normalizedDrafts = await saveRegisterDrafts(
      departmentRegisterSettings.registers,
      departmentRegisterSettings.departments
    );
    const latestRegister = normalizedDrafts.find((entry) => entry.id === register.id) || register;
    const nextRegister = setActiveRegisterContext(storeId, latestRegister);
    setActiveRegisterContextState(nextRegister);
  };

  const [bannerPreview, setBannerPreview] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  // レシート設定(レジモード別)の下書き。子から通知を受け、保存時にまとめて送る。
  const [receiptModeDraft, setReceiptModeDraft] = useState(null);
  // ラベルプリンタ設定の下書き。子から通知を受け、保存時にまとめて送る。
  const [labelPrinterDraft, setLabelPrinterDraft] = useState(null);
  const [enabledPaymentMethods, setEnabledPaymentMethods] = useState(['cash', 'card', 'qr']);
  const [allowTakeout, setAllowTakeout] = useState(true);
  const [newKitchenName, setNewKitchenName] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [deletingKitchen, setDeletingKitchen] = useState(null);
  const [kitchenDraft, setKitchenDraft] = useState(null);
  const [kitchenDraftSourceKey, setKitchenDraftSourceKey] = useState(null);
  const [customerLogoPreview, setCustomerLogoPreview] = useState(null);
  const [customerThemeColor, setCustomerThemeColor] = useState(DEFAULT_CUSTOMER_THEME_COLOR);
  const [noOrderAutoVacateMinutes, setNoOrderAutoVacateMinutes] = useState(0);
  // 顧客アプリのお会計画面に「スタッフにお会計を知らせる」を出すか(既定オフ。卓で支払う店向け・2026-10-12)
  const [showCheckoutNotifyButton, setShowCheckoutNotifyButton] = useState(false);
  // 顧客アプリのお会計画面にポイントの案内と「この注文にポイントをつける」を出すか(既定オフ。全社ポイント開始時に店ごとにオン・2026-10-13)
  const [showPointsNotice, setShowPointsNotice] = useState(false);

  const [newCookingCategoryName, setNewCookingCategoryName] = useState('');
  const [editingCookingCategoryId, setEditingCookingCategoryId] = useState(null);
  const [deletingCookingCategory, setDeletingCookingCategory] = useState(null);
  const [cookingCategoryDraft, setCookingCategoryDraft] = useState(null);
  const [cookingCategoryDraftSourceKey, setCookingCategoryDraftSourceKey] = useState(null);

  const [copiedServeUrl, setCopiedServeUrl] = useState(false);
  const serveModeUrl = useMemo(() => {
    if (typeof window === 'undefined') return '';

    const params = new URLSearchParams();
    params.set('mode', 'serve');

    if (storeId) {
      params.set('store_id', storeId);
    }

    return `${window.location.origin}/?${params.toString()}`;
  }, [storeId]);

  const copyServeModeUrl = async () => {
    if (!serveModeUrl) return;

    try {
      await navigator.clipboard.writeText(serveModeUrl);
      setCopiedServeUrl(true);

      window.setTimeout(() => {
        setCopiedServeUrl(false);
      }, 1600);
    } catch {
      setCopiedServeUrl(false);
    }
  };

  const persistedKitchens = settings?.kitchens?.length ? settings.kitchens : DEFAULT_KITCHENS;
  const kitchensSourceKey = JSON.stringify(persistedKitchens);
  const kitchens = kitchenDraft && kitchenDraftSourceKey === kitchensSourceKey ? kitchenDraft : persistedKitchens;

  const persistedCookingCategories = Array.isArray(cookingCategories)
    ? cookingCategories
    : [];

  const cookingCategoriesSourceKey = JSON.stringify(persistedCookingCategories);

  const cookingCategoryItems =
    cookingCategoryDraft && cookingCategoryDraftSourceKey === cookingCategoriesSourceKey
      ? cookingCategoryDraft
      : persistedCookingCategories;

  const previewImage = bannerPreview ?? settings?.receiptBannerImage ?? '';
  const customerLogoImage = customerLogoPreview ?? settings?.customerLogoUrl ?? '';

  useEffect(() => {
    if (!formRef.current || !settings) return;

    const form = formRef.current;
    // 契約によって出さない項目があるため、存在する入力だけに反映する
    // （無い欄に代入すると undefined へのアクセスで画面が落ちる）
    const setFieldValue = (fieldName, value) => {
      const field = form.elements.namedItem(fieldName);
      if (field) field.value = value || '';
    };
    setFieldValue('name', settings.name);
    setFieldValue('address', settings.address);
    setFieldValue('tel', settings.tel);
    setFieldValue('receiptBannerImage', settings.receiptBannerImage);
    setFieldValue('customerLogoUrl', settings.customerLogoUrl);

    setCustomerLogoPreview(null);
    setCustomerThemeColor(settings.customerThemeColor || DEFAULT_CUSTOMER_THEME_COLOR);
    setEnabledPaymentMethods(
      Array.isArray(settings.acceptedPaymentMethods) && settings.acceptedPaymentMethods.length > 0
        ? settings.acceptedPaymentMethods
        : ['cash', 'card', 'qr']
    );
    setAllowTakeout(settings.allowTakeout !== false);
    setShowCheckoutNotifyButton(settings.showCheckoutNotifyButton === true);
    setShowPointsNotice(settings.showPointsNotice === true);
    setNoOrderAutoVacateMinutes(
      Math.max(0, Number(settings.noOrderAutoVacateMinutes ?? 0) || 0)
    );
  }, [settings]);

  const setKitchens = (nextValue) => {
    const resolvedValue = typeof nextValue === 'function' ? nextValue(kitchens) : nextValue;
    setKitchenDraft(resolvedValue);
    setKitchenDraftSourceKey(kitchensSourceKey);
  };

  const addKitchen = () => {
    const nextName = newKitchenName.trim();
    if (!nextName) return;

    setKitchens([
      ...kitchens,
      {
        id: `k_${Date.now()}`,
        name: nextName,
        isDefault: kitchens.length === 0,
        sidebarPosition: 'left'
      }
    ]);
    setNewKitchenName('');
  };

  const updateKitchenName = (id, nextName) => {
    setKitchens(kitchens.map((kitchen) => (
      kitchen.id === id ? { ...kitchen, name: nextName } : kitchen
    )));
  };

  const updateKitchenSidebarPosition = (id, sidebarPosition) => {
    setKitchens(kitchens.map((kitchen) => (
      kitchen.id === id
        ? { ...kitchen, sidebarPosition }
        : kitchen
    )));
  };

  const setAsDefault = (id) => {
    setKitchens(kitchens.map((kitchen) => ({ ...kitchen, isDefault: kitchen.id === id })));
  };

  const confirmDeleteKitchen = () => {
    if (!deletingKitchen || kitchens.length <= 1) return;

    const filtered = kitchens.filter((kitchen) => kitchen.id !== deletingKitchen.id);
    if (!filtered.some((kitchen) => kitchen.isDefault) && filtered[0]) {
      filtered[0] = { ...filtered[0], isDefault: true };
    }

    setKitchens(filtered);
    setDeletingKitchen(null);
  };

const setCookingCategories = (nextValue) => {
  const resolvedValue = typeof nextValue === 'function'
    ? nextValue(cookingCategoryItems)
    : nextValue;

  setCookingCategoryDraft(resolvedValue);
  setCookingCategoryDraftSourceKey(cookingCategoriesSourceKey);
};

const addCookingCategory = () => {
  const nextName = String(newCookingCategoryName || '').trim();
  if (!nextName) return;

  setCookingCategories([
    ...cookingCategoryItems,
    {
      id: `cook_${Date.now()}`,
      name: nextName,
      sortOrder: (cookingCategoryItems.length + 1) * 1000
    }
  ]);

  window.setTimeout(() => {
    setNewCookingCategoryName('');
  }, 0);
};

const updateCookingCategoryName = (id, nextName) => {
  setCookingCategories(
    cookingCategoryItems.map((category) => (
      category.id === id
        ? { ...category, name: nextName }
        : category
    ))
  );
};

const moveCookingCategory = (fromIndex, toIndex) => {
  if (fromIndex === toIndex || toIndex < 0 || toIndex >= cookingCategoryItems.length) return;

  const nextItems = [...cookingCategoryItems];
  const [movedItem] = nextItems.splice(fromIndex, 1);
  nextItems.splice(toIndex, 0, movedItem);

  setCookingCategories(
    nextItems.map((item, index) => ({
      ...item,
      sortOrder: (index + 1) * 1000
    }))
  );
};

const confirmDeleteCookingCategory = () => {
  if (!deletingCookingCategory) return;

  setCookingCategories(
    cookingCategoryItems.filter((category) => category.id !== deletingCookingCategory.id)
  );

  setDeletingCookingCategory(null);
};


  const togglePaymentMethod = (methodId) => {
    setEnabledPaymentMethods((current) => {
      if (current.includes(methodId)) {
        if (current.length === 1) return current;
        return current.filter((id) => id !== methodId);
      }

      return [...current, methodId];
    });
  };

  // 変更があるときだけ下のバーを出す【10-10】
  // ・画面が持つ値(支払い方法・部門・色・レシート/ラベル・キッチン等)は、読み込み直後の値と比べる
  //   (触る前は基準を追従させ、読み込み途中の値の揺れで「変更あり」にしない)
  // ・店舗名/住所/電話はフォームの欄に直接入っているので、入力があったら変更あり
  const [touched, setTouched] = useState(false);
  const [textEdited, setTextEdited] = useState(false);
  const [baseline, setBaseline] = useState(null);
  const basicSnapshot = JSON.stringify({
    departmentDrafts, registerDrafts, enabledPaymentMethods, allowTakeout, noOrderAutoVacateMinutes,
    customerThemeColor, showCheckoutNotifyButton, showPointsNotice, receiptModeDraft, labelPrinterDraft, kitchens, cookingCategoryDraft,
    bannerPreview, customerLogoPreview
  });
  useEffect(() => {
    if (!touched) setBaseline(basicSnapshot);
  }, [basicSnapshot, touched]);
  const isDirty = textEdited || (baseline !== null && basicSnapshot !== baseline);
  const markTouched = () => { if (!touched) setTouched(true); };
  const handleFormInput = (event) => {
    if (['name', 'address', 'tel'].includes(event.target?.name)) setTextEdited(true);
  };

  const handleSubmit = async (event) => {
    event.preventDefault();

    // 設定/調理カテゴリのロード完了前は保存しない(ロード前保存だと
    // 未ロードの空値で既存データを上書きしてしまうため。Enterキー送信対策)。
    if (!settings || cookingCategoriesLoading) return;

    setIsSaving(true);

    try {
      const formData = new FormData(event.currentTarget);
      const departmentRegisterSettings = buildDepartmentRegisterSettingsPayload();

      await onSave({
        ...departmentRegisterSettings,
        name: formData.get('name'),
        address: formData.get('address'),
        tel: formData.get('tel'),
        // 税率・インボイス・原価の既定は「税・価格設定」で管理する。
        // ここで送ると既存値を上書きしてしまうため含めない。
        acceptedPaymentMethods: enabledPaymentMethods,
        allowTakeout,
        noOrderAutoVacateMinutes: Math.max(0, Number(noOrderAutoVacateMinutes) || 0),
        customerThemeColor,
        showCheckoutNotifyButton,
        showPointsNotice,
        // 非表示の項目は formData に含まれない。null で既存値を消さないよう保持する
        receiptBannerImage: formData.get('receiptBannerImage') ?? settings.receiptBannerImage ?? '',
        customerLogoUrl: formData.get('customerLogoUrl') ?? settings.customerLogoUrl ?? '',
        // レシート設定(レジモード別)。子の下書きをそのまま保存。未編集(null)なら既存値を保持。
        receiptModeSettings: receiptModeDraft || settings.receiptModeSettings,
        // ラベルプリンタ設定。未編集(null)なら既存値を保持。
        labelPrinterSettings: labelPrinterDraft || settings.labelPrinterSettings,
        kitchens,
        // 旧来のstore共通プリンタ設定はレシート設定(モード別)へ統合済み。既存値は保持する。
        printerSettings: settings.printerSettings || {
          enabled: false,
          mode: 'local_bridge',
          bridgeUrl: 'http://localhost:8787',
          printerIp: '',
          printerPort: 9100,
          autoPrintReceipt: false
        }
      });

      setDepartmentDrafts(departmentRegisterSettings.departments);
      setRegisterDrafts(departmentRegisterSettings.registers);
      setActiveRegisterContextState(
        getActiveRegisterContext(storeId, departmentRegisterSettings.registers, departmentRegisterSettings.departments)
      );

      onSaved?.();
      setTextEdited(false);
      setTouched(false);

      // 調理カテゴリは「ユーザーが実際に編集した時」だけ保存する。
      // 未編集のまま保存すると、ロード未完了時の空配列(persisted=[])をそのまま
      // 上書きして既存の調理カテゴリを消去してしまうため(静かなデータ消失)。
      const cookingCategoriesEdited = Boolean(
        cookingCategoryDraft && cookingCategoryDraftSourceKey === cookingCategoriesSourceKey
      );
      if (cookingCategoriesEdited && typeof onSaveCookingCategories === 'function') {
        await onSaveCookingCategories(
          cookingCategoryItems
            .filter((category) => String(category.name || '').trim())
            .map((category, index) => ({
              id: category.id || `cook_${Date.now()}_${index}`,
              name: String(category.name || '').trim(),
              sortOrder: Number(category.sortOrder ?? ((index + 1) * 1000))
            }))
        );
        onSaved?.();
      }

    } finally {
      setIsSaving(false);
    }
  };

  const kitchenHelperText = useMemo(
    () => 'キッチン名は注文の振り分け先として使われます。メイン料理やドリンクなど、役割ごとに分けて設定できます。',
    []
  );

  return (
    // 触った検知はページ全体で取る(レジ・部門の欄はフォームの外にあるため、フォームだけだと取りこぼす)
    <div className="w-full animate-in fade-in pb-32 duration-500" onInput={handleFormInput} onChangeCapture={markTouched} onPointerDownCapture={markTouched} onKeyDownCapture={markTouched}>
      {/* ページの見出し=全設定画面共通の帯(SettingsCard) */}
      <SettingsCard
        className="mb-6"
        icon={Store}
        title="基本設定"
        meta="店舗プロフィールと会計に関わる基本項目"
      />

      <div className="rounded-3xl border border-gray-200 bg-white p-6 shadow-sm">
        <div className="mb-5">
          <h2 className="mt-1 text-sm font-black tracking-tight text-gray-900">
            レジ設定
          </h2>
          <p className="mt-1 text-sm font-bold leading-relaxed text-gray-500">
            レジ名と、この端末で使用するレジを設定します。選択したレジはORDER/POS会計に記録されます。
          </p>
        </div>

        <button
          type="button"
          onClick={() => setShowTerminalModal(true)}
          className="mb-5 inline-flex items-center gap-2 rounded-2xl bg-gray-900 px-4 py-2.5 text-sm font-black text-white transition active:scale-95"
        >
          カード決済端末連携
        </button>

        {showTerminalModal && (
          <CardTerminalModal
            storeId={storeId}
            readers={cardReaders}
            state={cardReadersState}
            hasLocation={cardHasLocation}
            onClose={() => setShowTerminalModal(false)}
            onChanged={loadCardReaders}
          />
        )}

        <div className="mb-5 rounded-2xl border border-gray-100 bg-gray-50 p-4">
          <div className="mb-3 flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
            <div>
              <h3 className="mt-1 text-sm font-black text-gray-900">
                部門設定
              </h3>
              <p className="mt-1 text-xs font-bold leading-relaxed text-gray-500">
                部門名とレジタイプを設定します。レジは下の「紐付け部門」から部門を選ぶだけで、ORDER/POSの区分も自動で決まります。
              </p>
            </div>

            <button
              type="button"
              onClick={addDepartmentDraft}
              className="flex h-11 shrink-0 items-center justify-center gap-2 rounded-2xl bg-gray-900 px-5 text-sm font-black text-white shadow-sm transition-all hover:bg-gray-700 active:scale-95"
            >
              <Plus size={16} strokeWidth={2.6} />
              部門を追加
            </button>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            {departmentDrafts.map((department) => (
              <div key={department.id} className="rounded-2xl bg-white p-3">
                <div className="mb-2 flex items-center justify-between gap-3">
                  <label className="block text-[11px] font-black uppercase text-gray-500">
                    {department.id}
                  </label>
                  <div className="flex items-center gap-1.5">
                    <span className="rounded-full bg-gray-100 px-2 py-1 text-[10px] font-black text-gray-500">
                      {department.registerMode === 'order' ? 'ORDERレジ' : 'POSレジ'}
                    </span>
                    {departmentDrafts.length > 1 && (
                      <button
                        type="button"
                        onClick={() => removeDepartmentDraft(department)}
                        aria-label={`部門 ${department.name} を削除`}
                        className="rounded-lg p-1.5 text-gray-300 transition hover:bg-red-50 hover:text-red-500"
                      >
                        <Trash2 size={15} strokeWidth={2.4} />
                      </button>
                    )}
                  </div>
                </div>

                <input
                  value={department.name || ''}
                  onChange={(event) => updateDepartmentNameDraft(department.id, event.target.value)}
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-2xl px-4 text-sm font-bold text-gray-700 transition outline-none focus:border-ui"
                  placeholder="例：物販"
                />

                <label className="mb-2 mt-3 block text-[11px] font-black uppercase text-gray-500">
                  レジタイプ
                </label>
                <select
                  value={department.registerMode || allowedRegisterModes[0]}
                  onChange={(event) => updateDepartmentRegisterModeDraft(department.id, event.target.value)}
                  disabled={registerModeLocked}
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-2xl px-4 text-sm font-bold text-gray-700 transition disabled:bg-gray-50 disabled:text-gray-400 outline-none focus:border-ui"
                >
                  {REGISTER_MODE_OPTIONS.map((option) => (
                    <option
                      key={option.id}
                      value={option.id}
                      disabled={!allowedRegisterModes.includes(option.id)}
                    >
                      {option.name}
                      {allowedRegisterModes.includes(option.id) ? '' : '（未契約）'}
                    </option>
                  ))}
                </select>
                {registerModeLocked && (
                  <p className="mt-2 text-[11px] font-bold leading-relaxed text-gray-500">
                    ご契約中のプランのレジタイプに固定されています。
                  </p>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="grid gap-3 lg:grid-cols-3">
          {registerDrafts.map((register) => {
            const active = activeRegisterContext?.id === register.id;

            return (
              <div
                key={register.id}
                className={`rounded-2xl border p-4 transition-all ${
                  active
                    ? 'border-gray-900 bg-gray-50 shadow-sm'
                    : 'border-gray-100 bg-white'
                }`}
              >
                <div className="mb-3 flex items-center justify-between gap-3">
                  <span className="text-xs font-black text-gray-500">{register.id}</span>
                  <div className="flex items-center gap-1.5">
                    {active && (
                      <span className="rounded-full bg-gray-900 px-2 py-1 text-[10px] font-black text-white">
                        この端末
                      </span>
                    )}
                    {registerDrafts.length > 1 && (
                      <button
                        type="button"
                        onClick={() => removeRegisterDraft(register)}
                        aria-label={`レジ ${register.name} を削除`}
                        className="rounded-lg p-1.5 text-gray-300 transition hover:bg-red-50 hover:text-red-500"
                      >
                        <Trash2 size={15} strokeWidth={2.4} />
                      </button>
                    )}
                  </div>
                </div>

                <label className="mb-2 block text-[11px] font-black uppercase text-gray-500">
                  レジ名
                </label>
                <input
                  value={register.name || ''}
                  onChange={(event) => updateRegisterNameDraft(register.id, event.target.value)}
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-2xl px-4 text-sm font-bold text-gray-700 transition outline-none focus:border-ui"
                  placeholder="例：メインレジ"
                />

                <label className="mb-2 mt-3 block text-[11px] font-black uppercase text-gray-500">
                  紐付け部門
                </label>
                <select
                  value={register.departmentId || 'retail'}
                  onChange={(event) => updateRegisterDepartmentDraft(register.id, event.target.value)}
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-2xl px-4 text-sm font-bold text-gray-700 transition outline-none focus:border-ui"
                >
                  {departmentDrafts.map((department) => (
                    <option key={department.id} value={department.id}>
                      {department.name} / {department.registerMode === 'order' ? 'ORDERレジ' : 'POSレジ'}
                    </option>
                  ))}
                </select>

                <label className="mb-2 mt-3 block text-[11px] font-black uppercase text-gray-500">
                  Stripe リーダー（カード決済端末）
                </label>
                {cardReadersState === 'unlinked' ? (
                  <p className="rounded-2xl bg-gray-50 px-4 py-3 text-xs font-bold text-gray-500">
                    この店舗はStripe端末に未連携です。連携はプラットフォーム管理者に依頼してください。
                  </p>
                ) : cardReadersState === 'error' ? (
                  <p className="rounded-2xl bg-red-50 px-4 py-3 text-xs font-bold text-red-400">
                    リーダー一覧の取得に失敗しました。
                  </p>
                ) : (
                  <select
                    value={register.stripeReaderId || ''}
                    onChange={(event) => updateRegisterReaderDraft(register.id, event.target.value)}
                    disabled={cardReadersState === 'loading'}
                    className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-2xl px-4 text-sm font-bold text-gray-700 transition disabled:opacity-50 outline-none focus:border-ui"
                  >
                    <option value="">未割当（このレジのカードは従来どおり手動）</option>
                    {cardReaders.map((reader) => (
                      <option key={reader.id} value={reader.id}>
                        {(reader.label || reader.id)}（{reader.status || '不明'}）
                      </option>
                    ))}
                    {register.stripeReaderId &&
                      !cardReaders.some((reader) => reader.id === register.stripeReaderId) && (
                        <option value={register.stripeReaderId}>
                          {register.stripeReaderId}（現在の割当・一覧に無し）
                        </option>
                      )}
                  </select>
                )}

                <button
                  type="button"
                  onClick={() => handleSelectActiveRegister(register)}
                  className={`mt-3 flex h-11 w-full items-center justify-center rounded-2xl text-sm font-black transition-all active:scale-95 ${
                    active
                      ? 'bg-ui text-white'
                      : 'bg-gray-100 text-gray-600 hover:bg-gray-200 hover:text-gray-950'
                  }`}
                >
                  {active ? 'この端末で使用中' : 'この端末で使う'}
                </button>
              </div>
            );
          })}
        </div>

        <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs font-bold leading-relaxed text-gray-500">
            POSレジは{FREE_REGISTER_LIMIT}台までご契約に含まれます。{FREE_REGISTER_LIMIT + 1}台目以降は1台につき月額{ADDITIONAL_REGISTER_MONTHLY_FEE.toLocaleString()}円（税別）が追加されます。
          </p>
          <button
            type="button"
            onClick={handleAddRegister}
            disabled={addingRegister}
            className="flex h-11 shrink-0 items-center justify-center gap-2 rounded-2xl bg-gray-900 px-5 text-sm font-black text-white shadow-sm transition-all hover:bg-gray-700 active:scale-95 disabled:opacity-60"
          >
            <Plus size={16} strokeWidth={2.6} />
            レジを追加
          </button>
        </div>

        <CustomerDisplaySettings
          storeId={storeId}
          registers={registerDrafts}
          departments={departmentDrafts}
        />
      </div>

      {showAddRegisterModal && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-gray-900/60 p-6 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-[2rem] bg-white p-8 shadow-2xl animate-in zoom-in-95 duration-200">
            <div className="flex items-center gap-3">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-ui-50 text-ui">
                <CreditCard size={24} strokeWidth={2.4} />
              </div>
              <h3 className="text-xl font-black text-gray-900">レジを追加しますか？</h3>
            </div>
            <p className="mt-4 text-sm font-bold leading-relaxed text-gray-600">
              POSレジは{FREE_REGISTER_LIMIT}台までご契約に含まれます。{FREE_REGISTER_LIMIT + 1}台目以降は1台につき
              <span className="font-black text-gray-900">月額{ADDITIONAL_REGISTER_MONTHLY_FEE.toLocaleString()}円（税別）</span>
              が追加で発生します。よろしいですか？
            </p>
            <div className="mt-3 rounded-2xl border border-gray-100 bg-gray-50 px-4 py-3 text-xs font-bold leading-relaxed text-gray-500">
              追加すると、その場でご契約の台数に反映されます（日割りで計算されます）。
              台数はポータルの「ご利用状況」でも確認できます。
            </div>
            <div className="mt-6 flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setShowAddRegisterModal(false)}
                disabled={addingRegister}
                className="h-12 rounded-2xl border border-gray-200 bg-white px-5 text-sm font-black text-gray-500 transition hover:bg-gray-100 disabled:opacity-60"
              >
                キャンセル
              </button>
              <button
                type="button"
                onClick={addRegisterNow}
                disabled={addingRegister}
                className="inline-flex h-12 items-center justify-center gap-2 rounded-2xl bg-gray-900 px-6 text-sm font-black text-white shadow-lg transition-all hover:bg-black active:scale-[0.98] disabled:opacity-60"
              >
                {addingRegister ? <LoadingSpinner size={14} /> : <Check size={18} />}
                了承して追加
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="mt-6">
        <ReceiptModeSettingsSection settings={settings} onDraftChange={setReceiptModeDraft} />
      </div>

      <div className="mt-6">
        <LabelPrinterSettingsSection settings={settings} onDraftChange={setLabelPrinterDraft} />
      </div>

      <form ref={formRef} onSubmit={handleSubmit}>
        <SettingSection
          title="店舗プロフィール"
          desc="画面に表示される店舗名や連絡先などの基本情報を設定します。"
          icon={Store}
        >
          <div className="space-y-6">
            <div className="space-y-2">
              <label className="ml-1 text-xs font-bold uppercase tracking-wider text-gray-500">
                店舗名 <span className="text-red-500">*</span>
              </label>
              <input
                name="name"
                required
                className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-lg px-4 text-base font-bold text-gray-800 transition-all outline-none focus:border-ui"
                placeholder="例: TEAM CAFE 東京店"
              />
            </div>

            <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
              <div className="space-y-2">
                <label className="ml-1 text-xs font-bold uppercase tracking-wider text-gray-500">電話番号</label>
                <input
                  name="tel"
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-lg px-4 text-base transition-all outline-none focus:border-ui"
                  placeholder="03-1234-5678"
                />
              </div>

              <div className="space-y-2">
                <label className="ml-1 text-xs font-bold uppercase tracking-wider text-gray-500">住所</label>
                <input
                  name="address"
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-lg px-4 text-base transition-all outline-none focus:border-ui"
                  placeholder="東京都渋谷区..."
                />
              </div>
            </div>

            <div className="space-y-3 border-t border-gray-100 pt-6">
              <label className="ml-1 text-xs font-bold uppercase tracking-wider text-gray-500">支払い方法</label>
              <div className="grid grid-cols-3 gap-3">
                {PAYMENT_METHOD_OPTIONS.map((option) => {
                  const isActive = enabledPaymentMethods.includes(option.id);
                  const OptionIcon = option.icon;

                  return (
                    <button
                      key={option.id}
                      type="button"
                      onClick={() => togglePaymentMethod(option.id)}
                      className={`flex h-14 items-center justify-center gap-2 rounded-xl border text-sm font-bold transition-all ${
                        isActive
                          ? 'border-ui bg-ui-50 text-ui shadow-sm'
                          : 'border-gray-200 bg-white text-gray-500 hover:border-ui-100 hover:text-ui'
                      }`}
                    >
                      <OptionIcon size={16} />
                      {option.label}
                    </button>
                  );
                })}
              </div>
              <p className="pl-1 text-[11px] font-medium text-gray-500">
                レジ画面で表示する支払い方法を店舗ごとに設定できます。
              </p>
            </div>

            {showOrderOnlySettings && (
            <div className="space-y-3 border-t border-gray-100 pt-6">
              <label className="ml-1 text-xs font-bold uppercase tracking-wider text-gray-500">会計ルール</label>
              <div className="grid grid-cols-1 gap-3">
                <button
                  type="button"
                  onClick={() => setAllowTakeout((current) => !current)}
                  className={`flex h-14 items-center justify-between rounded-xl border px-4 text-sm font-bold transition-all ${
                    allowTakeout
                      ? 'border-ui bg-ui-50 text-ui shadow-sm'
                      : 'border-gray-200 bg-white text-gray-500 hover:border-ui-100 hover:text-ui'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <Store size={16} />
                    テイクアウト切替
                  </span>
                  <span>{allowTakeout ? '有効' : '無効'}</span>
                </button>
              </div>
              <p className="pl-1 text-[11px] font-medium text-gray-500">
                レジでのテイクアウト切替の可否を設定できます。
              </p>
            </div>
            )}
          </div>
        </SettingSection>

{showOrderOnlySettings && (
<SettingSection
  title="顧客画面設定"
  desc="QRから開くお客様用メニュー画面のロゴとアクセントカラーを設定します。"
  icon={Palette}
>
  <div className="space-y-8">
    <div className="grid grid-cols-1 gap-8 lg:grid-cols-[1fr_260px]">
      <div className="space-y-6">
        <div className="space-y-3">
          <label className="ml-1 text-xs font-bold uppercase tracking-wider text-gray-500">
            顧客画面ロゴ URL
          </label>

          <input
            name="customerLogoUrl"
            onChange={(event) => setCustomerLogoPreview(event.target.value)}
            className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-lg px-4 font-mono text-xs text-gray-600 transition-all outline-none focus:border-ui"
            placeholder="https://..."
          />

          <p className="pl-1 text-[11px] font-medium text-gray-500">
            人数入力画面と注文画面下部に表示されます。透過PNG・SVG推奨です。
          </p>
        </div>

        <div className="space-y-3 border-t border-gray-100 pt-6">
          <label className="flex items-start gap-3 rounded-xl border-2 border-gray-200 bg-white px-4 py-3">
            <input
              type="checkbox"
              checked={showPointsNotice}
              onChange={(event) => setShowPointsNotice(event.target.checked)}
              className="mt-1 h-4 w-4"
            />
            <span>
              <span className="block text-sm font-black text-gray-900">お会計画面にポイントの案内と「この注文にポイントをつける」を出す</span>
              <span className="block text-xs font-bold text-gray-500">AKUTO と連携している店だけ有効。全社ポイントを始める店からオンにします（オフの店は何も出ません）。</span>
            </span>
          </label>

          <label className="flex items-start gap-3 rounded-xl border-2 border-gray-200 bg-white px-4 py-3">
            <input
              type="checkbox"
              checked={showCheckoutNotifyButton}
              onChange={(event) => setShowCheckoutNotifyButton(event.target.checked)}
              className="mt-1 h-4 w-4"
            />
            <span>
              <span className="block text-sm font-black text-gray-900">お会計画面に「スタッフにお会計を知らせる」を出す</span>
              <span className="block text-xs font-bold text-gray-500">卓で支払う店向け。レジで支払う店はオフのまま（お会計画面がすっきりします）。</span>
            </span>
          </label>

          <label className="ml-1 text-xs font-bold uppercase tracking-wider text-gray-500">
            顧客画面のテーマカラー
          </label>

          <div className="flex items-center gap-4">
            <input
              type="color"
              value={customerThemeColor}
              onChange={(event) => setCustomerThemeColor(event.target.value)}
              className="h-12 w-16 cursor-pointer rounded-xl border border-gray-200 bg-white p-1"
            />

            <input
              type="text"
              value={customerThemeColor}
              onChange={(event) => setCustomerThemeColor(event.target.value)}
              className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 flex-1 rounded-lg px-4 font-mono text-sm transition-all outline-none focus:border-ui"
              placeholder={DEFAULT_CUSTOMER_THEME_COLOR}
            />
          </div>

          <div className="flex flex-wrap gap-2">
            {CUSTOMER_THEME_COLORS.map((color) => (
              <button
                key={color.value}
                type="button"
                onClick={() => setCustomerThemeColor(color.value)}
                className={`h-11 w-11 rounded-full border-2 transition-all ${
                  String(customerThemeColor).toLowerCase() === color.value.toLowerCase()
                    ? 'scale-110 border-gray-900'
                    : 'border-white shadow-sm'
                }`}
                style={{ backgroundColor: color.value }}
                aria-label={`テーマカラー ${color.label}`}
                title={color.label}
              />
            ))}
          </div>

          {getThemeColorWarnings(customerThemeColor).length > 0 && (
            <div className="rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-xs font-bold leading-relaxed text-gray-700">
              {getThemeColorWarnings(customerThemeColor).map((warning) => (
                <p key={warning}>{warning}</p>
              ))}
              <p className="mt-1 font-medium text-gray-500">上の候補から選ぶと、読みやすさと見分けやすさが保たれます。</p>
            </div>
          )}

          <p className="pl-1 text-[11px] font-medium text-gray-500">
            「カートに追加」「追加注文」など、商品を増やす大きいボタンに使われます。写真の上のカートボタンは白地に黒、注文の確定や画面を進むボタンは黒で固定です。
          </p>
        </div>
      </div>

      <div className="rounded-[2rem] border border-gray-100 bg-gray-50 p-4">
        <div className="overflow-hidden rounded-[1.6rem] bg-white shadow-sm">
          <div className="border-b border-gray-100 px-5 pb-4 pt-5 text-center">
            {customerLogoImage ? (
              <div className="mx-auto mb-4 flex h-20 w-20 items-center justify-center">
                <img
                  src={customerLogoImage}
                  alt="顧客画面ロゴのプレビュー"
                  className="max-h-20 max-w-20 object-contain"
                />
              </div>
            ) : (
              <div className="mx-auto mb-4 flex h-20 w-20 items-center justify-center rounded-3xl bg-gray-100 text-xs font-black text-gray-300">
                LOGO
              </div>
            )}

            <p className="text-xs font-black text-gray-500">いらっしゃいませ</p>
            <p className="mt-1 text-[11px] font-bold text-gray-300">
              ご利用人数を入力してください
            </p>
          </div>

          <div className="space-y-3 p-5">
            <div className="flex items-center justify-between rounded-3xl bg-gray-50 px-4 py-3">
              <span className="text-xs font-black text-gray-700">商品をカートへ</span>
              <span className="flex h-11 w-11 items-center justify-center rounded-full bg-white text-gray-900 shadow-[0_2px_8px_rgba(15,23,42,0.18)] ring-1 ring-[rgba(15,23,42,0.06)]">
                <Plus size={18} strokeWidth={2.5} />
              </span>
            </div>

            <div
              className="flex h-12 items-center justify-center rounded-3xl text-sm font-black text-white shadow-sm"
              style={{ backgroundColor: customerThemeColor }}
            >
              カートに追加
            </div>

            <div className="flex h-12 items-center justify-center rounded-3xl bg-gray-900 text-sm font-black text-white shadow-sm">
              注文を確定する
            </div>
          </div>
        </div>

        <p className="mt-4 text-center text-[11px] font-medium leading-relaxed text-gray-500">
          お客様がQRから開く画面の簡易プレビューです。
        </p>
      </div>
    </div>
  </div>
</SettingSection>
)}


        {showOrderOnlySettings && (
        <SettingSection
          title="キッチン設定"
          desc="注文の振り分け先になるキッチンを設定します。メインキッチンは標準の振り分け先として使われます。"
          icon={ChefHat}
        >
          <div className="space-y-6">
            <div className="space-y-4">
              <label className="ml-1 text-xs font-bold uppercase tracking-wider text-gray-500">
                登録済みキッチン
              </label>

              <div className="grid grid-cols-1 gap-3">
                {kitchens.map((kitchen) => {
                  const isEditing = editingId === kitchen.id;

                  return (
                    <div
                      key={kitchen.id}
                      className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 transition-all duration-200 ${
                        isEditing
                          ? 'border-ui bg-white ring-2 ring-ui-100/20'
                          : kitchen.isDefault
                            ? 'border-ui-100 bg-ui-50 ring-1 ring-ui-100'
                            : 'border-gray-200 bg-gray-50 hover:border-gray-300'
                      }`}
                    >
                      <div className="relative flex h-6 min-w-[180px] flex-grow items-center gap-4">
                        <button
                          type="button"
                          onClick={() => !isEditing && setAsDefault(kitchen.id)}
                          disabled={isEditing}
                          className={`z-10 flex-shrink-0 transition-colors ${
                            isEditing ? 'cursor-not-allowed opacity-50' : 'active:scale-90'
                          } ${
                            kitchen.isDefault
                              ? 'text-ui'
                              : 'text-gray-300 hover:text-gray-300'
                          }`}
                          title={kitchen.isDefault ? 'メインキッチン' : 'メインに設定'}
                        >
                          <Star size={20} fill={kitchen.isDefault ? 'currentColor' : 'none'} />
                        </button>

                        <div className="absolute inset-y-0 left-9 right-0 flex items-center">
                          {isEditing ? (
                            <input
                              autoFocus
                              value={kitchen.name}
                              onChange={(event) => updateKitchenName(kitchen.id, event.target.value)}
                              onBlur={() => setEditingId(null)}
                              onKeyDown={(event) => event.key === 'Enter' && setEditingId(null)}
                              className="h-full w-full bg-transparent text-base font-bold text-gray-900 outline-none"
                              placeholder="キッチン名を入力"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center">
                              <span className="truncate font-bold leading-none text-gray-700">
                                {kitchen.name}
                              </span>
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="z-10 flex shrink-0 items-center gap-2">
                        <span className="text-[10px] font-black text-gray-500">
                          サイドバー
                        </span>

                        <div className="flex items-center gap-1 rounded-xl bg-white/80 p-1 ring-1 ring-gray-200">
                          {[
                            { id: 'left', label: '左' },
                            { id: 'right', label: '右' }
                          ].map((option) => {
                            const isActive = (kitchen.sidebarPosition || 'left') === option.id;

                            return (
                              <button
                                key={option.id}
                                type="button"
                                onClick={() => updateKitchenSidebarPosition(kitchen.id, option.id)}
                                className={`h-8 rounded-lg px-3 text-xs font-black transition-colors ${
                                  isActive
                                    ? 'bg-ui text-white shadow-sm'
                                    : 'text-gray-500 hover:bg-gray-50 hover:text-gray-600'
                                }`}
                              >
                                {option.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div className="z-10 flex w-[68px] shrink-0 items-center justify-end gap-1">
                        {isEditing ? (
                          <button
                            type="button"
                            onMouseDown={(event) => {
                              event.preventDefault();
                              setEditingId(null);
                            }}
                            className="rounded-lg bg-gray-900 p-2 text-white shadow-sm transition-all hover:bg-gray-900 active:scale-95"
                            title="保存"
                          >
                            <Check size={16} strokeWidth={3} />
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => setEditingId(kitchen.id)}
                              className="rounded-lg p-2 text-gray-500 transition-colors hover:bg-ui-50 hover:text-ui"
                              title="編集"
                            >
                              <Edit2 size={16} />
                            </button>

                            <button
                              type="button"
                              onClick={() => setDeletingKitchen(kitchen)}
                              className="rounded-lg p-2 text-gray-500 transition-colors hover:bg-red-50 hover:text-red-500"
                              title="削除"
                            >
                              <Trash2 size={16} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="pt-2">
              <div className="flex gap-2">
                <input
                  type="text"
                  value={newKitchenName}
                  onChange={(event) => setNewKitchenName(event.target.value)}
                  onKeyDown={(event) => event.key === 'Enter' && (event.preventDefault(), addKitchen())}
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 flex-grow rounded-lg px-4 text-sm font-medium transition-all outline-none focus:border-ui"
                  placeholder="新しいキッチン名 (例: ドリンク場)"
                />
                <button
                  type="button"
                  onClick={addKitchen}
                  className="flex h-12 items-center gap-2 rounded-lg bg-gray-900 px-6 font-bold text-white shadow-md transition-all hover:bg-black active:scale-95"
                >
                  <Plus size={18} />
                  <span>追加</span>
                </button>
              </div>
              <p className="mt-3 pl-1 text-[11px] font-medium text-gray-500">{kitchenHelperText}</p>
            </div>

            <div className="border-t border-gray-100 pt-6">
              <div className="rounded-[2rem] border border-ui-100 bg-ui-50/50 p-6">
                <div className="mb-5 flex items-start gap-4">
                  <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-gray-900 text-white shadow-lg shadow-gray-200">
                    <Smartphone size={22} strokeWidth={2.7} />
                  </div>

                  <div className="min-w-0">
                    <h3 className="text-sm font-black text-gray-900">
                      提供モード用QRコード
                    </h3>
                    <p className="mt-1 text-sm font-bold leading-relaxed text-gray-500">
                      ホールスタッフのスマートフォンで読み込むと、提供モードを開けます。
                      提供モード内で「全て表示」や各キッチンを自由に切り替えできます。
                    </p>
                  </div>
                </div>

                <div className="grid gap-5 lg:grid-cols-[220px_1fr]">
                  <div className="flex items-center justify-center rounded-[1.5rem] border border-ui-100 bg-white p-5 shadow-sm">
                    {serveModeUrl ? (
                      <QRCodeCanvas
                        value={serveModeUrl}
                        size={170}
                        level="M"
                        includeMargin
                      />
                    ) : (
                      <div className="flex h-[170px] w-[170px] items-center justify-center rounded-2xl bg-gray-100 text-sm font-bold text-gray-500">
                        URL生成中
                      </div>
                    )}
                  </div>

                  <div className="flex min-w-0 flex-col justify-center rounded-[1.5rem] border border-ui-100 bg-white p-5 shadow-sm">
                    <div className="mb-2 text-[10px] font-black uppercase tracking-[0.18em] text-ui">
                      Serve Mode URL
                    </div>

                    <div className="min-w-0 rounded-2xl bg-gray-50 px-4 py-3 font-mono text-xs font-bold leading-relaxed text-gray-600">
                      <span className="break-all">
                        {serveModeUrl}
                      </span>
                    </div>

                    <div className="mt-4 flex flex-wrap gap-3">
                      <button
                        type="button"
                        onClick={copyServeModeUrl}
                        className={`flex items-center gap-2 rounded-2xl px-5 py-3 text-sm font-black shadow-sm transition-all active:scale-95 ${
                          copiedServeUrl
                            ? 'bg-gray-900 text-white'
                            : 'bg-gray-900 text-white hover:bg-gray-800'
                        }`}
                      >
                        {copiedServeUrl ? (
                          <>
                            <Check size={17} strokeWidth={3} />
                            コピーしました
                          </>
                        ) : (
                          <>
                            <Copy size={17} strokeWidth={3} />
                            URLをコピー
                          </>
                        )}
                      </button>

                      <a
                        href={serveModeUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center justify-center rounded-2xl border border-ui-100 bg-white px-5 py-3 text-sm font-black text-ui shadow-sm transition-all hover:bg-ui-50 active:scale-95"
                      >
                        開いて確認
                      </a>
                    </div>

                    <p className="mt-4 text-xs font-bold leading-relaxed text-gray-500">
                      スタッフが未ログインの場合は、ログイン後に提供モードへ進みます。
                    </p>
                  </div>
                </div>
              </div>
            </div>

          </div>
        </SettingSection>
        )}

        {showOrderOnlySettings && (
        <SettingSection
          title="調理分類設定"
          desc="キッチン画面の集計に使う分類を設定します。パスタ、揚げ物、ご飯プレートなど、調理単位でまとめられます。"
          icon={Layers}
        >
          <div className="space-y-6">
            <div className="space-y-4">
              <label className="ml-1 text-xs font-bold uppercase tracking-wider text-gray-500">
                登録済み調理分類
              </label>

              <div className="grid grid-cols-1 gap-3">
                {cookingCategoryItems.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-gray-200 bg-gray-50 px-4 py-8 text-center text-sm font-bold text-gray-500">
                    調理分類はまだありません
                  </div>
                ) : (
                  cookingCategoryItems.map((category, index) => {
                    const isEditing = editingCookingCategoryId === category.id;

                    return (
                      <div
                        key={category.id}
                        className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 transition-all duration-200 ${
                          isEditing
                            ? 'border-ui bg-white ring-2 ring-ui-100/20'
                            : 'border-gray-200 bg-gray-50 hover:border-gray-300'
                        }`}
                      >
                        <div className="flex min-w-[180px] flex-grow items-center gap-3">
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => moveCookingCategory(index, index - 1)}
                              disabled={index === 0}
                              className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-xs font-black text-gray-500 ring-1 ring-gray-200 transition-colors hover:text-ui disabled:opacity-30"
                            >
                              ↑
                            </button>

                            <button
                              type="button"
                              onClick={() => moveCookingCategory(index, index + 1)}
                              disabled={index === cookingCategoryItems.length - 1}
                              className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-xs font-black text-gray-500 ring-1 ring-gray-200 transition-colors hover:text-ui disabled:opacity-30"
                            >
                              ↓
                            </button>
                          </div>

                          {isEditing ? (
                            <input
                              autoFocus
                              value={category.name}
                              onChange={(event) => updateCookingCategoryName(category.id, event.target.value)}
                              onBlur={() => setEditingCookingCategoryId(null)}
                              onKeyDown={(event) => event.key === 'Enter' && setEditingCookingCategoryId(null)}
                              className="h-10 min-w-0 flex-grow bg-transparent text-base font-bold text-gray-900 outline-none"
                              placeholder="分類名を入力"
                            />
                          ) : (
                            <div className="min-w-0 flex-grow">
                              <div className="truncate font-bold leading-none text-gray-700">
                                {category.name}
                              </div>
                            </div>
                          )}
                        </div>

                        <div className="z-10 flex w-[68px] shrink-0 items-center justify-end gap-1">
                          {isEditing ? (
                            <button
                              type="button"
                              onMouseDown={(event) => {
                                event.preventDefault();
                                setEditingCookingCategoryId(null);
                              }}
                              className="rounded-lg bg-gray-900 p-2 text-white shadow-sm transition-all hover:bg-gray-900 active:scale-95"
                              title="保存"
                            >
                              <Check size={16} strokeWidth={3} />
                            </button>
                          ) : (
                            <>
                              <button
                                type="button"
                                onClick={() => setEditingCookingCategoryId(category.id)}
                                className="rounded-lg p-2 text-gray-500 transition-colors hover:bg-ui-50 hover:text-ui"
                                title="編集"
                              >
                                <Edit2 size={16} />
                              </button>

<button
  type="button"
  onClick={(event) => {
    event.preventDefault();
    event.stopPropagation();
    setDeletingCookingCategory(category);
  }}
  className="rounded-lg p-2 text-gray-500 transition-colors hover:bg-red-50 hover:text-red-500"
  title="削除"
>
  <Trash2 size={16} />
</button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            <div className="pt-2">
              <div className="flex gap-2">
                <input
                  type="text"
                  value={newCookingCategoryName}
                  onChange={(event) => setNewCookingCategoryName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      addCookingCategory();
                    }
                  }}
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 flex-grow rounded-lg px-4 text-sm font-medium transition-all outline-none focus:border-ui"
                  placeholder="新しい調理分類名（例：パスタ）"
                />

                <button
                  type="button"
                  onClick={addCookingCategory}
                  className="flex h-12 items-center gap-2 rounded-lg bg-gray-900 px-6 font-bold text-white shadow-md transition-all hover:bg-black active:scale-95"
                >
                  <Plus size={18} />
                  <span>追加</span>
                </button>
              </div>

              <p className="mt-3 text-xs font-medium leading-relaxed text-gray-500">
                登録した分類は、メニュー設定で複数選択できます。キッチン画面では未完了商品の集計に表示されます。
              </p>
            </div>
          </div>
        </SettingSection>
        )}




        {/* 税率・インボイス・原価の既定は「税・価格設定」に集約した */}


        <SettingSection
          title="レシートデザイン"
          desc="印字に表示するロゴ画像を設定できます。"
          icon={Receipt}
        >
          <div className="flex flex-col gap-8 md:flex-row">
            <div className="flex-1 space-y-4">
              <div className="space-y-2">
                <label className="ml-1 text-xs font-bold uppercase tracking-wider text-gray-500">ロゴ画像 URL</label>
                <input
                  name="receiptBannerImage"
                  onChange={(event) => setBannerPreview(event.target.value)}
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-lg px-4 font-mono text-xs text-gray-600 transition-all outline-none focus:border-ui"
                  placeholder="https://..."
                />
              </div>

              <div className="flex gap-3 rounded-lg border border-ui-100 bg-ui-50 p-4 text-xs">
                <AlertCircle className="shrink-0 text-ui" size={18} />
                <p className="font-medium text-ui">
                  透過 PNG などを設定すると、印刷時のレシート上部にきれいに表示されます。
                </p>
              </div>
            </div>

            <div className="w-64 shrink-0 rounded-xl border border-gray-200 bg-gray-100 p-4">
              <div className="relative min-h-[150px] border-t-4 border-gray-800 bg-white p-4 shadow-sm">
                {previewImage ? (
                  <img
                    src={previewImage}
                    alt="レシートロゴのプレビュー"
                    className="w-full object-contain grayscale contrast-150"
                  />
                ) : (
                  <div className="py-8 text-center text-[10px] font-bold text-gray-300">ロゴ未設定</div>
                )}
                <div className="mt-4 space-y-1.5 opacity-20">
                  <div className="mx-auto h-1.5 w-2/3 rounded bg-gray-400" />
                  <div className="mx-auto h-1 w-1/2 rounded bg-gray-300" />
                </div>
              </div>
            </div>
          </div>
        </SettingSection>

        <ChangesBar dirty={isDirty} saveType="submit" loading={isSaving} disabled={!settings || cookingCategoriesLoading} onDiscard={onDiscard} message="基本設定を変更しました" />
      
        {showOrderOnlySettings && (
        <SettingSection
          title="未注文テーブルの自動退席"
          desc="QRを読み込んだまま席を移動した場合など、注文がない利用中テーブルを一定時間後に自動で空席へ戻します。"
          icon={Store}
        >
          <div className="space-y-4">
            <div>
              <label className="mb-2 block text-sm font-black text-gray-700">
                注文がない場合の自動退席時間
              </label>

              <select
                value={noOrderAutoVacateMinutes}
                onChange={(event) => setNoOrderAutoVacateMinutes(Number(event.target.value || 0))}
                className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-2xl px-4 text-sm font-bold text-gray-800 transition outline-none focus:border-ui"
              >
                <option value={0}>自動退席しない</option>
                <option value={10}>10分後</option>
                <option value={15}>15分後</option>
                <option value={20}>20分後</option>
                <option value={30}>30分後</option>
                <option value={45}>45分後</option>
                <option value={60}>60分後</option>
                <option value={90}>90分後</option>
                <option value={120}>120分後</option>
              </select>

              <p className="mt-2 text-xs font-bold leading-relaxed text-gray-500">
                対象は「利用中」かつ「まだ注文が一度も入っていない」テーブルだけです。注文済みのテーブルや会計前の伝票は自動退席しません。
              </p>
            </div>
          </div>
        </SettingSection>
        )}

</form>

      {deletingKitchen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-gray-900/60 p-6 backdrop-blur-sm">
          <div className="w-full max-w-md animate-in zoom-in-95 rounded-[2.5rem] bg-white p-10 text-center shadow-2xl duration-200">
            <div className="mx-auto mb-6 flex h-20 w-20 items-center justify-center rounded-full bg-red-50 shadow-inner">
              <AlertTriangle size={40} className="text-red-500" />
            </div>

            <h3 className="mb-2 text-2xl font-black tracking-tight text-gray-900">キッチンを削除しますか？</h3>
            <p className="mb-8 text-sm font-medium leading-relaxed text-gray-500">
              <span className="font-black text-gray-800">「{deletingKitchen.name}」</span> を削除します。
              <br />
              このキッチンに紐づいていたメニューの設定に影響が出る場合があります。
            </p>

            <div className="flex flex-col gap-3">
              <button
                type="button"
                onClick={confirmDeleteKitchen}
                className="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-red-600 font-black text-white transition-colors hover:bg-red-700 active:scale-95 disabled:opacity-60"
              >
                削除する
              </button>
              <button
                type="button"
                onClick={() => setDeletingKitchen(null)}
                className="h-11 w-full rounded-xl border-2 border-gray-200 bg-white font-black text-gray-700 transition-colors hover:border-gray-300 hover:text-gray-900 disabled:opacity-60"
              >
                キャンセル
              </button>
            </div>
          </div>
        </div>
      )}
      {deletingCookingCategory && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-gray-900/60 p-6 backdrop-blur-sm">
          <div className="w-full max-w-md animate-in zoom-in-95 rounded-[2.5rem] bg-white p-10 text-center shadow-2xl duration-200">
            <div className="mx-auto mb-6 flex h-20 w-20 items-center justify-center rounded-full bg-red-50 shadow-inner">
              <AlertTriangle size={40} className="text-red-500" />
            </div>

            <h3 className="mb-2 text-2xl font-black tracking-tight text-gray-900">
              調理分類を削除しますか？
            </h3>

            <p className="mb-8 text-sm font-medium leading-relaxed text-gray-500">
              <span className="font-black text-gray-800">
                「{deletingCookingCategory.name}」
              </span>
              を削除します。
              <br />
              保存すると、メニュー設定の分類選択にも反映されます。
            </p>

            <div className="flex flex-col gap-3">
              <button
                type="button"
                onClick={confirmDeleteCookingCategory}
                className="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-red-600 font-black text-white transition-colors hover:bg-red-700 active:scale-95 disabled:opacity-60"
              >
                削除する
              </button>

              <button
                type="button"
                onClick={() => setDeletingCookingCategory(null)}
                className="h-11 w-full rounded-xl border-2 border-gray-200 bg-white font-black text-gray-700 transition-colors hover:border-gray-300 hover:text-gray-900 disabled:opacity-60"
              >
                キャンセル
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};

// 「元に戻す」は保存済みの値から作り直す(各欄の初期値は設定から作られるので、作り直せば元どおり)
const BasicSettings = (props) => {
  const [resetKey, setResetKey] = React.useState(0);
  return <BasicSettingsInner key={resetKey} {...props} onDiscard={() => setResetKey((k) => k + 1)} />;
};

export default BasicSettings;
