import { collection, doc, getCountFromServer, getDoc, getDocs, limit, query, serverTimestamp, setDoc, where, writeBatch } from 'firebase/firestore';
import { SettingsCardHeader } from '../../admin/settings/components/SettingsCard';
import { ChangesBar, FormActions, SaveButton } from '../../admin/settings/components/SaveControls';
import React, { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Barcode,
  Building2,
  Check,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Factory,
  FolderTree,
  Info,
  Link,
  Package,
  Plus,
  Save,
  Search,
  Tag,
  Trash2,
  X
} from 'lucide-react';

import LoadingSpinner from '../../../shared/components/feedback/LoadingSpinner';
import { appConfirm } from '../../../shared/components/feedback/AppConfirmDialog';
import { printLabelViaBridge } from '../../../shared/api/printBridge';
import { buildLabelPrintPayload } from '../../../shared/utils/labelPrinterSettings';
import { db } from '../../../shared/api/firebase/client';
import { normalizeScannedCode, toHalfWidthCode } from '../../../shared/utils/halfWidth';
import { createScannerBufferedState, createScannerBufferedKeyDown } from '../../../shared/hooks/useScannerBufferedInput';
import { getAuth } from 'firebase/auth';
import { adjustProductInventory, getProductInventoryAdjustmentHistory, getProductInOutHistory, pushInventoryToShopify, issueInstoreBarcode, mergeProductBrands, buildBrandPairKey, getBrandMergeExclusions, addBrandMergeExclusions, clearBrandMergeExclusions } from '../../store/services/storeDataService';
import { subscribeToActiveStocktake } from '../../inventory/services/stocktakeDataService';
import HangTagScanButton from './HangTagScanButton';
import MobileHandoffQRButton from './MobileHandoffQRButton';
import LabelPrintQueueRunner from './LabelPrintQueueRunner';
import SearchField from '../../../shared/components/SearchField';

const PRODUCT_MASTER_HEADER_SEARCH_LIMIT = 200;
const PRODUCT_MASTER_HEADER_CANDIDATE_LIMIT = 500;
// 検索ヒットのグループが少数(バーコード/品番スキャン等)のときだけ、
// 同グループの兄弟SKUも取得してグループ丸ごと表示する。多すぎる場合(フリーワード広域検索)は
// 従来どおり一致SKUのみ表示して読み取り量の膨張を防ぐ。
const PRODUCT_MASTER_SEARCH_MERGE_GROUP_CAP = 40;
const PRODUCT_MASTER_DIRECT_CODE_FIELDS = ['barcode', 'sku', 'productCode'];

const normalizeProductMasterSearchText = (value) => (
  String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
);

const addProductMasterSearchTerm = (terms, value) => {
  const normalized = normalizeProductMasterSearchText(value);
  if (!normalized) return;

  terms.add(normalized);

  normalized.split(/[\s　/／・,，、.。_\-ー]+/).forEach((part) => {
    const token = normalizeProductMasterSearchText(part);
    if (token) terms.add(token);
  });

  const compact = normalized.replace(/[\s　/／・,，、.。_\-ー]+/g, '');
  if (compact) terms.add(compact);
};

const buildProductMasterHeaderSearchTerms = (keyword) => {
  const terms = new Set();
  addProductMasterSearchTerm(terms, keyword);
  return Array.from(terms).filter(Boolean).slice(0, 30);
};

const buildProductMasterRequiredSearchTerms = (keyword) => (
  normalizeProductMasterSearchText(keyword)
    .split(/[\s　]+/)
    .map((term) => normalizeProductMasterSearchText(term))
    .filter(Boolean)
);

const productMatchesAllHeaderSearchTerms = (product, requiredTerms) => {
  if (!requiredTerms.length) return true;

  const keywordSet = new Set(
    Array.isArray(product?.searchKeywords)
      ? product.searchKeywords.map((value) => normalizeProductMasterSearchText(value)).filter(Boolean)
      : []
  );

  const fallbackText = normalizeProductMasterSearchText([
    product?.name,
    product?.sku,
    product?.productCode,
    product?.barcode,
    product?.brandName,
    product?.categoryGroupName,
    product?.categoryName,
    product?.subCategoryName,
    product?.salesAreaName,
    product?.productType,
    product?.colorName,
    product?.color,
    product?.size,
    product?.sizeName
  ].filter(Boolean).join(' '));

  return requiredTerms.every((term) => (
    keywordSet.has(term)
    || Array.from(keywordSet).some((keyword) => keyword.includes(term))
    || fallbackText.includes(term)
  ));
};

// 店内(インストア)コード判定: 先頭2のEAN-13(13桁)。バーコード採番/自動ラベルONの基準に使う。
const isInstoreBarcode = (value) => /^2\d{12}$/.test(String(value || '').trim());

const PRODUCT_TABS = [
  { id: 'products', label: '商品', icon: Package }
];

// 分類モーダル(ProductClassificationControl)が書き換えるグループ共通の分類フィールド。
// 決定時に variant SKU の下書きへ展開する対象を、行全体のコピーから絞り込むために使う。
const GROUP_CLASSIFICATION_FIELDS = [
  'salesAreaName',
  'categoryGroupId',
  'categoryGroupName',
  'categoryId',
  'categoryName',
  'subCategoryName',
  'departmentId',
  'gender'
];

// 性別(gender)。設計: docs/gender-attribute-design.md
const GENDER_VALUES = new Set(['MEN', 'WOMEN', 'UNISEX']);
const normalizeGenderValue = (value) => {
  const upper = String(value || '').trim().toUpperCase();
  return GENDER_VALUES.has(upper) ? upper : '';
};
const GENDER_OPTIONS = [
  { value: 'MEN', label: 'メンズ' },
  { value: 'WOMEN', label: 'レディース' },
  { value: 'UNISEX', label: 'ユニセックス' }
];

// 分類ノード(サブカテ > カテゴリー > カテゴリーグループ の順=子優先)から支配的な性別設定を解決。
// { mode: 'fixed'|'select'|'', fixed: 'MEN'|'WOMEN'|'UNISEX'|'' }
const resolveClassificationGenderConfig = (value = {}, sources = {}) => {
  const { productCategoryGroups = [], productCategories = [], productSubCategories = [] } = sources;
  const sub = productSubCategories.find((item) => (
    String(item.name || '') === String(value.subCategoryName || '')
    && (item.categoryId === value.categoryId || item.categoryName === value.categoryName)
  ));
  const cat = productCategories.find((item) => item.id === value.categoryId);
  const grp = productCategoryGroups.find((item) => (
    item.id === value.categoryGroupId || item.name === value.categoryGroupName
  ));
  for (const node of [sub, cat, grp]) {
    const mode = String(node?.genderMode || '').trim();
    if (mode === 'fixed' || mode === 'select') {
      return { mode, fixed: normalizeGenderValue(node.genderFixedValue) };
    }
  }
  return { mode: '', fixed: '' };
};

// 分類の性別設定と商品の選択値から、確定 gender を求める。
// 子優先(サブカテ>カテゴリー>グループ)で走査。固定→強制。選択→商品の明示値を採用、
// 空欄なら「その選択ノードは透過」して上層の固定を継承する(＝未入力で自動UNISEXにはしない)。
// どのノードにも固定が無く明示値も無ければ空('')。
const resolveEffectiveGender = (value = {}, sources = {}) => {
  const { productCategoryGroups = [], productCategories = [], productSubCategories = [] } = sources;
  const sub = productSubCategories.find((item) => (
    String(item.name || '') === String(value.subCategoryName || '')
    && (item.categoryId === value.categoryId || item.categoryName === value.categoryName)
  ));
  const cat = productCategories.find((item) => item.id === value.categoryId);
  const grp = productCategoryGroups.find((item) => (
    item.id === value.categoryGroupId || item.name === value.categoryGroupName
  ));
  const explicit = normalizeGenderValue(value.gender);
  for (const node of [sub, cat, grp]) {
    const mode = String(node?.genderMode || '').trim();
    if (mode === 'fixed') return normalizeGenderValue(node.genderFixedValue);
    if (mode === 'select' && explicit) return explicit;   // 明示選択のみ採用。空欄は透過して上層へ。
  }
  return '';
};

const blankProduct = {
  name: '',
  sku: '',
  productCode: '',
  barcode: '',
  categoryId: '',
  subCategoryName: '',
  salesAreaName: '',
  categoryGroupId: '',
  gender: '',
  brandId: '',
  supplierId: '',
  departmentId: 'retail',
  productType: 'retail',
  size: '',
  colorName: '',
  priceTaxIncluded: '',
  priceTaxExcluded: '',
  // 新規商品は既定でカテゴリー/カテゴリーグループの個別税率を継承する(例: FOOD=軽減8%)。
  // 'standard' を既定にすると継承より優先され、FOOD商品でも10%になってしまうため 'inherit'。
  taxRateType: 'inherit',
  taxRate: 10,
  costTaxExcluded: '',
  costTaxIncluded: '',
  supplierCostRate: '',
  orderLot: '',
  reorderLot: '',
  reorderPoint: '',
  reorderQuantity: '',
  labelEnabled: false,
  shopifyCreateEnabled: false,
  shopifyEnabled: false,
  isActive: true,
  isArchived: false,
  shopifyProductId: '',
  shopifyVariantId: '',
  shopifyInventoryItemId: '',
  shopifyStatus: '',
  productGroupId: '',
  productGroupRole: 'primary',
  productGroupName: '',
  groupCode: ''
};

export const blankCategory = {
  name: '',
  groupId: '',
  sortOrder: 0,
  departmentId: 'retail',
  color: '#64748b',
  taxRateType: 'inherit',
  taxRate: null,
  isActive: true
};

export const blankGroup = {
  name: '',
  sortOrder: 0,
  departmentId: 'retail',
  taxRateType: 'inherit',
  taxRate: null,
  isActive: true
};

export const blankBrand = {
  name: '',
  kana: '',
  note: '',
  // ブランド既定の売り場。新規商品登録時の初期売り場として使う（フェーズ2の既存商品一括適用でも同じ引き当てに使える）。
  defaultSalesAreaId: '',
  defaultSalesAreaName: '',
  isActive: true
};

export const blankSupplier = {
  name: '',
  kana: '',
  contactName: '',
  tel: '',
  fax: '',
  email: '',
  address: '',
  defaultCostRate: '',
  paymentTerms: '',
  // 受注残(注残)の扱い。keep=入庫まで注残として残す / autoCancel=判定日数超過で欠品キャンセル扱い(発注候補へ再掲)。
  backorderHandling: 'keep',
  stockoutCancelDays: '',
  // 最低発注金額(税抜定価ベース)。発注確認リストで未達の仕入先をグレー表示する。
  minOrderAmount: '',
  note: '',
  isActive: true
};

export const supplierMinOrderAmountField = {
  id: 'minOrderAmount',
  label: '最低発注金額（税抜定価）',
  type: 'number',
  helpText: '発注確認リストで、発注金額がこの金額に達しない仕入先をグレー表示します。未設定の場合は判定しません。'
};

export const supplierBackorderField = {
  id: 'backorderHandling',
  label: '受注残（注残）の扱い',
  type: 'select',
  placeholder: '注残の扱いを選択',
  options: [
    { value: 'keep', label: 'あり（入庫まで注残として残す）' },
    { value: 'autoCancel', label: 'なし（欠品時に自動キャンセル）' }
  ]
};

export const supplierStockoutCancelDaysField = {
  id: 'stockoutCancelDays',
  label: '欠品キャンセル判定日数',
  type: 'number',
  helpText: '注残「なし」の仕入先のみ使用します。発注からこの日数を過ぎても入庫が無い場合、その商品は欠品キャンセル扱いとなり再び発注候補に上がります。'
};

const supplierCreateFields = [
  { id: 'name', label: '仕入先名' },
  { id: 'contactName', label: '担当者' },
  { id: 'tel', label: '電話番号' },
  { id: 'fax', label: 'FAX番号' },
  { id: 'email', label: 'メール' },
  { id: 'address', label: '住所' },
  { id: 'defaultCostRate', label: '標準掛け率 %', type: 'number' },
  {
    id: 'paymentTerms',
    label: '支払いサイト',
    type: 'select',
    placeholder: '支払いサイトを選択',
    options: [
      { value: '月末締め翌月末払い', label: '月末締め翌月末払い' },
      { value: 'COD', label: 'COD' }
    ]
  },
  supplierBackorderField,
  supplierStockoutCancelDaysField,
  supplierMinOrderAmountField
];

const supplierCreateInitialValue = {
  name: '',
  contactName: '',
  tel: '',
  email: '',
  address: '',
  defaultCostRate: '',
  paymentTerms: '月末締め翌月末払い',
  backorderHandling: 'keep',
  stockoutCancelDays: '',
  minOrderAmount: '',
  isActive: true
};

const normalizeNumberOrNull = (value) => {
  if (value === '' || value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const formatCurrency = (value) => {
  if (value === null || value === undefined || value === '') return '-';
  return `¥${Number(value || 0).toLocaleString()}`;
};

const formatDateText = (value) => {
  if (!value) return '-';
  if (value?.toDate) return value.toDate().toLocaleDateString('ja-JP');
  if (value instanceof Date) return value.toLocaleDateString('ja-JP');
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString('ja-JP');
};

const formatProductMasterDateTimeText = (value) => {
  if (!value) return '-';
  const date = value?.toDate ? value.toDate() : value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('ja-JP', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
};

// 入出庫履歴(stockMovements)の種別表示。quantity は符号つきdelta(入庫=+ / 販売=-)。
// 販売は increment 減算のため beforeQuantity/afterQuantity を持たない(伝票・レジで追跡する)。
const STOCK_MOVEMENT_TYPE_META = {
  stock_in: { label: '入庫', badgeClass: 'bg-ui-50 text-ui', amountClass: 'text-ui' },
  sale: { label: '販売', badgeClass: 'bg-red-100 text-red-700', amountClass: 'text-red-600' },
  adjustment: { label: '在庫調整', badgeClass: 'bg-amber-100 text-amber-700', amountClass: 'text-amber-700' },
  // 棚卸しの途中で店頭確定した商品の数を在庫に反映した記録(functions syncStocktakeCountToInventory)。
  stocktake_count: { label: '棚卸し', badgeClass: 'bg-amber-100 text-amber-700', amountClass: 'text-amber-700' },
  shopify_reconcile: { label: 'Shopify補正', badgeClass: 'bg-gray-200 text-gray-600', amountClass: 'text-gray-600' },
  // Shopify の在庫通知でレジの在庫を Shopify の数に合わせた記録(2026-12-23 まで。今はレジが正なので書かない)。
  shopify_sync: { label: 'Shopify反映', badgeClass: 'bg-gray-200 text-gray-600', amountClass: 'text-gray-600' },
  // ネットの発送・発送の取消・返品をレジへ増減として足した記録(functions applyShopifyInventoryEvent)。
  shopify_fulfillment: { label: 'ネット発送', badgeClass: 'bg-red-100 text-red-700', amountClass: 'text-red-600' },
  shopify_fulfillment_cancel: { label: 'ネット発送取消', badgeClass: 'bg-gray-200 text-gray-600', amountClass: 'text-gray-600' },
  shopify_return: { label: 'ネット返品', badgeClass: 'bg-gray-200 text-gray-600', amountClass: 'text-gray-600' }
};

const getStockMovementTypeMeta = (type) => (
  STOCK_MOVEMENT_TYPE_META[String(type || '')]
  || { label: String(type || 'その他'), badgeClass: 'bg-gray-100 text-gray-500', amountClass: 'text-gray-600' }
);

const formatSignedQuantityText = (value) => {
  const quantity = Number(value || 0);
  return `${quantity > 0 ? '+' : ''}${quantity.toLocaleString()}`;
};

const getProductMasterTimestampMs = (value) => {
  if (!value) return 0;
  const date = value?.toDate ? value.toDate() : value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  return Number.isFinite(time) ? time : 0;
};

const getProductMasterSortTimestamp = (product) => Math.max(
  getProductMasterTimestampMs(product.createdAt),
  getProductMasterTimestampMs(product.created_at),
  getProductMasterTimestampMs(product.updatedAt),
  getProductMasterTimestampMs(product.updated_at)
);

// Shopify紐付けID(shopifyProductId等)はサーバの同期処理が書き込む。
// draft(行スナップショット)が同期前の空値を持っていると、保存時にmergeで紐付けを
// 消してしまうため、空のときはペイロードから除外して既存値を保持する。
const SHOPIFY_LINK_FIELDS = ['shopifyProductId', 'shopifyVariantId', 'shopifyInventoryItemId', 'shopifyStatus'];

const applyShopifyLinkFields = (payload, draft) => {
  for (const field of SHOPIFY_LINK_FIELDS) {
    const value = String(draft[field] || '').trim();
    if (value) payload[field] = value;
    else delete payload[field];
  }
  return payload;
};

const normalizeProductPayload = (draft) => applyShopifyLinkFields({
  ...draft,
  name: String(draft.name || '').trim(),
  sku: String(draft.sku || '').trim(),
  productCode: String(draft.productCode || '').trim(),
  barcode: String(draft.barcode || '').trim(),
  categoryId: String(draft.categoryId || '').trim(),
  subCategoryName: String(draft.subCategoryName || '').trim(),
  salesAreaName: String(draft.salesAreaName || '').trim(),
  categoryGroupId: String(draft.categoryGroupId || '').trim(),
  gender: normalizeGenderValue(draft.gender),
  brandId: String(draft.brandId || '').trim(),
  supplierId: String(draft.supplierId || '').trim(),
  departmentId: draft.departmentId || 'retail',
  productType: draft.productType || 'retail',
  size: String(draft.size || '').trim(),
  colorName: String(draft.colorName || '').trim(),
  // フォームは税抜売価のみ編集し税込は表示専用のため、税抜が入力されていれば
  // 税込は必ず税抜×税率で再計算する。明示的な priceTaxIncluded を優先すると、
  // バリアント複製時に親の税込が残り「税抜だけ変更→古い税込で保存」される不具合になる。
  // (POSは priceTaxIncluded を参照するため、ここがズレると会計が誤価格になる)
  // 税抜が無いときだけ明示的な税込にフォールバックする。
  priceTaxIncluded: normalizeNumberOrNull(draft.priceTaxExcluded) !== null
    ? normalizeNumberOrNull(
      calculateProductMasterTaxIncludedPrice(draft.priceTaxExcluded, normalizeNumberOrNull(draft.taxRate) ?? 10)
    )
    : normalizeNumberOrNull(draft.priceTaxIncluded),
  priceTaxExcluded: normalizeNumberOrNull(draft.priceTaxExcluded),
  taxRateType: draft.taxRateType || 'standard',
  taxRate: normalizeNumberOrNull(draft.taxRate) ?? 10,
  costTaxExcluded: normalizeNumberOrNull(draft.costTaxExcluded),
  costTaxIncluded: normalizeNumberOrNull(draft.costTaxIncluded),
  supplierCostRate: normalizeNumberOrNull(draft.supplierCostRate),
  orderLot: normalizeNumberOrNull(draft.orderLot),
  reorderLot: normalizeNumberOrNull(draft.reorderLot || draft.orderLot),
  reorderPoint: normalizeNumberOrNull(draft.reorderPoint),
  reorderQuantity: normalizeNumberOrNull(draft.reorderQuantity),
  stockInQuantityDraft: normalizeNumberOrNull(draft.stockInQuantityDraft),
  labelEnabled: Boolean(draft.labelEnabled),
  shopifyCreateEnabled: Boolean(draft.shopifyCreateEnabled),
  shopifyEnabled: Boolean(draft.shopifyEnabled || draft.shopifyCreateEnabled),
  isActive: draft.isActive !== false,
  isArchived: Boolean(draft.isArchived),
  productGroupId: String(draft.productGroupId || '').trim(),
  productGroupRole: draft.productGroupRole || 'primary',
  productGroupName: String(draft.productGroupName || '').trim(),
  groupCode: String(draft.groupCode || '').trim()
}, draft);

const normalizeSimplePayload = (draft, fallback = {}) => {
  const hasTaxRateType = draft.taxRateType !== undefined || fallback.taxRateType !== undefined;
  const taxRateType = hasTaxRateType
    ? normalizeMasterTaxRateType(draft.taxRateType ?? fallback.taxRateType)
    : undefined;

  return {
    ...fallback,
    ...draft,
    name: String(draft.name || '').trim(),
    kana: String(draft.kana || '').trim(),
    note: String(draft.note || '').trim(),
    ...(hasTaxRateType ? {
      taxRateType,
      taxRate: resolveMasterTaxRate(taxRateType, draft.taxRate ?? fallback.taxRate)
    } : {}),
    isActive: draft.isActive !== false
  };
};


const normalizeCascadeTaxRateValue = (value, fallback = 10) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return number;
};

const calculateCascadeTaxIncludedPrice = (priceTaxExcluded, taxRate = 10) => {
  const excluded = Number(priceTaxExcluded);
  if (!Number.isFinite(excluded) || excluded <= 0) return null;

  const rate = normalizeCascadeTaxRateValue(taxRate, 10);
  return Math.floor(excluded * (100 + rate) / 100);
};

const hasMasterTaxRateChanged = (before = {}, after = {}) => {
  const beforeType = before.taxRateType || '';
  const afterType = after.taxRateType || '';
  const beforeRate = normalizeCascadeTaxRateValue(before.taxRate, null);
  const afterRate = normalizeCascadeTaxRateValue(after.taxRate, null);

  return beforeType !== afterType || beforeRate !== afterRate;
};

// マスターのカスケード対象商品を Firestore から直接取得する。
// メモリ上の products は updatedAt 降順 limit(200) のため全件を網羅できない。
// 税率・名称カスケードは全件へ効かせる必要があるので、ID 一致でクエリする。
const MASTER_PRODUCT_ID_FIELDS = {
  group: ['categoryGroupId', 'groupId'],
  category: ['categoryId', 'categoryDocId'],
  subCategory: ['subCategoryId', 'subCategoryDocId'],
  salesArea: ['salesAreaId', 'salesAreaDocId']
};

const fetchMatchedProductDocsByMasterId = async ({ storeId, cascadeLevel = '', masterId = '' }) => {
  const id = String(masterId || '').trim();
  const fields = MASTER_PRODUCT_ID_FIELDS[cascadeLevel] || [];
  if (!storeId || !id || !fields.length) return [];

  const productsRef = collection(db, 'stores', storeId, 'products');
  const byId = new Map();

  for (const field of fields) {
    const snapshot = await getDocs(query(productsRef, where(field, '==', id)));
    snapshot.forEach((productDoc) => {
      if (!byId.has(productDoc.id)) {
        byId.set(productDoc.id, { id: productDoc.id, ...productDoc.data() });
      }
    });
  }

  return [...byId.values()];
};

const fetchMatchedDocsByField = async ({ storeId, collectionName, field, value }) => {
  const v = String(value || '').trim();
  if (!storeId || !collectionName || !field || !v) return [];

  const snapshot = await getDocs(
    query(collection(db, 'stores', storeId, collectionName), where(field, '==', v))
  );

  return snapshot.docs.map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }));
};

const cascadeMasterTaxRateToProducts = async ({
  storeId,
  cascadeTaxLevel = '',
  masterId = '',
  masterName = '',
  taxRate,
  taxRateType
}) => {
  if (!storeId || !cascadeTaxLevel || !masterId) {
    return { scanned: 0, matched: 0, updated: 0 };
  }

  const normalizedTaxRate = normalizeCascadeTaxRateValue(taxRate, 10);
  const normalizedTaxRateType = normalizeMasterTaxRateType(taxRateType);
  // メモリ配列(最大200件)ではなく Firestore から全件取得して反映する。
  const matchedProducts = await fetchMatchedProductDocsByMasterId({
    storeId,
    cascadeLevel: cascadeTaxLevel,
    masterId
  });

  let updated = 0;
  let batch = writeBatch(db);
  let batchCount = 0;

  for (const product of matchedProducts) {
    const priceTaxExcluded = Number(product.priceTaxExcluded ?? product.price ?? product.salesPrice ?? 0);
    const priceTaxIncluded = calculateCascadeTaxIncludedPrice(priceTaxExcluded, normalizedTaxRate);

    batch.set(
      doc(db, 'stores', storeId, 'products', product.id),
      {
        taxRate: normalizedTaxRate,
        taxRateType: normalizedTaxRateType,
        priceTaxIncluded,
        updatedAt: serverTimestamp(),
        taxRateCascadeUpdatedAt: serverTimestamp(),
        taxRateCascadeLevel: cascadeTaxLevel,
        taxRateCascadeMasterId: masterId,
        taxRateCascadeMasterName: masterName || ''
      },
      { merge: true }
    );

    updated += 1;
    batchCount += 1;

    if (batchCount >= 450) {
      await batch.commit();
      batch = writeBatch(db);
      batchCount = 0;
    }
  }

  if (batchCount > 0) {
    await batch.commit();
  }

  return {
    scanned: matchedProducts.length,
    matched: matchedProducts.length,
    updated
  };
};

// カテゴリー改名時に、非正規化された categoryName を子へ反映する。
// 対象: 子サブカテゴリー(メモリ・全件) / 商品 / 商品グループ(いずれも Firestore 全件)。
// 値が実際に変わる行だけ書き込み、無変更の大量上書きを避ける。
const cascadeCategoryNameToChildren = async ({
  storeId,
  categoryId,
  newName,
  productSubCategories = []
}) => {
  const id = String(categoryId || '').trim();
  const nextName = String(newName || '').trim();
  const result = { subCategories: 0, products: 0, productGroups: 0 };

  if (!storeId || !id || !nextName) return result;

  let batch = writeBatch(db);
  let batchCount = 0;
  const queueWrite = async (ref, data) => {
    batch.set(ref, data, { merge: true });
    batchCount += 1;
    if (batchCount >= 450) {
      await batch.commit();
      batch = writeBatch(db);
      batchCount = 0;
    }
  };

  for (const subCategory of productSubCategories || []) {
    if (!subCategory?.id) continue;
    if (String(subCategory.categoryId || '').trim() !== id) continue;
    if (String(subCategory.categoryName || '').trim() === nextName) continue;

    await queueWrite(
      doc(db, 'stores', storeId, 'productSubCategories', subCategory.id),
      { categoryName: nextName, updatedAt: serverTimestamp() }
    );
    result.subCategories += 1;
  }

  const productDocs = await fetchMatchedProductDocsByMasterId({
    storeId,
    cascadeLevel: 'category',
    masterId: id
  });
  for (const product of productDocs) {
    if (String(product.categoryName || '').trim() === nextName) continue;

    await queueWrite(
      doc(db, 'stores', storeId, 'products', product.id),
      { categoryName: nextName, updatedAt: serverTimestamp() }
    );
    result.products += 1;
  }

  const groupDocs = await fetchMatchedDocsByField({
    storeId,
    collectionName: 'productGroups',
    field: 'categoryId',
    value: id
  });
  for (const group of groupDocs) {
    if (String(group.categoryName || '').trim() === nextName) continue;

    await queueWrite(
      doc(db, 'stores', storeId, 'productGroups', group.id),
      { categoryName: nextName, updatedAt: serverTimestamp() }
    );
    result.productGroups += 1;
  }

  if (batchCount > 0) {
    await batch.commit();
  }

  return result;
};

// カテゴリーグループ改名時に、非正規化された categoryGroupName / groupName を子孫へ反映する。
// 対象: カテゴリー・サブカテゴリー(メモリ・全件) / 商品・商品グループ(Firestore 全件)。
// 値が実際に変わるフィールドだけ書き込み、無変更の大量上書きを避ける。
const cascadeGroupNameToChildren = async ({
  storeId,
  groupId,
  newName,
  previousName = '',
  productCategories = [],
  productSubCategories = [],
  productSalesAreas = []
}) => {
  const id = String(groupId || '').trim();
  const nextName = String(newName || '').trim();
  const prevName = String(previousName || '').trim();
  const result = { categories: 0, subCategories: 0, products: 0, productGroups: 0, salesAreas: 0 };

  if (!storeId || !id || !nextName) return result;

  let batch = writeBatch(db);
  let batchCount = 0;
  const queueWrite = async (ref, data) => {
    batch.set(ref, data, { merge: true });
    batchCount += 1;
    if (batchCount >= 450) {
      await batch.commit();
      batch = writeBatch(db);
      batchCount = 0;
    }
  };

  const matchesGroup = (item) => (
    String(item.groupId || '').trim() === id || String(item.categoryGroupId || '').trim() === id
  );
  // ドキュメントに既に存在するグループ名フィールドだけを対象にし、無変更はスキップする。
  const buildGroupNamePatch = (item) => {
    const patch = {};
    if ('categoryGroupName' in item && String(item.categoryGroupName || '').trim() !== nextName) {
      patch.categoryGroupName = nextName;
    }
    if ('groupName' in item && String(item.groupName || '').trim() !== nextName) {
      patch.groupName = nextName;
    }
    return patch;
  };

  for (const category of productCategories || []) {
    if (!category?.id || !matchesGroup(category)) continue;
    const patch = buildGroupNamePatch(category);
    if (!Object.keys(patch).length) continue;
    await queueWrite(doc(db, 'stores', storeId, 'productCategories', category.id), { ...patch, updatedAt: serverTimestamp() });
    result.categories += 1;
  }

  for (const subCategory of productSubCategories || []) {
    if (!subCategory?.id || !matchesGroup(subCategory)) continue;
    const patch = buildGroupNamePatch(subCategory);
    if (!Object.keys(patch).length) continue;
    await queueWrite(doc(db, 'stores', storeId, 'productSubCategories', subCategory.id), { ...patch, updatedAt: serverTimestamp() });
    result.subCategories += 1;
  }

  const productDocs = await fetchMatchedProductDocsByMasterId({ storeId, cascadeLevel: 'group', masterId: id });
  for (const product of productDocs) {
    const patch = buildGroupNamePatch(product);
    if (!Object.keys(patch).length) continue;
    await queueWrite(doc(db, 'stores', storeId, 'products', product.id), { ...patch, updatedAt: serverTimestamp() });
    result.products += 1;
  }

  const productGroupsById = new Map();
  for (const field of ['categoryGroupId', 'groupId']) {
    const docs = await fetchMatchedDocsByField({ storeId, collectionName: 'productGroups', field, value: id });
    for (const d of docs) if (!productGroupsById.has(d.id)) productGroupsById.set(d.id, d);
  }
  for (const productGroup of productGroupsById.values()) {
    const patch = buildGroupNamePatch(productGroup);
    if (!Object.keys(patch).length) continue;
    await queueWrite(doc(db, 'stores', storeId, 'productGroups', productGroup.id), { ...patch, updatedAt: serverTimestamp() });
    result.productGroups += 1;
  }

  // 売場の allowedCategoryGroupNames（グループ名の配列）バッジも旧名→新名へ置換する。
  if (prevName && prevName !== nextName) {
    for (const salesArea of productSalesAreas || []) {
      if (!salesArea?.id) continue;
      const names = Array.isArray(salesArea.allowedCategoryGroupNames) ? salesArea.allowedCategoryGroupNames : [];
      if (!names.some((name) => String(name || '').trim() === prevName)) continue;
      const nextNames = [...new Set(
        names.map((name) => (String(name || '').trim() === prevName ? nextName : String(name || '').trim())).filter(Boolean)
      )];
      await queueWrite(doc(db, 'stores', storeId, 'productSalesAreas', salesArea.id), { allowedCategoryGroupNames: nextNames, updatedAt: serverTimestamp() });
      result.salesAreas += 1;
    }
  }

  if (batchCount > 0) {
    await batch.commit();
  }

  return result;
};

// 売場改名時に、非正規化された salesAreaName を商品・商品グループへ反映する。
// 売場は商品/商品グループにのみ紐付く（カテゴリー階層とは別軸）。
// 既に salesAreaName を持つドキュメントで、値が変わる行だけ書き込む。
const cascadeSalesAreaNameToChildren = async ({ storeId, salesAreaId, newName }) => {
  const id = String(salesAreaId || '').trim();
  const nextName = String(newName || '').trim();
  const result = { products: 0, productGroups: 0 };

  if (!storeId || !id || !nextName) return result;

  let batch = writeBatch(db);
  let batchCount = 0;
  const queueWrite = async (ref, data) => {
    batch.set(ref, data, { merge: true });
    batchCount += 1;
    if (batchCount >= 450) {
      await batch.commit();
      batch = writeBatch(db);
      batchCount = 0;
    }
  };
  const needsUpdate = (item) => (
    'salesAreaName' in item && String(item.salesAreaName || '').trim() !== nextName
  );

  const productDocs = await fetchMatchedProductDocsByMasterId({ storeId, cascadeLevel: 'salesArea', masterId: id });
  for (const product of productDocs) {
    if (!needsUpdate(product)) continue;
    await queueWrite(doc(db, 'stores', storeId, 'products', product.id), { salesAreaName: nextName, updatedAt: serverTimestamp() });
    result.products += 1;
  }

  const productGroupsById = new Map();
  for (const field of ['salesAreaId', 'salesAreaDocId']) {
    const docs = await fetchMatchedDocsByField({ storeId, collectionName: 'productGroups', field, value: id });
    for (const d of docs) if (!productGroupsById.has(d.id)) productGroupsById.set(d.id, d);
  }
  for (const productGroup of productGroupsById.values()) {
    if (!needsUpdate(productGroup)) continue;
    await queueWrite(doc(db, 'stores', storeId, 'productGroups', productGroup.id), { salesAreaName: nextName, updatedAt: serverTimestamp() });
    result.productGroups += 1;
  }

  if (batchCount > 0) {
    await batch.commit();
  }

  return result;
};

const normalizeMasterTaxRateType = (value) => (
  ['inherit', 'standard', 'reduced', 'taxFree'].includes(value) ? value : 'inherit'
);

const resolveMasterTaxRate = (taxRateType, value) => {
  const normalizedType = normalizeMasterTaxRateType(taxRateType);
  if (normalizedType === 'standard') return 10;
  if (normalizedType === 'reduced') return 8;
  if (normalizedType === 'taxFree') return 0;

  const numericValue = Number(value);
  return Number.isFinite(numericValue) ? numericValue : null;
};

const MASTER_TAX_RATE_OPTIONS = [
  { id: 'inherit', label: '標準税率を使用', rate: null },
  { id: 'standard', label: '10% 標準税率', rate: 10 },
  { id: 'reduced', label: '8% 軽減税率', rate: 8 },
  { id: 'taxFree', label: '0% 非課税 / 対象外', rate: 0 }
];

const getMasterTaxRateOptions = (defaultTaxRate = 10) => {
  const normalizedDefault = Number(defaultTaxRate) === 8 ? 8 : 10;

  return MASTER_TAX_RATE_OPTIONS
    .map((option) => (
      option.id === 'inherit'
        ? { ...option, label: `標準税率を使用（${normalizedDefault}%）` }
        : option
    ))
    .filter((option) => option.id === 'inherit' || option.rate !== normalizedDefault);
};

const formatMasterTaxRateLabel = (item = {}, defaultTaxRate = 10) => {
  const normalizedDefault = Number(defaultTaxRate) === 8 ? 8 : 10;
  const taxRateType = normalizeMasterTaxRateType(item.taxRateType);
  if (taxRateType === 'standard') return '10%';
  if (taxRateType === 'reduced') return '8%';
  if (taxRateType === 'taxFree') return '0%';
  return `標準税率（${normalizedDefault}%）`;
};

const classNames = (...values) => values.filter(Boolean).join(' ');
// マスターの選択肢を並び順（sortOrder）→名前順に並べる
const sortMasterOptions = (items = []) => [...items].sort((a, b) => {
  const aSort = Number.isFinite(Number(a?.sortOrder)) ? Number(a.sortOrder) : 999999;
  const bSort = Number.isFinite(Number(b?.sortOrder)) ? Number(b.sortOrder) : 999999;
  if (aSort !== bSort) return aSort - bSort;
  return String(a?.name || '').localeCompare(String(b?.name || ''), 'ja');
});

const TableTextInput = forwardRef(({ value, onChange, type = 'text', className = '', placeholder = '', onKeyDown, onFocus, onCompositionStart, inputMode, leftButton }, ref) => {
  const inputEl = (
    <input
      ref={ref}
      type={type}
      value={value ?? ''}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onCompositionStart={onCompositionStart}
      placeholder={placeholder}
      // inputMode を明示指定できる。バーコード窓は 'numeric' を渡し、iPadで日本語IME(かな)
      // キーボードを出さない＝スキャナ入力がIME変換で壊れるのを防ぐ。
      inputMode={inputMode ?? (type === 'number' ? 'decimal' : undefined)}
      autoCapitalize={inputMode ? 'off' : undefined}
      autoCorrect={inputMode ? 'off' : undefined}
      spellCheck={inputMode ? false : undefined}
      className={classNames(
        'h-9 w-full rounded-lg border-2 border-gray-200 bg-white px-2.5 text-sm font-bold text-gray-900 outline-none transition hover:border-gray-300 [appearance:textfield] focus:border-ui [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none',
        leftButton ? 'pl-12' : '', // 「発行」ボタン(約44px)の直後から数字を出す
        className
      )}
    />
  );
  if (!leftButton) return inputEl;
  return (
    <div className="relative">
      <div className="absolute left-1 top-1/2 z-10 -translate-y-1/2">{leftButton}</div>
      {inputEl}
    </div>
  );
});

const TableSelect = ({ value, onChange, children, className = '', alertWhenEmpty = false }) => {
  const isEmpty = !String(value || '').trim();

  return (
    <select
      value={value || ''}
      onChange={(event) => onChange(event.target.value)}
      className={classNames(
        'h-9 w-full rounded-lg border-2 px-2.5 text-sm font-black outline-none transition hover:border-gray-300 focus:border-ui',
        alertWhenEmpty && isEmpty
          ? 'border-amber-300 bg-amber-50 text-amber-900' // 未設定=注意(アンバー)
          : 'border-gray-200 bg-white text-gray-800',
        className
      )}
    >
      {children}
    </select>
  );
};

const MiniRadio = ({ label, checked, onChange }) => (
  <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-bold text-gray-600">
    <input
      type="radio"
      checked={checked}
      onChange={onChange}
      className="h-3.5 w-3.5 accent-ui"
    />
    {label}
  </label>
);

const PillToggle = ({
  checked,
  onChange,
  onLabel = 'あり',
  offLabel = 'なし',
  activeClassName = 'bg-gray-900 text-white shadow-sm shadow-gray-200',
  inactiveClassName = 'bg-gray-200 text-gray-500',
  className = ''
}) => (
  <button
    type="button"
    onClick={() => onChange(!checked)}
    className={classNames(
      'inline-flex h-8 min-w-[108px] items-center justify-center whitespace-nowrap rounded-full px-4 text-xs font-black transition active:scale-95',
      checked ? activeClassName : inactiveClassName,
      className
    )}
  >
    {checked ? onLabel : offLabel}
  </button>
);

// barcode突合で紐付いた商品の Shopify掲載状況(公開中/下書き/非公開)を、
// 商品マスターのEC連携「Shopify」ボタンの点灯色とツールチップに反映する。
const SHOPIFY_STATUS_LABEL = {
  ACTIVE: '公開中',
  DRAFT: '下書き',
  ARCHIVED: '非公開'
};

const SHOPIFY_BUTTON_CLASS = {
  ACTIVE: 'bg-gray-900 text-white shadow-sm shadow-gray-200',
  DRAFT: 'bg-amber-500 text-white shadow-sm shadow-amber-200',
  ARCHIVED: 'bg-gray-500 text-white shadow-sm shadow-gray-200'
};

const FieldLabel = () => null;

// SKU行で各入力の「下」に、何のフィールドかを税込表示と同じ体裁(グレー小)で補足する。
const FieldHint = ({ children, align = 'center' }) => (
  <div className={`mt-1 truncate text-[10px] font-bold text-gray-500 ${align === 'right' ? 'text-right' : align === 'left' ? 'text-left' : 'text-center'}`}>
    {children}
  </div>
);

const PRODUCT_MASTER_INITIAL_GROUP_LIMIT = 80;
const PRODUCT_MASTER_GROUP_LIMIT_STEP = 80;

const PRODUCT_SAVED_ROW_COMPARE_FIELDS = [
  'name',
  'sku',
  'productCode',
  'barcode',
  'size',
  'colorName',
  'brandId',
  'categoryId',
  'subCategoryName',
  'salesAreaName',
  'priceTaxIncluded'
];

const normalizeSavedProductCompareValue = (value) => (
  value === null || value === undefined ? '' : String(value)
);

const isSavedProductVisibleInSnapshot = (product = {}, saved = {}) => (
  PRODUCT_SAVED_ROW_COMPARE_FIELDS.every((field) => (
    normalizeSavedProductCompareValue(product[field])
      === normalizeSavedProductCompareValue(saved[field])
  ))
);


const calculateProductMasterTaxIncludedPrice = (priceTaxExcluded, taxRate = 10) => {
  const excluded = Number(priceTaxExcluded);
  if (!Number.isFinite(excluded)) return '';

  const rate = Number(taxRate);
  const normalizedRate = Number.isFinite(rate) ? Math.max(rate, 0) : 10;

  return Math.floor(excluded * (100 + normalizedRate) / 100);
};

const ProductMasterTable = ({
  products,
  highlightedProductIds = null,
  storeId,
  productGroups = [],
  productCategories,
  productCategoryGroups,
  productSubCategories = [],
  productSalesAreas = [],
  brands,
  suppliers,
  onSaveProduct,
  onDeleteProduct,
  onCreateShopifyDraftProduct,
  onUpdateShopifyProduct,
  onSaveBrand,
  onSaveSupplier,
  onSaved,
  labelPrinterSettings,
  shopifyAutoSyncVariantFields = false
}) => {
  const [draftRows, setDraftRows] = useState({});

  // ===== 要修正(データ不備)フィルタの状態 =====
  // 一覧・下書きの土台・変更比較・保存対象は必ず同じ「実効ソース」を見る必要があるため、
  // 状態はコンポーネント先頭で宣言し effectiveProducts に集約する(片方だけ切替えると
  // updateDraft の土台が空になり、保存時に商品内容を空で上書きする事故になる)。
  const [deficiencyMode, setDeficiencyMode] = useState(false);
  const [deficientProducts, setDeficientProducts] = useState([]);
  const [deficiencyLoading, setDeficiencyLoading] = useState(false);
  // 不備商品が存在するか(ボタン表示可否)。件数集計のみで判定＝商品docは取得しないので軽い。
  const [hasDeficientProducts, setHasDeficientProducts] = useState(false);

  // 画面が扱う商品の実体。要修正モードでは不備抽出結果、それ以外は親から渡る products。
  const effectiveProducts = useMemo(
    () => (deficiencyMode ? deficientProducts : (products || [])),
    [deficiencyMode, deficientProducts, products]
  );

  // 検索ハイライト対象の行DOM(バーコード等でヒットが1件のとき自動スクロールする)。
  const highlightRowRef = useRef(null);
  const highlightedIdList = useMemo(
    () => (highlightedProductIds ? [...highlightedProductIds] : []),
    [highlightedProductIds]
  );
  const highlightScrollKey = highlightedIdList.length === 1 ? highlightedIdList[0] : '';

  useEffect(() => {
    if (!highlightScrollKey) return;
    // レンダー確定後に一致行へスクロール(グループ内の中ほどにあっても見えるように)。
    const timer = window.setTimeout(() => {
      highlightRowRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [highlightScrollKey]);

  // バーコードラベル印刷（東芝テック B-EV4T / 印刷ブリッジ経由）
  const [labelQtyModalProduct, setLabelQtyModalProduct] = useState(null); // 手動印刷の枚数モーダル対象商品
  const [labelQtyValue, setLabelQtyValue] = useState(1);
  const [labelErrorItems, setLabelErrorItems] = useState(null); // 失敗時の再印刷対象(items配列)
  const [labelBusy, setLabelBusy] = useState(false);

  // バーコードに符号化する値(設定 barcodeSource に従い 品番 or JAN)を返す。
  const resolveBarcodeData = (product) => {
    const sku = String(product?.sku || product?.productCode || '').trim();
    const jan = String(product?.barcode || '').trim();
    return labelPrinterSettings?.barcodeSource === 'barcode' ? jan : sku;
  };

  // 商品から印刷用ラベルitemを作る。バー符号化データが無ければnull。
  const buildLabelItemFromProduct = (product, copies) => {
    const barcodeData = resolveBarcodeData(product);
    if (!barcodeData) return null;
    return {
      barcode: String(product?.barcode || '').trim(), // JAN(barcodeSource=barcode用)
      sku: String(product?.sku || product?.productCode || '').trim(), // 品番(表示＋barcodeSource=sku用)
      name: product?.name || product?.productGroupName || '',
      price: product?.priceTaxIncluded ?? product?.price ?? product?.priceTaxExcluded ?? '',
      colorName: product?.colorName || '',
      size: product?.size || '',
      copies: Math.max(1, Math.min(999, Number(copies || 1)))
    };
  };

  // ラベルitem配列をブリッジへ送信(中核)。失敗はthrow。
  const sendLabelsToBridge = async (items) => {
    const normalized = (Array.isArray(items) ? items : []).filter(Boolean);
    if (normalized.length === 0) return;
    const payload = buildLabelPrintPayload(labelPrinterSettings, normalized);
    await printLabelViaBridge(payload, { labelPrinterSettings });
  };

  // 印刷を試行。失敗したら「プリンターを接続してください」ダイアログ(再試行/キャンセル)を出す。
  const tryPrintLabels = async (items) => {
    const normalized = (Array.isArray(items) ? items : []).filter(Boolean);
    if (normalized.length === 0) return;
    setLabelBusy(true);
    try {
      await sendLabelsToBridge(normalized);
      setLabelErrorItems(null);
    } catch (error) {
      console.error('[label print] failed', error);
      setLabelErrorItems(normalized); // 再試行できるよう対象を保持
    } finally {
      setLabelBusy(false);
    }
  };

  // 手動: 商品行のボタン→枚数モーダルを開く
  const openLabelQtyModal = (product) => {
    if (!resolveBarcodeData(product)) {
      const sourceLabel = labelPrinterSettings?.barcodeSource === 'barcode' ? 'バーコード(JAN)' : '品番';
      window.alert(`この商品には${sourceLabel}が登録されていません。${sourceLabel}欄を入力して保存してください。`);
      return;
    }
    setLabelQtyValue(1);
    setLabelQtyModalProduct(product);
  };

  const closeLabelQtyModal = () => {
    if (labelBusy) return;
    setLabelQtyModalProduct(null);
  };

  // 手動: モーダルの「印刷」
  const confirmLabelQtyPrint = async () => {
    if (!labelQtyModalProduct || labelBusy) return;
    const item = buildLabelItemFromProduct(labelQtyModalProduct, labelQtyValue);
    if (!item) return;
    setLabelQtyModalProduct(null);
    await tryPrintLabels([item]);
  };

  // 失敗ダイアログ: 「印刷する」(再試行)
  const retryLabelPrint = async () => {
    if (labelBusy || !labelErrorItems) return;
    await tryPrintLabels(labelErrorItems);
  };

  // 失敗ダイアログ: 「キャンセル」
  const cancelLabelError = () => {
    if (labelBusy) return;
    setLabelErrorItems(null);
  };

  const [recentlySavedRows, setRecentlySavedRows] = useState({});
  const [pendingShopifySyncProductIds, setPendingShopifySyncProductIds] = useState(() => new Set());
  const [visibleProductGroupLimit, setVisibleProductGroupLimit] = useState(PRODUCT_MASTER_INITIAL_GROUP_LIMIT);
  const [newRow, setNewRow] = useState({ ...blankProduct });
  const [newSkuRows, setNewSkuRows] = useState([]);
  const [showNewProductEntry, setShowNewProductEntry] = useState(false);
  const [newProductEntryMounted, setNewProductEntryMounted] = useState(false);
  const [savingKey, setSavingKey] = useState('');
  const [productMasterActionToastMounted, setProductMasterActionToastMounted] = useState(false);
  const [shopifySyncingGroupId, setShopifySyncingGroupId] = useState(null);
  const [shopifyBulkSyncing, setShopifyBulkSyncing] = useState(false);
  const [productMasterBulkSaving, setProductMasterBulkSaving] = useState(false);
  const [stockInHistoryModalRow, setStockInHistoryModalRow] = useState(null);
  const [stockInHistoryRecords, setStockInHistoryRecords] = useState([]);
  const [stockInHistoryLoading, setStockInHistoryLoading] = useState(false);
  const [stockInHistoryError, setStockInHistoryError] = useState('');
  const [inventoryAdjustModalRow, setInventoryAdjustModalRow] = useState(null);
  const [inventoryAdjustValue, setInventoryAdjustValue] = useState('');
  // 在庫管理をしない(サービス/手数料等)。ON=販売しても在庫を減らさず固定。
  const [inventoryAdjustUnmanaged, setInventoryAdjustUnmanaged] = useState(false);
  const [inventoryAdjustNote, setInventoryAdjustNote] = useState('');
  const [inventoryAdjustSaving, setInventoryAdjustSaving] = useState(false);
  const [inventoryAdjustHistoryRecords, setInventoryAdjustHistoryRecords] = useState([]);
  const [inventoryAdjustHistoryLoading, setInventoryAdjustHistoryLoading] = useState(false);
  const [inventoryAdjustHistoryError, setInventoryAdjustHistoryError] = useState('');
  const [pendingSkuFocusProductId, setPendingSkuFocusProductId] = useState(null);
  const [lastAddedSkuProductId, setLastAddedSkuProductId] = useState({});
  const [activeStocktake, setActiveStocktake] = useState(null);
  // 棚卸し進捗バー用: 在庫あり点数 と カウント済み点数(カウント集計, 別画面で進むため周期更新)。
  const [stocktakeProgress, setStocktakeProgress] = useState({ inStock: null, counted: null });
  const newProductNameInputRef = useRef(null);
  // 新規登録を開いたら一覧の先頭(=入力欄)を見せる。スクロールした先で押しても、そのまま入力できるように
  const productMasterSectionRef = useRef(null);
  const newProductClassificationRef = useRef(null);
  const newProductSkuInputRef = useRef(null);
  const newEntrySkuFieldRefs = useRef({});
  // バーコード欄ごとのスキャナ取り込みバッファ状態(key=フィールド識別子)。
  const skuScanStatesRef = useRef({});

  const getDraft = (product) => draftRows[product.id] || recentlySavedRows[product.id] || product;

  // 棚卸し進行中は入庫が「棚卸しカウント」に振り替わる(live在庫は触らない)。
  // 利用者に状態を知らせるためのバナー判定に使う。
  useEffect(() => {
    if (!storeId) {
      setActiveStocktake(null);
      return undefined;
    }

    return subscribeToActiveStocktake(
      storeId,
      (stocktake) => setActiveStocktake(stocktake || null),
      (error) => {
        console.error('[ProductMaster] active stocktake subscribe failed', error);
        setActiveStocktake(null);
      }
    );
  }, [storeId]);

  // 棚卸し進捗(在庫あり点数 / カウント済み点数)をカウント集計で取得。
  // カウントは棚卸し画面で進むため、開始時＋一定間隔で更新する(集計は軽量)。
  useEffect(() => {
    const stocktakeId = activeStocktake?.id;
    if (!storeId || !stocktakeId) {
      setStocktakeProgress({ inStock: null, counted: null });
      return undefined;
    }

    let cancelled = false;
    const fetchProgress = async () => {
      try {
        const [inStockSnap, countedSnap] = await Promise.all([
          getCountFromServer(
            query(collection(db, 'stores', storeId, 'products'), where('inventoryQuantity', '>', 0))
          ),
          getCountFromServer(
            query(
              collection(db, 'stores', storeId, 'stocktakes', stocktakeId, 'items'),
              where('status', 'in', ['warehouse_counted', 'storefront_counted'])
            )
          )
        ]);
        if (cancelled) return;
        setStocktakeProgress({
          inStock: inStockSnap.data().count,
          counted: countedSnap.data().count
        });
      } catch (error) {
        console.error('[ProductMaster] stocktake progress count failed', error);
      }
    };

    fetchProgress();
    const timer = window.setInterval(fetchProgress, 20000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [storeId, activeStocktake?.id]);

  useEffect(() => {
    setRecentlySavedRows((current) => {
      const next = { ...current };
      let changed = false;

      effectiveProducts.forEach((product) => {
        const saved = next[product.id];
        if (saved && isSavedProductVisibleInSnapshot(product, saved)) {
          delete next[product.id];
          changed = true;
        }
      });


      return changed ? next : current;
    });
  }, [effectiveProducts]);

  useEffect(() => {
    if (!pendingSkuFocusProductId) return;

    const el = newEntrySkuFieldRefs.current[`product:${pendingSkuFocusProductId}:sku`];
    if (!el) return;

    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);
    setPendingSkuFocusProductId(null);
  }, [effectiveProducts, pendingSkuFocusProductId]);

  const buildOptimisticSavedProductPayload = (payload = {}) => {
    const stockInQuantity = Math.max(Number(payload.stockInQuantityDraft || 0), 0);

    if (stockInQuantity <= 0) {
      return {
        ...payload,
        stockInQuantityDraft: ''
      };
    }

    const currentInventoryQuantity = Math.max(Number(payload.inventoryQuantity ?? payload.quantity ?? 0), 0);
    const nextInventoryQuantity = currentInventoryQuantity + stockInQuantity;

    return {
      ...payload,
      inventoryQuantity: nextInventoryQuantity,
      quantity: nextInventoryQuantity,
      lastStockInQuantity: stockInQuantity,
      stockInQuantityDraft: ''
    };
  };

  const rememberSavedProduct = (payload) => {
    if (!payload?.id) return;

    const optimisticPayload = buildOptimisticSavedProductPayload(payload);

    setRecentlySavedRows((current) => ({
      ...current,
      [payload.id]: {
        ...(effectiveProducts.find((product) => product.id === payload.id) || {}),
        ...(current[payload.id] || {}),
        ...optimisticPayload
      }
    }));
  };

  const getSubCategoryOptions = (categoryId) => {
    const normalizedCategoryId = String(categoryId || '').trim();
    if (!normalizedCategoryId) return [];
    return productSubCategories
      .filter((item) => String(item.categoryId || '').trim() === normalizedCategoryId)
      .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0));
  };

  const getSalesAreaOptions = () => (
    productSalesAreas
      .filter((item) => String(item?.name || '').trim())
      .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0))
  );

  const getBrandSupplierName = (brand) => {
    const supplier = suppliers.find((supplierItem) => supplierItem.id === brand?.supplierId) || null;
    return brand?.supplierName || supplier?.name || '';
  };

  const buildBrandPatch = (brand) => ({
    brandId: brand?.id || '',
    brandName: brand?.name || '',
    supplierId: brand?.supplierId || '',
    supplierName: getBrandSupplierName(brand)
  });

  // ブランドの既定売り場を、現存する売場名に解決する。id優先（売場改名にも追従）→ 保存済み名が現存する場合のみ採用。
  // 売場が見つからなければ空文字（=未設定として従来通り）。フェーズ2の既存商品一括適用でも同じ引き当てを再利用できる。
  const resolveBrandDefaultSalesAreaName = (brand) => {
    if (!brand) return '';
    const byId = brand.defaultSalesAreaId
      ? productSalesAreas.find((area) => area.id === brand.defaultSalesAreaId)
      : null;
    if (byId?.name) return String(byId.name).trim();

    const storedName = String(brand.defaultSalesAreaName || '').trim();
    if (storedName && productSalesAreas.some((area) => String(area.name || '').trim() === storedName)) {
      return storedName;
    }
    return '';
  };

  // 新規商品登録の行にブランドを反映するパッチ。既定売り場があれば売場を初期選択し、配下分類（グループ/カテゴリー/サブ）はリセットする。
  // 既定売り場が無い場合は従来通り売場・分類に触れない。既存商品の編集には使わない（新規登録専用）。
  const buildNewProductBrandPatch = (brand) => {
    const patch = buildBrandPatch(brand);
    const defaultSalesAreaName = resolveBrandDefaultSalesAreaName(brand);
    if (!defaultSalesAreaName) return patch;

    return {
      ...patch,
      salesAreaName: defaultSalesAreaName,
      categoryGroupId: '',
      categoryGroupName: '',
      categoryId: '',
      categoryName: '',
      subCategoryName: ''
    };
  };

  // brandId からブランド既定売場名を引く。分類モーダルを売場未設定の商品で開いた時の初期選択に使う。
  const getBrandDefaultSalesAreaName = (brandId) => (
    brandId ? resolveBrandDefaultSalesAreaName(brands.find((brand) => brand.id === brandId)) : ''
  );

  const getGroupProductGroupId = (group) => (
    String(
      group?.id
      || group?.productGroupId
      || group?.products?.find((product) => product?.productGroupId)?.productGroupId
      || group?.products?.[0]?.productGroupId
      || ''
    ).trim()
  );

  const getGroupShopifyProductId = (group) => (
    String(
      group?.shopifyProductId
      || group?.products?.find((product) => product?.shopifyProductId)?.shopifyProductId
      || ''
    ).trim()
  );

  const getGroupBrandName = (group) => (
    String(
      group?.brandName
      || group?.products?.find((product) => product?.brandName)?.brandName
      || ''
    ).trim()
  );

  const getGroupCategoryName = (group) => (
    String(
      group?.categoryName
      || group?.products?.find((product) => product?.categoryName)?.categoryName
      || ''
    ).trim()
  );

  const getGroupDisplayName = (group) => (
    String(
      group?.name
      || group?.productGroupName
      || group?.baseProductName
      || group?.products?.find((product) => product?.productGroupRole === 'primary')?.name
      || group?.products?.[0]?.name
      || '名称未設定の商品'
    ).trim()
  );

  const getWorkingGroup = (group) => {
    const workingProducts = (group?.products || []).map((product) => getDraft(product));
    const primaryProduct = workingProducts.find((product) => product.productGroupRole === 'primary') || workingProducts[0] || {};

    return {
      ...group,
      name: primaryProduct.productGroupName || primaryProduct.name || group?.name || '',
      brandName: primaryProduct.brandName || group?.brandName || '',
      categoryName: primaryProduct.categoryName || group?.categoryName || '',
      salesAreaName: primaryProduct.salesAreaName || group?.salesAreaName || '',
      products: workingProducts
    };
  };

  const confirmShopifySyncMissingFields = (group) => {
    const missingLabels = [];
    if (!getGroupBrandName(group)) missingLabels.push('ブランド');
    if (!getGroupCategoryName(group)) missingLabels.push('カテゴリー');

    if (missingLabels.length === 0) return true;

    const message = [
      `対象商品: ${getGroupDisplayName(group)}`,
      '',
      `${missingLabels.join('・')}が未設定です。`,
      '',
      !getGroupBrandName(group) ? 'Shopifyの商品ブランド（vendor）は空欄で作成されます。' : '',
      !getGroupCategoryName(group) ? 'Shopifyの商品タイプ・カテゴリータグなしで作成されます。' : '',
      '',
      'このままShopify同期を実行しますか？'
    ].filter((line) => line !== '').join('\n');

    return appConfirm(message, { title: 'Shopify同期', okLabel: '実行する' });
  };

  const getProductGroupSortKey = (product) => (
    product.productGroupId
      || product.productGroupName
      || product.id
      || ''
  );

  // ===== 要修正(データ不備)フィルタ =====
  // 商品マスターは直近200件しか常駐しないため、不備商品はFirestoreを直接引いて全件から集める。
  // (状態は effectiveProducts と揃えるためコンポーネント先頭で宣言済み)

  // 税率が「継承」以外で設定されたグループ/カテゴリーが1つでもあるか
  // (=分類グループ未設定だと税率が正しく引けない＝不備)。現状 FOOD 8% があるので true。
  const hasTaxConfiguredClassification = useMemo(() => (
    (productCategoryGroups || []).some((g) => g.taxRateType && g.taxRateType !== 'inherit')
    || (productCategories || []).some((c) => c.taxRateType && c.taxRateType !== 'inherit')
  ), [productCategoryGroups, productCategories]);

  // 不備判定。ブランド/売り場は「名前が空」を基準(名前が入っていれば設定済みとみなす＝
  // ID紐付けが切れた孤立名は #3 の補修で埋める)。分類グループは税率継承にIDが要るのでID基準。
  const getProductDeficiencies = (product) => {
    const missing = [];
    if (!String(product?.brandName || '').trim()) missing.push('ブランド');
    if (!String(product?.salesAreaName || '').trim()) missing.push('売り場');
    if (hasTaxConfiguredClassification && !String(product?.categoryGroupId || '').trim()) missing.push('分類グループ');
    return missing;
  };

  const loadDeficientProducts = async () => {
    if (!storeId) return;
    setDeficiencyLoading(true);
    try {
      const ref = collection(db, 'stores', storeId, 'products');
      const targetFields = ['brandName', 'salesAreaName'];
      if (hasTaxConfiguredClassification) targetFields.push('categoryGroupId');
      const snaps = await Promise.all(
        targetFields.map((field) => getDocs(query(ref, where(field, '==', ''), limit(1000))))
      );
      const byId = new Map();
      snaps.forEach((snap) => snap.docs.forEach((docSnap) => {
        if (byId.has(docSnap.id)) return;
        const data = { id: docSnap.id, ...docSnap.data() };
        if (data.isArchived !== true && data.isActive !== false) byId.set(docSnap.id, data);
      }));
      setDeficientProducts([...byId.values()]);
    } catch (error) {
      console.error('failed to load deficient products', error);
      alert(`不備商品の取得に失敗しました: ${error?.message || error}`);
    } finally {
      setDeficiencyLoading(false);
    }
  };

  // 不備商品が1件でも存在するかを件数集計だけで確認(docは取得しない=軽い)。ボタン表示可否に使う。
  const checkHasDeficient = async () => {
    if (!storeId) return;
    try {
      const ref = collection(db, 'stores', storeId, 'products');
      const targetFields = ['brandName', 'salesAreaName'];
      if (hasTaxConfiguredClassification) targetFields.push('categoryGroupId');
      const counts = await Promise.all(
        targetFields.map((field) => getCountFromServer(query(ref, where(field, '==', ''))))
      );
      setHasDeficientProducts(counts.some((snap) => Number(snap.data().count || 0) > 0));
    } catch (error) {
      console.error('failed to count deficient products', error);
    }
  };

  useEffect(() => {
    checkHasDeficient();
    // storeId / 税率設定の有無が変わった時だけ再確認する。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeId, hasTaxConfiguredClassification]);

  const toggleDeficiencyMode = () => {
    if (deficiencyMode) {
      setDeficiencyMode(false);
      setDeficientProducts([]);
      // 修正で不備が解消していれば次からボタンを隠すため、件数を取り直す。
      checkHasDeficient();
      return;
    }
    setDeficiencyMode(true);
    loadDeficientProducts();
  };

  // 保存後、不備が解消した商品を要修正リストから取り除く(ボタンの件数も同じ配列を見ているため同時に減る)。
  // 判定には保存直後の payload を使う。draftRows は保存時に破棄されるため、
  // ここで元の product を見てしまうと「修正したのに不備のまま」と誤判定する。
  const pruneResolvedDeficientProducts = (savedPayloads = []) => {
    if (!deficiencyMode) return;

    const resolvedIds = new Set(
      savedPayloads
        .filter((payload) => payload?.id && getProductDeficiencies(payload).length === 0)
        .map((payload) => payload.id)
    );
    if (resolvedIds.size === 0) return;

    setDeficientProducts((current) => current.filter((product) => !resolvedIds.has(product.id)));
    // 残件0になった時に(モード解除後)ボタンを消せるよう、サーバ側の件数も取り直す。
    checkHasDeficient();
  };

  const groupedProducts = useMemo(() => {
    const productGroupById = new Map((productGroups || []).map((group) => [group.id, group]));
    const groups = new Map();
    for (const product of effectiveProducts) {
      const savedProductGroup = productGroupById.get(product.productGroupId || product.groupId || '');
      const productWithGroup = {
        ...product,
        productGroupName: product.productGroupName || savedProductGroup?.name || savedProductGroup?.baseProductName || '',
        brandId: product.brandId || savedProductGroup?.brandId || '',
        categoryId: product.categoryId || savedProductGroup?.categoryId || '',
        categoryGroupId: product.categoryGroupId || savedProductGroup?.categoryGroupId || '',
        shopifyEnabled: Boolean(product.shopifyEnabled || savedProductGroup?.shopifyEnabled),
        shopifyCreateEnabled: Boolean(product.shopifyCreateEnabled || savedProductGroup?.shopifyCreateEnabled),
        shopifyProductId: product.shopifyProductId || savedProductGroup?.shopifyProductId || '',
        createdAt: product.createdAt || product.created_at || savedProductGroup?.createdAt || savedProductGroup?.created_at || null,
        updatedAt: product.updatedAt || product.updated_at || savedProductGroup?.updatedAt || savedProductGroup?.updated_at || null
      };

      const key = getProductGroupSortKey(productWithGroup);

      if (!groups.has(key)) {
        groups.set(key, {
          key,
          id: savedProductGroup?.id || key,
          name: productWithGroup.productGroupName || productWithGroup.name || savedProductGroup?.name || '名称未設定',
          brandName: productWithGroup.brandName || savedProductGroup?.brandName || '',
          categoryName: productWithGroup.categoryName || savedProductGroup?.categoryName || '',
          subCategoryName: productWithGroup.subCategoryName || '',
          salesAreaName: productWithGroup.salesAreaName || '',
          shopifyEnabled: Boolean(savedProductGroup?.shopifyEnabled || productWithGroup.shopifyEnabled),
          shopifyCreateEnabled: Boolean(savedProductGroup?.shopifyCreateEnabled || productWithGroup.shopifyCreateEnabled),
          shopifyProductId: savedProductGroup?.shopifyProductId || productWithGroup.shopifyProductId || '',
          createdAt: savedProductGroup?.createdAt || savedProductGroup?.created_at || productWithGroup.createdAt || null,
          updatedAt: savedProductGroup?.updatedAt || savedProductGroup?.updated_at || productWithGroup.updatedAt || null,
          products: []
        });
      }

      const group = groups.get(key);
      group.products.push(productWithGroup);
      group.shopifyEnabled = Boolean(group.shopifyEnabled || productWithGroup.shopifyEnabled || savedProductGroup?.shopifyEnabled);
      group.shopifyCreateEnabled = Boolean(group.shopifyCreateEnabled || productWithGroup.shopifyCreateEnabled || savedProductGroup?.shopifyCreateEnabled);
      group.shopifyProductId = group.shopifyProductId || productWithGroup.shopifyProductId || savedProductGroup?.shopifyProductId || '';
      group.createdAt = group.createdAt || savedProductGroup?.createdAt || savedProductGroup?.created_at || productWithGroup.createdAt || null;
      group.updatedAt = group.updatedAt || savedProductGroup?.updatedAt || savedProductGroup?.updated_at || productWithGroup.updatedAt || null;

      if (productWithGroup.productGroupRole === 'primary') {
        group.name = productWithGroup.productGroupName || productWithGroup.name || group.name;
        group.brandName = productWithGroup.brandName || group.brandName;
        group.categoryName = productWithGroup.categoryName || group.categoryName;
        group.subCategoryName = productWithGroup.subCategoryName || group.subCategoryName;
        group.salesAreaName = productWithGroup.salesAreaName || group.salesAreaName;
      }
    }

    return [...groups.values()]
      .map((group) => {
        const sortedProducts = [...group.products].sort((a, b) => {
          const aPrimary = a.productGroupRole === 'primary' ? 0 : 1;
          const bPrimary = b.productGroupRole === 'primary' ? 0 : 1;
          if (aPrimary !== bPrimary) return aPrimary - bPrimary;

          const bySize = String(a.size || '').localeCompare(String(b.size || ''), 'ja');
          if (bySize !== 0) return bySize;

          return String(a.sku || a.productCode || '').localeCompare(String(b.sku || b.productCode || ''), 'ja');
        });

        const sortTimestamp = Math.max(
          getProductMasterTimestampMs(group.createdAt),
          getProductMasterTimestampMs(group.updatedAt),
          ...sortedProducts.map(getProductMasterSortTimestamp)
        );

        return {
          ...group,
          products: sortedProducts,
          sortTimestamp
        };
      })
      .sort((a, b) => {
        const bTimestamp = Number(b.sortTimestamp || 0);
        const aTimestamp = Number(a.sortTimestamp || 0);

        if (bTimestamp !== aTimestamp) return bTimestamp - aTimestamp;

        const byName = String(a.name || '').localeCompare(String(b.name || ''), 'ja');
        if (byName !== 0) return byName;
        return String(a.key || '').localeCompare(String(b.key || ''), 'ja');
      });
  }, [effectiveProducts, productGroups]);

  const visibleProductGroups = useMemo(
    () => groupedProducts.slice(0, visibleProductGroupLimit),
    [groupedProducts, visibleProductGroupLimit]
  );

  const skuFieldRowIndexByProductId = useMemo(() => {
    const map = new Map();
    let counter = 0;

    visibleProductGroups.forEach((group) => {
      (group.products || []).forEach((product) => {
        map.set(product.id, counter);
        counter += 1;
      });
    });

    return map;
  }, [visibleProductGroups]);

  const hasMoreProductGroups = visibleProductGroupLimit < groupedProducts.length;

  // 表示件数リセットはストア切替時のみ。
  // products/productGroups は onSnapshot ライブ購読で営業中は頻繁に更新が届くため、
  // 更新のたびにリセットすると一覧が丸ごと作り直されて画面がちらつく(モーダル表示中も背後で発生)。
  useEffect(() => {
    setVisibleProductGroupLimit(PRODUCT_MASTER_INITIAL_GROUP_LIMIT);
  }, [storeId]);


  const productByIdMap = useMemo(
    () => new Map(effectiveProducts.filter((product) => product?.id).map((product) => [product.id, product])),
    [effectiveProducts]
  );

  const getDraftShopifyTarget = (product) => {
    const draft = draftRows[product.id];
    // product は getWorkingGroup 経由で下書き(フラグを外したもの)になっていることがあるため、
    // 下書きにフラグが無い場合は保存済みの商品で判定する。
    const saved = productByIdMap.get(product.id) || product;

    if (!draft) {
      return Boolean(saved.shopifyCreateEnabled || saved.shopifyEnabled);
    }

    if (Object.prototype.hasOwnProperty.call(draft, 'shopifyCreateEnabled')) {
      return Boolean(draft.shopifyCreateEnabled);
    }

    if (Object.prototype.hasOwnProperty.call(draft, 'shopifyEnabled')) {
      return Boolean(draft.shopifyEnabled);
    }

    return Boolean(saved.shopifyCreateEnabled || saved.shopifyEnabled);
  };

  const groupHasDraftShopifyTarget = (group) =>
    group.products.some((product) => getDraftShopifyTarget(product));

  const groupHasPendingShopifySync = (group) =>
    group.products.some((product) => pendingShopifySyncProductIds.has(product.id));

  const groupHasSavedUnsyncedShopifyReservation = (group) => {
    if (getGroupShopifyProductId(group)) return false;

    const hasExplicitDraftOff = (group.products || []).some((product) => {
      const draft = draftRows[product.id];
      if (!draft) return false;
      if (Object.prototype.hasOwnProperty.call(draft, 'shopifyCreateEnabled') && draft.shopifyCreateEnabled === false) return true;
      if (Object.prototype.hasOwnProperty.call(draft, 'shopifyEnabled') && draft.shopifyEnabled === false) return true;
      return false;
    });

    if (hasExplicitDraftOff) return false;

    return Boolean(
      group.shopifyCreateEnabled === true ||
      (group.products || []).some((product) => product.shopifyCreateEnabled === true)
    );
  };

  const groupHasShopifySyncTarget = (group) =>
    groupHasPendingShopifySync(group)
    || groupHasDraftShopifyTarget(group)
    || groupHasSavedUnsyncedShopifyReservation(group);

  const normalizeComparableText = (value) => String(value ?? '').trim();

  const normalizeComparableNumber = (value) => {
    const normalized = normalizeNumberOrNull(value);
    return normalized === null ? '' : String(normalized);
  };

  const normalizeComparableBoolean = (value) => Boolean(value);

  const getComparableProductFieldValue = (row = {}, field) => {
    switch (field) {
      case 'skuCode':
        return normalizeComparableText(row.sku || row.productCode);
      case 'orderLotValue':
        return normalizeComparableNumber(row.orderLot ?? row.reorderLot);
      case 'priceTaxExcluded':
      case 'reorderPoint':
      case 'reorderQuantity':
        return normalizeComparableNumber(row[field]);
      case 'labelEnabled':
      case 'shopifyEnabled':
      case 'shopifyCreateEnabled':
        return normalizeComparableBoolean(row[field]);
      default:
        return normalizeComparableText(row[field]);
    }
  };

  const getProductDraftChangedFields = (draft = {}, original = {}) => {
    const comparableFields = [
      'name',
      'brandId',
      'brandName',
      'supplierId',
      'supplierName',
      'salesAreaId',
      // 分類モーダルは売場/サブカテゴリーを id ではなく name で保持するため、name も比較する。
      'salesAreaName',
      'categoryGroupId',
      'categoryId',
      'subCategoryId',
      'subCategoryName',
      'skuCode',
      'barcode',
      'size',
      'colorName',
      'priceTaxExcluded',
      'orderLotValue',
      'reorderPoint',
      'reorderQuantity',
      'labelEnabled',
      'shopifyEnabled',
      'shopifyCreateEnabled'
    ];

    const changedFields = comparableFields.filter((field) => (
      getComparableProductFieldValue(draft, field) !== getComparableProductFieldValue(original, field)
    ));

    const stockInQuantity = Math.max(Number(draft.stockInQuantityDraft || 0), 0);
    if (stockInQuantity > 0) {
      changedFields.push('stockInQuantityDraft');
    }

    return changedFields;
  };

  const isShopifySyncOnlyDraftChange = (draft = {}, changedFields = []) => {
    if (changedFields.length === 0) return false;

    const nonShopifyFields = changedFields.filter((field) => ![
      'shopifyEnabled',
      'shopifyCreateEnabled'
    ].includes(field));

    if (nonShopifyFields.length > 0) return false;

    // shopifyフラグのみの変更。
    // 「OFF→ON(同期対象化)」は Shopify同期アクションで作成＆保存する設計なので通常編集から除外する。
    // 「ON→OFF(対象解除)」は保存して永続化する必要がある(しないとリロードで対象が復活する)ので、
    // 通常の編集行として扱い「更新」で保存できるようにする(=除外しない)。
    const draftBecomesTarget = Boolean(
      getComparableProductFieldValue(draft, 'shopifyEnabled') ||
      getComparableProductFieldValue(draft, 'shopifyCreateEnabled')
    );

    return draftBecomesTarget;
  };

  const editedProductRows = useMemo(() => (
    Object.values(draftRows || {}).filter((row) => {
      if (!row?.id) return false;

      const original = productByIdMap.get(row.id);
      if (!original) return false;

      const changedFields = getProductDraftChangedFields(row, original);
      if (changedFields.length === 0) return false;

      return !isShopifySyncOnlyDraftChange(row, changedFields);
    })
  ), [draftRows, productByIdMap]);

  const editedProductRowCount = editedProductRows.length;

  const shopifySyncTargetGroups = useMemo(() => {
    const createTargets = [];
    const updateTargets = [];

    for (const group of groupedProducts) {
      const workingGroup = getWorkingGroup(group);
      const hasDraftOrPendingTarget = workingGroup.products.some((product) => {
        if (pendingShopifySyncProductIds.has(product.id)) return true;

        const draft = draftRows[product.id];
        if (!draft) return false;

        const original = productByIdMap.get(product.id) || product;
        const changedFields = getProductDraftChangedFields(draft, original);

        return changedFields.some((field) => ![
          'stockInQuantityDraft',
          'orderLotValue',
          'reorderPoint',
          'reorderQuantity'
        ].includes(field));
      });
      const hasSavedUnsyncedReservation = groupHasSavedUnsyncedShopifyReservation(workingGroup);

      if (
        !(hasDraftOrPendingTarget || hasSavedUnsyncedReservation) ||
        !groupHasShopifySyncTarget(workingGroup)
      ) {
        continue;
      }

      if (getGroupShopifyProductId(workingGroup)) {
        updateTargets.push(workingGroup);
      } else {
        createTargets.push(workingGroup);
      }
    }

    return {
      createTargets,
      updateTargets
    };
  }, [draftRows, groupedProducts, pendingShopifySyncProductIds, productByIdMap]);

  const editedShopifyGroups = shopifySyncTargetGroups.createTargets;
  // 「SKU・JAN」「価格」の自動反映が両方ONなら、Shopify とつながった商品は「更新」の保存だけで
  // サーバー(enqueueShopifyVariantSync)が反映するので、「Shopify同期」ボタンは下書き作成のときだけ出す。
  const editedSyncedShopifyGroups = shopifyAutoSyncVariantFields ? [] : shopifySyncTargetGroups.updateTargets;
  const shopifySyncTargetGroupCount = editedShopifyGroups.length + editedSyncedShopifyGroups.length;

  const stockInTargetRows = useMemo(() => (
    editedProductRows.filter((row) => Number(row.stockInQuantityDraft || 0) > 0)
  ), [editedProductRows]);

  const productFieldEditedRows = useMemo(() => (
    editedProductRows.filter((row) => {
      const original = productByIdMap.get(row.id);
      if (!original) return false;

      const changedFields = getProductDraftChangedFields(row, original);
      return changedFields.some((field) => field !== 'stockInQuantityDraft');
    })
  ), [editedProductRows, productByIdMap]);

  const productFieldEditedRowCount = productFieldEditedRows.length;


  const markPendingShopifySyncProducts = (productIds = []) => {
    const normalizedIds = productIds.map((id) => String(id || '').trim()).filter(Boolean);
    if (normalizedIds.length === 0) return;

    setPendingShopifySyncProductIds((current) => {
      const next = new Set(current);
      normalizedIds.forEach((id) => next.add(id));
      return next;
    });
  };

  const clearPendingShopifySyncProducts = (productIds = []) => {
    const normalizedIds = productIds.map((id) => String(id || '').trim()).filter(Boolean);
    if (normalizedIds.length === 0) return;

    setPendingShopifySyncProductIds((current) => {
      let changed = false;
      const next = new Set(current);
      normalizedIds.forEach((id) => {
        if (next.delete(id)) changed = true;
      });
      return changed ? next : current;
    });
  };

  const clearProductDraftState = (productId) => {
    if (!productId) return;

    clearPendingShopifySyncProducts([productId]);

    setDraftRows((current) => {
      if (!Object.prototype.hasOwnProperty.call(current, productId)) return current;
      const next = { ...current };
      delete next[productId];
      return next;
    });

    setRecentlySavedRows((current) => {
      if (!Object.prototype.hasOwnProperty.call(current, productId)) return current;
      const next = { ...current };
      delete next[productId];
      return next;
    });
  };

  const updateDraft = (productId, patch) => {
    setDraftRows((current) => {
      const currentDraft = current[productId];
      const savedProduct = effectiveProducts.find((product) => product.id === productId) || {};
      const baseDraft = { ...(currentDraft || savedProduct) };

      if (!currentDraft) {
        delete baseDraft.shopifyCreateEnabled;
        delete baseDraft.shopifyEnabled;
      }

      return {
        ...current,
        [productId]: {
          ...baseDraft,
          ...patch
        }
      };
    });
  };

  // 分類(売場/グループ/カテゴリー/サブカテゴリー)はグループ共通項目だが、通常の一括保存
  // (saveEditedProductRows)は draftRows にある行しか書かない。決定時に variant SKU の
  // 下書きへも分類を展開し、保存時にグループ全SKUのドキュメントが揃って更新されるようにする。
  // 税率は inherit に戻し、新カテゴリー/グループの個別税率を再継承させる。
  const applyGroupClassificationDraft = (group, primaryProduct, patch = {}) => {
    if (!primaryProduct?.id) return;

    updateDraft(primaryProduct.id, { ...patch, taxRateType: 'inherit' });

    // patch には行全体のコピーが渡ってくるため、variant へは分類フィールドだけを絞って反映する
    // (SKU/バーコード/価格などを primary の値で上書きしないため)。
    const classificationPatch = {};
    for (const key of GROUP_CLASSIFICATION_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) classificationPatch[key] = patch[key];
    }
    if (Object.keys(classificationPatch).length === 0) return;

    for (const product of group?.products || []) {
      if (!product?.id || product.id === primaryProduct.id) continue;

      const currentDraft = getDraft(product);
      const changed = Object.entries(classificationPatch).some(([key, value]) => (
        normalizeComparableText(currentDraft?.[key]) !== normalizeComparableText(value)
      ));
      if (!changed) continue;

      updateDraft(product.id, { ...classificationPatch, taxRateType: 'inherit' });
    }
  };

  // グループ共通項目(ブランド/商品名/ラベル等)をグループ内の全SKUの下書きへ展開する。
  // 見出しで編集した値は primary だけでなく全SKUに保存されるべき(分類と同じ扱い)。
  // patch には共通項目だけを渡すこと(SKU固有の品番/JAN/価格を上書きしないため)。
  const applyGroupSharedDraft = (group, primaryProduct, patch = {}) => {
    if (!primaryProduct?.id || Object.keys(patch).length === 0) return;

    updateDraft(primaryProduct.id, patch);

    for (const product of group?.products || []) {
      if (!product?.id || product.id === primaryProduct.id) continue;

      const currentDraft = getDraft(product);
      const changed = Object.entries(patch).some(([key, value]) => (
        normalizeComparableText(currentDraft?.[key]) !== normalizeComparableText(value)
      ));
      if (!changed) continue;

      updateDraft(product.id, patch);
    }
  };

  const updateNewRow = (patch) => {
    setNewRow((current) => ({
      ...current,
      ...patch
    }));
  };

  const buildEmptyNewSkuRow = () => ({
    id: `__new_sku_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    sku: '',
    productCode: '',
    barcode: '',
    size: '',
    colorName: '',
    priceTaxExcluded: '',
    taxRate: newRow.taxRate ?? 10,
    orderLot: '',
    reorderLot: '',
    reorderPoint: '',
    reorderQuantity: '',
    stockInQuantityDraft: ''
  });

  const hasMeaningfulNewProductRowDraft = (row = {}) => (
    [
      row.name,
      row.brandId,
      row.brandName,
      row.supplierId,
      row.supplierName,
      row.salesAreaId,
      row.categoryGroupId,
      row.categoryId,
      row.subCategoryId,
      row.sku,
      row.productCode,
      row.barcode,
      row.size,
      row.colorName,
      row.priceTaxExcluded,
      row.orderLot,
      row.reorderLot,
      row.reorderPoint,
      row.reorderQuantity,
      row.inventoryQuantity,
      row.quantity,
      row.stockInQuantityDraft
    ].some((value) => String(value ?? '').trim()) ||
    row.shopifyCreateEnabled === true ||
    row.shopifyEnabled === true
  );

  const newProductDraftRows = useMemo(() => {
    if (!hasMeaningfulNewProductRowDraft(newRow)) return [];
    return [
      newRow,
      ...newSkuRows.filter(hasMeaningfulNewProductRowDraft)
    ];
  }, [newRow, newSkuRows]);

  const hasNewProductDraft = newProductDraftRows.length > 0;

  const newProductEntryCount = newProductDraftRows.length;

  const updateNewSkuRow = (index, patch) => {
    setNewSkuRows((current) => current.map((row, rowIndex) => (
      rowIndex === index ? { ...row, ...patch } : row
    )));
  };

  const addNewSkuRow = async () => {
    const sourceRow = newSkuRows.length > 0
      ? newSkuRows[newSkuRows.length - 1]
      : {
        sku: newRow.sku,
        productCode: newRow.productCode,
        barcode: newRow.barcode,
        size: newRow.size,
        colorName: newRow.colorName,
        priceTaxExcluded: newRow.priceTaxExcluded,
        taxRate: newRow.taxRate ?? 10,
        orderLot: newRow.orderLot ?? newRow.reorderLot ?? '',
        reorderLot: newRow.reorderLot ?? newRow.orderLot ?? '',
        reorderPoint: newRow.reorderPoint,
        reorderQuantity: newRow.reorderQuantity,
        stockInQuantityDraft: newRow.stockInQuantityDraft
      };

    const nextSkuRowIndex = newSkuRows.length + 1;
    const rowId = `__new_sku_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    // 行は即座に追加して待たせない(楽観的UI)。フォーカスもすぐ移す。
    setNewSkuRows((current) => [
      ...current,
      { ...sourceRow, id: rowId, barcode: '' }
    ]);

    requestAnimationFrame(() => {
      const el = newEntrySkuFieldRefs.current[`new-entry:${nextSkuRowIndex}:sku`];
      if (el) {
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    });

    // 主行(または直近のSKU行)がインストアコード(先頭2のEAN-13)なら、採番は非同期で行い
    // 完了後に該当行へ反映する(発行のトランザクション往復で行追加を待たせない)。
    const refBarcode = String(newRow.barcode || sourceRow.barcode || '').trim();
    if (storeId && /^2\d{12}$/.test(refBarcode)) {
      try {
        const code = await issueInstoreBarcode(storeId);
        setNewSkuRows((current) => current.map((skuRow) => (
          skuRow.id === rowId ? { ...skuRow, barcode: code } : skuRow
        )));
      } catch (error) {
        console.error('failed to issue instore barcode for new SKU row', error);
      }
    }
  };

  const clearNewProductEntry = () => {
    setNewRow({
      brandId: '',
      name: '',
      labelEnabled: false,
      salesAreaId: '',
      categoryGroupId: '',
      categoryId: '',
      subCategoryId: '',
      sku: '',
      productCode: '',
      barcode: '',
      size: '',
      colorName: '',
      priceTaxExcluded: '',
      taxRate: 10,
      orderLot: '',
      reorderLot: '',
      reorderPoint: '',
      reorderQuantity: '',
      stockInQuantityDraft: '',
      shopifyCreateEnabled: false,
      shopifyEnabled: false
    });
    setNewSkuRows([]);
    setShowNewProductEntry(false);
  };

  const removeNewSkuRow = (index) => {
    setNewSkuRows((current) => current.filter((_, rowIndex) => rowIndex !== index));
  };

  // 商品の個別税率を継承解決する: 商品(inherit以外) → サブカテゴリー → カテゴリー → カテゴリーグループ → 店舗既定。
  // 新規商品は通常 taxRateType 未設定(=inherit)なので、所属カテゴリーグループ(例: FOOD=軽減8%)の税率を継承する。
  const resolveInheritedTaxForDraft = (draft = {}) => {
    const productType = normalizeMasterTaxRateType(draft.taxRateType);
    if (productType !== 'inherit') {
      const rate = resolveMasterTaxRate(productType, draft.taxRate);
      return { type: productType, rate: rate ?? 10 };
    }
    const subCategory = (productSubCategories || []).find((sub) => sub.id === draft.subCategoryId);
    const subType = subCategory ? normalizeMasterTaxRateType(subCategory.taxRateType) : 'inherit';
    if (subType !== 'inherit') return { type: subType, rate: resolveMasterTaxRate(subType, subCategory.taxRate) ?? 10 };
    const category = (productCategories || []).find((cat) => cat.id === draft.categoryId);
    const categoryType = category ? normalizeMasterTaxRateType(category.taxRateType) : 'inherit';
    if (categoryType !== 'inherit') return { type: categoryType, rate: resolveMasterTaxRate(categoryType, category.taxRate) ?? 10 };
    const group = (productCategoryGroups || []).find((grp) => grp.id === (draft.categoryGroupId || category?.groupId));
    const groupType = group ? normalizeMasterTaxRateType(group.taxRateType) : 'inherit';
    if (groupType !== 'inherit') return { type: groupType, rate: resolveMasterTaxRate(groupType, group.taxRate) ?? 10 };
    return { type: 'standard', rate: 10 };
  };

  // 編集開始時(updateDraft)にShopifyフラグを下書きから外しているため、下書きに無いフラグは
  // 保存済みの値を引き継ぐ。Boolean(undefined)=false で保存すると、連携済み商品を「更新」しただけで
  // 連携フラグがOFFになり、以後「Shopify同期」の更新対象から外れてしまう。
  const resolveShopifyFlagsForSave = (draft) => {
    const saved = productByIdMap.get(draft.id) || {};
    const createEnabled = Object.prototype.hasOwnProperty.call(draft, 'shopifyCreateEnabled')
      ? draft.shopifyCreateEnabled
      : saved.shopifyCreateEnabled;
    const enabled = Object.prototype.hasOwnProperty.call(draft, 'shopifyEnabled')
      ? draft.shopifyEnabled
      : saved.shopifyEnabled;
    return {
      shopifyCreateEnabled: Boolean(createEnabled),
      shopifyEnabled: Boolean(enabled || createEnabled)
    };
  };

  const buildProductSavePayload = (draft) => {
    const matchedBrand = brands.find((brand) => brand.id === draft.brandId);
    const matchedCategory = productCategories.find((category) => category.id === draft.categoryId);
    const matchedGroup = productCategoryGroups.find((group) => group.id === (draft.categoryGroupId || matchedCategory?.groupId));
    const matchedSupplier = suppliers.find((supplier) => supplier.id === (draft.supplierId || matchedBrand?.supplierId));
    // 売り場は「名前を正」としてIDを引き直す。分類モーダルの売場選択が salesAreaName のみ更新し
    // salesAreaId を更新しないため、放置すると名前=新売場/ID=旧売場 の不整合が生まれ、日計(ID優先集計)が
    // 誤った売り場に計上される。ここで名前一致のマスターIDに常に揃えて不整合を防ぐ。
    const draftSalesAreaName = String(draft.salesAreaName || '').trim();
    const matchedSalesArea = (productSalesAreas || []).find(
      (area) => String(area?.name || '').trim() === draftSalesAreaName
    );
    const resolvedTax = resolveInheritedTaxForDraft({ ...draft, categoryGroupId: matchedCategory?.groupId || draft.categoryGroupId });
    // 分類の性別設定から確定 gender を再解決(固定は強制/選択は明示値・空欄は上層継承/なしは空)。
    const resolvedGender = resolveEffectiveGender(draft, {
      productCategoryGroups,
      productCategories,
      productSubCategories
    });

    return normalizeProductPayload({
      ...draft,
      gender: resolvedGender,
      taxRateType: resolvedTax.type,
      taxRate: resolvedTax.rate,
      brandName: matchedBrand?.name || draft.brandName || '',
      categoryName: matchedCategory?.name || draft.categoryName || '',
      subCategoryName: draft.subCategoryName || '',
      salesAreaName: matchedSalesArea?.name || draft.salesAreaName || '',
      salesAreaId: matchedSalesArea?.id || (draftSalesAreaName ? '' : draft.salesAreaId || ''),
      categoryGroupId: matchedCategory?.groupId || draft.categoryGroupId || '',
      categoryGroupName: matchedGroup?.name || draft.categoryGroupName || '',
      supplierId: matchedBrand?.supplierId || draft.supplierId || '',
      supplierName: matchedSupplier?.name || matchedBrand?.supplierName || draft.supplierName || '',
      ...resolveShopifyFlagsForSave(draft)
    });
  };

  const saveExisting = async (product) => {
    const draft = getDraft(product);

    if (!String(draft.name || '').trim()) {
      alert('商品名を入力してください');
      return;
    }

    setSavingKey(product.id);
    try {
      const payload = buildProductSavePayload(draft);
      await onSaveProduct(payload);
      rememberSavedProduct(payload);
      setDraftRows((current) => {
        const next = { ...current };
        delete next[product.id];
        return next;
      });
      onSaved?.();
    } catch (error) {
      console.error('failed to save product', error);
      alert(`保存に失敗しました: ${error?.message || error}`);
    } finally {
      setSavingKey('');
    }
  };

  const saveNew = async () => {
    if (!hasNewProductDraft) return;

    const newProductRowsToSave = newProductDraftRows;
    const primaryGroupDraft = newProductRowsToSave[0];
    const targetRows = newProductRowsToSave.filter((row, index) => (
      index === 0 ||
      String(row.sku || row.productCode || '').trim() ||
      String(row.barcode || '').trim() ||
      String(row.size || '').trim() ||
      String(row.colorName || '').trim() ||
      String(row.priceTaxExcluded || '').trim() ||
      String(row.orderLot ?? row.reorderLot ?? '').trim() ||
      String(row.reorderPoint || '').trim() ||
      String(row.reorderQuantity || '').trim() ||
      String(row.stockInQuantityDraft || '').trim()
    ));

    if (!String(primaryGroupDraft.name || '').trim()) {
      alert('新規登録する商品名を入力してください。');
      return;
    }

    // データ不備防止: ブランド / 売り場 /(税率設定がある時は)カテゴリーグループ が未設定なら登録させない。
    const missingRequired = [];
    if (!String(primaryGroupDraft.brandId || '').trim()) missingRequired.push('ブランド');
    if (!String(primaryGroupDraft.salesAreaId || '').trim() && !String(primaryGroupDraft.salesAreaName || '').trim()) missingRequired.push('売り場');
    if (hasTaxConfiguredClassification && !String(primaryGroupDraft.categoryGroupId || '').trim()) missingRequired.push('カテゴリーグループ');
    if (missingRequired.length > 0) {
      alert(`${missingRequired.join('・')} が未設定です。データ不備になるため、設定してから登録してください。`);
      return;
    }

    setSavingKey('__new__');

    const newProductGroupId = primaryGroupDraft.productGroupId
      || `product_group_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const newGroupCode = primaryGroupDraft.groupCode || newProductGroupId;

    // 入庫自動印刷: ラベルON かつ 入庫数>0 の行を入庫枚数ぶん収集する(既存商品の一括保存と同じ挙動)。
    const autoLabelItems = [];
    let saveSucceeded = false;

    try {
      for (const [index, row] of targetRows.entries()) {
        const mergedDraft = {
          ...primaryGroupDraft,
          ...row,
          brandId: primaryGroupDraft.brandId || row.brandId || '',
          brandName: primaryGroupDraft.brandName || row.brandName || '',
          name: primaryGroupDraft.name || row.name || '',
          // ラベルは画面のボタンどおり。店内(インストア)コード(先頭2のEAN-13)は入力・発行時に
          // ボタンが自動でONになるだけで、ユーザーがOFFにしたら保存・入庫でも印刷しない。
          labelEnabled: Boolean(primaryGroupDraft.labelEnabled),
          salesAreaId: primaryGroupDraft.salesAreaId || row.salesAreaId || '',
          categoryGroupId: primaryGroupDraft.categoryGroupId || row.categoryGroupId || '',
          categoryId: primaryGroupDraft.categoryId || row.categoryId || '',
          subCategoryId: primaryGroupDraft.subCategoryId || row.subCategoryId || '',
          productGroupId: newProductGroupId,
          groupCode: newGroupCode,
          productGroupName: primaryGroupDraft.name || row.productGroupName || row.name || '',
          productGroupRole: index === 0 ? 'primary' : 'variant',
          shopifyCreateEnabled: Boolean(primaryGroupDraft.shopifyCreateEnabled),
          shopifyEnabled: Boolean(primaryGroupDraft.shopifyCreateEnabled || primaryGroupDraft.shopifyEnabled)
        };

        const payload = buildProductSavePayload(mergedDraft);
        await onSaveProduct(payload);

        const stockInQuantity = Math.max(Number(mergedDraft.stockInQuantityDraft || 0), 0);
        if (payload.labelEnabled && stockInQuantity > 0) {
          const labelItem = buildLabelItemFromProduct(payload, stockInQuantity);
          if (labelItem) autoLabelItems.push(labelItem);
        }
      }

      clearNewProductEntry();
      onSaved?.();
      saveSucceeded = true;
    } catch (error) {
      console.error('failed to save new product rows', error);
      alert(`新規商品登録に失敗しました: ${error?.message || error}`);
    } finally {
      setSavingKey(null);
    }

    // 入庫確定後にラベルを自動印刷する(既存商品と同じ)。入庫は止めない方針のため、
    // 印刷失敗時は失敗ダイアログ(再試行/キャンセル)のみ出す。
    if (saveSucceeded && autoLabelItems.length > 0) {
      await tryPrintLabels(autoLabelItems);
    }
  };

  const createSkuDraftFromProduct = (source, variantSource = source) => ({
    ...blankProduct,
    name: source.name || '',
    brandId: source.brandId || '',
    brandName: source.brandName || '',
    categoryId: source.categoryId || '',
    categoryName: source.categoryName || '',
    subCategoryName: source.subCategoryName || '',
    salesAreaName: source.salesAreaName || '',
    categoryGroupId: source.categoryGroupId || '',
    categoryGroupName: source.categoryGroupName || '',
    supplierId: source.supplierId || '',
    supplierName: source.supplierName || '',
    departmentId: source.departmentId || 'retail',
    productType: source.productType || 'retail',
    priceTaxIncluded: variantSource.priceTaxIncluded ?? '',
    priceTaxExcluded: variantSource.priceTaxExcluded ?? '',
    taxRateType: variantSource.taxRateType || source.taxRateType || 'standard',
    taxRate: variantSource.taxRate ?? source.taxRate ?? 10,
    costTaxExcluded: variantSource.costTaxExcluded ?? '',
    costTaxIncluded: variantSource.costTaxIncluded ?? '',
    supplierCostRate: variantSource.supplierCostRate ?? source.supplierCostRate ?? '',
    orderLot: variantSource.orderLot ?? variantSource.reorderLot ?? '',
    reorderLot: variantSource.reorderLot ?? variantSource.orderLot ?? '',
    reorderPoint: variantSource.reorderPoint ?? '',
    reorderQuantity: variantSource.reorderQuantity ?? '',
    labelEnabled: Boolean(source.labelEnabled),
    shopifyCreateEnabled: Boolean(source.shopifyCreateEnabled),
    shopifyEnabled: Boolean(source.shopifyEnabled || source.shopifyCreateEnabled),
    isActive: source.isActive !== false,
    isArchived: false,
    productGroupId: source.productGroupId || '',
    productGroupRole: 'variant',
    productGroupName: source.productGroupName || source.name || '',
    sku: variantSource.sku || variantSource.productCode || '',
    productCode: variantSource.sku || variantSource.productCode || '',
    barcode: '',
    size: variantSource.size || '',
    colorName: variantSource.colorName || '',
    stockInQuantityDraft: ''
  });

  const addSkuToProductGroup = async (group) => {
    const groupProducts = group?.products || [];
    const primaryProduct = groupProducts.find((product) => product.productGroupRole === 'primary') || groupProducts[0];

    if (!primaryProduct?.id) return;

    if (!primaryProduct.productGroupId) {
      alert('商品グループがまだ作成されていません。先にこの商品を保存してください。');
      return;
    }

    const trackedLastProductId = lastAddedSkuProductId[group.key];
    const trackedLastProduct = trackedLastProductId
      ? groupProducts.find((product) => product.id === trackedLastProductId)
      : null;

    const lastProduct = trackedLastProduct || groupProducts.reduce((latest, product) => {
      if (!latest) return product;
      return getProductMasterSortTimestamp(product) >= getProductMasterSortTimestamp(latest) ? product : latest;
    }, null) || primaryProduct;

    const nextSku = createSkuDraftFromProduct(getDraft(primaryProduct), getDraft(lastProduct));

    // インストアコード(先頭2のEAN-13)を使っている商品グループは、追加SKUにも自動で採番する。
    const sourceBarcode = String(primaryProduct.barcode || lastProduct.barcode || '').trim();
    if (storeId && /^2\d{12}$/.test(sourceBarcode)) {
      try {
        nextSku.barcode = await issueInstoreBarcode(storeId);
      } catch (error) {
        console.error('failed to issue instore barcode for SKU', error);
      }
    }

    setSavingKey(`sku:${primaryProduct.id}`);

    try {
      const savedId = await onSaveProduct(buildProductSavePayload(nextSku));
      setPendingSkuFocusProductId(savedId);
      setLastAddedSkuProductId((current) => ({
        ...current,
        [group.key]: savedId
      }));
      onSaved?.();
      return savedId;
    } catch (error) {
      console.error('failed to add SKU', error);
      alert(`SKU追加に失敗しました: ${error?.message || error}`);
      return undefined;
    } finally {
      setSavingKey('');
    }
  };

  const saveProductGroupHeader = async (group, primaryDraft = {}, options = {}) => {
    if (!group?.products?.length) return;

    const primaryProduct = group.products.find((product) => product.productGroupRole === 'primary') || group.products[0];
    if (!primaryProduct?.id) return;

    const matchedCategory = productCategories.find((category) => category.id === primaryDraft.categoryId);
    const headerPatch = {
      name: primaryDraft.name || '',
      brandId: primaryDraft.brandId || '',
      categoryId: primaryDraft.categoryId || '',
      categoryName: matchedCategory?.name || primaryDraft.categoryName || '',
      subCategoryName: primaryDraft.subCategoryName || '',
      categoryGroupId: matchedCategory?.groupId || primaryDraft.categoryGroupId || '',
      categoryGroupName: productCategoryGroups.find((group) => group.id === (matchedCategory?.groupId || primaryDraft.categoryGroupId))?.name || primaryDraft.categoryGroupName || '',
      salesAreaName: primaryDraft.salesAreaName || '',
      departmentId: matchedCategory?.departmentId || primaryDraft.departmentId || 'retail',
      // 分類(カテゴリー/グループ)を保存する時は税率を inherit に戻し、
      // 配下商品が新カテゴリー/グループの個別税率(例: FOOD=8%)を再継承するようにする。
      taxRateType: 'inherit',
      labelEnabled: Boolean(primaryDraft.labelEnabled)
    };

    if (!String(headerPatch.name || '').trim()) {
      alert('商品名を入力してください');
      return;
    }

    setSavingKey(`group:${group.key}`);

    try {
      for (const product of group.products) {
        const draft = getDraft(product);
        const payload = buildProductSavePayload({
          ...draft,
          ...headerPatch,
          id: product.id,
          productGroupId: product.productGroupId || getDraft(product).productGroupId,
          productGroupRole: product.productGroupRole || getDraft(product).productGroupRole || (product.id === primaryProduct.id ? 'primary' : 'variant')
        });
        await onSaveProduct(payload);
        rememberSavedProduct(payload);
      }

      setDraftRows((current) => {
        const next = { ...current };
        for (const product of group.products) {
          delete next[product.id];
        }
        return next;
      });

      onSaved?.();
      if (!options.suppressSuccessAlert) {
        alert('商品グループの共通項目を保存しました。');
      }
    } catch (error) {
      console.error('failed to save product group header', error);
      alert(`商品グループの保存に失敗しました: ${error?.message || error}`);
    } finally {
      setSavingKey('');
    }
  };

  const createShopifyDraftForGroup = async (group, options = {}) => {
    const workingGroup = getWorkingGroup(group);
    const productGroupId = getGroupProductGroupId(workingGroup);

    if (!productGroupId) {
      alert('商品グループIDが見つかりません。商品グループを保存してから再度お試しください。');
      return;
    }

    if (!groupHasShopifySyncTarget(workingGroup)) {
      alert('先にShopify連携をONにして保存してください。');
      return undefined;
    }

    if (!options.skipMissingConfirm && !(await confirmShopifySyncMissingFields(workingGroup))) return undefined;

    const hadExistingShopifyProductId = Boolean(getGroupShopifyProductId(workingGroup));

    if (hadExistingShopifyProductId && !options.skipExistingConfirm) {
      const ok = await appConfirm('この商品グループはすでにShopify商品IDがあります。重複作成せず同期済み確認だけ行いますか？', { title: 'Shopify同期', okLabel: '確認だけ行う' });
      if (!ok) return undefined;
    }

    setShopifySyncingGroupId(productGroupId);
    try {
      if (typeof onCreateShopifyDraftProduct !== 'function') {
        throw new Error('Shopify同期処理が画面に接続されていません。画面を再読み込みしてから再度お試しください。');
      }

      const result = await onCreateShopifyDraftProduct(productGroupId);
      const status = String(
        result?.status
        || result?.result?.status
        || result?.data?.status
        || result?.shopifySyncStatus
        || ''
      ).trim();

      const action = String(
        result?.action
        || result?.result?.action
        || result?.data?.action
        || ''
      ).trim();

      const alreadySynced = (
        hadExistingShopifyProductId
        || status === 'already_synced'
        || status === 'skipped_already_synced'
        || status === 'skipped'
        || action === 'skipped_already_synced'
        || action === 'already_synced'
        || result?.alreadySynced === true
        || result?.result?.alreadySynced === true
      );

      if (!options.suppressSuccessAlert) {
        if (alreadySynced) {
          alert('すでにShopify連携済みです。重複作成はしていません。');
        } else {
          alert('Shopifyに下書き商品を作成しました。');
        }
      }

      onSaved?.();
      return { result, alreadySynced };

    } catch (error) {
      console.error('failed to create shopify draft product', error);
      if (!options.suppressErrorAlert) {
        alert(`Shopify下書き商品の作成に失敗しました: ${error?.message || error}`);
      }
      throw error;
    } finally {
      setShopifySyncingGroupId(null);
    }
  };

  const updateShopifyProductForGroup = async (group, options = {}) => {
    const productGroupId = getGroupProductGroupId(group);

    if (!productGroupId) {
      alert('商品グループIDが見つかりません。商品グループを保存してから再度お試しください。');
      return undefined;
    }

    if (!getGroupShopifyProductId(group)) {
      alert('Shopify商品IDが見つかりません。先にShopify下書きを作成してください。');
      return undefined;
    }

    setShopifySyncingGroupId(productGroupId);
    try {
      if (typeof onUpdateShopifyProduct !== 'function') {
        throw new Error('Shopify更新処理が画面に接続されていません。画面を再読み込みしてから再度お試しください。');
      }

      const result = await onUpdateShopifyProduct(productGroupId);

      if (!options.suppressSuccessAlert) {
        alert('Shopify商品を更新しました。');
      }

      onSaved?.();
      return { result };
    } catch (error) {
      console.error('failed to update shopify product', error);
      if (!options.suppressErrorAlert) {
        alert(`Shopify商品の更新に失敗しました: ${error?.message || error}`);
      }
      throw error;
    } finally {
      setShopifySyncingGroupId(null);
    }
  };

  const saveEditedProductRows = async () => {
    if (editedProductRows.length === 0) {
      alert('更新対象の変更はありません。');
      return;
    }

    const targetLines = editedProductRows.map((row) => {
      const stockInQuantity = Number(row.stockInQuantityDraft || 0);
      return `・${row.name || row.productGroupName || row.sku || row.id}${stockInQuantity > 0 ? ` / 入庫 +${stockInQuantity}` : ''}`;
    });

    const message = [
      '以下の変更を商品マスターに反映します。',
      '',
      ...targetLines,
      '',
      stockInTargetRows.length > 0 ? `入庫反映: ${stockInTargetRows.length}件` : '',
      shopifyAutoSyncVariantFields && editedProductRows.some((row) => String(row.shopifyVariantId || '').trim())
        ? 'Shopify とつながった商品は、価格・SKU・JAN と在庫が自動で Shopify に反映されます。'
        : '',
      stockInTargetRows.length > 0
        ? (activeStocktake
          ? '棚卸し中のため、入庫数はlive在庫ではなく棚卸しカウントへ反映します(入庫履歴は記録)。'
          : '入庫数は在庫数へ加算し、入庫履歴を記録します。')
        : '',
      '',
      '実行してよろしいですか？'
    ].filter((line) => line !== '').join('\n');

    if (!(await appConfirm(message, { title: '商品マスター更新', okLabel: '実行する' }))) return;

    // 自動反映がOFFの店では、保存で下書きが消えても「Shopify同期」ボタンが残るよう、
    // Shopify とつながった商品で価格・SKU・JAN・名前などを変えた行を同期待ちにしておく。
    const pendingShopifyProductIds = shopifyAutoSyncVariantFields
      ? []
      : editedProductRows
        .filter((row) => String(row.shopifyVariantId || '').trim())
        .filter((row) => {
          const original = productByIdMap.get(row.id);
          if (!original) return false;
          return getProductDraftChangedFields(row, original).some((field) => ![
            'stockInQuantityDraft',
            'orderLotValue',
            'reorderPoint',
            'reorderQuantity'
          ].includes(field));
        })
        .map((row) => row.id);

    setProductMasterBulkSaving(true);
    // 入庫自動印刷: ラベルON かつ 入庫数>0 の商品を入庫枚数ぶん収集する。
    const autoLabelItems = [];
    const savedPayloads = [];
    let saveSucceeded = false;

    try {
      for (const row of editedProductRows) {
        const payload = buildProductSavePayload(row);
        await onSaveProduct(payload);
        rememberSavedProduct(payload);
        savedPayloads.push(payload);

        const stockInQuantity = Math.max(Number(row.stockInQuantityDraft || 0), 0);
        if (payload.labelEnabled && stockInQuantity > 0) {
          const labelItem = buildLabelItemFromProduct(payload, stockInQuantity);
          if (labelItem) autoLabelItems.push(labelItem);
        }
      }

      setDraftRows((current) => {
        const next = { ...current };
        for (const row of editedProductRows) {
          delete next[row.id];
        }
        return next;
      });

      // 要修正モード中なら、不備が解消した行を一覧とボタン件数から取り除く。
      pruneResolvedDeficientProducts(savedPayloads);
      markPendingShopifySyncProducts(pendingShopifyProductIds);

      onSaved?.();
      saveSucceeded = true;
    } catch (error) {
      console.error('failed to save edited product rows', error);
      alert(`商品マスター更新に失敗しました: ${error?.message || error}`);
    } finally {
      setProductMasterBulkSaving(false);
    }

    // 入庫が確定した後にラベルを自動印刷する。
    // 入庫は止めない方針のため、印刷失敗時は失敗ダイアログ(再試行/キャンセル)のみ出す。
    if (saveSucceeded && autoLabelItems.length > 0) {
      await tryPrintLabels(autoLabelItems);
    }
  };

  const saveDraftRowsForGroup = async (group) => {
    const rows = (group.products || [])
      .map((product) => draftRows[product.id])
      .filter((row) => row?.id);

    if (rows.length === 0) return [];

    const savedRows = [];

    for (const row of rows) {
      const payload = buildProductSavePayload(row);
      await onSaveProduct(payload);
      rememberSavedProduct(payload);
      savedRows.push(payload);
    }

    setDraftRows((current) => {
      const next = { ...current };
      for (const row of rows) {
        delete next[row.id];
      }
      return next;
    });

    // 要修正モード中なら、不備が解消した行を一覧とボタン件数から取り除く。
    pruneResolvedDeficientProducts(savedRows);

    return savedRows;
  };

  const buildGroupWithSavedDraftRows = (group, savedRows = []) => {
    const savedRowsById = new Map(savedRows.map((row) => [row.id, row]));

    return {
      ...group,
      products: (group.products || []).map((product) => savedRowsById.get(product.id) || getDraft(product))
    };
  };

  const syncEditedShopifyGroups = async () => {
    if (shopifySyncTargetGroupCount === 0) {
      alert('Shopify同期対象の商品はありません。Shopify同期ONにして保存してから実行してください。');
      return;
    }

    const createTargetLines = editedShopifyGroups.map((group) => `・${getGroupDisplayName(group)}`);
    const updateTargetLines = editedSyncedShopifyGroups.map((group) => `・${getGroupDisplayName(group)}`);

    const targetLines = [
      editedShopifyGroups.length > 0 ? '下書き作成:' : '',
      ...createTargetLines,
      editedSyncedShopifyGroups.length > 0 ? '更新同期:' : '',
      ...updateTargetLines
    ].filter((line) => line !== '');

    const missingLines = editedShopifyGroups.flatMap((group) => {
      const missing = [];
      if (!getGroupBrandName(group)) missing.push('ブランド');
      if (!getGroupCategoryName(group)) missing.push('カテゴリー');
      if (missing.length === 0) return [];

      return [
        `・${getGroupDisplayName(group)}`,
        `　未設定: ${missing.join('・')}`
      ];
    });

    const message = [
      '以下の編集済み商品をShopify同期します。',
      '',
      ...targetLines,
      '',
      editedShopifyGroups.length > 0 ? '未同期の商品はShopify下書きを作成します。' : '',
      editedSyncedShopifyGroups.length > 0 ? 'Shopify連携済み商品は商品名・SKU・JAN・価格を更新します。' : '',
      '',
      missingLines.length > 0 ? '以下の商品には未設定項目があります。' : '',
      ...missingLines,
      missingLines.length > 0 ? '未設定項目はShopify側へ空欄で同期されます。' : '',
      '',
      '実行してよろしいですか？'
    ].filter((line) => line !== '').join('\n');

    if (!(await appConfirm(message, { title: 'Shopify同期', okLabel: '実行する' }))) return;

    setShopifyBulkSyncing(true);
    try {
      for (const group of editedShopifyGroups) {
        const originalGroup = groupedProducts.find((item) => item.key === group.key) || group;
        const primaryProduct = originalGroup.products.find((product) => product.productGroupRole === 'primary') || originalGroup.products[0];
        const primaryDraft = primaryProduct ? getDraft(primaryProduct) : {};

        await saveProductGroupHeader(originalGroup, primaryDraft, { suppressSuccessAlert: true });
        const savedRows = await saveDraftRowsForGroup(originalGroup);
        const savedGroup = buildGroupWithSavedDraftRows(originalGroup, savedRows);

        const createResult = await createShopifyDraftForGroup(savedGroup, {
          skipMissingConfirm: true,
          skipExistingConfirm: true,
          suppressSuccessAlert: true
        });
        if (!createResult) {
          throw new Error(`${getGroupDisplayName(savedGroup)} のShopify下書き作成が実行されませんでした。Shopify同期ONの保存状態を確認してください。`);
        }
        clearPendingShopifySyncProducts((savedGroup.products || []).map((product) => product.id));
      }

      for (const group of editedSyncedShopifyGroups) {
        const originalGroup = groupedProducts.find((item) => item.key === group.key) || group;
        const primaryProduct = originalGroup.products.find((product) => product.productGroupRole === 'primary') || originalGroup.products[0];
        const primaryDraft = primaryProduct ? getDraft(primaryProduct) : {};

        await saveProductGroupHeader(originalGroup, primaryDraft, { suppressSuccessAlert: true });
        const savedRows = await saveDraftRowsForGroup(originalGroup);
        const savedGroup = buildGroupWithSavedDraftRows(originalGroup, savedRows);

        await updateShopifyProductForGroup(savedGroup, {
          suppressSuccessAlert: true
        });
        clearPendingShopifySyncProducts((savedGroup.products || []).map((product) => product.id));
      }

      alert(`Shopify同期が完了しました。下書き作成: ${editedShopifyGroups.length}件 / 更新: ${editedSyncedShopifyGroups.length}件`);
    } catch (error) {
      console.error('failed to sync edited shopify groups', error);
      alert(`Shopify同期に失敗しました: ${error?.message || error}`);
    } finally {
      setShopifyBulkSyncing(false);
    }
  };

  const saveProductGroupShopifyEnabled = async (group, enabled) => {
    if (!group?.products?.length) return;

    const primaryProduct = group.products.find((product) => product.productGroupRole === 'primary') || group.products[0];
    if (!primaryProduct?.id) return;

    setSavingKey(`shopify:${group.key}`);

    try {
      const savedProductIds = [];

      for (const product of group.products) {
        const draft = getDraft(product);
        const payload = buildProductSavePayload({
          ...draft,
          id: product.id,
          productGroupId: product.productGroupId,
          productGroupRole: product.productGroupRole || (product.id === primaryProduct.id ? 'primary' : 'variant'),
          shopifyCreateEnabled: Boolean(enabled),
          shopifyEnabled: Boolean(enabled)
        });
        await onSaveProduct(payload);
        rememberSavedProduct(payload);
        savedProductIds.push(product.id);
      }

      if (enabled) {
        markPendingShopifySyncProducts(savedProductIds);
      } else {
        clearPendingShopifySyncProducts(savedProductIds);
      }

      setDraftRows((current) => {
        const next = { ...current };
        for (const product of group.products) {
          delete next[product.id];
        }
        return next;
      });

      onSaved?.();
    } catch (error) {
      console.error('failed to save shopify enabled', error);
      alert(`Shopify設定の保存に失敗しました: ${error?.message || error}`);
    } finally {
      setSavingKey('');
    }
  };

  const updateProductGroupShopifyDraft = (group, enabled) => {
    setDraftRows((current) => {
      const next = { ...current };

      for (const product of group.products || []) {
        const base = next[product.id] || { ...product };
        next[product.id] = {
          ...base,
          id: product.id,
          productGroupId: product.productGroupId,
          productGroupRole: product.productGroupRole,
          shopifyCreateEnabled: Boolean(enabled),
          shopifyEnabled: Boolean(enabled)
        };
      }

      return next;
    });
  };

  // 紐付け済み(掲載中)グループの「在庫同期」を商品単位でON/OFFする(即時保存)。
  // OFF中はPOS⇔Shopifyの在庫反映(販売/取消/在庫調整/棚卸し/同期時の初期反映/webhook取込)を
  // この商品だけスキップする(サーバ側でゲート)。掲載自体や商品情報の同期は止めない。
  const toggleGroupShopifyInventorySync = async (group, disableNext) => {
    const targets = (group.products || []).filter((product) => product.id);
    if (targets.length === 0 || savingKey) return;

    if (disableNext) {
      const ok = await appConfirm(
        `「${getGroupDisplayName(group)}」の在庫同期をOFFにします。\nPOSの在庫変動(販売・取消・在庫調整・棚卸し)をShopifyへ反映せず、Shopify側の在庫変動もPOSへ取り込みません。\nよろしいですか？`,
        { title: 'Shopify在庫同期', okLabel: 'OFFにする' }
      );
      if (!ok) return;
    }

    setSavingKey(`shopifyInv:${group.key}`);
    try {
      for (const product of targets) {
        await setDoc(
          doc(db, 'stores', storeId, 'products', product.id),
          { shopifyInventorySyncDisabled: Boolean(disableNext), updatedAt: serverTimestamp() },
          { merge: true }
        );
        rememberSavedProduct({ ...product, shopifyInventorySyncDisabled: Boolean(disableNext) });
      }
      onSaved?.();

      // ONに戻したときは現在庫を即 Shopify へ push(在庫連携ON=prodのみ で実反映。関数側でゲート)。
      // フラグ解除がFirestoreに反映された後に push されるよう、setDoc完了後に発火する。
      if (!disableNext) {
        const productIds = targets.map((product) => product.id);
        (async () => {
          try {
            const idToken = await getAuth().currentUser?.getIdToken?.();
            if (idToken) {
              await pushInventoryToShopify({ storeId, productIds, idToken });
            }
          } catch (pushError) {
            console.warn('failed to push inventory on sync re-enable', pushError);
          }
        })();
      }
    } catch (error) {
      alert(`在庫同期の切替に失敗しました: ${error?.message || error}`);
    } finally {
      setSavingKey('');
    }
  };


  const saveProductMasterChanges = async () => {
    if (hasNewProductDraft) {
      await saveNew();
    }

    if (editedProductRowCount > 0) {
      await saveEditedProductRows();
    }
  };

  const deleteProduct = async (product) => {
    if (!product?.id) return;
    if (!(await appConfirm(`${product.name || '商品'}を削除しますか？`, { okLabel: '削除する', tone: 'danger' }))) return;
    clearProductDraftState(product.id);

    await onDeleteProduct(product.id);
    onSaved?.();
  };

  const openStockInHistoryModal = async (product) => {
    setStockInHistoryModalRow(product);
    setStockInHistoryRecords([]);
    setStockInHistoryError('');
    setStockInHistoryLoading(true);

    try {
      // 入庫だけでなく販売・在庫調整・Shopify補正も含めた入出庫履歴を表示する。
      const records = await getProductInOutHistory(storeId, product.id);
      setStockInHistoryRecords(records);
    } catch (error) {
      console.error('failed to load in/out history', error);
      setStockInHistoryError('入出庫履歴の取得に失敗しました');
    } finally {
      setStockInHistoryLoading(false);
    }
  };

  const closeStockInHistoryModal = () => {
    setStockInHistoryModalRow(null);
    setStockInHistoryRecords([]);
    setStockInHistoryError('');
  };

  const openInventoryAdjustModal = async (product) => {
    setInventoryAdjustModalRow(product);
    setInventoryAdjustValue(String(Math.max(Number(product.inventoryQuantity ?? product.quantity ?? 0), 0)));
    setInventoryAdjustUnmanaged(Boolean(product.inventoryUnmanaged));
    setInventoryAdjustNote('');
    setInventoryAdjustHistoryRecords([]);
    setInventoryAdjustHistoryError('');
    setInventoryAdjustHistoryLoading(true);

    try {
      const records = await getProductInventoryAdjustmentHistory(storeId, product.id);
      setInventoryAdjustHistoryRecords(records);
    } catch (error) {
      console.error('failed to load inventory adjustment history', error);
      setInventoryAdjustHistoryError('在庫調整履歴の取得に失敗しました');
    } finally {
      setInventoryAdjustHistoryLoading(false);
    }
  };

  const closeInventoryAdjustModal = () => {
    if (inventoryAdjustSaving) return;
    setInventoryAdjustModalRow(null);
    setInventoryAdjustValue('');
    setInventoryAdjustUnmanaged(false);
    setInventoryAdjustNote('');
    setInventoryAdjustHistoryRecords([]);
    setInventoryAdjustHistoryError('');
  };

  const saveInventoryAdjustment = async () => {
    if (!inventoryAdjustModalRow?.id) return;

    const adjustedProductId = inventoryAdjustModalRow.id;
    const beforeUnmanaged = Boolean(inventoryAdjustModalRow.inventoryUnmanaged);
    const unmanaged = inventoryAdjustUnmanaged;
    const beforeQuantity = Math.max(Number(inventoryAdjustModalRow.inventoryQuantity ?? inventoryAdjustModalRow.quantity ?? 0), 0);
    const afterQuantity = Math.max(Number(inventoryAdjustValue || 0), 0);
    // 在庫管理をしない時は数量入力を無効化しているので数量変更は扱わない。
    const quantityChanged = !unmanaged && afterQuantity !== beforeQuantity;
    const flagChanged = unmanaged !== beforeUnmanaged;

    if (!quantityChanged && !flagChanged) {
      closeInventoryAdjustModal();
      return;
    }

    setInventoryAdjustSaving(true);

    try {
      if (flagChanged) {
        // 在庫管理フラグは商品docへ直接保存(数量変更なしでも保存できる)。
        await setDoc(
          doc(db, 'stores', storeId, 'products', adjustedProductId),
          { inventoryUnmanaged: unmanaged, updatedAt: serverTimestamp() },
          { merge: true }
        );
      }

      if (quantityChanged) {
        await adjustProductInventory(storeId, adjustedProductId, {
          quantity: afterQuantity,
          note: inventoryAdjustNote.trim()
        });

        // 手動在庫調整も Shopify へ push（在庫連携ON=prodのみ で実反映。サーバ側でゲート）。
        // ドリフト源を塞ぐため fire-and-forget。失敗しても在庫調整自体は成功扱い。
        (async () => {
          try {
            const idToken = await getAuth().currentUser?.getIdToken?.();
            await pushInventoryToShopify({ storeId, productIds: [adjustedProductId], idToken });
          } catch (pushError) {
            console.warn('failed to push adjusted inventory to Shopify', pushError);
          }
        })();
      }

      rememberSavedProduct({
        ...inventoryAdjustModalRow,
        inventoryUnmanaged: unmanaged,
        ...(quantityChanged ? { inventoryQuantity: afterQuantity, quantity: afterQuantity } : {})
      });

      // 行に編集中draftが残っていると表示はdraft優先(getDraft)のため、古い在庫数の
      // スナップショットが画面に残る。draftにも調整後の在庫を反映して表示を一致させる。
      setDraftRows((current) => {
        const draft = current[adjustedProductId];
        if (!draft) return current;
        return {
          ...current,
          [adjustedProductId]: {
            ...draft,
            inventoryUnmanaged: unmanaged,
            ...(quantityChanged ? { inventoryQuantity: afterQuantity, quantity: afterQuantity } : {})
          }
        };
      });

      onSaved?.();
      setInventoryAdjustSaving(false);
      closeInventoryAdjustModal(); // 保存後はモーダルを閉じる
      return;
    } catch (error) {
      console.error('failed to adjust inventory', error);
      window.alert('在庫調整に失敗しました');
    } finally {
      setInventoryAdjustSaving(false);
    }
  };

  const renderEditableRow = (row, options = {}) => {
    const isNew = options.isNew === true;
    const rowKey = options.rowKey || (isNew ? '__new__' : row.id);
    const update = isNew ? (options.onNewSkuChange || updateNewRow) : (patch) => updateDraft(row.id, patch);
    // バーコード適用: 半角化して反映。新規登録で店内(インストア)コード(先頭2のEAN-13)なら
    // ラベルボタンを自動でONにする(ユーザーが手動でOFFにするまで)。
    const applyBarcode = (value) => {
      const barcode = toHalfWidthCode(value);
      const patch = { barcode };
      if (isNew && isInstoreBarcode(barcode)) patch.labelEnabled = true;
      update(patch);
    };
    const isSaving = savingKey === rowKey;
    const registeredAtText = formatProductMasterDateTimeText(row.createdAt || row.created_at);
    const skuRowIndex = options.skuRowIndex ?? 0;

    // 税込プレビュー用の実効税率(カテゴリーグループ等の個別税率を継承)。
    // 新規の追加SKU行は分類を持たないため、新規ヘッダー(newRow)の分類を引き継ぐ。
    const taxContextDraft = isNew
      ? {
          categoryGroupId: row.categoryGroupId || newRow.categoryGroupId,
          categoryId: row.categoryId || newRow.categoryId,
          subCategoryId: row.subCategoryId || newRow.subCategoryId,
          taxRateType: row.taxRateType ?? newRow.taxRateType,
          taxRate: row.taxRate ?? newRow.taxRate
        }
      : row;
    const effectiveTaxRate = resolveInheritedTaxForDraft(taxContextDraft).rate;

    const skuGroupKey = options.skuGroupKey || 'new-entry';

    const registerSkuFieldRef = (fieldName) => (el) => {
      const key = `${skuGroupKey}:${skuRowIndex}:${fieldName}`;
      const productKey = row.id ? `product:${row.id}:${fieldName}` : null;

      if (el) {
        newEntrySkuFieldRefs.current[key] = el;
        if (productKey) newEntrySkuFieldRefs.current[productKey] = el;
      } else {
        delete newEntrySkuFieldRefs.current[key];
        if (productKey) delete newEntrySkuFieldRefs.current[productKey];
      }
    };

    const handleSkuFieldKeyDown = (fieldName) => (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();

      const nextEl = newEntrySkuFieldRefs.current[`${skuGroupKey}:${skuRowIndex + 1}:${fieldName}`];
      if (!nextEl) return;

      nextEl.focus();
      if (fieldName === 'sku') {
        const len = nextEl.value.length;
        nextEl.setSelectionRange(len, len);
      } else {
        nextEl.select();
      }
    };

    const handleSkuFieldFocus = (fieldName) => (event) => {
      if (fieldName === 'sku') {
        const len = event.target.value.length;
        event.target.setSelectionRange(len, len);
      } else {
        event.target.select();
      }
    };

    // バーコードリーダーの高速入力でも取りこぼさないよう、スキャン分はバッファして1回で確定する。
    // 手入力(低速)やEnterでのフォーカス移動は従来通り handleSkuFieldKeyDown に委ねる。
    const buildSkuScanKeyDown = (fieldName, applyValue) => {
      const stateKey = `${skuGroupKey}:${skuRowIndex}:${fieldName}`;
      const onManualEnter = handleSkuFieldKeyDown(fieldName);
      // ref アクセス・state生成は描画外(イベント発火時)で行う。state はキー単位で永続。
      return (event) => {
        const store = skuScanStatesRef.current;
        if (!store[stateKey]) store[stateKey] = createScannerBufferedState();
        createScannerBufferedKeyDown({
          state: store[stateKey],
          commit: applyValue,
          onManualEnter
        })(event);
      };
    };

    return (
      <div
        key={rowKey}
        ref={options.containerRef || null}
        className={classNames(
          options.embeddedNewGroup
            ? 'rounded-xl border border-transparent bg-transparent p-0'
            : 'rounded-xl border p-2 shadow-sm',
          !options.embeddedNewGroup && (
            isNew
              ? 'border-ui-100 bg-ui-50/60 shadow-sm'
              // 検索一致行は黄枠＋薄黄背景でハイライトする。
              : options.highlighted
                ? 'border-amber-400 bg-amber-50 ring-2 ring-amber-300'
                : 'border-gray-200 bg-white'
          )
        )}
      >
        {isNew && options.showNewHeader !== false && (
          <div className="mb-2 rounded-lg border border-ui-100 bg-white/95 px-3 py-2 shadow-sm">
            <div className="mb-2 border-b border-dashed border-ui-100 pb-2">
              <div className="flex flex-wrap items-start gap-2">
              <HangTagScanButton
                storeId={storeId}
                onExtracted={(f) => {
                  if (!f) return { filled: [], brand: null };
                  const patch = {};
                  const filled = [];
                  const fillIfEmpty = (key, val, label) => {
                    if (val == null) return;
                    const text = String(val).trim();
                    if (text && !String(row[key] ?? '').trim()) {
                      patch[key] = val;
                      if (label && !filled.includes(label)) filled.push(label);
                    }
                  };
                  fillIfEmpty('name', f.productName, '商品名');
                  fillIfEmpty('sku', f.productCode, '品番');
                  fillIfEmpty('productCode', f.productCode);
                  fillIfEmpty('colorName', f.colorName, 'カラー');
                  fillIfEmpty('size', f.size, 'サイズ');
                  if (f.barcode) fillIfEmpty('barcode', toHalfWidthCode(String(f.barcode)), 'バーコード');
                  // 税抜は印字があればそれ、無く税込があれば 税込÷1.1(四捨五入) で自動算出。
                  const derivedExcluded = f.priceTaxExcluded != null
                    ? f.priceTaxExcluded
                    : (f.priceTaxIncluded != null ? Math.round(Number(f.priceTaxIncluded) / 1.1) : null);
                  if (derivedExcluded != null && !String(row.priceTaxExcluded ?? '').trim()) {
                    patch.priceTaxExcluded = derivedExcluded;
                    filled.push('税抜売価');
                  }
                  if (Object.keys(patch).length) update(patch);

                  // ブランド自動マッチング: 抽出ブランド名を既存ブランドと突合(前後空白/大小無視)。
                  // 一致すれば選択、無ければ未登録として呼び出し側へ通知(人が新規作成)。
                  let brand = null;
                  const brandName = String(f.brand ?? '').trim();
                  if (brandName) {
                    const norm = (s) => String(s ?? '').trim().toLowerCase();
                    const matched = (brands || []).find((b) => norm(b.name) === norm(brandName));
                    if (matched && !row.brandId) {
                      update(buildNewProductBrandPatch(matched));
                      filled.push('ブランド');
                    }
                    brand = { name: brandName, matched: Boolean(matched) };
                  }

                  return { filled, brand };
                }}
              />
              <MobileHandoffQRButton storeId={storeId} />
              </div>
            </div>
            <div className="grid grid-cols-[minmax(540px,2.55fr)_minmax(360px,1.75fr)_300px] gap-2 xl:gap-2.5">
              <div className="min-w-0">
                <div className="grid grid-cols-[minmax(210px,1.2fr)_minmax(320px,1.8fr)] gap-2">
                  <div>
                    <ProductBrandModalSelect
                      value={row.brandId}
                      brands={brands}
                      suppliers={suppliers}
                      productSalesAreas={getSalesAreaOptions()}
                      onSaveBrand={onSaveBrand}
                      onSaveSupplier={onSaveSupplier}
                      onChange={(value, brand) => update(buildNewProductBrandPatch(brand))}
                      onSelected={() => {
                        requestAnimationFrame(() => {
                          newProductNameInputRef.current?.focus();
                        });
                      }}
                      compact
                    />
                  </div>

                  <div>
                    <FieldLabel>商品名</FieldLabel>
                    <TableTextInput
                      ref={newProductNameInputRef}
                      value={row.name}
                      onChange={(value) => update({ name: value })}
                      placeholder="商品名"
                      onKeyDown={(event) => {
                        if (event.key === 'Tab' && !event.shiftKey) {
                          event.preventDefault();
                          newProductClassificationRef.current?.openModal();
                        }
                      }}
                    />
                  </div>
                </div>

                <div className="mt-1.5 grid grid-cols-[minmax(210px,1.2fr)_minmax(320px,1.8fr)] gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={addNewSkuRow}
                      className="inline-flex h-8 min-w-[96px] flex-1 items-center justify-center rounded-lg bg-gray-900 px-2 text-xs font-black text-white transition hover:bg-gray-700"
                    >
                      +SKU追加
                    </button>

                    <div className="flex h-8 min-w-[58px] items-center justify-center rounded-lg bg-ui-50 px-2 text-xs font-black text-ui">
                      {newProductEntryCount.toLocaleString()} SKU
                    </div>
                  </div>

                  <div className="flex min-w-0 items-center justify-start">
                    <PillToggle
                      checked={row.labelEnabled}
                      onChange={(value) => update({ labelEnabled: value })}
                      onLabel="ラベル"
                      offLabel="ラベル"
                      className="!h-8 !min-w-[72px] !px-3 text-[11px]"
                    />
                    <span className="rounded-full bg-gray-100 px-2 py-1 text-[10px] font-black text-gray-500">
                      登録 {isNew ? '未登録' : registeredAtText}
                    </span>
                  </div>
                </div>
              </div>

              <div className="min-w-0">
                <ProductClassificationControl
                  ref={newProductClassificationRef}
                  value={row}
                  defaultSalesAreaName={getBrandDefaultSalesAreaName(row.brandId)}
                  // 分類(カテゴリー/グループ等)変更時は税率を inherit に戻し、新カテゴリー/グループの個別税率を継承させる。
                  onChange={(patch) => update({ ...patch, taxRateType: 'inherit' })}
                  onApply={() => {
                    requestAnimationFrame(() => {
                      newProductSkuInputRef.current?.focus();
                    });
                  }}
                  productSalesAreas={getSalesAreaOptions()}
                  productCategoryGroups={productCategoryGroups}
                  productCategories={productCategories}
                  productSubCategories={productSubCategories}
                />
              </div>

              <div className="grid h-[4.5rem] w-[300px] self-end grid-cols-3 grid-rows-2 gap-1 justify-self-end">
                <PillToggle
                  checked={Boolean(row.shopifyCreateEnabled || row.shopifyEnabled)}
                  onChange={(value) => update({
                    shopifyCreateEnabled: value,
                    shopifyEnabled: value
                  })}
                  onLabel="Shopify"
                  offLabel="Shopify"
                  className="!h-8 !min-w-0 !w-full !px-2 text-[10px]"
                  activeClassName="border border-gray-600 bg-gray-600 text-white shadow-sm shadow-gray-200"
                  inactiveClassName="border border-gray-300 bg-gray-200 text-gray-600 shadow-sm"
                />

                {['BASE', 'STORES', '楽天', 'Amazon'].map((label) => (
                  <div
                    key={`new-ec-placeholder-${label}`}
                    className="flex h-8 w-full min-w-0 cursor-default items-center justify-center truncate rounded-full border border-dashed border-gray-200 bg-white/60 px-2 text-[10px] font-black text-gray-300"
                    title={`${label}連携は保存後に利用できます`}
                  >
                    {label}
                  </div>
                ))}

                {/* 保存前の下書きを空に戻すだけなので赤にしない。行の削除(ゴミ箱)と取り違えないよう文字で示す */}
                <button
                  type="button"
                  onClick={clearNewProductEntry}
                  className="inline-flex h-8 w-full items-center justify-center gap-1 rounded-full border-2 border-gray-200 bg-white text-[11px] font-black text-gray-700 transition hover:border-gray-300 hover:bg-gray-50"
                  title="新規登録の入力をすべて空に戻します(保存済みの商品は消えません)"
                >
                  <X size={13} strokeWidth={2.6} />
                  入力をクリア
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="grid grid-cols-[minmax(120px,1fr)_minmax(172px,1.2fr)_72px_76px_92px_66px_74px_74px_84px_170px_72px_96px_44px] gap-2">
          <div>
            <FieldLabel>品番</FieldLabel>
            <TableTextInput
              ref={(el) => {
                registerSkuFieldRef('sku')(el);
                if (isNew && skuRowIndex === 0) {
                  newProductSkuInputRef.current = el;
                }
              }}
              value={row.sku || row.productCode}
              onChange={(value) => {
                const code = normalizeScannedCode(value);
                update({ sku: code, productCode: code });
              }}
              onKeyDown={handleSkuFieldKeyDown('sku')}
              onFocus={handleSkuFieldFocus('sku')}
              placeholder="品番"
            />
            <FieldHint align="left">品番</FieldHint>
          </div>

          <div>
            <FieldLabel>バーコード</FieldLabel>
            <TableTextInput
              ref={registerSkuFieldRef('barcode')}
              value={row.barcode}
              // バーコードは常に半角化して保存する。Windows等で日本語IME(全角)を経由して
              // 入力されても、実バーコード(半角ASCII)と一致する正しい値で保存するため。
              onChange={(value) => applyBarcode(value)}
              onKeyDown={buildSkuScanKeyDown('barcode', (value) => applyBarcode(value))}
              onFocus={handleSkuFieldFocus('barcode')}
              // Windows日本語IMEの変換が前回値に追記され「ずらずら長い数字」になるのを防ぐ。
              // 変換開始時に窓を空にし、変換結果が追記でなく置換で入るようにする。
              onCompositionStart={() => update({ barcode: '' })}
              placeholder="バーコード"
              inputMode="numeric"
              leftButton={(
                <button
                  type="button"
                  title="店内(インストア)コードを発行"
                  onClick={async () => {
                    if (!storeId) return;
                    try {
                      const code = await issueInstoreBarcode(storeId);
                      applyBarcode(code);
                    } catch (error) {
                      alert(`インストアコードの発行に失敗しました: ${error?.message || error}`);
                    }
                  }}
                  className="h-7 rounded-md bg-gray-900 px-2 text-[11px] font-black text-white shadow-sm transition hover:bg-gray-800 active:scale-95"
                >
                  発行
                </button>
              )}
            />
            <FieldHint align="left">バーコード</FieldHint>
          </div>

          <div>
            <FieldLabel>サイズ</FieldLabel>
            <TableTextInput
              ref={registerSkuFieldRef('size')}
              value={row.size}
              onChange={(value) => update({ size: value })}
              onKeyDown={handleSkuFieldKeyDown('size')}
              onFocus={handleSkuFieldFocus('size')}
              placeholder="サイズ"
            />
            <FieldHint>サイズ</FieldHint>
          </div>

          <div>
            <FieldLabel>色</FieldLabel>
            <TableTextInput
              ref={registerSkuFieldRef('colorName')}
              value={row.colorName}
              onChange={(value) => update({ colorName: value })}
              onKeyDown={handleSkuFieldKeyDown('colorName')}
              onFocus={handleSkuFieldFocus('colorName')}
              placeholder="色"
            />
            <FieldHint>色</FieldHint>
          </div>

          <div>
            <FieldLabel>税抜売価</FieldLabel>
            <TableTextInput
              ref={registerSkuFieldRef('priceTaxExcluded')}
              type="number"
              value={row.priceTaxExcluded}
              onChange={(value) => update({ priceTaxExcluded: value })}
              onKeyDown={handleSkuFieldKeyDown('priceTaxExcluded')}
              onFocus={handleSkuFieldFocus('priceTaxExcluded')}
              placeholder="税抜売価"
              className="text-right"
            />
            <div className="mt-1 text-right text-[11px] font-bold text-gray-500">
              税込 {Number(calculateProductMasterTaxIncludedPrice(row.priceTaxExcluded, effectiveTaxRate) || 0).toLocaleString()}
            </div>
          </div>

          <div>
            <FieldLabel>LOT</FieldLabel>
            <TableTextInput
              ref={registerSkuFieldRef('orderLot')}
              type="number"
              value={row.orderLot ?? row.reorderLot ?? ''}
              onChange={(value) => update({ orderLot: value, reorderLot: value })}
              onKeyDown={handleSkuFieldKeyDown('orderLot')}
              onFocus={handleSkuFieldFocus('orderLot')}
              placeholder="LOT"
              className="text-right"
            />
            <FieldHint align="right">LOT</FieldHint>
          </div>

          <div>
            <FieldLabel>発注点</FieldLabel>
            <TableTextInput
              ref={registerSkuFieldRef('reorderPoint')}
              type="number"
              value={row.reorderPoint}
              onChange={(value) => update({ reorderPoint: value })}
              onKeyDown={handleSkuFieldKeyDown('reorderPoint')}
              onFocus={handleSkuFieldFocus('reorderPoint')}
              placeholder="発注点"
              className="text-right"
            />
            <FieldHint align="right">発注点</FieldHint>
          </div>

          <div>
            <FieldLabel>発注数</FieldLabel>
            <TableTextInput
              ref={registerSkuFieldRef('reorderQuantity')}
              type="number"
              value={row.reorderQuantity}
              onChange={(value) => update({ reorderQuantity: value })}
              onKeyDown={handleSkuFieldKeyDown('reorderQuantity')}
              onFocus={handleSkuFieldFocus('reorderQuantity')}
              placeholder="発注数"
              className="text-right"
            />
            <FieldHint align="right">発注数</FieldHint>
          </div>

          <div>
            <FieldLabel>在庫数</FieldLabel>
            <button
              type="button"
              onClick={() => openInventoryAdjustModal(row)}
              disabled={isNew}
              className={`flex h-9 w-full items-center justify-end rounded-lg border border-gray-200 px-2 text-sm font-black transition disabled:cursor-not-allowed disabled:opacity-50 ${
                row.inventoryUnmanaged
                  ? 'bg-gray-100 text-gray-500 hover:bg-gray-200'
                  : 'bg-ui-50 text-ui hover:bg-ui-50'
              }`}
              title={row.inventoryUnmanaged ? '在庫管理をしない(調整で変更可)' : '在庫調整'}
            >
              {row.inventoryUnmanaged ? '管理外' : Number(row.inventoryQuantity ?? row.quantity ?? 0).toLocaleString()}
            </button>
            <FieldHint align="right">在庫数</FieldHint>
          </div>

          <div>
            <FieldLabel>入出庫履歴</FieldLabel>
            <button
              type="button"
              onClick={() => openStockInHistoryModal(row)}
              disabled={isNew}
              className="inline-flex h-9 w-full items-center justify-center rounded-lg bg-gray-100 px-2 text-[11px] font-black text-gray-600 transition hover:bg-gray-200 disabled:cursor-not-allowed disabled:opacity-50"
              title="入出庫履歴を表示"
            >
              {Number(row.lastStockInQuantity || 0) > 0
                ? `入庫: ${Number(row.lastStockInQuantity).toLocaleString()} (${formatDateText(row.lastStockInAt)})`
                : '入庫: 未登録'}
            </button>
            <FieldHint>入出庫履歴</FieldHint>
          </div>

          <div>
            <FieldLabel>入庫数</FieldLabel>
            <TableTextInput
              ref={registerSkuFieldRef('stockInQuantityDraft')}
              type="number"
              value={row.stockInQuantityDraft || ''}
              onChange={(value) => update({ stockInQuantityDraft: value })}
              onKeyDown={handleSkuFieldKeyDown('stockInQuantityDraft')}
              onFocus={handleSkuFieldFocus('stockInQuantityDraft')}
              placeholder="数"
              className="text-right"
            />
            <FieldHint align="right">入庫数</FieldHint>
          </div>

          <div>
            <FieldLabel>ラベル</FieldLabel>
            <div className="flex h-9 items-center justify-center">
              <button
                type="button"
                onClick={() => openLabelQtyModal(row)}
                disabled={isNew}
                className="inline-flex h-8 items-center justify-center gap-1 rounded-md bg-gray-100 px-2 text-[11px] font-black text-gray-600 transition hover:bg-gray-200 disabled:cursor-not-allowed disabled:opacity-50"
                title="バーコードラベルを印刷"
              >
                <Barcode size={13} />
                印刷
              </button>
            </div>
            <FieldHint>ラベル</FieldHint>
          </div>

          <div className="flex h-9 items-center justify-center">
            <FieldLabel>削除</FieldLabel>
            {isNew ? (
              <button
                type="button"
                onClick={options.onRemoveNewSku || clearNewProductEntry}
                className="inline-flex h-8 w-8 items-center justify-center rounded-md bg-red-50 text-red-500 transition hover:bg-red-100"
                title={options.onRemoveNewSku ? 'この新規SKU行を削除' : '新規入力をクリア'}
              >
                <Trash2 size={13} />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => deleteProduct(row)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-md bg-red-50 text-red-500 transition hover:bg-red-100"
                title="削除"
              >
                <Trash2 size={13} />
              </button>
            )}
          </div>
        </div>

      </div>
    );
  };

  useEffect(() => {
    if (showNewProductEntry) {
      setNewProductEntryMounted(true);
      return undefined;
    }

    const timeoutId = window.setTimeout(() => {
      setNewProductEntryMounted(false);
    }, 180);

    return () => window.clearTimeout(timeoutId);
  }, [showNewProductEntry]);

  const newProductEntryExiting = newProductEntryMounted && !showNewProductEntry;

  const productMasterActionToastVisible = hasNewProductDraft || editedProductRowCount > 0 || shopifySyncTargetGroupCount > 0;

  useEffect(() => {
    if (productMasterActionToastVisible) {
      setProductMasterActionToastMounted(true);
      return undefined;
    }

    const timeoutId = window.setTimeout(() => {
      setProductMasterActionToastMounted(false);
    }, 180);

    return () => window.clearTimeout(timeoutId);
  }, [productMasterActionToastVisible]);

  const productMasterActionToastExiting = productMasterActionToastMounted && !productMasterActionToastVisible;

  const productMasterActionToast = (
    typeof document !== 'undefined' && productMasterActionToastMounted
      ? createPortal((
        <>
          <style>{`
            @keyframes productMasterActionToastSlideUp {
              from {
                opacity: 0;
                transform: translateY(110%);
              }
              to {
                opacity: 1;
                transform: translateY(0);
              }
            }

            @keyframes productMasterActionToastSlideDown {
              from {
                opacity: 1;
                transform: translateY(0);
              }
              to {
                opacity: 0;
                transform: translateY(110%);
              }
            }
          `}</style>
          <div
            className="fixed bottom-0 right-6 z-[9999] flex max-w-[calc(100vw-3rem)] items-center gap-3 rounded-t-2xl rounded-b-none border border-b-0 border-gray-200 bg-white/95 px-5 pt-4 pb-7 shadow-2xl shadow-gray-300/60 backdrop-blur"
            style={{
              animation: productMasterActionToastExiting
                ? 'productMasterActionToastSlideDown 180ms ease-in forwards'
                : 'productMasterActionToastSlideUp 180ms ease-out'
            }}
          >
          <div className="min-w-0 pr-2">
            <div className="text-sm font-black text-gray-900">
              {hasNewProductDraft || editedProductRowCount > 0 ? '未保存の変更があります' : 'Shopify同期対象があります'}
            </div>
            <div className="mt-1 text-xs font-bold text-gray-500">
              {hasNewProductDraft || editedProductRowCount > 0
                ? `新規 ${newProductEntryCount}件 / 更新 ${productFieldEditedRowCount}件 / 入庫 ${stockInTargetRows.length}件`
                : `Shopify同期 ${shopifySyncTargetGroupCount}件`}
            </div>
          </div>

          {(hasNewProductDraft || editedProductRowCount > 0) && (
            <button
              type="button"
              onClick={saveProductMasterChanges}
              disabled={productMasterBulkSaving || shopifyBulkSyncing || shopifySyncingGroupId !== null}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-gray-900 px-4 text-sm font-black text-white shadow-sm transition hover:bg-gray-800 disabled:cursor-not-allowed disabled:opacity-50"
              title={`新規 ${newProductEntryCount}件 / 更新 ${productFieldEditedRowCount}件 / 入庫 ${stockInTargetRows.length}件`}
            >
              {productMasterBulkSaving ? <LoadingSpinner size={14} /> : null}
              更新
            </button>
          )}

          {shopifySyncTargetGroupCount > 0 && (
            <button
              type="button"
              onClick={syncEditedShopifyGroups}
              disabled={shopifyBulkSyncing || shopifySyncingGroupId !== null}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-gray-900 px-4 text-sm font-black text-white shadow-sm transition hover:bg-gray-700 disabled:cursor-not-allowed disabled:opacity-50"
              title={`Shopify同期対象 ${shopifySyncTargetGroupCount}件 / 下書き作成 ${editedShopifyGroups.length}件 / 更新 ${editedSyncedShopifyGroups.length}件`}
            >
              {shopifyBulkSyncing ? <LoadingSpinner size={14} /> : null}
              Shopify同期
              {shopifySyncTargetGroupCount > 0 ? `(${shopifySyncTargetGroupCount})` : ''}
            </button>
          )}
          </div>
        </>
      ), document.body)
      : null
  );

  const stockInHistoryModalNode = (
    typeof document !== 'undefined' && stockInHistoryModalRow
      ? createPortal((
        <div className="fixed inset-0 z-[9999] flex items-start justify-center bg-gray-900/55 px-5 pb-5 pt-20 backdrop-blur-sm">
          <div className="flex h-[min(640px,calc(100vh-7rem))] w-full max-w-xl flex-col overflow-hidden rounded-[2rem] bg-white shadow-2xl">
            <div className="shrink-0 border-b border-gray-100 bg-gray-50 px-6 py-5">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h3 className="mt-1 text-xl font-black tracking-tight text-gray-900">
                    入出庫履歴
                  </h3>
                  <p className="mt-1 text-xs font-bold text-gray-500">
                    {stockInHistoryModalRow.name || stockInHistoryModalRow.productGroupName || stockInHistoryModalRow.sku || stockInHistoryModalRow.id}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={closeStockInHistoryModal}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-white text-gray-500 shadow-sm transition hover:text-gray-700"
                  aria-label="閉じる"
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-4">
              {stockInHistoryLoading ? (
                <div className="flex items-center justify-center py-10">
                  <LoadingSpinner size={20} />
                </div>
              ) : stockInHistoryError ? (
                <p className="py-10 text-center text-sm font-bold text-red-500">{stockInHistoryError}</p>
              ) : stockInHistoryRecords.length === 0 ? (
                <p className="py-10 text-center text-sm font-bold text-gray-500">入出庫履歴はありません</p>
              ) : (
                <div className="space-y-2">
                  {stockInHistoryRecords.map((record) => {
                    const typeMeta = getStockMovementTypeMeta(record.type);
                    // 販売は before/after を持たない(increment減算)ため、ある時だけ在庫遷移を出す。
                    const hasBeforeAfter = record.beforeQuantity !== undefined && record.beforeQuantity !== null
                      && record.afterQuantity !== undefined && record.afterQuantity !== null;

                    return (
                      <div key={record.id} className="rounded-xl border border-gray-100 bg-gray-50 px-4 py-3">
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className={`shrink-0 rounded-md px-2 py-0.5 text-[10px] font-black ${typeMeta.badgeClass}`}>
                              {typeMeta.label}
                            </span>
                            <span className="truncate text-sm font-black text-gray-900">
                              {formatProductMasterDateTimeText(record.createdAt)}
                            </span>
                          </div>
                          <span className={`shrink-0 text-sm font-black ${typeMeta.amountClass}`}>
                            {formatSignedQuantityText(record.quantity)}
                          </span>
                        </div>
                        <div className="mt-1 text-xs font-bold text-gray-500">
                          {hasBeforeAfter
                            ? `在庫: ${Number(record.beforeQuantity).toLocaleString()} → ${Number(record.afterQuantity).toLocaleString()}`
                            : (record.registerId ? `レジ: ${record.registerId}` : '')}
                          {record.note ? `${hasBeforeAfter || record.registerId ? ' / ' : ''}${record.note}` : ''}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      ), document.body)
      : null
  );

  const inventoryAdjustModalNode = (
    typeof document !== 'undefined' && inventoryAdjustModalRow
      ? createPortal((
        <div className="fixed inset-0 z-[9999] flex items-start justify-center bg-gray-900/55 px-5 pb-5 pt-20 backdrop-blur-sm">
          <div className="flex h-[min(720px,calc(100vh-7rem))] w-full max-w-xl flex-col overflow-hidden rounded-[2rem] bg-white shadow-2xl">
            <div className="shrink-0 border-b border-gray-100 bg-gray-50 px-6 py-5">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h3 className="mt-1 text-xl font-black tracking-tight text-gray-900">
                    在庫調整
                  </h3>
                  <p className="mt-1 text-xs font-bold text-gray-500">
                    {inventoryAdjustModalRow.name || inventoryAdjustModalRow.productGroupName || inventoryAdjustModalRow.sku || inventoryAdjustModalRow.id}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={closeInventoryAdjustModal}
                  disabled={inventoryAdjustSaving}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-white text-gray-500 shadow-sm transition hover:text-gray-700 disabled:cursor-not-allowed disabled:opacity-50"
                  aria-label="閉じる"
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-4">
              <div className="rounded-xl border border-gray-100 bg-gray-50 px-4 py-4">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-xs font-bold text-gray-500">現在の在庫数</p>
                    <p className="mt-1 text-2xl font-black text-gray-900">
                      {inventoryAdjustUnmanaged
                        ? <span className="text-gray-500">管理外</span>
                        : Number(inventoryAdjustModalRow.inventoryQuantity ?? inventoryAdjustModalRow.quantity ?? 0).toLocaleString()}
                    </p>
                  </div>

                  <div className="flex flex-col items-end gap-1">
                    <label className="text-xs font-bold text-gray-500">修正後の在庫数</label>
                    <input
                      type="number"
                      value={inventoryAdjustUnmanaged ? '' : inventoryAdjustValue}
                      onChange={(event) => setInventoryAdjustValue(event.target.value)}
                      disabled={inventoryAdjustUnmanaged}
                      placeholder={inventoryAdjustUnmanaged ? '管理外' : ''}
                      className="h-11 w-32 rounded-xl border-2 border-gray-200 bg-white px-3 text-right text-lg font-black text-gray-900 outline-none focus:border-ui disabled:cursor-not-allowed disabled:bg-gray-100 disabled:text-gray-400"
                    />
                  </div>
                </div>

                {/* 在庫管理をしない: サービス/手数料等。ON=販売しても在庫を減らさず固定。 */}
                <label className="mt-3 flex cursor-pointer items-start gap-2 rounded-xl border border-gray-200 bg-white px-3 py-2.5">
                  <input
                    type="checkbox"
                    checked={inventoryAdjustUnmanaged}
                    onChange={(event) => setInventoryAdjustUnmanaged(event.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-ui"
                  />
                  <span className="min-w-0">
                    <span className="block text-sm font-black text-gray-800">在庫管理をしない</span>
                    <span className="mt-0.5 block text-[11px] font-bold text-gray-500">
                      サービス・ラッピング手数料など。販売しても在庫が減りません（在庫は固定）。
                    </span>
                  </span>
                </label>

                <div className="mt-3">
                  <label className="text-xs font-bold text-gray-500">メモ(任意)</label>
                  <input
                    type="text"
                    value={inventoryAdjustNote}
                    onChange={(event) => setInventoryAdjustNote(event.target.value)}
                    placeholder="調整理由など"
                    className="mt-1 h-10 w-full rounded-xl border-2 border-gray-200 bg-white px-3 text-sm font-bold text-gray-700 outline-none focus:border-ui"
                  />
                </div>

                <div className="mt-4 flex justify-end">
                  <button
                    type="button"
                    onClick={saveInventoryAdjustment}
                    disabled={inventoryAdjustSaving}
                    className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-gray-900 px-5 text-sm font-black text-white shadow-sm transition hover:bg-gray-800 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {inventoryAdjustSaving ? <LoadingSpinner size={14} /> : null}
                    保存
                  </button>
                </div>
              </div>

              <div className="mt-5">
                <p className="text-xs font-black uppercase tracking-[0.2em] text-gray-500">履歴</p>

                {inventoryAdjustHistoryLoading ? (
                  <div className="flex items-center justify-center py-10">
                    <LoadingSpinner size={20} />
                  </div>
                ) : inventoryAdjustHistoryError ? (
                  <p className="py-10 text-center text-sm font-bold text-red-500">{inventoryAdjustHistoryError}</p>
                ) : inventoryAdjustHistoryRecords.length === 0 ? (
                  <p className="py-10 text-center text-sm font-bold text-gray-500">在庫調整履歴はありません</p>
                ) : (
                  <div className="mt-2 space-y-2">
                    {inventoryAdjustHistoryRecords.map((record) => (
                      <div key={record.id} className="rounded-xl border border-gray-100 bg-gray-50 px-4 py-3">
                        <div className="flex items-center justify-between">
                          <span className="text-sm font-black text-gray-900">
                            {formatProductMasterDateTimeText(record.createdAt)}
                          </span>
                          <span className="text-sm font-black text-gray-700">
                            {Number(record.beforeQuantity || 0).toLocaleString()} → {Number(record.afterQuantity || 0).toLocaleString()}
                          </span>
                        </div>
                        {record.note ? (
                          <div className="mt-1 text-xs font-bold text-gray-500">{record.note}</div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      ), document.body)
      : null
  );

  // 手動ラベル印刷: 枚数選択モーダル(枚数だけ)
  const labelQtyModalNode = (
    typeof document !== 'undefined' && labelQtyModalProduct
      ? createPortal((
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-gray-900/55 px-5 py-10 backdrop-blur-sm">
          <div className="w-full max-w-sm overflow-hidden rounded-[2rem] bg-white shadow-2xl">
            <div className="border-b border-gray-100 bg-gray-50 px-6 py-5">
              <h3 className="mt-1 text-xl font-black tracking-tight text-gray-900">ラベル印刷</h3>
              <p className="mt-1 truncate text-xs font-bold text-gray-500">
                {labelQtyModalProduct.name || labelQtyModalProduct.productGroupName || labelQtyModalProduct.sku || labelQtyModalProduct.id}
              </p>
              <p className="mt-0.5 font-mono text-[11px] font-bold text-gray-500">
                {String(resolveBarcodeData(labelQtyModalProduct) || '')}
              </p>
            </div>

            <div className="px-6 py-6">
              <label className="block text-center">
                <span className="mb-2 block text-xs font-black uppercase tracking-wider text-gray-500">印刷枚数</span>
                <div className="flex items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={() => setLabelQtyValue((value) => Math.max(1, Number(value || 1) - 1))}
                    disabled={labelBusy}
                    className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gray-100 text-2xl font-black text-gray-600 transition hover:bg-gray-200 disabled:opacity-50"
                  >
                    −
                  </button>
                  <input
                    type="number"
                    min={1}
                    max={999}
                    value={labelQtyValue}
                    onChange={(event) => setLabelQtyValue(event.target.value)}
                    disabled={labelBusy}
                    className="h-14 w-24 rounded-2xl border-2 border-gray-200 bg-white text-center text-2xl font-black text-gray-900 outline-none focus:border-ui disabled:opacity-50"
                  />
                  <button
                    type="button"
                    onClick={() => setLabelQtyValue((value) => Math.min(999, Number(value || 1) + 1))}
                    disabled={labelBusy}
                    className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gray-100 text-2xl font-black text-gray-600 transition hover:bg-gray-200 disabled:opacity-50"
                  >
                    ＋
                  </button>
                </div>
              </label>
            </div>

            <div className="flex gap-2 border-t border-gray-100 px-6 py-4">
              <button
                type="button"
                onClick={closeLabelQtyModal}
                disabled={labelBusy}
                className="h-12 flex-1 rounded-2xl border-2 border-gray-200 bg-white text-sm font-black text-gray-500 transition hover:bg-gray-50 disabled:opacity-50"
              >
                キャンセル
              </button>
              <button
                type="button"
                onClick={confirmLabelQtyPrint}
                disabled={labelBusy}
                className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-2xl bg-gray-900 text-sm font-black text-white transition hover:bg-black disabled:opacity-60"
              >
                {labelBusy ? <LoadingSpinner size={16} /> : <Barcode size={16} />}
                印刷する
              </button>
            </div>
          </div>
        </div>
      ), document.body)
      : null
  );

  // ラベル印刷失敗ダイアログ: プリンター接続を促し、再試行/キャンセル
  const labelErrorModalNode = (
    typeof document !== 'undefined' && labelErrorItems
      ? createPortal((
        <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-gray-900/60 px-5 py-10 backdrop-blur-sm">
          <div className="w-full max-w-sm overflow-hidden rounded-[2rem] bg-white shadow-2xl">
            <div className="px-6 py-6 text-center">
              <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-red-50 text-red-500">
                <Barcode size={22} />
              </div>
              <h3 className="text-lg font-black tracking-tight text-gray-900">プリンターを接続してください</h3>
              <p className="mt-2 text-sm font-bold leading-relaxed text-gray-500">
                ラベルプリンターに接続できませんでした。プリンターの電源・LAN接続・印刷ブリッジ・IP設定を確認してから、もう一度印刷してください。
              </p>
              <p className="mt-2 text-xs font-bold text-gray-500">
                対象: {labelErrorItems.reduce((sum, item) => sum + Number(item.copies || 1), 0)} 枚
              </p>
            </div>
            <div className="flex gap-2 border-t border-gray-100 px-6 py-4">
              <button
                type="button"
                onClick={cancelLabelError}
                disabled={labelBusy}
                className="h-12 flex-1 rounded-2xl border-2 border-gray-200 bg-white text-sm font-black text-gray-500 transition hover:bg-gray-50 disabled:opacity-50"
              >
                キャンセル
              </button>
              <button
                type="button"
                onClick={retryLabelPrint}
                disabled={labelBusy}
                className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-2xl bg-gray-900 text-sm font-black text-white transition hover:bg-black disabled:opacity-60"
              >
                {labelBusy ? <LoadingSpinner size={16} /> : <Barcode size={16} />}
                印刷する
              </button>
            </div>
          </div>
        </div>
      ), document.body)
      : null
  );

  return (
    <section ref={productMasterSectionRef} className="rounded-[2rem] border border-gray-100 bg-white shadow-sm xl:min-h-[calc(100vh-13rem)]">
      {productMasterActionToast}
      {stockInHistoryModalNode}
      {inventoryAdjustModalNode}
      {labelQtyModalNode}
      {labelErrorModalNode}
      <LabelPrintQueueRunner storeId={storeId} labelPrinterSettings={labelPrinterSettings} />
      {/* 見出し=全設定画面共通の帯(SettingsCard と同じ形)。スクロールしても上に残す */}
      <div className="sticky top-0 z-20 rounded-t-[2rem] bg-white">
      <div className="flex min-h-24 flex-wrap items-center justify-between gap-4 rounded-t-[2rem] border-b bg-ui-50/50 px-8 py-4">
        <div className="flex min-w-0 items-center gap-5">
          <div className="shrink-0 rounded-2xl bg-gray-900 p-3 text-white">
            <Package size={24} strokeWidth={2.5} />
          </div>
          <div className="min-w-0">
          <h3 className="text-xl font-black leading-tight tracking-tight text-gray-900">商品マスター</h3>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-black tracking-[0.12em] text-gray-500">
            <span>SKU行で品番・バーコード・サイズ・価格を編集</span>
            <span className="inline-flex items-center gap-1">
              <span className="text-[10px] font-black text-gray-500">カーソル移動</span>
              <span className="rounded-md border border-ui-100 bg-ui-50 px-1.5 py-0.5 text-[10px] font-black text-ui">Tab →</span>
              <span className="rounded-md border border-ui-100 bg-ui-50 px-1.5 py-0.5 text-[10px] font-black text-ui">Enter ↓</span>
            </span>
          </p>
          </div>
        </div>

        <div className="ml-auto flex items-center gap-2">{/* 折り返しても右寄せ */}
          {(hasDeficientProducts || deficiencyMode) && (
            <button
              type="button"
              onClick={toggleDeficiencyMode}
              title="ブランド・売り場・分類グループ(税)が未設定の商品だけを表示します"
              className={classNames(
                'inline-flex h-10 items-center justify-center gap-2 rounded-2xl px-4 text-sm font-black shadow-sm transition',
                deficiencyMode
                  ? 'bg-amber-600 text-white hover:bg-amber-700' // 要修正=注意(アンバー)。赤は取り消せない操作だけ
                  : 'bg-amber-50 text-amber-800 ring-1 ring-amber-200 hover:bg-amber-100'
              )}
            >
              <AlertTriangle size={16} strokeWidth={2.6} />
              {deficiencyLoading
                ? '抽出中…'
                : deficiencyMode
                  ? `要修正 解除（${deficientProducts.length.toLocaleString()}）`
                  : '要修正商品'}
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              const opening = !showNewProductEntry;
              setShowNewProductEntry(opening);
              if (!opening) return;
              // 描画後に先頭(入力欄)へ移動。入力はブランド→商品名の順なのでカーソルは置かない
              window.requestAnimationFrame(() => {
                productMasterSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              });
            }}
            className={classNames(
              'inline-flex h-10 items-center justify-center gap-2 rounded-2xl px-4 text-sm font-black shadow-sm transition',
              showNewProductEntry
                ? 'bg-ui text-white shadow-gray-200/70 hover:bg-ui'
                : 'bg-gray-900 text-white shadow-gray-200/70 hover:bg-gray-800'
            )}
          >
            {showNewProductEntry ? <ChevronUp size={17} strokeWidth={2.6} /> : <ChevronDown size={17} strokeWidth={2.6} />}
            {showNewProductEntry ? '閉じる' : '新規登録'}
          </button>
        </div>
      </div>
      </div>
      {activeStocktake && (
        <div className="border-b border-amber-200 bg-amber-50 px-5 py-3">
          <div className="flex items-start gap-2">
            <Package size={16} strokeWidth={2.6} className="mt-0.5 shrink-0 text-amber-600" />
            <p className="text-xs font-bold leading-relaxed text-amber-800">
              棚卸し中です。入庫は live 在庫ではなく<strong className="font-black">棚卸しカウント</strong>に反映されます。
              <br />
              新規商品は入庫数がそのまま店頭の確定在庫になります。既存商品で店頭が未確定の場合は数量を加算せず「数え直しリスト」に載ります。
            </p>
          </div>

          {(() => {
            const inStock = Number(stocktakeProgress.inStock ?? 0);
            const counted = Number(stocktakeProgress.counted ?? 0);
            const loading = stocktakeProgress.inStock === null;
            const pct = inStock > 0 ? Math.min(100, Math.round((counted / inStock) * 100)) : 0;
            return (
              <div className="mt-3 rounded-xl border border-amber-200 bg-white/70 px-3 py-2.5">
                <div className="mb-1.5 flex items-baseline justify-between gap-2">
                  <span className="text-[11px] font-black tracking-wide text-amber-700">棚卸し進捗</span>
                  <span className="text-[11px] font-bold text-amber-700">
                    {loading
                      ? '集計中...'
                      : <>在庫あり <strong className="font-black tabular-nums">{inStock.toLocaleString()}</strong> 点中 <strong className="font-black tabular-nums">{counted.toLocaleString()}</strong> 点カウント済み（<span className="tabular-nums">{pct}%</span>）</>}
                  </span>
                </div>
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-amber-100">
                  <div
                    className="h-full rounded-full bg-amber-500 transition-all duration-500"
                    style={{ width: `${loading ? 0 : pct}%` }}
                  />
                </div>
              </div>
            );
          })()}
        </div>
      )}
      <div className="overflow-x-auto bg-ui-50/60 px-4 py-3 xl:px-5">
        <div className="min-w-[1420px] space-y-3 2xl:min-w-0">
          {newProductEntryMounted && (
            <div
              className="overflow-hidden rounded-2xl border-2 border-ui bg-ui-50 p-2 shadow-sm" /* 新規=スチールブルーの枠＋見出しで既存の行と区別 */
              style={{
                animation: newProductEntryExiting
                  ? 'productMasterNewEntrySlideUp 180ms ease-in forwards'
                  : 'productMasterNewEntrySlideDown 180ms ease-out'
              }}
            >
              <style>{`
                @keyframes productMasterNewEntrySlideDown {
                  from {
                    opacity: 0;
                    transform: translateY(-12px);
                    max-height: 0;
                  }
                  to {
                    opacity: 1;
                    transform: translateY(0);
                    max-height: 720px;
                  }
                }

                @keyframes productMasterNewEntrySlideUp {
                  from {
                    opacity: 1;
                    transform: translateY(0);
                    max-height: 720px;
                  }
                  to {
                    opacity: 0;
                    transform: translateY(-12px);
                    max-height: 0;
                  }
                }
              `}</style>
              <div className="mb-2 flex items-center gap-2 px-1 pt-0.5">
                <span className="inline-flex h-6 items-center rounded-full bg-ui px-3 text-[11px] font-black text-white">新規登録</span>
                <span className="text-[11px] font-bold text-ui">ブランド → 商品名 → SKUの順に入力して登録します</span>
              </div>
              {renderEditableRow(newRow, {
                isNew: true,
                embeddedNewGroup: true
              })}

            {newSkuRows.length > 0 && (
              <div className="mt-2 space-y-2 border-t border-ui-100 pt-2">
                {newSkuRows.map((row, index) => renderEditableRow(
                  {
                    ...newRow,
                    ...row,
                    name: newRow.name,
                    brandId: newRow.brandId,
                    brandName: newRow.brandName,
                    labelEnabled: newRow.labelEnabled,
                    salesAreaId: newRow.salesAreaId,
                    categoryGroupId: newRow.categoryGroupId,
                    categoryId: newRow.categoryId,
                    subCategoryId: newRow.subCategoryId
                  },
                  {
                    isNew: true,
                    embeddedNewGroup: true,
                    skuRowIndex: index + 1,
                    rowKey: row.id || `__new_sku_${index}`,
                    onNewSkuChange: (patch) => updateNewSkuRow(index, patch),
                    onRemoveNewSku: () => removeNewSkuRow(index),
                    showNewHeader: false
                  }
                ))}
              </div>
            )}
            </div>
          )}

          {effectiveProducts.length > 0 && visibleProductGroups.map((group) => (
            <div key={group.key} className="overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-sm">
              <div className="border-b border-gray-100 bg-gray-50 px-3 py-2">
                {deficiencyMode && (() => {
                  const primary = group.products.find((product) => product.productGroupRole === 'primary') || group.products[0];
                  const defs = getProductDeficiencies(getDraft(primary) || primary || {});
                  if (defs.length === 0) return null;
                  return (
                    <div className="mb-2 flex flex-wrap items-center gap-1">
                      <span className="text-[10px] font-black text-red-500">要修正:</span>
                      {defs.map((d) => (
                        <span key={d} className="rounded-md bg-red-50 px-2 py-0.5 text-[10px] font-black text-red-600 ring-1 ring-red-200">{d}未設定</span>
                      ))}
                    </div>
                  );
                })()}
                {(() => {
                  const primaryProduct = group.products.find((product) => product.productGroupRole === 'primary') || group.products[0];
                  const primaryDraft = primaryProduct ? getDraft(primaryProduct) : {};
                  const groupRegisteredAtText = formatProductMasterDateTimeText(primaryProduct?.createdAt || primaryProduct?.created_at || group.createdAt || group.created_at);

                  return (
                    <div className="grid grid-cols-[minmax(540px,2.55fr)_minmax(360px,1.75fr)_300px] gap-2 xl:gap-2.5">
                      <div className="min-w-0">
                        <div className="grid grid-cols-[minmax(210px,1.2fr)_minmax(320px,1.8fr)] gap-2">
                          <div>
                            <ProductBrandModalSelect
                              value={primaryDraft.brandId || ''}
                              brands={brands}
                              suppliers={suppliers}
                              productSalesAreas={getSalesAreaOptions()}
                              onSaveBrand={onSaveBrand}
                              onSaveSupplier={onSaveSupplier}
                              // ブランドはグループ共通項目のため全SKUへ展開する。
                              onChange={(value, brand) => applyGroupSharedDraft(group, primaryProduct, buildBrandPatch(brand))}
                              compact
                            />
                          </div>

                          <div>
                            <FieldLabel>商品名</FieldLabel>
                            <TableTextInput
                              value={primaryDraft.name || ''}
                              // 商品名はグループ共通項目のため全SKUへ展開する(productGroupName も揃える)。
                              onChange={(value) => applyGroupSharedDraft(group, primaryProduct, { name: value, productGroupName: value })}
                              placeholder="商品名"
                            />
                          </div>
                        </div>

                        <div className="mt-1.5 grid grid-cols-[minmax(210px,1.2fr)_minmax(320px,1.8fr)] gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => addSkuToProductGroup(group)}
                              disabled={!primaryProduct}
                              className="inline-flex h-8 min-w-[96px] flex-1 items-center justify-center rounded-lg bg-gray-900 px-2 text-xs font-black text-white transition hover:bg-gray-700 disabled:bg-gray-200 disabled:text-gray-400"
                            >
                              +SKU追加
                            </button>

                            <div className="flex h-8 min-w-[58px] items-center justify-center rounded-lg bg-ui-50 px-2 text-xs font-black text-ui">
                              {group.products.length.toLocaleString()} SKU
                            </div>
                          </div>

                          <div className="flex min-w-0 items-center justify-start">
                            <PillToggle
                              checked={Boolean(primaryDraft.labelEnabled)}
                              // ラベルON/OFFもグループ共通項目のため全SKUへ展開する。
                              onChange={(value) => applyGroupSharedDraft(group, primaryProduct, { labelEnabled: value })}
                              onLabel="ラベル"
                              offLabel="ラベル"
                              className="!h-8 !min-w-[72px] !px-3 text-[11px]"
                            />
                            <span className="rounded-full bg-gray-100 px-2 py-1 text-[10px] font-black text-gray-500">
                              登録 {groupRegisteredAtText}
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="min-w-0">
                        <ProductClassificationControl
                          value={primaryDraft}
                          defaultSalesAreaName={getBrandDefaultSalesAreaName(primaryDraft.brandId)}
                          // 分類はグループ共通項目のため、primary だけでなく variant SKU の下書きにも
                          // 反映する(税率は inherit に戻して新分類の個別税率を再継承)。
                          onChange={(patch) => applyGroupClassificationDraft(group, primaryProduct, patch)}
                          productSalesAreas={getSalesAreaOptions()}
                          productCategoryGroups={productCategoryGroups}
                          productCategories={productCategories}
                          productSubCategories={productSubCategories}
                        />
                      </div>

                      <div className="grid h-[4.5rem] w-[300px] self-end grid-cols-3 grid-rows-2 gap-1 justify-self-end">
                        {(() => {
                          const isShopifySynced = Boolean(getGroupShopifyProductId(group));
                          const draftProducts = group.products
                            .map((product) => draftRows[product.id])
                            .filter(Boolean);
                          const hasShopifyDraft = draftProducts.some(
                            (draft) =>
                              Object.prototype.hasOwnProperty.call(draft, 'shopifyCreateEnabled') ||
                              Object.prototype.hasOwnProperty.call(draft, 'shopifyEnabled')
                          );
                          const hasSavedShopifyFlag = group.products.some(
                            (product) =>
                              Object.prototype.hasOwnProperty.call(product, 'shopifyCreateEnabled') ||
                              Object.prototype.hasOwnProperty.call(product, 'shopifyEnabled')
                          );
                          const savedShopifyTarget = hasSavedShopifyFlag
                            ? group.products.some((product) => Boolean(product.shopifyCreateEnabled || product.shopifyEnabled))
                            : Boolean(group.shopifyCreateEnabled || isShopifySynced);
                          const draftShopifyTarget = draftProducts.some((draft) => {
                            if (Object.prototype.hasOwnProperty.call(draft, 'shopifyCreateEnabled')) {
                              return Boolean(draft.shopifyCreateEnabled);
                            }
                            if (Object.prototype.hasOwnProperty.call(draft, 'shopifyEnabled')) {
                              return Boolean(draft.shopifyEnabled);
                            }
                            return false;
                          });
                          const isPendingShopifySync = group.products.some((product) => pendingShopifySyncProductIds.has(product.id));
                          const isSavedUnsyncedShopifyReservation = groupHasSavedUnsyncedShopifyReservation(group);
                          const isShopifyTarget = isPendingShopifySync || isSavedUnsyncedShopifyReservation || (hasShopifyDraft ? draftShopifyTarget : savedShopifyTarget);
                          const isShopifyPending = isPendingShopifySync || isSavedUnsyncedShopifyReservation || (isShopifyTarget && (!isShopifySynced || hasShopifyDraft));

                          // barcode突合で実際にShopifyに紐付いている(=掲載中)かを判定し、
                          // 掲載状況(公開中/下書き/非公開)でボタンを点灯色分けする。
                          // recentlySavedRows を優先して読むことで、在庫同期ON/OFF切替の即時反映を可能にする。
                          const linkedShopifyProducts = group.products
                            .map((product) => recentlySavedRows[product.id] || product)
                            .filter((product) => product.shopifyProductId || product.shopifyVariantId);
                          const isShopifyLinked = isShopifySynced || linkedShopifyProducts.length > 0;
                          const linkedStatusSet = new Set(
                            linkedShopifyProducts.map((product) => String(product.shopifyStatus || '').trim().toUpperCase())
                          );
                          const groupShopifyStatus = linkedStatusSet.has('ACTIVE')
                            ? 'ACTIVE'
                            : linkedStatusSet.has('DRAFT')
                              ? 'DRAFT'
                              : linkedStatusSet.has('ARCHIVED')
                                ? 'ARCHIVED'
                                : '';
                          const shopifyStatusLabel = SHOPIFY_STATUS_LABEL[groupShopifyStatus] || '掲載中';
                          // 在庫同期OFF(商品単位)。全SKUがOFFのときにOFF表示にする。
                          const inventorySyncDisabled = linkedShopifyProducts.length > 0
                            && linkedShopifyProducts.every((product) => product.shopifyInventorySyncDisabled === true);

                          return (
                            <PillToggle
                              checked={isShopifyLinked || isShopifyTarget}
                              // 紐付け済み(掲載中)はもう一度押すと「在庫同期」を商品単位でON/OFFする。
                              // 未連携は従来どおり同期対象のON/OFF(draft)。
                              onChange={(value) => {
                                if (isShopifyLinked) {
                                  void toggleGroupShopifyInventorySync(group, !inventorySyncDisabled);
                                  return;
                                }
                                updateProductGroupShopifyDraft(group, value);
                              }}
                              disabled={savingKey === `shopify:${group.key}` || savingKey === `shopifyInv:${group.key}`}
                              onLabel={isShopifyLinked && inventorySyncDisabled ? '在庫OFF' : 'Shopify'}
                              offLabel="Shopify"
                              activeClassName={
                                isShopifyLinked
                                  ? (inventorySyncDisabled
                                    ? 'bg-amber-700 text-white shadow-sm' // 在庫連携OFF=注意(下書きのアンバーより濃く)
                                    : (SHOPIFY_BUTTON_CLASS[groupShopifyStatus] || SHOPIFY_BUTTON_CLASS.ACTIVE))
                                  : 'bg-gray-600 text-white shadow-sm shadow-gray-200'
                              }
                              inactiveClassName="border border-gray-300 bg-gray-200 text-gray-600 shadow-sm"
                              className="!h-8 !min-w-0 !w-full !px-2 text-[10px]"
                              title={
                                isShopifyLinked
                                  ? (inventorySyncDisabled
                                    ? `在庫同期OFF（Shopify${shopifyStatusLabel}）。POS⇔Shopifyの在庫反映を停止中です。クリックでONに戻します。`
                                    : `Shopifyに${shopifyStatusLabel}の商品です（在庫同期ON）。クリックでこの商品の在庫同期をOFFにします。`)
                                  : isShopifyPending
                                    ? 'Shopify同期対象です。Shopify同期ボタンから下書き作成または更新を実行します。'
                                    : 'Shopify未連携です。ONにするとShopify同期対象になります。'
                              }
                            />
                          );
                        })()}

                        {['BASE', 'STORES', '楽天', 'Amazon'].map((label) => (
                          <div
                            key={`${group.key}-ec-placeholder-${label}`}
                            className="flex h-8 w-full min-w-0 cursor-default items-center justify-center truncate rounded-full border border-dashed border-gray-200 bg-white/60 px-2 text-[10px] font-black text-gray-300"
                            title={`${label}連携は今後追加予定です`}
                          >
                            {label}
                          </div>
                        ))}
                      </div>
                    </div>

                  );
                })()}
              </div>

              <div className="space-y-2 bg-gray-50/60 p-2.5">
                {group.products.map((product, productIndex) => {
                  const isHighlighted = Boolean(highlightedProductIds && highlightedProductIds.has(product.id));
                  return renderEditableRow(getDraft(product), {
                    skuGroupKey: 'products',
                    skuRowIndex: skuFieldRowIndexByProductId.get(product.id) ?? productIndex,
                    highlighted: isHighlighted,
                    // ヒットが1件のときだけ、その行へ自動スクロールするための ref を渡す。
                    containerRef: isHighlighted && highlightScrollKey === product.id ? highlightRowRef : null
                  });
                })}
              </div>
            </div>
          ))}

          {hasMoreProductGroups && (
            <div className="flex justify-center py-4">
              <button
                type="button"
                onClick={() => setVisibleProductGroupLimit((current) => current + PRODUCT_MASTER_GROUP_LIMIT_STEP)}
                className="inline-flex items-center justify-center rounded-full bg-gray-900 px-5 py-2 text-sm font-black text-white shadow-sm transition hover:bg-gray-700"
              >
                さらに表示（{Math.min(visibleProductGroupLimit, groupedProducts.length).toLocaleString()} / {groupedProducts.length.toLocaleString()}）
              </button>
            </div>
          )}
        </div>
      </div>

      {effectiveProducts.length === 0 && (
        <div className="border-t border-gray-100 px-5 py-4 text-sm font-bold text-gray-500">
          まずは最上段の新規行に商品名を入力して保存してください。
        </div>
      )}
    </section>
  );
};


const normalizeSyncStatuses = (value) => {
  const list = Array.isArray(value) && value.length > 0 ? value : ['ACTIVE'];
  return ['ACTIVE', 'DRAFT', 'ARCHIVED'].filter((x) => list.includes(x));
};

// 在庫連携の「Shopify からの通知(在庫通知)」の状態。操作ボタンは置かず、状態と直し方だけを出す(2026-10-29 石原さん決定)。
const ShopifySetupErrorNote = ({ error }) => (
  <div className="mt-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold leading-relaxed text-red-700">
    <div className="font-black">{error?.title || '在庫通知を確かめられませんでした'}</div>
    {error?.howTo && <div className="mt-1 text-red-700">直し方：{error.howTo}</div>}
    {error?.detail && <div className="mt-1 break-all text-[11px] font-medium text-red-500">{error.detail}</div>}
  </div>
);

// 発送の通知。発送は手持ちだけが減り在庫通知が来ないので、これが無いとECで発送した分がレジ在庫に反映されない。
const ShopifyFulfillmentWebhookStatus = ({ fulfillment }) => {
  if (fulfillment?.status === 'active') {
    return <div className="mt-1 text-xs font-black text-gray-700">発送の通知：有効</div>;
  }
  if (fulfillment?.status === 'missingScope' || fulfillment?.status === 'failed') {
    return <ShopifySetupErrorNote error={fulfillment.error} />;
  }
  return <div className="mt-1 text-xs font-bold text-gray-500">発送の通知：未確認。設定を保存し直すか、毎晩の確認で登録します。</div>;
};

// 返品の通知(在庫に戻した返品をレジに足す)。注文の読み取り権限(read_orders)が要る。
const ShopifyRefundWebhookStatus = ({ refund }) => {
  if (refund?.status === 'active') {
    return <div className="mt-1 text-xs font-black text-gray-700">返品の通知：有効</div>;
  }
  if (refund?.status === 'missingScope' || refund?.status === 'failed') {
    return (
      <div className="mt-1 text-xs font-bold text-amber-700">
        返品の通知：登録できていません（{refund?.error?.title || '権限を確かめてください'}）。ネットで在庫に戻した返品は、レジで入庫してください。
      </div>
    );
  }
  return <div className="mt-1 text-xs font-bold text-gray-500">返品の通知：未確認。毎晩の確認で登録します。</div>;
};

const ShopifyInventoryWebhookStatus = ({ settings }) => {
  if (!settings?.inventorySyncEnabled) return null;
  const webhook = settings?.inventoryWebhook || null;
  const lastReceived = settings?.inventoryWebhookLastReceivedAt
    ? `（最終受信 ${formatProductMasterDateTimeText(settings.inventoryWebhookLastReceivedAt)}）`
    : '';
  if (webhook?.status === 'failed') {
    return (
      <div className="mt-2">
        <div className="text-xs font-black text-red-600">Shopify からの通知：止まっています。ECで売れた分がレジ在庫に反映されません{lastReceived}</div>
        <ShopifySetupErrorNote error={webhook.error} />
        <div className="mt-1 text-[11px] font-bold text-gray-500">直したら連携設定を保存し直すと、すぐ登録し直します。止まっていた間のずれは在庫の差分確認で確かめてください。</div>
      </div>
    );
  }
  if (webhook?.status === 'active') {
    return (
      <div className="mt-2">
        <div className="text-xs font-black text-gray-700">Shopify からの通知：有効{lastReceived}</div>
        <ShopifyFulfillmentWebhookStatus fulfillment={webhook.fulfillment} />
        <ShopifyRefundWebhookStatus refund={webhook.refund} />
      </div>
    );
  }
  if (webhook?.status === 'dryRun') {
    return <div className="mt-2 text-xs font-bold text-gray-500">開発環境のため、Shopify への通知の登録はしていません（鍵・権限・ロケーションの確認だけ行いました）。</div>;
  }
  return <div className="mt-2 text-xs font-bold text-gray-500">Shopify からの通知：未確認{lastReceived}。設定を保存し直すか、毎晩の確認で登録します。</div>;
};

// 夜間の在庫点検(毎晩03:00)が最後まで動いたか。時間切れで打ち切られると記録が更新されないので、
// 最終実行が古ければ「止まっています」と出す(HAUS で 8/3 から2か月気づけなかった反省、2026-11-02)。
const RECONCILE_STALE_MS = 30 * 60 * 60 * 1000;
const ShopifyNightlyReconcileStatus = ({ settings }) => {
  if (!settings?.inventorySyncEnabled) return null;
  const lastRun = settings?.inventoryReconcileLastRun || null;
  const atValue = lastRun?.at;
  const atDate = atValue?.toDate ? atValue.toDate() : (atValue ? new Date(atValue) : null);
  const atMs = atDate && !Number.isNaN(atDate.getTime()) ? atDate.getTime() : 0;
  if (!atMs) {
    return <div className="mt-2 text-xs font-bold text-gray-500">夜間の自動点検：まだ記録がありません（今夜 03:00 から記録します）。</div>;
  }
  const when = formatProductMasterDateTimeText(atDate);
  if (Date.now() - atMs > RECONCILE_STALE_MS) {
    return (
      <div className="mt-2 text-xs font-black text-red-600">
        夜間の自動点検：止まっています（最終 {when}）。Shopify で売れた分がレジに追いつきません。「在庫の差分を確認」で確かめ、開発担当に連絡してください。
      </div>
    );
  }
  const applied = Number(lastRun.appliedCount || 0);
  const pushed = Number(lastRun.pushedToShopifyCount || 0);
  const skipped = Number(lastRun.skippedChangedCount || 0);
  const mismatched = Number(lastRun.mismatched || 0);
  const detail = lastRun.autoApply
    ? `ずれを直した ${(applied + pushed).toLocaleString()}件（レジを直した ${applied.toLocaleString()}・Shopify を直した ${pushed.toLocaleString()}）${skipped ? `・見送り ${skipped.toLocaleString()}件` : ''}`
    : `ずれ ${mismatched.toLocaleString()}件（自動で直すのは OFF）`;
  const autoLinked = Number(lastRun.autoLinkedCount || 0);
  const catchupApplied = Number(lastRun.catchupApplied || 0);
  return (
    <div className="mt-2 text-xs font-black text-gray-700">
      夜間の自動点検：最終 {when}・{detail}
      {catchupApplied > 0 ? `・届いていなかった発送/返品をレジに反映 ${catchupApplied.toLocaleString()}件` : ''}
      {autoLinked > 0 ? `・バーコードで新しくひも付け ${autoLinked.toLocaleString()}件` : ''}
      {lastRun.catchupError && (
        <div className="mt-1 text-red-600">
          Shopify の注文を読み直せなかったため、Shopify へは送っていません（{String(lastRun.catchupError)}）。開発担当に連絡してください。
        </div>
      )}
    </div>
  );
};

export const ShopifySettingsPanel = ({
  storeId,
  settings,
  onSave,
  onSyncProductLinks,
  onReconcileInventory,
  onReportVariantDiff,
  onSyncEcOrders,
  onSaved
}) => {
  const [syncRunning, setSyncRunning] = useState(false);
  const [syncResult, setSyncResult] = useState(null);
  const [syncError, setSyncError] = useState('');

  const [ecSyncRunning, setEcSyncRunning] = useState(false);
  const [ecSyncResult, setEcSyncResult] = useState(null);
  const [ecSyncError, setEcSyncError] = useState('');

  const [reconcileRunning, setReconcileRunning] = useState(false);
  const [reconcileResult, setReconcileResult] = useState(null);
  const [reconcileError, setReconcileError] = useState('');
  // 不一致行のその場修正: productId -> 入力値(文字列) / 反映後の値 / 保存中id。
  const [mismatchDrafts, setMismatchDrafts] = useState({});
  const [mismatchResolved, setMismatchResolved] = useState({});
  const [mismatchSavingId, setMismatchSavingId] = useState('');

  const reconcileMismatchRows = (reconcileResult?.mismatches || []).filter((row) => row.reason === 'mismatch');
  const reconcileApplicableCount = Math.max(Number(reconcileResult?.mismatched || 0), 0);
  const reconcileMissingRows = (reconcileResult?.mismatches || []).filter((row) => row.reason === 'missingInShopify');

  const [variantDiffRunning, setVariantDiffRunning] = useState(false);
  const [variantDiffResult, setVariantDiffResult] = useState(null);
  const [variantDiffError, setVariantDiffError] = useState('');
  const [variantDiffFilter, setVariantDiffFilter] = useState('price');

  const variantDiffRows = (variantDiffResult?.rows || []).filter((row) => (
    variantDiffFilter === 'missing'
      ? row.reason === 'missingInShopify'
      : row.reason === 'diff' && (row.diffs || []).includes(variantDiffFilter)
  ));

  const runVariantDiffReport = async () => {
    if (!onReportVariantDiff || variantDiffRunning) return;
    setVariantDiffRunning(true);
    setVariantDiffError('');
    setVariantDiffResult(null);
    try {
      const result = await onReportVariantDiff();
      setVariantDiffResult(result);
    } catch (error) {
      setVariantDiffError(error?.message || '価格・SKU・JANの差分確認に失敗しました。');
    } finally {
      setVariantDiffRunning(false);
    }
  };

  const downloadVariantDiffCsv = () => {
    const header = ['区分', '商品名(POS)', '商品名(Shopify)', 'Shopify公開状態', 'Shopify同期', '価格(POS)', '価格(Shopify)', '通常価格(Shopify・セール時)', 'SKU(POS)', 'SKU(Shopify)', 'JAN(POS)', 'JAN(Shopify)'];
    const escape = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
    const lines = (variantDiffResult?.rows || []).map((row) => [
      row.reason === 'missingInShopify' ? 'Shopify側に無し' : (row.diffs || []).map((kind) => ({ price: '価格', sku: 'SKU', barcode: 'JAN' }[kind])).join('/'),
      row.name,
      row.shopifyTitle,
      row.shopifyStatus,
      row.shopifyEnabled ? 'ON' : 'OFF',
      row.posPrice,
      row.shopifyPrice,
      row.shopifyCompareAtPrice,
      row.posSku ?? row.sku,
      row.shopifySku,
      row.posBarcode ?? row.barcode,
      row.shopifyBarcode
    ].map(escape).join(','));
    const blob = new Blob([`\uFEFF${[header.map(escape).join(','), ...lines].join('\n')}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `shopify-variant-diff-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  // apply=true: ずれている商品の Shopify をレジの数に合わせる(夜間の点検を今すぐ行う)。
  const runInventoryReconcile = async ({ apply = false } = {}) => {
    if (!onReconcileInventory || reconcileRunning) return;
    if (apply) {
      const ok = await appConfirm(
        'ずれている商品の Shopify の在庫を、レジの数に合わせます。\n先に、届いていなかったネットの発送・返品をレジに反映します。',
        { title: 'ずれを直す', okLabel: '直す' }
      );
      if (!ok) return;
    }
    setReconcileRunning(true);
    setReconcileError('');
    setReconcileResult(null);
    setMismatchDrafts({});
    setMismatchResolved({});
    setMismatchSavingId('');
    try {
      const result = await onReconcileInventory({ apply });
      setReconcileResult(result);
      // 直した行は「修正済み」にする(一覧の数は直す前の値なので、そのままだと直っていないように見える)。
      const appliedIds = new Set(result?.appliedProductIds || []);
      const pushedIds = new Set(result?.pushedProductIds || []);
      if (appliedIds.size || pushedIds.size) {
        const resolvedNow = {};
        (result?.mismatches || []).forEach((row) => {
          if (row.reason !== 'mismatch') return;
          if (appliedIds.has(row.productId)) {
            resolvedNow[row.productId] = { label: `レジを ${Math.max(Number(row.shopify || 0), 0).toLocaleString()} に` };
          } else if (pushedIds.has(row.productId)) {
            resolvedNow[row.productId] = { label: `Shopify を ${Math.max(Number(row.pos || 0), 0).toLocaleString()} に` };
          }
        });
        setMismatchResolved(resolvedNow);
      }
    } catch (error) {
      setReconcileError(error?.message || '在庫の差分確認に失敗しました。');
    } finally {
      setReconcileRunning(false);
    }
  };

  // EC(Shopify)売上の取り込み。backfill=true で直近60日を遡って取り込む。
  const runEcOrdersSync = async (backfill = false) => {
    if (!onSyncEcOrders || ecSyncRunning) return;
    setEcSyncRunning(true);
    setEcSyncError('');
    setEcSyncResult(null);
    try {
      const sinceOverride = backfill
        ? new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString()
        : null;
      const result = await onSyncEcOrders(sinceOverride);
      setEcSyncResult(result);
      onSaved?.();
    } catch (error) {
      setEcSyncError(error?.message || 'EC売上の取り込みに失敗しました。');
    } finally {
      setEcSyncRunning(false);
    }
  };

  // 不一致行のPOS在庫を手入力の絶対値へ修正する(products+inventory更新・調整履歴記録)。
  const saveMismatchInventory = async (row) => {
    if (!storeId || !row?.productId || mismatchSavingId) return;
    const raw = mismatchDrafts[row.productId];
    const numeric = Number(raw);
    if (raw === '' || raw == null || !Number.isFinite(numeric)) return;
    const nextQuantity = Math.max(Math.floor(numeric), 0);

    setMismatchSavingId(row.productId);
    setReconcileError('');
    try {
      await adjustProductInventory(storeId, row.productId, {
        quantity: nextQuantity,
        note: 'Shopify在庫差分リコンサイルから手修正'
      });

      // 手入力した実数を Shopify の on_hand にも反映する。これが無いと Shopify 側は
      // 差分のままなので、翌朝03:00のリコンサイルで手修正が元へ引き戻されてしまう。
      // 在庫連携ON=prodのみ実反映(サーバ側でゲート)。失敗しても手修正自体は成功扱い。
      (async () => {
        try {
          const idToken = await getAuth().currentUser?.getIdToken?.();
          if (idToken) {
            await pushInventoryToShopify({ storeId, productIds: [row.productId], idToken, resolveLinkReview: true });
          }
        } catch (pushError) {
          console.warn('failed to push reconcile-fixed inventory to Shopify', pushError);
        }
      })();

      setMismatchResolved((current) => ({ ...current, [row.productId]: { label: `レジ・Shopify とも ${nextQuantity.toLocaleString()}` } }));
      onSaved?.();
    } catch (error) {
      setReconcileError(error?.message || '在庫の修正に失敗しました。');
    } finally {
      setMismatchSavingId('');
    }
  };


  const runShopifyProductLinkSync = async () => {
    if (!onSyncProductLinks || syncRunning) return;
    if (syncStatuses.length === 0) {
      setSyncError('取り込むステータスを1つ以上選んでください。');
      return;
    }
    setSyncRunning(true);
    setSyncError('');
    setSyncResult(null);
    try {
      const result = await onSyncProductLinks(syncStatuses);
      setSyncResult(result);
    } catch (error) {
      setSyncError(error?.message || 'Shopify同期に失敗しました。');
    } finally {
      setSyncRunning(false);
    }
  };

  const [shopifyPriceSyncMode, setShopifyPriceSyncMode] = useState('taxIncluded');
  const [shopifyPriceSyncLoading, setShopifyPriceSyncLoading] = useState(true);
  const [shopifyPriceSyncSaving, setShopifyPriceSyncSaving] = useState(false);
  const [savedPriceSyncMode, setSavedPriceSyncMode] = useState('taxIncluded');

  useEffect(() => {
    if (!storeId) {
      setShopifyPriceSyncLoading(false);
      return;
    }

    let cancelled = false;

    const loadShopifyPriceSyncMode = async () => {
      setShopifyPriceSyncLoading(true);
      try {
        const snapshot = await getDoc(doc(db, 'stores', storeId, 'settings', 'taxPrice'));
        if (cancelled) return;

        const data = snapshot.exists() ? snapshot.data() : {};
        setShopifyPriceSyncMode(data.shopifyPriceSyncMode || 'taxIncluded');
        setSavedPriceSyncMode(data.shopifyPriceSyncMode || 'taxIncluded');
      } catch (error) {
        console.error('Failed to load Shopify price sync mode', error);
      } finally {
        if (!cancelled) {
          setShopifyPriceSyncLoading(false);
        }
      }
    };

    loadShopifyPriceSyncMode();

    return () => {
      cancelled = true;
    };
  }, [storeId]);

  const saveShopifyPriceSyncMode = async () => {
    if (!storeId) return;

    setShopifyPriceSyncSaving(true);
    try {
      await setDoc(
        doc(db, 'stores', storeId, 'settings', 'taxPrice'),
        {
          shopifyPriceSyncMode,
          updatedAt: serverTimestamp()
        },
        { merge: true }
      );

      setSavedPriceSyncMode(shopifyPriceSyncMode);
      onSaved?.('Shopify価格同期設定を保存しました。');
    } finally {
      setShopifyPriceSyncSaving(false);
    }
  };


  const [draft, setDraft] = useState({
    shopDomain: '',
    clientId: '',
    clientSecret: '',
    locationId: '',
    syncEnabled: false,
    inventorySyncEnabled: false,
    ecSalesSyncEnabled: false,
    autoSyncVariantCodes: false,
    autoSyncVariantPrice: false,
    productLinkSyncStatuses: ['ACTIVE']
  });
  const [saving, setSaving] = useState(false);
  // 在庫連携を ON にできなかった(または ON のまま通知の登録に失敗した)ときの理由と直し方
  const [inventorySyncIssue, setInventorySyncIssue] = useState(null);

  // 同期の対象は設定として保存する(変えると下の保存バーが出る)
  const syncStatuses = Array.isArray(draft.productLinkSyncStatuses) ? draft.productLinkSyncStatuses : ['ACTIVE'];
  const toggleSyncStatus = (status) => {
    setDraft((current) => {
      const list = Array.isArray(current.productLinkSyncStatuses) ? current.productLinkSyncStatuses : ['ACTIVE'];
      const next = list.includes(status) ? list.filter((x) => x !== status) : [...list, status];
      // 並びを固定して比較のぶれをなくす
      return { ...current, productLinkSyncStatuses: ['ACTIVE', 'DRAFT', 'ARCHIVED'].filter((x) => next.includes(x)) };
    });
  };

  const baselineDraft = () => ({
    shopDomain: settings?.shopDomain || '',
    clientId: settings?.clientId || '',
    clientSecret: '',
    locationId: settings?.locationId || '',
    syncEnabled: Boolean(settings?.syncEnabled),
    inventorySyncEnabled: Boolean(settings?.inventorySyncEnabled),
    ecSalesSyncEnabled: Boolean(settings?.ecSalesSyncEnabled),
    autoSyncVariantCodes: Boolean(settings?.autoSyncVariantCodes),
    autoSyncVariantPrice: Boolean(settings?.autoSyncVariantPrice),
    productLinkSyncStatuses: normalizeSyncStatuses(settings?.productLinkSyncStatuses)
  });

  useEffect(() => {
    setDraft({
      shopDomain: settings?.shopDomain || '',
      clientId: settings?.clientId || '',
      clientSecret: '',
      locationId: settings?.locationId || '',
      syncEnabled: Boolean(settings?.syncEnabled),
      inventorySyncEnabled: Boolean(settings?.inventorySyncEnabled),
      ecSalesSyncEnabled: Boolean(settings?.ecSalesSyncEnabled),
      autoSyncVariantCodes: Boolean(settings?.autoSyncVariantCodes),
      autoSyncVariantPrice: Boolean(settings?.autoSyncVariantPrice),
      productLinkSyncStatuses: normalizeSyncStatuses(settings?.productLinkSyncStatuses)
    });
  }, [settings?.productLinkSyncStatuses, settings?.shopDomain, settings?.clientId, settings?.locationId, settings?.syncEnabled, settings?.inventorySyncEnabled, settings?.ecSalesSyncEnabled, settings?.autoSyncVariantCodes, settings?.autoSyncVariantPrice]);

  const update = (patch) => {
    setDraft((current) => ({
      ...current,
      ...patch
    }));
  };

  // シークレットの値は画面に来ない。旧形式(settings に平文が残っている移行前の店舗)も「設定済み」とみなす
  const secretSaved = Boolean(settings?.clientSecretSet || settings?.clientSecret);

  const save = async () => {
    const shopDomain = String(draft.shopDomain || '').trim();
    const clientId = String(draft.clientId || '').trim();
    const clientSecret = String(draft.clientSecret || '').trim();
    const locationId = String(draft.locationId || '').trim();

    if (!shopDomain) {
      alert('Shopifyのショップドメインを入力してください。例: your-store.myshopify.com');
      return;
    }

    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/.test(shopDomain)) {
      alert('ショップドメインは xxxx.myshopify.com の形式で入力してください。メールアドレスでは保存できません。');
      return;
    }

    if (!clientId) {
      alert('Dev DashboardのクライアントIDを入力してください。');
      return;
    }

    if (clientId.length < 20) {
      alert('クライアントIDが短すぎます。Shopify Dev Dashboardの資格情報を確認してください。');
      return;
    }

    // 保存済みなら空欄のまま保存でき、サーバー側の値を使い続ける
    if (!clientSecret && !secretSaved) {
      alert('Dev Dashboardのシークレットを入力してください。');
      return;
    }

    if (clientSecret && clientSecret.length < 20) {
      alert('シークレットが短すぎます。Shopify Dev Dashboardの資格情報を確認してください。');
      return;
    }

    setSaving(true);
    setInventorySyncIssue(null);
    try {
      const result = await onSave?.({
        shopDomain,
        clientId,
        clientSecret,
        locationId,
        syncEnabled: Boolean(draft.syncEnabled),
        inventorySyncEnabled: Boolean(draft.inventorySyncEnabled),
        ecSalesSyncEnabled: Boolean(draft.ecSalesSyncEnabled),
        autoSyncVariantCodes: Boolean(draft.autoSyncVariantCodes),
        autoSyncVariantPrice: Boolean(draft.autoSyncVariantPrice),
        productLinkSyncStatuses: syncStatuses,
        authMode: 'devDashboard'
      });
      onSaved?.();
      if (result?.inventorySync?.ok === false) {
        setInventorySyncIssue(result.inventorySync);
        alert(result.inventorySync.keptOn
          ? `設定を保存しました。在庫連携は ON のままですが、Shopify からの通知の登録に失敗しました: ${result.inventorySync.error?.title || ''}`
          : `設定を保存しましたが、在庫連携は ON にできませんでした: ${result.inventorySync.error?.title || ''}`);
      } else {
        alert('Shopify連携設定を保存しました。');
      }
    } catch (error) {
      console.error('failed to save shopify settings', error);
      alert(`Shopify連携設定の保存に失敗しました: ${error?.message || error}`);
    } finally {
      setSaving(false);
    }
  };

  // EC連携は「ページ全体が1枚の設定」: 接続設定と価格同期を、変更があるときに出る下のバーでまとめて保存【10-10】
  const draftDirty = JSON.stringify(draft) !== JSON.stringify(baselineDraft());
  const priceSyncDirty = !shopifyPriceSyncLoading && shopifyPriceSyncMode !== savedPriceSyncMode;
  const ecDirty = draftDirty || priceSyncDirty;
  const saveAll = async () => {
    if (priceSyncDirty) await saveShopifyPriceSyncMode();
    if (draftDirty) await save();
  };
  const discardAll = () => {
    setDraft(baselineDraft());
    setShopifyPriceSyncMode(savedPriceSyncMode);
  };

  return (
    <section className="rounded-[2rem] border border-gray-100 bg-white shadow-sm">

      <div className="rounded-[2rem] border border-gray-200 bg-white p-5 shadow-sm">
        <div>
          <h4 className="mt-2 text-sm font-black text-gray-900">Shopifyへ同期する価格</h4>
          <p className="mt-2 text-sm font-bold leading-relaxed text-gray-500">
            Akuto POSの税抜価格を基準に、Shopifyへ送る価格を税込・税抜のどちらにするかを設定します。
          </p>
        </div>

        <div className="mt-4 grid gap-3 md:grid-cols-[1fr_auto]">
          <select
            value={shopifyPriceSyncMode}
            onChange={(event) => setShopifyPriceSyncMode(event.target.value)}
            disabled={shopifyPriceSyncLoading || shopifyPriceSyncSaving}
            className="h-12 rounded-2xl border-2 border-gray-200 bg-white px-4 text-sm font-black text-gray-700 outline-none focus:border-ui disabled:bg-gray-100 disabled:text-gray-400"
          >
            <option value="taxIncluded">税込価格を同期する</option>
            <option value="taxExcluded">税抜価格を同期する</option>
          </select>

        </div>
      </div>

      <div className="border-b border-gray-100 px-5 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-black text-gray-900">Shopify連携設定</h3>
            <p className="mt-1 text-xs font-bold leading-relaxed text-gray-500">
              Shopify Dev Dashboardで作成したAkuto POS用アプリの資格情報を保存します。このSTEPでは保存のみ行い、商品同期の実通信はまだ行いません。
            </p>
          </div>
          <span className={classNames(
            'rounded-full px-3 py-1 text-xs font-black',
            draft.syncEnabled
              ? 'bg-gray-100 text-gray-900'
              : 'bg-gray-100 text-gray-500'
          )}>
            {draft.syncEnabled ? '同期ON' : '同期OFF'}
          </span>
        </div>
      </div>

      <div className="space-y-4 p-5">
        <div className="grid gap-4 lg:grid-cols-[1.1fr_1.35fr_1.35fr]">
          <label className="block">
            <span className="mb-2 block text-[11px] font-black tracking-widest text-gray-500">Shopifyストアドメイン</span>
            <input
              value={draft.shopDomain}
              onChange={(event) => update({ shopDomain: event.target.value })}
              placeholder="your-store.myshopify.com"
              className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-2xl px-4 text-sm font-bold text-gray-700 transition outline-none focus:border-ui"
            />
            <span className="mt-1.5 block text-[11px] font-bold text-gray-500">
              メールアドレスではなく、xxxx.myshopify.com の形式で入力します。
            </span>
          </label>

          <label className="block">
            <span className="mb-2 block text-[11px] font-black tracking-widest text-gray-500">クライアントID</span>
            <input
              value={draft.clientId}
              onChange={(event) => update({ clientId: event.target.value })}
              placeholder="Dev DashboardのクライアントID"
              className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-2xl px-4 text-sm font-bold text-gray-700 transition outline-none focus:border-ui"
            />
            <span className="mt-1.5 block text-[11px] font-bold text-gray-500">
              Dev Dashboard &gt; 設定 &gt; 資格情報 のクライアントIDです。
            </span>
          </label>

          <label className="block">
            <span className="mb-2 block text-[11px] font-black tracking-widest text-gray-500">シークレット</span>
            <input
              type="password"
              value={draft.clientSecret}
              onChange={(event) => update({ clientSecret: event.target.value })}
              placeholder={secretSaved ? '設定済み（変更するときだけ入力）' : 'Dev Dashboardのシークレット'}
              autoComplete="new-password"
              className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-2xl px-4 text-sm font-bold text-gray-700 transition outline-none focus:border-ui"
            />
            <span className="mt-1.5 block text-[11px] font-bold text-gray-500">
              {secretSaved ? '設定済みです。値はサーバーだけが持ち、画面には表示しません。' : 'パスワード相当の情報です。保存するとサーバーだけが持ち、画面には表示しません。'}
            </span>
          </label>
        </div>

        <div className="grid gap-4 lg:grid-cols-[1fr_auto]">
          <label className="block">
            <span className="mb-2 block text-[11px] font-black tracking-widest text-gray-500">Shopify Location ID</span>
            <input
              value={draft.locationId}
              onChange={(event) => update({ locationId: event.target.value })}
              placeholder="在庫連携を使うときは必須"
              className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-2xl px-4 text-sm font-bold text-gray-700 transition outline-none focus:border-ui"
            />
            <span className="mt-1.5 block text-[11px] font-bold text-gray-500">
              在庫連携を ON にするときは必須です。保存時に Shopify にあるか確かめ、無ければ候補を表示します。
            </span>
          </label>

          <div className="flex min-w-[180px] flex-col justify-end gap-2">
            <label className="flex items-center gap-3 rounded-2xl border-2 border-gray-100 bg-gray-50 px-4 py-3">
              <input
                type="checkbox"
                checked={draft.syncEnabled}
                onChange={(event) => update({ syncEnabled: event.target.checked })}
                className="h-5 w-5 rounded border-gray-300"
              />
              <span className="text-sm font-black text-gray-700">商品同期を有効にする</span>
            </label>
            <label className="flex items-center gap-3 rounded-2xl border-2 border-gray-100 bg-gray-50 px-4 py-3">
              <input
                type="checkbox"
                checked={draft.inventorySyncEnabled}
                onChange={(event) => update({ inventorySyncEnabled: event.target.checked })}
                className="h-5 w-5 rounded border-gray-300"
              />
              <span className="text-sm font-black text-gray-700">在庫連携を有効にする</span>
            </label>
            <ShopifyInventoryWebhookStatus settings={settings} />
            <label className="flex items-center gap-3 rounded-2xl border-2 border-gray-100 bg-gray-50 px-4 py-3">
              <input
                type="checkbox"
                checked={draft.ecSalesSyncEnabled}
                onChange={(event) => update({ ecSalesSyncEnabled: event.target.checked })}
                className="h-5 w-5 rounded border-gray-300"
              />
              <span className="text-sm font-black text-gray-700">EC売上の取込を有効にする</span>
            </label>
          </div>
        </div>

        <div className="rounded-2xl border-2 border-gray-100 bg-white p-4">
          <div className="text-sm font-black text-gray-700">商品マスターの変更をShopifyへ自動反映</div>
          <p className="mt-1 text-[11px] font-bold leading-relaxed text-gray-500">
            商品マスターで保存すると、1分ほどでShopifyの<span className="text-gray-500">同じバリアント</span>に反映します（Shopifyに紐付いた商品のみ）。
            <br />商品名・説明・画像・バリエーション構成には触りません。POS側が空の項目は送りません。
            <br />Shopifyでセール中（割引前価格が価格より高い）の商品には、価格を送りません。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <label className="flex items-center gap-3 rounded-2xl border-2 border-gray-100 bg-gray-50 px-4 py-3">
              <input
                type="checkbox"
                checked={draft.autoSyncVariantCodes}
                onChange={(event) => update({ autoSyncVariantCodes: event.target.checked })}
                className="h-5 w-5 rounded border-gray-300"
              />
              <span className="text-sm font-black text-gray-700">SKU・JANを自動反映する</span>
            </label>
            <label className="flex items-center gap-3 rounded-2xl border-2 border-gray-100 bg-gray-50 px-4 py-3">
              <input
                type="checkbox"
                checked={draft.autoSyncVariantPrice}
                onChange={(event) => update({ autoSyncVariantPrice: event.target.checked })}
                className="h-5 w-5 rounded border-gray-300"
              />
              <span className="text-sm font-black text-gray-700">価格を自動反映する</span>
            </label>
          </div>
          <p className="mt-2 text-[11px] font-bold leading-relaxed text-amber-600">
            価格をONにする前に「価格・SKU・JANの差分を確認」で食い違いを解消してください。ONにした後は、保存した商品からPOSの価格でShopifyが上書きされます。
          </p>
        </div>

        <div className="rounded-2xl border border-ui-100 bg-ui-50 px-4 py-3 text-xs font-bold leading-relaxed text-ui">
          現在の方式はShopify Dev DashboardのクライアントID/シークレットを保存する方式です。商品作成・在庫同期の実通信はCloud Functions側で追加します。
        </div>

        {/* 保存は下のバー(接続設定と価格同期をまとめて保存) */}

        <div className="rounded-2xl border-2 border-gray-100 bg-white p-4">
          <div className="text-sm font-black text-gray-700">Shopify掲載商品と同期</div>
          <p className="mt-1 text-[11px] font-bold leading-relaxed text-gray-500">
            CSV取込後などに実行します。Shopify上の商品を取得し、バーコードで商品マスターに突合して
            Shopify商品ID・在庫アイテムID（在庫連携の基盤）を紐付けます。商品マスターの分類やブランド/仕入先は変更しません。
          </p>

          <div className="mt-3 flex flex-wrap gap-2">
            {[
              { id: 'ACTIVE', label: '公開中' },
              { id: 'DRAFT', label: '下書きを含める' },
              { id: 'ARCHIVED', label: '非公開を含める' }
            ].map((option) => (
              <label
                key={option.id}
                className={`inline-flex cursor-pointer items-center gap-2 rounded-full border-2 px-3 py-1.5 text-xs font-black transition ${
                  syncStatuses.includes(option.id)
                    ? 'border-ui bg-ui-50 text-ui'
                    : 'border-gray-100 bg-gray-50 text-gray-500'
                }`}
              >
                <input
                  type="checkbox"
                  checked={syncStatuses.includes(option.id)}
                  onChange={() => toggleSyncStatus(option.id)}
                  className="h-4 w-4 rounded border-gray-300"
                />
                {option.label}
              </label>
            ))}
          </div>

          <div className="mt-3 flex items-center gap-3">
            <button
              type="button"
              onClick={runShopifyProductLinkSync}
              disabled={syncRunning || !onSyncProductLinks}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-gray-900 px-5 text-sm font-black text-white transition hover:bg-gray-800 disabled:opacity-60"
            >
              {syncRunning ? <LoadingSpinner size={14} /> : <Link size={16} />}
              {syncRunning ? '同期中…（数十秒かかります）' : 'Shopifyと同期する'}
            </button>
          </div>

          {syncError && (
            <div className="mt-3 rounded-xl border border-red-100 bg-red-50 px-3 py-2 text-xs font-bold text-red-600">
              {syncError}
            </div>
          )}
          {syncResult?.ok && (
            <div className="mt-3 rounded-xl border border-gray-200 bg-gray-100 px-3 py-2 text-xs font-bold leading-relaxed text-gray-900">
              同期完了：紐付け {Number(syncResult.linked || 0).toLocaleString()}件
              （バーコード一致 {Number(syncResult.linkedByBarcode || 0).toLocaleString()} / variantId経由 {Number(syncResult.linkedByVariant || 0).toLocaleString()}）。
              Shopify商品バーコード {Number(syncResult.shopifyBarcodeCount || 0).toLocaleString()}件 / 商品マスター走査 {Number(syncResult.scannedProducts || 0).toLocaleString()}件。
            </div>
          )}
        </div>

        <div className="rounded-2xl border-2 border-gray-100 bg-white p-4">
          <div className="text-sm font-black text-gray-700">在庫の差分を確認（リコンサイル）</div>
          <p className="mt-1 text-[11px] font-bold leading-relaxed text-gray-500">
            在庫の正はレジです。レジで在庫が動くとすぐ Shopify に送られます（バーコードが同じ商品は自動でひも付けます）。
            <br />ネットの発送・発送の取消・返品（在庫に戻したもの）は、その数だけレジに足し引きします。Shopify の管理画面で在庫数を直しても、レジの数に戻ります。在庫の修正はレジで行ってください。
            <br />この確認ボタンはずれを見るだけで、在庫は直しません。ずれがあれば「ずれを直す」で、Shopify を<span className="text-gray-500">レジの数</span>に合わせます。
            <br />※毎日深夜03:00にも同じ点検が自動で走り、届いていなかった発送・返品をレジに足してから、ずれを直します。
          </p>

          <div className="mt-3 flex items-center gap-3">
            <button
              type="button"
              onClick={() => runInventoryReconcile()}
              disabled={reconcileRunning || !onReconcileInventory}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-gray-700 px-5 text-sm font-black text-white transition hover:bg-gray-900 disabled:opacity-60"
            >
              {reconcileRunning ? <LoadingSpinner size={14} /> : <Link size={16} />}
              {reconcileRunning ? '突合中…（数十秒〜数分かかります）' : '在庫の差分を確認する'}
            </button>
          </div>
          <ShopifyNightlyReconcileStatus settings={settings} />

          {reconcileError && (
            <div className="mt-3 rounded-xl border border-red-100 bg-red-50 px-3 py-2 text-xs font-bold text-red-600">
              {reconcileError}
            </div>
          )}
          {reconcileResult?.ok && (
            <div className={`mt-3 rounded-xl border px-3 py-2 text-xs font-bold leading-relaxed ${
              Number(reconcileResult.mismatched || 0) + Number(reconcileResult.missingInShopify || 0) > 0
                ? 'border-amber-200 bg-amber-50 text-amber-700'
                : 'border-gray-200 bg-gray-100 text-gray-900'
            }`}>
              突合完了：紐付け {Number(reconcileResult.totalLinked || 0).toLocaleString()}件中、
              一致 {Number(reconcileResult.matched || 0).toLocaleString()} /
              不一致 {Number(reconcileResult.mismatched || 0).toLocaleString()} /
              Shopify側に無し {Number(reconcileResult.missingInShopify || 0).toLocaleString()}。
              {reconcileResult.truncated ? `（明細は先頭${Number(reconcileResult.reportedRows || 0).toLocaleString()}件まで表示）` : ''}
              {Number(reconcileResult.autoLinkedCount || 0) > 0
                ? `バーコードが同じでひも付いていなかった商品 ${Number(reconcileResult.autoLinkedCount).toLocaleString()}件を新しくひも付けました。`
                : ''}
              <br />
              {Number(reconcileResult.appliedCount || 0) + Number(reconcileResult.pushedToShopifyCount || 0) > 0 || Number(reconcileResult.skippedChangedCount || 0) > 0
                ? `ずれを直した商品 ${(Number(reconcileResult.appliedCount || 0) + Number(reconcileResult.pushedToShopifyCount || 0)).toLocaleString()}件（レジを直した ${Number(reconcileResult.appliedCount || 0).toLocaleString()}・Shopify を直した ${Number(reconcileResult.pushedToShopifyCount || 0).toLocaleString()}）${Number(reconcileResult.skippedChangedCount || 0) > 0 ? `（途中でレジの数が変わったため見送り ${Number(reconcileResult.skippedChangedCount).toLocaleString()}件）` : ''}。`
                : 'ずれは見ただけで、まだ直していません。'}
              {Number(reconcileResult.catchup?.applied || 0) > 0 && (
                <><br />届いていなかったネットの発送・返品をレジに反映：{Number(reconcileResult.catchup.applied).toLocaleString()}件。</>
              )}
              {reconcileResult.pushBlockedByCatchup && (
                <><br /><span className="text-red-600">Shopify の注文を読み直せなかったため、Shopify へは送っていません（{String(reconcileResult.catchup?.error || '')}）。</span></>
              )}
            </div>
          )}
          {reconcileResult?.ok && reconcileApplicableCount > 0 && Number(reconcileResult.appliedCount || 0) + Number(reconcileResult.pushedToShopifyCount || 0) === 0 && (
            <div className="mt-3">
              <button
                type="button"
                onClick={() => runInventoryReconcile({ apply: true })}
                disabled={reconcileRunning || !onReconcileInventory}
                className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border-2 border-gray-700 bg-white px-5 text-sm font-black text-gray-800 transition hover:bg-gray-100 disabled:opacity-60"
              >
                {reconcileRunning ? <LoadingSpinner size={14} /> : <Link size={16} />}
                {reconcileRunning ? '直しています…（数分かかります）' : `ずれ ${reconcileApplicableCount.toLocaleString()}件を直す`}
              </button>
              <p className="mt-1 text-[11px] font-bold leading-relaxed text-gray-500">
                Shopify をレジの数に合わせます。レジの数が違う商品は、先に下の一覧で数を入れて保存してください。
              </p>
            </div>
          )}

          {reconcileResult?.ok && reconcileMismatchRows.length > 0 && (
            <div className="mt-3 overflow-hidden rounded-xl border border-amber-200 bg-white">
              <div className="border-b border-amber-100 bg-amber-50 px-3 py-2 text-xs font-black text-amber-700">
                {(() => {
                  const resolvedCount = reconcileMismatchRows.filter((row) => mismatchResolved[row.productId]).length;
                  return resolvedCount === reconcileMismatchRows.length
                    ? `不一致 ${reconcileMismatchRows.length.toLocaleString()}件 — すべて修正済みです（POS・Shopify は修正前の数）`
                    : `不一致 ${reconcileMismatchRows.length.toLocaleString()}件${resolvedCount ? `（修正済み ${resolvedCount.toLocaleString()}件）` : ''} — 数を入れて保存すると、レジと Shopify の両方をその数にします`;
                })()}
              </div>
              <div className="max-h-96 divide-y divide-gray-100 overflow-y-auto">
                {reconcileMismatchRows.map((row) => {
                  const resolved = mismatchResolved[row.productId];
                  return (
                    <div key={row.productId} className="flex items-center gap-3 px-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-black text-gray-800">{row.name || '(名称未設定)'}</div>
                        <div className="truncate text-[11px] font-bold text-gray-500">
                          {[row.sku, row.barcode].filter(Boolean).join(' / ') || 'コードなし'}
                        </div>
                      </div>
                      <div className="shrink-0 text-right text-[11px] font-bold text-gray-500">
                        <div>POS <span className="font-black text-gray-800">{Number(row.pos || 0).toLocaleString()}</span> / Shopify <span className="font-black text-gray-800">{Number(row.shopify || 0).toLocaleString()}</span></div>
                        <div className={Number(row.diff || 0) > 0 ? 'text-red-500' : 'text-ui'}>差分 {Number(row.diff || 0) > 0 ? '+' : ''}{Number(row.diff || 0).toLocaleString()}</div>
                      </div>
                      {resolved !== undefined ? (
                        <span className="shrink-0 rounded-lg bg-gray-100 px-3 py-2 text-xs font-black text-gray-900">修正済み：{resolved.label}</span>
                      ) : (
                        <div className="flex shrink-0 items-center gap-1">
                          <input
                            type="number"
                            value={mismatchDrafts[row.productId] ?? ''}
                            onChange={(event) => setMismatchDrafts((current) => ({ ...current, [row.productId]: event.target.value }))}
                            placeholder={String(row.pos ?? '')}
                            className="border-2 border-gray-200 bg-white hover:border-gray-300 h-9 w-20 rounded-lg px-2 text-right text-sm font-bold outline-none focus:border-ui"
                          />
                          <button
                            type="button"
                            disabled={mismatchSavingId === row.productId || (mismatchDrafts[row.productId] ?? '') === ''}
                            onClick={() => saveMismatchInventory(row)}
                            className="inline-flex h-9 items-center rounded-lg bg-gray-700 px-3 text-xs font-black text-white transition hover:bg-gray-900 disabled:opacity-40"
                          >
                            {mismatchSavingId === row.productId ? '…' : '保存'}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {reconcileResult?.ok && reconcileMissingRows.length > 0 && (
            <div className="mt-3 overflow-hidden rounded-xl border border-gray-200 bg-gray-50">
              <div className="border-b border-gray-200 px-3 py-2 text-[11px] font-black leading-relaxed text-gray-500">
                Shopify側に無し {reconcileMissingRows.length.toLocaleString()}件 — ひも付け先の Shopify 商品が消えていて、同じバーコードの商品も見つからないもの。Shopify に同じバーコードで登録すると自動でひも付きます。
              </div>
              <div className="max-h-60 divide-y divide-gray-100 overflow-y-auto">
                {reconcileMissingRows.map((row) => (
                  <div key={row.productId} className="flex items-center justify-between gap-3 px-3 py-2">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-bold text-gray-700">{row.name || '(名称未設定)'}</div>
                      <div className="truncate text-[11px] font-bold text-gray-500">{[row.sku, row.barcode].filter(Boolean).join(' / ') || 'コードなし'}</div>
                    </div>
                    <div className="shrink-0 text-[11px] font-bold text-gray-500">POS {Number(row.pos || 0).toLocaleString()}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="rounded-2xl border-2 border-gray-100 bg-white p-4">
          <div className="text-sm font-black text-gray-700">価格・SKU・JANの差分を確認</div>
          <p className="mt-1 text-[11px] font-bold leading-relaxed text-gray-500">
            紐付け済み商品について、POSとShopifyの<span className="text-gray-500">価格・SKU・JAN</span>を突合します。
            <span className="text-gray-500">読み取りのみ</span>で、POSにもShopifyにも書き込みません。
            <br />価格はShopifyへ送るときと同じ計算（税・価格設定の「Shopify価格」）でPOS側の値を出しています。POS側が空の項目は比べません。
          </p>

          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={runVariantDiffReport}
              disabled={variantDiffRunning || !onReportVariantDiff}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-gray-700 px-5 text-sm font-black text-white transition hover:bg-gray-900 disabled:opacity-60"
            >
              {variantDiffRunning ? <LoadingSpinner size={14} /> : <Link size={16} />}
              {variantDiffRunning ? '突合中…（数十秒〜数分かかります）' : '価格・SKU・JANの差分を確認する'}
            </button>
            {variantDiffResult?.ok && (variantDiffResult.rows || []).length > 0 && (
              <button
                type="button"
                onClick={downloadVariantDiffCsv}
                className="inline-flex h-11 items-center justify-center rounded-2xl border-2 border-gray-200 bg-white px-4 text-sm font-black text-gray-600 transition hover:border-gray-300"
              >
                CSVで保存
              </button>
            )}
          </div>

          {variantDiffError && (
            <div className="mt-3 rounded-xl border border-red-100 bg-red-50 px-3 py-2 text-xs font-bold text-red-600">
              {variantDiffError}
            </div>
          )}
          {variantDiffResult?.ok && (
            <div className={`mt-3 rounded-xl border px-3 py-2 text-xs font-bold leading-relaxed ${
              Number(variantDiffResult.diffProducts || 0) + Number(variantDiffResult.missingInShopify || 0) > 0
                ? 'border-amber-200 bg-amber-50 text-amber-700'
                : 'border-gray-200 bg-gray-100 text-gray-900'
            }`}>
              突合完了：紐付け {Number(variantDiffResult.totalLinked || 0).toLocaleString()}件中、
              一致 {Number(variantDiffResult.matched || 0).toLocaleString()} /
              食い違い {Number(variantDiffResult.diffProducts || 0).toLocaleString()}（価格 {Number(variantDiffResult.priceDiffs || 0).toLocaleString()}〔うち公開中 {Number(variantDiffResult.activePriceDiffs || 0).toLocaleString()}・Shopifyでセール中 {Number(variantDiffResult.salePriceDiffs || 0).toLocaleString()}〕 ・
              SKU {Number(variantDiffResult.skuDiffs || 0).toLocaleString()}〔うちShopify側が空 {Number(variantDiffResult.skuEmptyInShopify || 0).toLocaleString()}〕 ・
              JAN {Number(variantDiffResult.barcodeDiffs || 0).toLocaleString()}）/
              Shopify側に無し {Number(variantDiffResult.missingInShopify || 0).toLocaleString()}。
              <br />Shopifyのバリアント {Number(variantDiffResult.shopifyVariantsScanned || 0).toLocaleString()}件のうち、POSと紐付いていないもの {Number(variantDiffResult.shopifyOnlyVariants || 0).toLocaleString()}件。
              {variantDiffResult.truncated ? `（明細は先頭${Number(variantDiffResult.reportedRows || 0).toLocaleString()}件まで）` : ''}
            </div>
          )}

          {variantDiffResult?.ok && (variantDiffResult.rows || []).length > 0 && (
            <div className="mt-3 overflow-hidden rounded-xl border border-gray-200 bg-white">
              <div className="flex flex-wrap gap-1 border-b border-gray-100 bg-gray-50 px-2 py-2">
                {[
                  ['price', '価格'],
                  ['sku', 'SKU'],
                  ['barcode', 'JAN'],
                  ['missing', 'Shopify側に無し']
                ].map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setVariantDiffFilter(key)}
                    className={`rounded-lg px-3 py-1.5 text-xs font-black transition ${
                      variantDiffFilter === key ? 'bg-ui text-white' : 'bg-white text-gray-500 hover:text-gray-800'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="max-h-96 divide-y divide-gray-100 overflow-y-auto">
                {variantDiffRows.length === 0 && (
                  <div className="px-3 py-4 text-center text-xs font-bold text-gray-500">該当なし</div>
                )}
                {variantDiffRows.length > 300 && (
                  <div className="px-3 py-2 text-[11px] font-bold text-gray-500">
                    {variantDiffRows.length.toLocaleString()}件のうち先頭300件を表示しています。全件は「CSVで保存」で確認できます。
                  </div>
                )}
                {variantDiffRows.slice(0, 300).map((row) => {
                  const pair = {
                    price: [row.posPrice != null ? `¥${Number(row.posPrice).toLocaleString()}` : '—', row.shopifyPrice != null ? `¥${Number(row.shopifyPrice).toLocaleString()}` : '—'],
                    sku: [row.posSku || '—', row.shopifySku || '（空）'],
                    barcode: [row.posBarcode || '—', row.shopifyBarcode || '（空）']
                  }[variantDiffFilter];
                  return (
                    <div key={row.productId} className="flex items-center gap-3 px-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-black text-gray-800">{row.name || '(名称未設定)'}</div>
                        <div className="truncate text-[11px] font-bold text-gray-500">
                          {row.reason === 'missingInShopify'
                            ? ([row.sku, row.barcode].filter(Boolean).join(' / ') || 'コードなし')
                            : [row.shopifyTitle, row.shopifyStatus, row.shopifyEnabled ? 'Shopify同期ON' : 'Shopify同期OFF'].filter(Boolean).join(' / ')}
                        </div>
                      </div>
                      {pair && (
                        <div className="shrink-0 text-right text-[11px] font-bold text-gray-500">
                          POS <span className="font-black text-gray-800">{pair[0]}</span> / Shopify <span className="font-black text-gray-800">{pair[1]}</span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div className="rounded-2xl border-2 border-gray-100 bg-white p-4">
          <div className="text-sm font-black text-gray-700">EC売上の取り込み（分析用）</div>
          <p className="mt-1 text-[11px] font-bold leading-relaxed text-gray-500">
            Shopify（EC）の注文を取り込み、分析ダッシュボードの<span className="text-gray-500">「EC / 全体」</span>で見られるようにします。
            税抜（純売上）も店頭と同じ基準で集計します。<span className="text-gray-500">レジ締め・POS履歴には一切混ざりません</span>（分析専用の別データ）。
            <br />※<span className="text-gray-500">毎時自動</span>で取り込まれます（「EC売上の取込を有効にする」ONの店舗のみ）。下のボタンは手動実行/初回のバックフィル用です。
            <br />※<span className="text-gray-500">read_orders スコープ</span>がShopify側に必要です（未設定だと認証エラー）。取込対象は直近60日。
          </p>

          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => runEcOrdersSync(false)}
              disabled={ecSyncRunning || !onSyncEcOrders || !draft.ecSalesSyncEnabled}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-gray-900 px-5 text-sm font-black text-white transition hover:bg-gray-900 disabled:opacity-60"
            >
              {ecSyncRunning ? <LoadingSpinner size={14} /> : <Link size={16} />}
              {ecSyncRunning ? '取り込み中…' : '今すぐ取り込む'}
            </button>
            <button
              type="button"
              onClick={() => runEcOrdersSync(true)}
              disabled={ecSyncRunning || !onSyncEcOrders || !draft.ecSalesSyncEnabled}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border-2 border-gray-200 bg-gray-100 px-4 text-sm font-black text-gray-900 transition hover:bg-gray-100 disabled:opacity-60"
            >
              直近60日をバックフィル
            </button>
          </div>

          {!draft.ecSalesSyncEnabled && (
            <div className="mt-3 rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-[11px] font-bold text-gray-500">
              「EC売上の取込を有効にする」をONにして保存してから実行してください。
            </div>
          )}
          {ecSyncError && (
            <div className="mt-3 rounded-xl border border-red-100 bg-red-50 px-3 py-2 text-xs font-bold text-red-600">
              {ecSyncError}
            </div>
          )}
          {ecSyncResult?.ok && (
            <div className="mt-3 rounded-xl border border-gray-200 bg-gray-100 px-3 py-2 text-xs font-bold leading-relaxed text-gray-900">
              {ecSyncResult.skipped
                ? 'EC売上の取込が無効のためスキップしました（設定をONにして保存してください）。'
                : `取り込み完了：注文 ${Number(ecSyncResult.upserted || 0).toLocaleString()}件 / 明細マッチ ${Number(ecSyncResult.matchedItems || 0).toLocaleString()} ・未マッチ ${Number(ecSyncResult.unmatchedItems || 0).toLocaleString()}。分析の「EC/全体」で確認できます。`}
            </div>
          )}
        </div>
      </div>
      {inventorySyncIssue && (
        <div className="mx-5 mb-5">
          <div className="text-xs font-black text-red-600">
            {inventorySyncIssue.keptOn ? '在庫連携は ON のままですが、Shopify からの通知を登録できませんでした。' : '在庫連携を ON にできませんでした（OFF のまま保存しました）。'}
          </div>
          <ShopifySetupErrorNote error={inventorySyncIssue.error} />
        </div>
      )}
      <ChangesBar dirty={ecDirty} loading={saving || shopifyPriceSyncSaving} onSave={saveAll} onDiscard={discardAll} message="EC連携の設定を変更しました" />
    </section>
  );
};


const SimpleTextInput = ({ label, value, onChange, type = 'text', disabled = false, helpText = '' }) => (
  <label className="block">
    <span className="mb-2 block text-[11px] font-black tracking-widest text-gray-500">{label}</span>
    <input
      type={type}
      value={value ?? ''}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
      className={classNames(
        'h-12 w-full rounded-2xl border-2 px-4 text-sm font-bold outline-none transition focus:border-ui',
        disabled
          ? 'cursor-default border-gray-200 bg-gray-50 text-gray-500'
          : 'border-gray-200 bg-white text-gray-700 hover:border-gray-300'
      )}
    />
    {helpText && (
      <span className="mt-1.5 block text-[11px] font-bold leading-relaxed text-gray-500">
        {helpText}
      </span>
    )}
  </label>
);


const SimpleOptionSelectInput = ({
  label,
  value,
  onChange,
  options = [],
  disabled = false,
  placeholder = '選択してください',
  helpText = ''
}) => (
  <label className="block">
    <span className="mb-2 block text-[11px] font-black tracking-widest text-gray-500">{label}</span>
    <select
      value={value ?? ''}
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled}
      className={classNames(
        'h-12 w-full rounded-2xl border-2 border-gray-200 bg-white px-4 text-sm font-bold text-gray-700 outline-none transition hover:border-gray-300 focus:border-ui',
        disabled ? 'cursor-not-allowed bg-gray-50 text-gray-500' : ''
      )}
    >
      <option value="">{placeholder}</option>
      {options.map((option) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
    {helpText && (
      <span className="mt-1.5 block text-[11px] font-bold leading-relaxed text-gray-500">
        {helpText}
      </span>
    )}
  </label>
);

const SimpleDisplayField = ({ label, value, muted = false, helpText = '' }) => (
  <div className="block">
    <span className="mb-2 block text-[11px] font-black tracking-widest text-gray-500">{label}</span>
    <div
      className={classNames(
        'flex min-h-12 w-full items-center rounded-2xl border-2 px-4 text-sm font-black',
        muted
          ? 'border-ui-100 bg-ui-50 text-ui'
          : 'border-gray-100 bg-gray-50 text-gray-700'
      )}
    >
      {value || '未設定'}
    </div>
    {helpText && (
      <span className="mt-1.5 block text-[11px] font-bold leading-relaxed text-gray-500">
        {helpText}
      </span>
    )}
  </div>
);

const SimpleTextareaInput = ({ label, value, onChange, rows = 6, disabled = false, helpText = '' }) => (
  <label className="block">
    <span className="mb-2 block text-[11px] font-black tracking-widest text-gray-500">{label}</span>
    <textarea
      value={value ?? ''}
      rows={rows}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
      className={classNames(
        'w-full resize-y rounded-2xl border-2 px-4 py-3 text-sm font-bold leading-relaxed outline-none transition focus:border-ui',
        disabled
          ? 'cursor-default border-gray-200 bg-gray-50 text-gray-500'
          : 'border-gray-200 bg-white text-gray-700 hover:border-gray-300'
      )}
    />
    {helpText && (
      <span className="mt-1.5 block text-[11px] font-bold leading-relaxed text-gray-500">
        {helpText}
      </span>
    )}
  </label>
);

const PosModalSelect = ({
  label,
  value,
  onChange,
  options = [],
  placeholder = '選択してください',
  searchPlaceholder = '検索',
  createLabel = '新規作成',
  onCreate,
  onCreateSave,
  onCreated,
  onSelected,
  createFields = [],
  createInitialValue = {},
  disabled = false,
  compact = false,
  getOptionLabel = (option) => option?.name || option?.label || option?.id || '',
  getOptionSubLabel = (option) => option?.kana || option?.supplierName || option?.contactName || option?.id || ''
}) => {
  const [open, setOpen] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [createMode, setCreateMode] = useState(false);
  const [createDraft, setCreateDraft] = useState({ ...createInitialValue });
  const [creating, setCreating] = useState(false);

  const selectedOption = options.find((option) => String(option.id) === String(value || '')) || null;

  const filteredOptions = useMemo(() => {
    const normalizedKeyword = keyword.trim().toLowerCase();
    if (!normalizedKeyword) return options;

    return options.filter((option) => JSON.stringify(option).toLowerCase().includes(normalizedKeyword));
  }, [keyword, options]);

  const closeModal = () => {
    setOpen(false);
    setKeyword('');
    setCreateMode(false);
    setCreateDraft({ ...createInitialValue });
  };

  const selectOption = (option) => {
    onChange(option?.id || '', option || null);
    closeModal();
    onSelected?.();
  };

  const clearSelection = () => {
    onChange('', null);
    closeModal();
    onSelected?.();
  };

  const handleCreate = () => {
    if (typeof onCreateSave === 'function') {
      setCreateMode(true);
      setCreateDraft({ ...createInitialValue });
      return;
    }

    closeModal();
    onCreate?.();
  };

  const normalizeCreatedPayload = () => {
    const payload = { ...createDraft };

    for (const field of createFields) {
      if (field.type === 'number' && payload[field.id] !== undefined) {
        const raw = String(payload[field.id] ?? '').trim();
        payload[field.id] = raw === '' ? null : Number(raw);
      } else if (typeof payload[field.id] === 'string') {
        payload[field.id] = payload[field.id].trim();
      }
    }

    payload.name = String(payload.name || '').trim();
    payload.isActive = payload.isActive !== false;

    return payload;
  };

  const saveCreatedItem = async () => {
    const payload = normalizeCreatedPayload();

    if (!payload.name) {
      alert('名称を入力してください');
      return;
    }

    if (typeof onCreateSave !== 'function') return;

    setCreating(true);
    try {
      const createdResult = await onCreateSave(payload);
      const createdId = typeof createdResult === 'string'
        ? createdResult
        : createdResult?.id || payload.id || '';
      const createdOption = {
        ...payload,
        ...(createdResult && typeof createdResult === 'object' ? createdResult : {}),
        id: createdId || payload.id || `created:${Date.now()}`,
        name: createdResult?.name || payload.name || ''
      };

      onChange(createdOption.id, createdOption);
      closeModal();
      onSelected?.();
      if (typeof onCreated === 'function') {
        await onCreated(createdOption, payload);
      }
    } catch (error) {
      console.error('failed to create modal option', error);
      alert(`保存に失敗しました: ${error?.message || error}`);
    } finally {
      setCreating(false);
    }
  };

  const renderCreateInput = (field) => {
    if (field.type === 'modalSelect') {
      return (
        <PosModalSelect
          key={field.id}
          label={field.label}
          value={createDraft[field.id]}
          options={field.options || []}
          placeholder={field.placeholder || '選択してください'}
          searchPlaceholder={field.searchPlaceholder || '検索'}
          createLabel={field.createLabel || '新規作成'}
          onCreateSave={field.onCreateSave}
          createFields={field.createFields || []}
          createInitialValue={field.createInitialValue || {}}
          getOptionLabel={field.getOptionLabel}
          getOptionSubLabel={field.getOptionSubLabel}
          onChange={(value, option) => {
            setCreateDraft((current) => ({
              ...current,
              [field.id]: value,
              ...(typeof field.buildPatch === 'function' ? field.buildPatch(option) : {})
            }));
          }}
        />
      );
    }

    if (field.type === 'select') {
      return (
        <label key={field.id} className="block">
          <span className="mb-2 block text-[11px] font-black tracking-widest text-gray-500">{field.label}</span>
          <select
            value={createDraft[field.id] ?? ''}
            onChange={(event) => setCreateDraft((current) => ({ ...current, [field.id]: event.target.value }))}
            className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-2xl px-4 text-sm font-bold text-gray-700 outline-none focus:border-ui"
          >
            <option value="">{field.placeholder || '選択してください'}</option>
            {(field.options || []).map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
      );
    }

    if (field.type === 'textarea') {
      return (
        <label key={field.id} className="block">
          <span className="mb-2 block text-[11px] font-black tracking-widest text-gray-500">{field.label}</span>
          <textarea
            value={createDraft[field.id] ?? ''}
            rows={field.rows || 5}
            onChange={(event) => setCreateDraft((current) => ({ ...current, [field.id]: event.target.value }))}
            className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full resize-y rounded-2xl px-4 py-3 text-sm font-bold leading-relaxed text-gray-700 outline-none focus:border-ui"
          />
        </label>
      );
    }

    return (
      <label key={field.id} className="block">
        <span className="mb-2 block text-[11px] font-black tracking-widest text-gray-500">{field.label}</span>
        <input
          type={field.type || 'text'}
          inputMode={field.type === 'number' ? 'decimal' : undefined}
          value={createDraft[field.id] ?? ''}
          onChange={(event) => setCreateDraft((current) => ({ ...current, [field.id]: event.target.value }))}
          className="border-2 border-gray-200 bg-white hover:border-gray-300 h-12 w-full rounded-2xl px-4 text-sm font-bold text-gray-700 outline-none focus:border-ui"
        />
      </label>
    );
  };

  const modalNode = open ? (
    <div className="fixed inset-0 z-[9999] flex items-start justify-center bg-gray-900/55 px-5 pb-5 pt-20 backdrop-blur-sm">
      <div className="flex h-[min(760px,calc(100vh-7rem))] w-full max-w-2xl flex-col overflow-hidden rounded-[2rem] bg-white shadow-2xl">
        <div className="shrink-0 border-b border-gray-100 bg-gray-50 px-6 py-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="text-xs font-black uppercase tracking-[0.2em] text-ui">
                {createMode ? 'Create' : 'Select'}
              </p>
              <h3 className="mt-1 text-xl font-black tracking-tight text-gray-900">
                {createMode ? createLabel : label}
              </h3>
            </div>
            <button
              type="button"
              onClick={closeModal}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-white text-gray-500 shadow-sm transition hover:text-gray-700"
              aria-label="閉じる"
            >
              <X size={18} />
            </button>
          </div>

          {!createMode && (
            <div className="mt-4 flex flex-col gap-3 sm:flex-row">
              <SearchField className="min-w-0 flex-1" value={keyword} onChange={setKeyword} placeholder={searchPlaceholder} autoFocus />
              {(onCreate || onCreateSave) && (
                <button
                  type="button"
                  onClick={handleCreate}
                  className="inline-flex h-12 shrink-0 items-center justify-center gap-2 rounded-2xl bg-gray-900 px-5 text-sm font-black text-white shadow-lg shadow-gray-200/20"
                >
                  <Plus size={16} />
                  {createLabel}
                </button>
              )}
            </div>
          )}
        </div>

        {createMode ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-6">
            <div className="space-y-4">
              {createFields.map((field) => renderCreateInput(field))}
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            <button
              type="button"
              onClick={clearSelection}
              className="mb-2 flex w-full items-center justify-between rounded-2xl px-4 py-3 text-left text-sm font-black text-gray-500 transition hover:bg-gray-50"
            >
              <span>未選択にする</span>
              {!value && <Check size={16} className="text-ui" />}
            </button>

            {filteredOptions.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-gray-200 bg-gray-50 p-8 text-center text-sm font-bold text-gray-500">
                該当する項目がありません。
              </div>
            ) : (
              <div className="space-y-1">
                {filteredOptions.map((option) => {
                  const isSelected = String(option.id) === String(value || '');
                  return (
                    <button
                      type="button"
                      key={option.id}
                      onClick={() => selectOption(option)}
                      className={classNames(
                        'flex w-full items-center justify-between gap-4 rounded-2xl px-4 py-3 text-left transition',
                        isSelected ? 'bg-ui-50 text-ui' : 'hover:bg-gray-50 text-gray-700'
                      )}
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-black">{getOptionLabel(option)}</span>
                        <span className="mt-1 block truncate text-xs font-bold text-gray-500">{getOptionSubLabel(option)}</span>
                      </span>
                      {isSelected && <Check size={17} className="shrink-0 text-ui" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        <div className="shrink-0 border-t border-gray-100 bg-white px-6 py-4">
          {createMode ? (
            <div className="flex justify-between gap-3">
              <button
                type="button"
                onClick={() => setCreateMode(false)}
                disabled={creating}
                className="rounded-2xl bg-gray-100 px-5 py-3 text-sm font-black text-gray-500 disabled:opacity-60"
              >
                戻る
              </button>
              <button
                type="button"
                onClick={saveCreatedItem}
                disabled={creating}
                className="inline-flex items-center justify-center gap-2 rounded-2xl bg-gray-900 px-5 py-3 text-sm font-black text-white shadow-lg shadow-gray-200/20 disabled:opacity-60"
              >
                {creating ? <LoadingSpinner size={16} /> : <Save size={14} />}
                保存して選択
              </button>
            </div>
          ) : (
            <div className="text-right">
              <button
                type="button"
                onClick={closeModal}
                className="rounded-2xl bg-gray-100 px-5 py-3 text-sm font-black text-gray-500"
              >
                閉じる
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  ) : null;

  return (
    <div className="block">
      {!compact && (
        <span className="mb-2 block text-[11px] font-black tracking-widest text-gray-500">{label}</span>
      )}
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen(true)}
        className={classNames(
          compact
            ? 'flex h-9 w-full items-center justify-between gap-2 rounded-lg border-2 pl-2.5 pr-3.5 text-left text-sm font-black outline-none transition focus:border-ui' // ▼の右は14px(選択欄と同じ)
            : 'flex h-12 w-full items-center justify-between gap-3 rounded-xl border-2 pl-4 pr-3.5 text-left text-sm font-bold outline-none transition focus:border-ui',
          disabled
            ? compact
              ? 'cursor-default border-gray-100 bg-gray-50 text-gray-500'
              : 'cursor-default border-gray-100 bg-gray-50 text-gray-500'
            : compact
              ? 'border-gray-200 bg-white text-gray-800 hover:border-gray-300'
              : 'border-gray-200 bg-white text-gray-700 hover:border-gray-300'
        )}
      >
        <span className={selectedOption ? 'truncate text-gray-800' : 'truncate text-gray-500'}>
          {selectedOption ? getOptionLabel(selectedOption) : placeholder}
        </span>
        <ChevronDown size={compact ? 14 : 16} className="shrink-0 text-gray-500" />
      </button>

      {modalNode && createPortal(modalNode, document.body)}
    </div>
  );
};


const ProductBrandModalSelect = ({
  value,
  onChange,
  brands = [],
  suppliers = [],
  productSalesAreas = [],
  onSaveBrand,
  onSaveSupplier,
  onSelected,
  compact = false
}) => (
  <PosModalSelect
    label="ブランド"
    value={value}
    options={brands}
    onSelected={onSelected}
    placeholder="ブランドを選択"
    searchPlaceholder="ブランド名・仕入先・IDで検索"
    createLabel="ブランドを新規作成"
    onCreateSave={onSaveBrand}
    createFields={[
      { id: 'name', label: 'ブランド名' },
      { id: 'kana', label: 'かな' },
      {
        id: 'supplierId',
        label: '仕入先',
        type: 'modalSelect',
        options: suppliers,
        placeholder: '仕入先を選択',
        searchPlaceholder: '仕入先名・IDで検索',
        createLabel: '仕入先を新規作成',
        onCreateSave: onSaveSupplier,
        createFields: supplierCreateFields,
        createInitialValue: supplierCreateInitialValue,
        getOptionLabel: (option) => option.name || option.id,
        getOptionSubLabel: (option) => option.smaregiSupplierId || option.supplierSmaregiId || option.contactName || option.tel || option.id,
        buildPatch: (supplier) => ({
          supplierName: supplier?.name || ''
        })
      },
      // ブランド既定の売り場。新規商品登録時の初期売り場として使う。
      {
        id: 'defaultSalesAreaId',
        label: 'デフォルト売り場',
        type: 'modalSelect',
        options: productSalesAreas,
        placeholder: '売り場を選択',
        searchPlaceholder: '売り場名・IDで検索',
        getOptionLabel: (option) => option.name || option.id,
        getOptionSubLabel: (option) => option.id,
        buildPatch: (salesArea) => ({
          defaultSalesAreaName: salesArea?.name || ''
        })
      },
      // note はブランドプロフィール。Shopify 同期で商品ページのブランド説明（my_fields._brand）に入る。
      { id: 'note', label: 'ブランドプロフィール（Shopify の商品ページに出ます）', type: 'textarea', rows: 4 }
    ]}
    createInitialValue={{ name: '', kana: '', supplierId: '', supplierName: '', defaultSalesAreaId: '', defaultSalesAreaName: '', note: '', isActive: true }}
    getOptionLabel={(option) => option.name || option.id}
    getOptionSubLabel={(option) => {
      const supplier = suppliers.find((supplierItem) => supplierItem.id === option?.supplierId) || null;
      return [
        option?.kana,
        option?.supplierName || supplier?.name ? `仕入先: ${option?.supplierName || supplier?.name}` : '',
        option?.id
      ].filter(Boolean).join(' / ');
    }}
    onChange={onChange}
    compact={compact}
  />
);

const SimpleToggle = ({ label, checked, onChange, disabled = false }) => (
  <button
    type="button"
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={classNames(
      'flex h-12 items-center justify-between rounded-2xl border-2 px-4 text-sm font-black transition',
      disabled ? 'cursor-default opacity-70' : '',
      checked ? 'border-gray-200 bg-gray-100 text-gray-900' : 'border-gray-100 bg-gray-50 text-gray-500'
    )}
  >
    <span>{label}</span>
    <span>{checked ? 'ON' : 'OFF'}</span>
  </button>
);

const getClassificationGroupName = (value, productCategoryGroups = []) => {
  if (value?.categoryGroupName) return String(value.categoryGroupName || '').trim();

  const matchedGroup = productCategoryGroups.find((group) => (
    group.id === value?.categoryGroupId
    || group.name === value?.categoryGroupName
  ));

  return String(matchedGroup?.name || '').trim();
};

const getClassificationCategoryName = (value, productCategories = []) => {
  if (value?.categoryName) return String(value.categoryName || '').trim();

  const matchedCategory = productCategories.find((category) => category.id === value?.categoryId);
  return String(matchedCategory?.name || '').trim();
};

const buildClassificationBreadcrumb = (value, productCategoryGroups = [], productCategories = []) => {
  const crumbs = [
    String(value?.salesAreaName || '').trim(),
    getClassificationGroupName(value, productCategoryGroups),
    getClassificationCategoryName(value, productCategories),
    String(value?.subCategoryName || '').trim()
  ].filter(Boolean);

  return crumbs.length > 0 ? crumbs.join(' ＞ ') : '分類未設定';
};

const ClassificationChoiceButton = ({
  label,
  subLabel = '',
  active = false,
  disabled = false,
  onClick
}) => (
  <button
    type="button"
    disabled={disabled}
    onClick={onClick}
    className={classNames(
      'group rounded-2xl border px-4 py-3 text-left transition focus:outline-none focus:ring-2 focus:ring-ui-100',
      disabled
        ? 'cursor-default border-gray-200 bg-white text-gray-500 opacity-45'
        : active
          ? 'hover:border-gray-900 hover:bg-gray-900 hover:text-white'
          : 'hover:border-ui-100 hover:bg-ui-50 hover:text-gray-950',
      active
        ? 'border-ui bg-ui text-white shadow-gray-900/10'
        : 'border-gray-200 bg-white text-gray-800'
    )}
  >
    <div className="text-sm font-black">{label}</div>
    {subLabel ? (
      <div
        className={classNames(
          'mt-0.5 text-[11px] font-bold transition',
          active ? 'text-gray-200 group-hover:text-gray-200' : 'text-gray-500 group-hover:text-gray-700',
          disabled ? 'group-hover:text-gray-500' : ''
        )}
      >
        {subLabel}
      </div>
    ) : null}
  </button>
);

const ProductClassificationControl = forwardRef(({
  value,
  onChange,
  onApply,
  defaultSalesAreaName = '',
  productSalesAreas = [],
  productCategoryGroups = [],
  productCategories = [],
  productSubCategories = []
}, ref) => {
  const [open, setOpen] = useState(false);
  const [modalDraft, setModalDraft] = useState(value || {});

  const activeValue = open ? modalDraft : (value || {});

  const openModal = () => {
    const base = { ...(value || {}) };
    // 売場未設定の商品は、ブランド既定売場を初期選択して開く（保存はされず、決定時のみ反映）。
    if (!String(base.salesAreaName || '').trim() && String(defaultSalesAreaName || '').trim()) {
      base.salesAreaName = String(defaultSalesAreaName).trim();
    }
    setModalDraft(base);
    setOpen(true);
  };

  useImperativeHandle(ref, () => ({
    openModal
  }));

  const closeModal = () => {
    setModalDraft({ ...(value || {}) });
    setOpen(false);
  };

  const applyModalDraft = () => {
    const gender = resolveEffectiveGender(modalDraft || {}, {
      productCategoryGroups,
      productCategories,
      productSubCategories
    });
    onChange({ ...(modalDraft || {}), gender });
    setOpen(false);
    onApply?.();
  };

  const updateModalDraft = (patch) => {
    setModalDraft((current) => ({
      ...(current || {}),
      ...patch
    }));
  };

  const selectedSalesArea = productSalesAreas.find((salesArea) => salesArea.name === activeValue?.salesAreaName) || null;
  const selectedGroupName = getClassificationGroupName(activeValue, productCategoryGroups);
  const selectedGroup = productCategoryGroups.find((group) => (
    group.id === activeValue?.categoryGroupId
    || group.name === selectedGroupName
  )) || null;
  const selectedCategory = productCategories.find((category) => category.id === activeValue?.categoryId) || null;

  const allowedGroupNames = Array.isArray(selectedSalesArea?.allowedCategoryGroupNames)
    ? selectedSalesArea.allowedCategoryGroupNames.map((name) => String(name || '').trim()).filter(Boolean)
    : [];

  const groupOptions = allowedGroupNames.length > 0
    ? productCategoryGroups.filter((group) => allowedGroupNames.includes(String(group.name || '').trim()))
    : productCategoryGroups;

  // 非表示（isActive:false）は選択肢に出さない。ただし今選ばれているものは残す【12-10】
  const categoryOptions = selectedGroup
    ? sortMasterOptions(productCategories.filter((category) => (
      (category.isActive !== false || category.id === activeValue?.categoryId)
      && (category.groupId === selectedGroup.id
      || category.categoryGroupId === selectedGroup.id
      || category.groupName === selectedGroup.name
      || category.categoryGroupName === selectedGroup.name)
    )))
    : [];

  const subCategoryOptions = selectedCategory
    ? sortMasterOptions(productSubCategories.filter((subCategory) => (
      (subCategory.isActive !== false || subCategory.id === activeValue?.subCategoryId)
      && (subCategory.categoryId === selectedCategory.id
      || subCategory.categoryName === selectedCategory.name)
    )))
    : [];

  const breadcrumb = buildClassificationBreadcrumb(activeValue, productCategoryGroups, productCategories);

  const selectSalesArea = (salesArea) => {
    updateModalDraft({
      salesAreaName: salesArea?.name || '',
      categoryGroupId: '',
      categoryGroupName: '',
      categoryId: '',
      categoryName: '',
      subCategoryName: ''
    });
  };

  const selectGroup = (group) => {
    updateModalDraft({
      categoryGroupId: group?.id || '',
      categoryGroupName: group?.name || '',
      categoryId: '',
      categoryName: '',
      subCategoryName: ''
    });
  };

  const selectCategory = (category) => {
    updateModalDraft({
      categoryId: category?.id || '',
      categoryName: category?.name || '',
      categoryGroupId: category?.groupId || category?.categoryGroupId || activeValue?.categoryGroupId || '',
      categoryGroupName: selectedGroup?.name || category?.groupName || category?.categoryGroupName || activeValue?.categoryGroupName || '',
      departmentId: category?.departmentId || activeValue?.departmentId || 'retail',
      subCategoryName: ''
    });
  };

  const selectSubCategory = (subCategory) => {
    updateModalDraft({
      subCategoryName: subCategory?.name || ''
    });
  };

  const selectGender = (gender) => {
    updateModalDraft({ gender: normalizeGenderValue(gender) });
  };

  // 支配的な性別設定(固定/選択)。分類の選択に追従して変わる。
  const genderConfig = resolveClassificationGenderConfig(activeValue, {
    productCategoryGroups,
    productCategories,
    productSubCategories
  });
  // 選択モードでの現在の明示値(空欄=自動継承)。
  const activeGender = genderConfig.mode === 'select'
    ? normalizeGenderValue(activeValue?.gender)
    : genderConfig.fixed;
  // 空欄(自動)のときに適用される上層の継承値。注記表示に使う。
  const inheritedGender = resolveEffectiveGender(
    { ...(activeValue || {}), gender: '' },
    { productCategoryGroups, productCategories, productSubCategories }
  );
  const inheritedGenderLabel = GENDER_OPTIONS.find((option) => option.value === inheritedGender)?.label || '性別なし';

  const modalNode = open ? (
    <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-gray-950/50 px-4 py-6 backdrop-blur-sm">
      <div className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-[2rem] bg-white shadow-2xl">
        <div className="flex items-start justify-between gap-4 border-b border-gray-100 px-6 py-5">
          <div className="min-w-0">
            <h3 className="mt-1 text-xl font-black text-gray-900">商品分類を選択</h3>
            <p className="mt-2 text-sm font-bold leading-relaxed text-gray-500">
              売場から順番に選ぶと、候補が自動で絞り込まれます。
            </p>
          </div>
          <button
            type="button"
            onClick={closeModal}
            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-gray-100 text-xl font-black text-gray-500 transition hover:bg-gray-200"
            aria-label="閉じる"
          >
            ×
          </button>
        </div>

        <div className="border-b border-gray-100 bg-gray-50 px-6 py-4">
          <div className="text-xs font-black text-gray-500">現在の分類</div>
          <div className="mt-1 rounded-2xl bg-white px-4 py-3 text-sm font-black text-gray-800 shadow-sm">
            {breadcrumb}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <div className="grid gap-5 lg:grid-cols-4">
            <section className="space-y-3">
              <div>
                <div className="text-sm font-black text-gray-900">1. 売場</div>
                <div className="mt-1 text-xs font-bold text-gray-500">最初に店頭の売場を選びます。</div>
              </div>
              <div className="space-y-2">
                {productSalesAreas.map((salesArea) => (
                  <ClassificationChoiceButton
                    key={salesArea.id || salesArea.name}
                    label={salesArea.displayName || salesArea.name}
                    subLabel={salesArea.name}
                    active={activeValue?.salesAreaName === salesArea.name}
                    onClick={() => selectSalesArea(salesArea)}
                  />
                ))}
              </div>
            </section>

            <section className="space-y-3">
              <div>
                <div className="text-sm font-black text-gray-900">2. カテゴリーグループ</div>
                <div className="mt-1 text-xs font-bold text-gray-500">売場に紐付いたグループだけ表示します。</div>
              </div>
              <div className="space-y-2">
                {groupOptions.map((group) => (
                  <ClassificationChoiceButton
                    key={group.id || group.name}
                    label={group.name}
                    active={selectedGroup?.id === group.id || selectedGroupName === group.name}
                    disabled={!activeValue?.salesAreaName}
                    onClick={() => selectGroup(group)}
                  />
                ))}
                {activeValue?.salesAreaName && groupOptions.length === 0 && (
                  <div className="rounded-2xl border border-dashed border-gray-200 bg-gray-50 px-4 py-5 text-xs font-bold leading-relaxed text-gray-500">
                    この売場に紐付いたカテゴリーグループがありません。
                  </div>
                )}
              </div>
            </section>

            <section className="space-y-3">
              <div>
                <div className="text-sm font-black text-gray-900">3. カテゴリー</div>
                <div className="mt-1 text-xs font-bold text-gray-500">グループ配下のカテゴリーを選びます。</div>
              </div>
              <div className="space-y-2">
                {categoryOptions.map((category) => (
                  <ClassificationChoiceButton
                    key={category.id || category.name}
                    label={category.name}
                    active={activeValue?.categoryId === category.id}
                    disabled={!selectedGroup}
                    onClick={() => selectCategory(category)}
                  />
                ))}
                {selectedGroup && categoryOptions.length === 0 && (
                  <div className="rounded-2xl border border-dashed border-gray-200 bg-gray-50 px-4 py-5 text-xs font-bold leading-relaxed text-gray-500">
                    このグループにカテゴリーがありません。
                  </div>
                )}
              </div>
            </section>

            <section className="space-y-3">
              <div>
                <div className="text-sm font-black text-gray-900">4. サブカテゴリー</div>
                <div className="mt-1 text-xs font-bold text-gray-500">必要な場合だけ選択します。</div>
              </div>
              <div className="space-y-2">
                <ClassificationChoiceButton
                  label="サブカテゴリーなし"
                  active={!activeValue?.subCategoryName}
                  disabled={!selectedCategory}
                  onClick={() => selectSubCategory(null)}
                />
                {subCategoryOptions.map((subCategory) => (
                  <ClassificationChoiceButton
                    key={subCategory.id || subCategory.name}
                    label={subCategory.name}
                    active={activeValue?.subCategoryName === subCategory.name}
                    disabled={!selectedCategory}
                    onClick={() => selectSubCategory(subCategory)}
                  />
                ))}
                {selectedCategory && subCategoryOptions.length === 0 && (
                  <div className="rounded-2xl border border-dashed border-gray-200 bg-gray-50 px-4 py-5 text-xs font-bold leading-relaxed text-gray-500">
                    このカテゴリーにサブカテゴリーはありません。
                  </div>
                )}
              </div>
            </section>

            {genderConfig.mode && (
              <section className="space-y-3">
                <div>
                  <div className="text-sm font-black text-gray-900">5. 性別</div>
                  <div className="mt-1 text-xs font-bold text-gray-500">
                    {genderConfig.mode === 'fixed'
                      ? 'このカテゴリーは性別が固定されています。'
                      : `空欄（自動）の場合：${inheritedGenderLabel} が適用されます。個別に変えたい商品だけ選んでください。`}
                  </div>
                </div>
                {genderConfig.mode === 'fixed' ? (
                  <div className="inline-flex items-center gap-2 rounded-2xl border border-gray-200 bg-gray-50 px-4 py-3 text-sm font-black text-gray-700">
                    {GENDER_OPTIONS.find((option) => option.value === genderConfig.fixed)?.label || genderConfig.fixed || '—'}
                    <span className="rounded-full bg-gray-200 px-2 py-0.5 text-[10px] font-black text-gray-500">固定</span>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <ClassificationChoiceButton
                      label="自動（継承）"
                      subLabel={`空欄。上層を継承 → ${inheritedGenderLabel}`}
                      active={!activeGender}
                      onClick={() => selectGender('')}
                    />
                    {GENDER_OPTIONS.map((option) => (
                      <ClassificationChoiceButton
                        key={option.value}
                        label={option.label}
                        active={activeGender === option.value}
                        onClick={() => selectGender(option.value)}
                      />
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-100 bg-white px-6 py-4">
          <div className="min-w-0 text-sm font-black text-gray-700">
            {breadcrumb}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={closeModal}
              className="inline-flex h-11 items-center justify-center rounded-2xl bg-gray-100 px-5 text-sm font-black text-gray-500 transition hover:bg-gray-200"
            >
              キャンセル
            </button>
            <button
              type="button"
              onClick={applyModalDraft}
              className="inline-flex h-11 items-center justify-center rounded-2xl bg-gray-900 px-5 text-sm font-black text-white shadow-lg shadow-gray-200/20 transition hover:bg-gray-800"
            >
              決定
            </button>
          </div>
        </div>
      </div>
    </div>
  ) : null;

  return (
    <div className="space-y-1.5">
      <FieldLabel>分類</FieldLabel>
      <div className="rounded-2xl border border-gray-200 bg-white px-3 py-2">
        <div className="line-clamp-2 text-xs font-black leading-relaxed text-gray-700">
          {breadcrumb}
        </div>
        <button
          type="button"
          onClick={openModal}
          className="mt-2 inline-flex h-8 items-center justify-center rounded-xl bg-gray-900 px-3 text-[11px] font-black text-white transition hover:bg-gray-700"
        >
          分類を変更
        </button>
      </div>

      {modalNode && createPortal(modalNode, document.body)}
    </div>
  );
});

export const SimpleMasterPanel = ({
  label,
  blank,
  items,
  fields,
  onSave,
  onDelete,
  onSaved,
  suppliers = [],
  productCategories = [],
  productCategoryGroups = [],
  productSubCategories = [],
  productSalesAreas = [],
  onSaveSupplier,
  onSaveCategoryGroup,
  onSaveChildItem,
  defaultTaxRate = 10,
  storeId = '',
  cascadeTaxLevel = '',
  // 一覧の上に出す使い方の説明。{ title, items: string[] }
  guide = null
}) => {
  const [draft, setDraft] = useState({ ...blank });
  const [editingId, setEditingId] = useState('');
  const [saving, setSaving] = useState(false);
  const [keyword, setKeyword] = useState('');
  // ブランド一覧を既定売場で絞り込む（'' = 全て / '__none__' = 未設定）。
  const [salesAreaFilter, setSalesAreaFilter] = useState('');
  const [isEditing, setIsEditing] = useState(true);
  const [selectedSnapshot, setSelectedSnapshot] = useState(null);
  const [sortEditMode, setSortEditMode] = useState(false);
  const [sortDraftItems, setSortDraftItems] = useState([]);
  // 一覧を先に出し、追加・編集のときだけフォームに切り替える(割引・カテゴリーなどと同じ型)【10-10】
  const [formOpen, setFormOpen] = useState(false);

  useEffect(() => {
    setEditingId('');
    setDraft({ ...blank });
    setKeyword('');
    setSalesAreaFilter('');
    setIsEditing(true);
    setSelectedSnapshot(null);
    setSortEditMode(false);
    setSortDraftItems([]);
    setFormOpen(false);
  }, [label]);

  // 売場タブ: 原価率(掛け率)が未設定の売場(非表示は除く)。原価の最後の受け皿なので一覧の上で知らせる。
  const salesAreasWithoutCostRate = useMemo(() => {
    if (label !== '売場') return [];
    return (items || []).filter((item) => {
      if (item?.isActive === false) return false;
      const rate = Number(item?.costRate);
      return !(Number.isFinite(rate) && rate > 0);
    });
  }, [label, items]);

  const filteredItems = useMemo(() => {
    let list = items;

    // ブランド一覧のみ: 既定売場での絞り込み
    if (label === 'ブランド' && salesAreaFilter) {
      if (salesAreaFilter === '__none__') {
        list = list.filter((item) => (
          !String(item.defaultSalesAreaId || '').trim() && !String(item.defaultSalesAreaName || '').trim()
        ));
      } else {
        const area = productSalesAreas.find((a) => a.id === salesAreaFilter) || null;
        const areaName = String(area?.name || '').trim();
        list = list.filter((item) => (
          String(item.defaultSalesAreaId || '').trim() === salesAreaFilter
          || (areaName && String(item.defaultSalesAreaName || '').trim() === areaName)
        ));
      }
    }

    const normalizedKeyword = keyword.trim().toLowerCase();
    if (!normalizedKeyword) return list;

    return list.filter((item) => JSON.stringify(item).toLowerCase().includes(normalizedKeyword));
  }, [items, keyword, salesAreaFilter, label, productSalesAreas]);

  // 売場も一覧の「並び替え」（▲▼）で並べる。並び順の数字入力は使わない【12-11】
  const isSortableMaster = label === 'カテゴリー' || label === 'カテゴリーグループ' || label === '売場';

  const sortedItems = useMemo(() => {
    const sourceItems = filteredItems || [];
    if (!isSortableMaster) return sourceItems;

    return [...sourceItems].sort((a, b) => {
      const aSort = Number.isFinite(Number(a.sortOrder)) ? Number(a.sortOrder) : 999999;
      const bSort = Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : 999999;
      if (aSort !== bSort) return aSort - bSort;
      return String(a.name || '').localeCompare(String(b.name || ''), 'ja');
    });
  }, [filteredItems, isSortableMaster]);

  const displayItems = sortEditMode && sortDraftItems.length > 0 ? sortDraftItems : sortedItems;


  const buildDraftFromItem = (item) => ({
    ...blank,
    ...item,
    supplierId: item.supplierId || '',
    supplierName: item.supplierName || '',
    groupId: item.groupId || '',
    groupName: item.groupName || ''
  });

  const startEdit = (item) => {
    const nextDraft = buildDraftFromItem(item);
    setEditingId(item.id);
    setDraft(nextDraft);
    setSelectedSnapshot(nextDraft);
    setIsEditing(false);
    setFormOpen(true);
  };

  // 含まれるカテゴリー / サブカテゴリーの並び順・表示の変更（保存ボタンでまとめて保存）【12-11】
  // { [子のid]: { sortOrder?, isActive? } }
  const [childEdits, setChildEdits] = useState({});

  const reset = () => {
    setChildEdits({});
    setEditingId('');
    setDraft({ ...blank });
    setSelectedSnapshot(null);
    setIsEditing(true);
  };

  const clearSelection = () => {
    reset();
  };

  const openCreate = () => {
    reset();
    setFormOpen(true);
  };

  const closeForm = () => {
    reset();
    setFormOpen(false);
  };

  const cancelEdit = () => {
    if (selectedSnapshot) {
      setDraft({ ...selectedSnapshot });
    }
    setIsEditing(false);
  };

  const toggleAllowedCategoryGroupName = (groupName) => {
    setDraft((current) => {
      const normalizedGroupName = String(groupName || '').trim();
      if (!normalizedGroupName) return current;

      const currentNames = Array.isArray(current.allowedCategoryGroupNames)
        ? current.allowedCategoryGroupNames
        : [];

      const nextNames = currentNames.includes(normalizedGroupName)
        ? currentNames.filter((name) => name !== normalizedGroupName)
        : [...currentNames, normalizedGroupName];

      return {
        ...current,
        allowedCategoryGroupNames: nextNames
      };
    });
  };

  const save = async () => {
    if (!String(draft.name || '').trim()) {
      alert(`${label}名を入力してください`);
      return;
    }

    setSaving(true);
    try {
      const payload = {
        ...normalizeSimplePayload(draft, blank),
        ...(draft.groupId !== undefined ? {
          groupId: String(draft.groupId || '').trim(),
          groupName: productCategoryGroups.find((group) => group.id === draft.groupId)?.name || String(draft.groupName || '').trim()
        } : {}),
        ...(draft.sortOrder !== undefined ? { sortOrder: normalizeNumberOrNull(draft.sortOrder) ?? 0 } : {}),
        ...(draft.departmentId !== undefined ? { departmentId: draft.departmentId || 'retail' } : {}),
        ...(draft.color !== undefined ? { color: draft.color || '#64748b' } : {}),
        ...(draft.taxRateType !== undefined ? {
          taxRateType: normalizeMasterTaxRateType(draft.taxRateType),
          taxRate: resolveMasterTaxRate(draft.taxRateType, draft.taxRate)
        } : {}),
        ...(draft.allowedCategoryGroupNames !== undefined ? {
          allowedCategoryGroupNames: Array.isArray(draft.allowedCategoryGroupNames)
            ? draft.allowedCategoryGroupNames.map((name) => String(name || '').trim()).filter(Boolean)
            : []
        } : {}),
        ...(draft.contactName !== undefined ? { contactName: String(draft.contactName || '').trim() } : {}),
        ...(draft.tel !== undefined ? { tel: String(draft.tel || '').trim() } : {}),
        ...(draft.fax !== undefined ? { fax: String(draft.fax || '').trim() } : {}),
        ...(draft.email !== undefined ? { email: String(draft.email || '').trim() } : {}),
        ...(draft.address !== undefined ? { address: String(draft.address || '').trim() } : {}),
        ...(draft.defaultCostRate !== undefined ? { defaultCostRate: normalizeNumberOrNull(draft.defaultCostRate) } : {}),
        ...(draft.costRate !== undefined ? { costRate: normalizeNumberOrNull(draft.costRate) } : {}),
        ...(draft.paymentTerms !== undefined ? { paymentTerms: String(draft.paymentTerms || '').trim() } : {}),
        ...(draft.backorderHandling !== undefined ? { backorderHandling: draft.backorderHandling === 'autoCancel' ? 'autoCancel' : 'keep' } : {}),
        ...(draft.stockoutCancelDays !== undefined ? { stockoutCancelDays: normalizeNumberOrNull(draft.stockoutCancelDays) } : {}),
        ...(draft.minOrderAmount !== undefined ? { minOrderAmount: normalizeNumberOrNull(draft.minOrderAmount) } : {}),
        ...(draft.supplierId !== undefined ? {
          supplierId: String(draft.supplierId || '').trim(),
          supplierName: suppliers.find((supplier) => supplier.id === draft.supplierId)?.name || String(draft.supplierName || '').trim()
        } : {}),
        ...(draft.defaultSalesAreaId !== undefined ? {
          defaultSalesAreaId: String(draft.defaultSalesAreaId || '').trim(),
          defaultSalesAreaName: productSalesAreas.find((area) => area.id === draft.defaultSalesAreaId)?.name || String(draft.defaultSalesAreaName || '').trim()
        } : {}),
        ...(draft.supplierSmaregiId !== undefined ? { supplierSmaregiId: String(draft.supplierSmaregiId || '').trim() } : {}),
        ...(draft.stocktakingTypeCode !== undefined ? { stocktakingTypeCode: String(draft.stocktakingTypeCode || '').trim() } : {})
      };

      const savedDraft = { ...draft, ...payload };
      const shouldCascadeTaxRate = Boolean(
        editingId &&
        cascadeTaxLevel &&
        draft.taxRateType !== undefined &&
        hasMasterTaxRateChanged(selectedSnapshot || {}, payload || {})
      );

      await onSave(payload);

      if (shouldCascadeTaxRate) {
        const cascadeResult = await cascadeMasterTaxRateToProducts({
          storeId,
          cascadeTaxLevel,
          masterId: editingId,
          masterName: payload.name || draft.name || selectedSnapshot?.name || '',
          taxRate: payload.taxRate,
          taxRateType: payload.taxRateType
        });

        if (cascadeResult.updated > 0) {
          alert(`税率を配下商品 ${cascadeResult.updated.toLocaleString()} 件へ反映しました。`);
        }
      }

      // カテゴリー改名時は、非正規化された categoryName を子へ反映する。
      if (label === 'カテゴリー' && editingId) {
        const previousName = String(selectedSnapshot?.name || '').trim();
        const nextName = String(payload.name || draft.name || '').trim();

        if (storeId && nextName && previousName && previousName !== nextName) {
          try {
            const nameCascade = await cascadeCategoryNameToChildren({
              storeId,
              categoryId: editingId,
              newName: nextName,
              productSubCategories
            });

            const cascadedTotal = nameCascade.subCategories + nameCascade.products + nameCascade.productGroups;
            if (cascadedTotal > 0) {
              alert(
                `カテゴリー名の変更を反映しました：サブカテゴリー ${nameCascade.subCategories.toLocaleString()}件 / 商品 ${nameCascade.products.toLocaleString()}件 / 商品グループ ${nameCascade.productGroups.toLocaleString()}件`
              );
            }
          } catch (error) {
            console.error('[category name cascade] failed', error);
            alert('カテゴリー名の変更は保存しましたが、配下への反映中にエラーが発生しました。時間をおいて再度保存し直してください。');
          }
        }
      }

      // カテゴリーグループ改名時は、非正規化された categoryGroupName / groupName を子孫へ反映する。
      if (label === 'カテゴリーグループ' && editingId) {
        const previousName = String(selectedSnapshot?.name || '').trim();
        const nextName = String(payload.name || draft.name || '').trim();

        if (storeId && nextName && previousName && previousName !== nextName) {
          try {
            const groupCascade = await cascadeGroupNameToChildren({
              storeId,
              groupId: editingId,
              newName: nextName,
              previousName,
              productCategories,
              productSubCategories,
              productSalesAreas
            });

            const cascadedTotal = groupCascade.categories + groupCascade.subCategories + groupCascade.products + groupCascade.productGroups + groupCascade.salesAreas;
            if (cascadedTotal > 0) {
              alert(
                `グループ名の変更を反映しました：カテゴリー ${groupCascade.categories.toLocaleString()}件 / サブカテゴリー ${groupCascade.subCategories.toLocaleString()}件 / 商品 ${groupCascade.products.toLocaleString()}件 / 商品グループ ${groupCascade.productGroups.toLocaleString()}件 / 売場 ${groupCascade.salesAreas.toLocaleString()}件`
              );
            }
          } catch (error) {
            console.error('[group name cascade] failed', error);
            alert('グループ名の変更は保存しましたが、配下への反映中にエラーが発生しました。時間をおいて再度保存し直してください。');
          }
        }
      }

      // 売場改名時は、非正規化された salesAreaName を商品・商品グループへ反映する。
      if (label === '売場' && editingId) {
        const previousName = String(selectedSnapshot?.name || '').trim();
        const nextName = String(payload.name || draft.name || '').trim();

        if (storeId && nextName && previousName && previousName !== nextName) {
          try {
            const salesAreaCascade = await cascadeSalesAreaNameToChildren({
              storeId,
              salesAreaId: editingId,
              newName: nextName
            });

            const cascadedTotal = salesAreaCascade.products + salesAreaCascade.productGroups;
            if (cascadedTotal > 0) {
              alert(
                `売場名の変更を反映しました：商品 ${salesAreaCascade.products.toLocaleString()}件 / 商品グループ ${salesAreaCascade.productGroups.toLocaleString()}件`
              );
            }
          } catch (error) {
            console.error('[sales area name cascade] failed', error);
            alert('売場名の変更は保存しましたが、配下への反映中にエラーが発生しました。時間をおいて再度保存し直してください。');
          }
        }
      }

      // 含まれる子の並び順・表示の変更をここでまとめて保存する【12-11】
      if (editingId && onSaveChildItem && Object.keys(childEdits).length > 0) {
        const childItems = label === 'カテゴリーグループ' ? (productCategories || []) : (productSubCategories || []);
        for (const [childId, edit] of Object.entries(childEdits)) {
          const original = childItems.find((child) => child.id === childId);
          if (!original) continue;
          await onSaveChildItem({ ...original, ...edit });
        }
      }

      setChildEdits({});
      if (editingId) {
        setDraft(savedDraft);
        setSelectedSnapshot(savedDraft);
        setIsEditing(false);
      } else {
        reset();
      }
      setFormOpen(false);

      onSaved?.();
    } finally {
      setSaving(false);
    }
  };

  // 即編集: 選択中でもフォームは常に編集可能(「編集」ボタンを押す動作を廃止)。
  const canEdit = true;

  // 変更が入ったか(draftが選択時スナップショットと異なるか)。true の間だけ保存/キャンセルを出す。
  const isDirty = useMemo(() => {
    if (!editingId || !selectedSnapshot) return false;
    if (Object.keys(childEdits).length > 0) return true;
    return JSON.stringify(draft) !== JSON.stringify(selectedSnapshot);
  }, [editingId, selectedSnapshot, draft, childEdits]);

  const renderListSubInfo = (item) => {
    if (label === '売場') {
      const allowedNames = Array.isArray(item.allowedCategoryGroupNames)
        ? item.allowedCategoryGroupNames.map((name) => String(name || '').trim()).filter(Boolean)
        : [];
      const displayName = String(item.displayName || '').trim();
      const areaCostRate = Number(item.costRate);
      const hasAreaCostRate = Number.isFinite(areaCostRate) && areaCostRate > 0;

      return (
        <div className="mt-2 space-y-2">
          <div className={classNames('text-xs font-bold', hasAreaCostRate ? 'text-gray-500' : 'text-amber-700')}>
            {hasAreaCostRate ? `原価率：${item.costRate}%` : '原価率（掛け率）未設定'}
          </div>
          {displayName && displayName !== item.name && (
            <div className="text-xs font-bold text-gray-500">
              表示名：{displayName}
            </div>
          )}

          {allowedNames.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {allowedNames.map((name) => (
                <span
                  key={name}
                  className="inline-flex items-center rounded-full border border-gray-200 bg-gray-50 px-2.5 py-1 text-[11px] font-black text-gray-600"
                >
                  {name}
                </span>
              ))}
            </div>
          ) : (
            <div className="text-xs font-bold text-ui">
              カテゴリーグループ未紐付け
            </div>
          )}
        </div>
      );
    }

    if (label === '仕入先') {
      const costRateNumber = Number(item.defaultCostRate);
      const hasCostRate = Number.isFinite(costRateNumber) && costRateNumber > 0;
      const hasPaymentTerms = Boolean(String(item.paymentTerms || '').trim());

      return (
        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs font-bold leading-relaxed">
          <span className={hasCostRate ? 'text-gray-500' : 'text-ui'}>
            標準掛け率：{hasCostRate ? `${item.defaultCostRate}%` : '未設定'}
          </span>
          <span className={hasPaymentTerms ? 'text-gray-500' : 'text-ui'}>
            支払いサイト：{hasPaymentTerms ? item.paymentTerms : '未設定'}
          </span>
        </div>
      );
    }

    if (label === 'ブランド') {
      const supplier = suppliers.find((supplierItem) => supplierItem.id === item.supplierId) || null;
      const supplierName = item.supplierName || supplier?.name || '';
      const supplierCostRateNumber = Number(supplier?.defaultCostRate);
      const hasSupplierCostRate = Number.isFinite(supplierCostRateNumber) && supplierCostRateNumber > 0;

      if (supplierName || item.note || item.id) {
        return (
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs font-bold leading-relaxed">
            <span className={supplierName ? 'text-gray-500' : 'text-ui'}>
              仕入先：{supplierName || '未設定'}
            </span>
            <span className={hasSupplierCostRate ? 'text-gray-500' : 'text-ui'}>
              標準掛け率：{hasSupplierCostRate ? `${supplier.defaultCostRate}%` : '未設定'}
            </span>
          </div>
        );
      }
    }

    // カテゴリーグループ・カテゴリーは、売場タブと同じように直下の子（カテゴリー / サブカテゴリー）をバッジで並べる。
    if (label === 'カテゴリーグループ' || label === 'カテゴリー') {
      const isGroup = label === 'カテゴリーグループ';
      const children = isGroup
        ? (productCategories || []).filter((category) => (
          String(category.groupId || category.categoryGroupId || '').trim() === item.id
        ))
        : (productSubCategories || []).filter((subCategory) => (
          String(subCategory.categoryId || '').trim() === item.id
        ));
      // 非表示（isActive:false）の子は薄く・取り消し線で出す
      const childEntries = [];
      const seenChildNames = new Set();
      children
        .slice()
        .sort((a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0))
        .forEach((child) => {
          const name = String(child.name || '').trim();
          if (!name || seenChildNames.has(name)) return;
          seenChildNames.add(name);
          childEntries.push({ name, hidden: child.isActive === false });
        });
      const childNames = childEntries.map((entry) => entry.name);
      const parentGroupName = isGroup
        ? ''
        : (item.groupName || productCategoryGroups.find((group) => group.id === item.groupId)?.name || '');
      const taxLabel = item.taxRateType !== undefined ? `税率: ${formatMasterTaxRateLabel(item, defaultTaxRate)}` : '';
      const groupCostRate = Number(item.costRate);
      const groupRateLabel = isGroup && Number.isFinite(groupCostRate) && groupCostRate > 0 ? `原価率: ${item.costRate}%` : '';
      const headline = [parentGroupName, taxLabel, groupRateLabel].filter(Boolean).join(' / ');

      return (
        <div className="mt-1 space-y-2">
          {headline && (
            <div className="line-clamp-2 text-xs font-bold leading-relaxed text-gray-500">{headline}</div>
          )}
          {childNames.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {childEntries.map(({ name, hidden }) => (
                <span
                  key={name}
                  className={classNames(
                    'inline-flex items-center rounded-full border px-2.5 py-1 text-[11px] font-black',
                    hidden ? 'border-dashed border-gray-300 bg-white text-gray-400 line-through' : 'border-gray-200 bg-gray-50 text-gray-600'
                  )}
                  title={hidden ? '非表示' : undefined}
                >
                  {name}
                </span>
              ))}
            </div>
          ) : isGroup ? (
            <div className="text-xs font-bold text-ui">カテゴリー未登録</div>
          ) : null}
        </div>
      );
    }

    if (label === 'サブカテゴリー') {
      const parentCategory = productCategories.find((category) => category.id === item.categoryId) || null;
      const categoryName = parentCategory?.name || String(item.categoryName || '').trim();
      const groupName = parentCategory?.groupName
        || String(item.categoryGroupName || item.groupName || '').trim()
        || productCategoryGroups.find((group) => group.id === (item.categoryGroupId || item.groupId || parentCategory?.groupId))?.name
        || '';
      const path = [groupName, categoryName].filter(Boolean).join(' / ');
      const taxLabel = item.taxRateType !== undefined ? `税率: ${formatMasterTaxRateLabel(item, defaultTaxRate)}` : '';

      return (
        <div className="mt-1 line-clamp-2 text-xs font-bold leading-relaxed">
          <span className={categoryName ? 'text-gray-500' : 'text-ui'}>
            親カテゴリー：{categoryName ? path : '未設定'}
          </span>
          {taxLabel && <span className="text-gray-500"> / {taxLabel}</span>}
        </div>
      );
    }

    return (
      <div className="mt-1 line-clamp-2 text-xs font-bold leading-relaxed text-gray-500">
        {[
          item.groupName || productCategoryGroups.find((group) => group.id === item.groupId)?.name || item.supplierName || item.kana || item.contactName || item.paymentTerms || item.brandProfile || item.note || item.id,
          item.taxRateType !== undefined ? `税率: ${formatMasterTaxRateLabel(item, defaultTaxRate)}` : ''
        ].filter(Boolean).join(' / ')}
      </div>
    );
  };

  const getChildCategoriesForDraft = () => {
    if (label !== 'カテゴリーグループ') return [];

    const groupId = String(draft.id || editingId || '').trim();
    const groupName = String(draft.name || '').trim();

    return (productCategories || [])
      .map((category) => (childEdits[category.id] ? { ...category, ...childEdits[category.id] } : category))
      .filter((category) => {
        const categoryGroupId = String(category.groupId || category.categoryGroupId || '').trim();
        const categoryGroupName = String(category.groupName || category.categoryGroupName || '').trim();

        if (groupId) {
          return categoryGroupId === groupId;
        }

        return Boolean(groupName && categoryGroupName === groupName);
      })
      .filter((category, index, array) => (
        array.findIndex((candidate) => (
          String(candidate.id || '').trim() === String(category.id || '').trim()
          || (
            String(candidate.name || '').trim() === String(category.name || '').trim()
            && String(candidate.groupId || candidate.categoryGroupId || '').trim()
              === String(category.groupId || category.categoryGroupId || '').trim()
          )
        )) === index
      ))
      .sort((a, b) => {
        const aSort = Number.isFinite(Number(a.sortOrder)) ? Number(a.sortOrder) : 999999;
        const bSort = Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : 999999;
        if (aSort !== bSort) return aSort - bSort;
        return String(a.name || '').localeCompare(String(b.name || ''), 'ja');
      });
  };

  const getSubCategoriesForCategory = (category) => {
    const categoryId = String(category?.id || '').trim();
    const categoryName = String(category?.name || '').trim();

    return (productSubCategories || [])
      .filter((subCategory) => {
        const subCategoryCategoryId = String(subCategory.categoryId || '').trim();
        const subCategoryCategoryName = String(subCategory.categoryName || '').trim();

        if (categoryId) {
          return subCategoryCategoryId === categoryId;
        }

        return Boolean(categoryName && subCategoryCategoryName === categoryName);
      })
      .filter((subCategory, index, array) => (
        array.findIndex((candidate) => (
          String(candidate.id || '').trim() === String(subCategory.id || '').trim()
          || (
            String(candidate.name || '').trim() === String(subCategory.name || '').trim()
            && String(candidate.categoryId || '').trim() === String(subCategory.categoryId || '').trim()
          )
        )) === index
      ))
      .sort((a, b) => {
        const aSort = Number.isFinite(Number(a.sortOrder)) ? Number(a.sortOrder) : 999999;
        const bSort = Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : 999999;
        if (aSort !== bSort) return aSort - bSort;
        return String(a.name || '').localeCompare(String(b.name || ''), 'ja');
      });
  };

  const getChildSubCategoriesForDraft = () => {
    if (label !== 'カテゴリー') return [];

    const categoryId = String(draft.id || editingId || '').trim();
    const categoryName = String(draft.name || '').trim();

    return (productSubCategories || [])
      .map((subCategory) => (childEdits[subCategory.id] ? { ...subCategory, ...childEdits[subCategory.id] } : subCategory))
      .filter((subCategory) => {
        const subCategoryCategoryId = String(subCategory.categoryId || '').trim();
        const subCategoryCategoryName = String(subCategory.categoryName || '').trim();

        if (categoryId) {
          return subCategoryCategoryId === categoryId;
        }

        return Boolean(categoryName && subCategoryCategoryName === categoryName);
      })
      .filter((subCategory, index, array) => (
        array.findIndex((candidate) => (
          String(candidate.id || '').trim() === String(subCategory.id || '').trim()
          || (
            String(candidate.name || '').trim() === String(subCategory.name || '').trim()
            && String(candidate.categoryId || '').trim() === String(subCategory.categoryId || '').trim()
          )
        )) === index
      ))
      .sort((a, b) => {
        const aSort = Number.isFinite(Number(a.sortOrder)) ? Number(a.sortOrder) : 999999;
        const bSort = Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : 999999;
        if (aSort !== bSort) return aSort - bSort;
        return String(a.name || '').localeCompare(String(b.name || ''), 'ja');
      });
  };

  // 「含まれる〜」セクションでの子の付け替え/外し/新規作成。
  // カテゴリーグループ編集→子カテゴリー、カテゴリー編集→子サブカテゴリーを操作する。
  const childMasterConfig = (() => {
    if (label === 'カテゴリーグループ') {
      const groupName = String(draft.name || '').trim();
      const linkPatch = {
        groupId: editingId,
        groupName,
        categoryGroupId: editingId,
        categoryGroupName: groupName
      };
      return {
        collectionLabel: 'カテゴリー',
        items: productCategories || [],
        buildLinkPatch: () => linkPatch,
        unlinkPatch: { groupId: '', groupName: '', categoryGroupId: '', categoryGroupName: '' },
        isLinked: (item) => String(item.groupId || item.categoryGroupId || '').trim() === editingId,
        buildCreatePayload: (name) => ({ name, ...linkPatch })
      };
    }

    if (label === 'カテゴリー') {
      const parentGroup = (productCategoryGroups || []).find(
        (group) => group.id === (draft.groupId || draft.categoryGroupId)
      ) || null;
      const groupId = String(draft.groupId || draft.categoryGroupId || parentGroup?.id || '').trim();
      const groupName = String(parentGroup?.name || draft.groupName || draft.categoryGroupName || '').trim();

      const linkPatch = {
        categoryId: editingId,
        categoryName: String(draft.name || '').trim(),
        categoryGroupId: groupId,
        categoryGroupName: groupName,
        groupId,
        groupName
      };

      return {
        collectionLabel: 'サブカテゴリー',
        items: productSubCategories || [],
        buildLinkPatch: () => linkPatch,
        unlinkPatch: { categoryId: '', categoryName: '', categoryGroupId: '', categoryGroupName: '', groupId: '', groupName: '' },
        isLinked: (item) => String(item.categoryId || '').trim() === editingId,
        buildCreatePayload: (name) => ({ name, subCategoryName: name, ...linkPatch })
      };
    }

    return null;
  })();

  const childCandidateOptions = childMasterConfig
    ? childMasterConfig.items
        .filter((item) => item?.id && !childMasterConfig.isLinked(item))
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ja'))
    : [];

  const handleLinkChild = async (childId, childOption) => {
    if (!childMasterConfig || !onSaveChildItem || !childId || !childOption) return;
    if (childMasterConfig.isLinked(childOption)) {
      onSaved?.();
      return;
    }
    try {
      await onSaveChildItem({ ...childOption, id: childId, ...childMasterConfig.buildLinkPatch() });
      onSaved?.();
    } catch (error) {
      console.error('[child link] failed', error);
      alert(`紐付けに失敗しました: ${error?.message || error}`);
    }
  };

  const handleCreateChild = async (payload) => {
    if (!childMasterConfig || !onSaveChildItem) return undefined;
    const name = String(payload?.name || '').trim();
    if (!name) return undefined;
    return await onSaveChildItem(childMasterConfig.buildCreatePayload(name));
  };

  const handleUnlinkChild = async (child) => {
    if (!childMasterConfig || !onSaveChildItem || !child?.id) return;
    const confirmed = await appConfirm(`「${child.name}」をこの${label}から外しますか？（${childMasterConfig.collectionLabel}自体は削除されず、未割り当てになります）`, { okLabel: '外す' });
    if (!confirmed) return;
    try {
      await onSaveChildItem({ ...child, id: child.id, ...childMasterConfig.unlinkPatch });
      onSaved?.();
    } catch (error) {
      console.error('[child unlink] failed', error);
      alert(`外す処理に失敗しました: ${error?.message || error}`);
    }
  };

  // 含まれるカテゴリー / サブカテゴリーの並び順（▲▼）と表示・非表示。下の「保存」でまとめて保存する【12-11】
  // 並び順は子の sortOrder を 10, 20, 30… に振り直す。非表示は isActive:false（商品の分類選択・レジの部門打ちに出さない）。
  const childBusy = saving;
  const childOriginal = (childId) => (
    (label === 'カテゴリーグループ' ? (productCategories || []) : (productSubCategories || []))
      .find((child) => child.id === childId) || null
  );

  // 元の値と同じになった項目は外す（全部戻せば「変更なし」に戻る）
  const setChildEdit = (current, childId, patch) => {
    const original = childOriginal(childId) || {};
    const merged = { ...(current[childId] || {}), ...patch };
    const cleaned = {};
    if (merged.sortOrder !== undefined && Number(merged.sortOrder) !== Number(original.sortOrder)) cleaned.sortOrder = merged.sortOrder;
    if (merged.isActive !== undefined && merged.isActive !== (original.isActive !== false)) cleaned.isActive = merged.isActive;
    const next = { ...current };
    if (Object.keys(cleaned).length > 0) next[childId] = cleaned;
    else delete next[childId];
    return next;
  };

  const handleMoveChild = (children, index, direction) => {
    const targetIndex = index + direction;
    if (index < 0 || targetIndex < 0 || targetIndex >= children.length) return;
    const reordered = [...children];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(targetIndex, 0, moved);
    setChildEdits((current) => reordered.reduce((acc, child, i) => (
      child?.id ? setChildEdit(acc, child.id, { sortOrder: (i + 1) * 10 }) : acc
    ), current));
  };

  const handleToggleChildActive = (child) => {
    if (!child?.id) return;
    setChildEdits((current) => setChildEdit(current, child.id, { isActive: child.isActive === false }));
  };

  const renderChildRowControls = (children, index, child) => {
    if (!canEdit || !onSaveChildItem || !child?.id) return null;
    const hidden = child.isActive === false;
    const arrowClass = 'flex h-7 w-7 items-center justify-center rounded-full text-gray-400 transition hover:bg-gray-100 hover:text-gray-700 disabled:opacity-30 disabled:hover:bg-transparent';
    return (
      <>
        <button
          type="button"
          onClick={() => handleToggleChildActive(child)}
          disabled={childBusy}
          className={classNames(
            'inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px] font-black transition',
            hidden ? 'bg-gray-200 text-gray-600 hover:bg-gray-300' : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
          )}
          title={hidden ? '表示に戻す（保存で確定）' : '非表示にする（保存で確定。商品の分類選択・レジの部門打ちに出さない）'}
        >
          {hidden ? <EyeOff size={13} strokeWidth={2.6} /> : <Eye size={13} strokeWidth={2.6} />}
          {hidden ? '非表示' : '表示'}
        </button>
        <button type="button" onClick={() => handleMoveChild(children, index, -1)} disabled={childBusy || index === 0} className={arrowClass} title="上へ" aria-label={`${child.name}を上へ`}>
          <ArrowUp size={14} strokeWidth={2.6} />
        </button>
        <button type="button" onClick={() => handleMoveChild(children, index, 1)} disabled={childBusy || index === children.length - 1} className={arrowClass} title="下へ" aria-label={`${child.name}を下へ`}>
          <ArrowDown size={14} strokeWidth={2.6} />
        </button>
      </>
    );
  };

  const renderChildAddControl = () => {
    if (!childMasterConfig || !onSaveChildItem || !editingId) return null;
    return (
      <PosModalSelect
        label=""
        compact
        value=""
        options={childCandidateOptions}
        disabled={!canEdit}
        placeholder={`${childMasterConfig.collectionLabel}を追加`}
        searchPlaceholder={`${childMasterConfig.collectionLabel}名・IDで検索`}
        createLabel={`${childMasterConfig.collectionLabel}を新規作成`}
        onCreateSave={handleCreateChild}
        createFields={[{ id: 'name', label: `${childMasterConfig.collectionLabel}名` }]}
        createInitialValue={{ name: '', sortOrder: 0, isActive: true }}
        getOptionLabel={(option) => option.name || option.id}
        getOptionSubLabel={(option) => option.id}
        onChange={handleLinkChild}
      />
    );
  };

  const getEffectiveCostRateDisplay = () => {
    const brandCostRateNumber = Number(draft.defaultCostRate);
    if (Number.isFinite(brandCostRateNumber) && brandCostRateNumber > 0) {
      return {
        value: `${draft.defaultCostRate}%`,
        muted: false
      };
    }

    const supplier = suppliers.find((supplierItem) => supplierItem.id === draft.supplierId) || null;
    const supplierCostRateNumber = Number(supplier?.defaultCostRate);
    if (Number.isFinite(supplierCostRateNumber) && supplierCostRateNumber > 0) {
      return {
        value: `${supplier.defaultCostRate}%`,
        muted: false
      };
    }

    return {
      value: '未設定',
      muted: true
    };
  };

  // 「並び替え」は並び替えモードの切り替えだけ。確定は変更があるときに出る下のバーの「保存」【10-10】
  const handleSortModeButton = () => {
    if (!isSortableMaster || saving) return;
    if (!sortEditMode) {
      setSortDraftItems(sortedItems);
      setSortEditMode(true);
      return;
    }
    setSortEditMode(false);
    setSortDraftItems([]);
  };

  const sortOrderDirty = sortEditMode && sortDraftItems.length > 0
    && sortDraftItems.map((item) => String(item.id)).join('|') !== sortedItems.map((item) => String(item.id)).join('|');

  const discardSortOrder = () => {
    setSortEditMode(false);
    setSortDraftItems([]);
  };

  const saveSortOrder = async () => {
    if (!isSortableMaster || saving) return;
    setSaving(true);
    try {
      for (let index = 0; index < displayItems.length; index += 1) {
        const nextItem = displayItems[index];
        const nextSortOrder = (index + 1) * 10;

        if (Number(nextItem.sortOrder) === nextSortOrder) continue;

        await onSave({
          ...nextItem,
          sortOrder: nextSortOrder
        });
      }

      onSaved?.();
      setSortEditMode(false);
      setSortDraftItems([]);
    } finally {
      setSaving(false);
    }
  };

  const moveItem = async (item, direction) => {
    if (!isSortableMaster || !item?.id || saving) return;

    const sourceItems = displayItems.length > 0 ? displayItems : sortedItems;
    const currentIndex = sourceItems.findIndex((candidate) => candidate.id === item.id);
    const targetIndex = currentIndex + direction;
    if (currentIndex < 0 || targetIndex < 0 || targetIndex >= sourceItems.length) return;

    const reorderedItems = [...sourceItems];
    const [movedItem] = reorderedItems.splice(currentIndex, 1);
    reorderedItems.splice(targetIndex, 0, movedItem);

    setSortDraftItems(reorderedItems);
  };

  const remove = async (item) => {
    if (!item?.id) return;
    if (!(await appConfirm(`${label}「${item.name || item.id}」を削除しますか？`, { okLabel: '削除する', tone: 'danger' }))) return;
    await onDelete(item.id);
    onSaved?.();
  };

  // ===== ブランドの重複統合(ブランドタブのみ) =====
  const [brandMergeOpen, setBrandMergeOpen] = useState(false);
  const [brandMergeBusy, setBrandMergeBusy] = useState(false);
  // グループkey -> 統合先ブランドid
  const [brandMergeTargets, setBrandMergeTargets] = useState({});
  // ブランドid -> 紐づく商品数(モーダルを開いた時にサーバカウント)
  const [brandProductCounts, setBrandProductCounts] = useState({});
  // 「重複ではない」と確認済みのペア(pairKey)の集合。Firestoreに保存され次回以降も候補から外れる。
  const [brandMergeExclusions, setBrandMergeExclusions] = useState(() => new Set());

  useEffect(() => {
    if (label !== 'ブランド' || !storeId) return;
    getBrandMergeExclusions(storeId)
      .then((pairKeys) => setBrandMergeExclusions(new Set(pairKeys)))
      .catch((error) => console.error('failed to load brand merge exclusions', error));
  }, [label, storeId]);

  // 比較用キー: 全半角・大文字小文字を吸収し、空白と記号を除去する。
  // 「M.F.F」と「MFF」、「kobe 伍魚福」と「伍魚福」の比較を成立させるため記号・空白は落とす。
  const buildBrandMatchKey = (value) => (
    toHalfWidthCode(String(value || '')).toLowerCase().replace(/[^\p{Letter}\p{Number}]+/gu, '')
  );

  // 重複候補の判定ルール:
  // 1) キーが完全一致(表記揺れ: 大小文字/全半角/空白/記号)
  // 2) 片方がもう片方の先頭または末尾に含まれる(例:「kobe 伍魚福」と「伍魚福」)。
  //    誤検出防止のため、短い側は3文字以上(英数字のみの名前は4文字以上)を条件にする。
  // 3) かなフィールドが名前と照合できる場合(例: name「goodyear」× kana「グッドイヤー」を持つ同士)。
  //    ※「goodyear」と「グッドイヤー」のような英字⇔カナはかな未入力だと自動判定できないため、
  //      モーダル内の「手動で選んで統合」で任意の組み合わせを統合できる。
  const isBrandPairCandidate = (aKeys, bKeys) => (
    aKeys.some((a) => bKeys.some((b) => {
      if (!a || !b) return false;
      if (a === b) return true;
      const shorter = a.length <= b.length ? a : b;
      const longer = a.length <= b.length ? b : a;
      const minLength = /^[0-9a-z]+$/.test(shorter) ? 4 : 3;
      if (shorter.length < minLength) return false;
      return longer.startsWith(shorter) || longer.endsWith(shorter);
    }))
  );

  const duplicateBrandGroups = useMemo(() => {
    if (label !== 'ブランド') return [];

    const list = (items || []).filter((item) => item?.id);
    const withKeys = list.map((item) => ({
      item,
      keys: [buildBrandMatchKey(item.name), buildBrandMatchKey(item.kana)].filter(Boolean)
    }));

    // Union-Find で候補ペアを連結成分にまとめる(包含が連鎖しても1グループになる)。
    const parent = new Map(list.map((item) => [item.id, item.id]));
    const find = (id) => {
      let root = id;
      while (parent.get(root) !== root) root = parent.get(root);
      parent.set(id, root);
      return root;
    };
    const union = (a, b) => {
      const rootA = find(a);
      const rootB = find(b);
      if (rootA !== rootB) parent.set(rootA, rootB);
    };

    for (let i = 0; i < withKeys.length; i += 1) {
      for (let j = i + 1; j < withKeys.length; j += 1) {
        // 「重複ではない」と確認済みのペアは候補から外す。
        if (brandMergeExclusions.has(buildBrandPairKey(withKeys[i].item.id, withKeys[j].item.id))) continue;
        if (isBrandPairCandidate(withKeys[i].keys, withKeys[j].keys)) {
          union(withKeys[i].item.id, withKeys[j].item.id);
        }
      }
    }

    const membersByRoot = new Map();
    list.forEach((item) => {
      const root = find(item.id);
      if (!membersByRoot.has(root)) membersByRoot.set(root, []);
      membersByRoot.get(root).push(item);
    });

    return [...membersByRoot.values()]
      .filter((members) => members.length >= 2)
      .map((members) => {
        const sorted = [...members].sort((a, b) => String(a.name || '').length - String(b.name || '').length);
        return {
          // items再取得でも安定するよう、キーはメンバーidのソート結合にする。
          key: members.map((member) => member.id).sort().join('|'),
          label: sorted[0]?.name || '',
          members
        };
      })
      .sort((a, b) => String(a.label).localeCompare(String(b.label), 'ja'));
  }, [label, items, brandMergeExclusions]);

  // グループを「重複ではない」として候補から外す(グループ内の全ペアを除外リストへ保存)。
  const dismissBrandGroup = async (group) => {
    if (!storeId || brandMergeBusy) return;

    const ok = await appConfirm(
      `「${group.label}」×${group.members.length.toLocaleString()}件を重複候補から外しますか？\n（除外は保存され、次回以降この組み合わせは候補に表示されません）`,
      { title: '重複候補から外す', okLabel: '候補から外す' }
    );
    if (!ok) return;

    const pairKeys = [];
    for (let i = 0; i < group.members.length; i += 1) {
      for (let j = i + 1; j < group.members.length; j += 1) {
        pairKeys.push(buildBrandPairKey(group.members[i].id, group.members[j].id));
      }
    }

    try {
      await addBrandMergeExclusions(storeId, pairKeys);
      setBrandMergeExclusions((current) => {
        const next = new Set(current);
        pairKeys.forEach((key) => next.add(key));
        return next;
      });
    } catch (error) {
      console.error('failed to save brand merge exclusions', error);
      alert(`除外の保存に失敗しました: ${error?.message || error}`);
    }
  };

  const resetBrandMergeExclusions = async () => {
    if (!storeId || brandMergeExclusions.size === 0) return;
    const ok = await appConfirm(
      `除外中の ${brandMergeExclusions.size.toLocaleString()} ペアをすべて解除して、候補に再表示しますか？`,
      { title: '除外の解除', okLabel: '解除する' }
    );
    if (!ok) return;

    try {
      await clearBrandMergeExclusions(storeId);
      setBrandMergeExclusions(new Set());
    } catch (error) {
      console.error('failed to clear brand merge exclusions', error);
      alert(`除外の解除に失敗しました: ${error?.message || error}`);
    }
  };

  // 手動選択統合: 表記が違いすぎて自動候補に出ない重複(例: goodyear と グッドイヤー)用。
  const [manualBrandKeyword, setManualBrandKeyword] = useState('');
  const [manualBrandSelection, setManualBrandSelection] = useState([]);
  const [manualBrandTargetId, setManualBrandTargetId] = useState('');

  const manualBrandMatches = useMemo(() => {
    if (label !== 'ブランド') return [];
    const keyword = buildBrandMatchKey(manualBrandKeyword);
    if (!keyword) return [];

    return (items || [])
      .filter((item) => (
        item?.id
        && !manualBrandSelection.some((selected) => selected.id === item.id)
        && (buildBrandMatchKey(item.name).includes(keyword) || buildBrandMatchKey(item.kana).includes(keyword))
      ))
      .slice(0, 20);
  }, [label, items, manualBrandKeyword, manualBrandSelection]);

  const fetchBrandProductCount = async (brandId) => {
    if (!storeId || !brandId) return;
    try {
      const snapshot = await getCountFromServer(
        query(collection(db, 'stores', storeId, 'products'), where('brandId', '==', brandId))
      );
      setBrandProductCounts((current) => ({ ...current, [brandId]: snapshot.data().count }));
    } catch (error) {
      console.error('failed to count products for brand', brandId, error);
    }
  };

  const addManualBrand = (item) => {
    setManualBrandSelection((current) => (
      current.some((selected) => selected.id === item.id) ? current : [...current, item]
    ));
    setManualBrandKeyword('');
    if (brandProductCounts[item.id] === undefined) fetchBrandProductCount(item.id);
  };

  const removeManualBrand = (brandId) => {
    setManualBrandSelection((current) => current.filter((selected) => selected.id !== brandId));
  };

  const openBrandMergeModal = async () => {
    setBrandMergeOpen(true);

    if (!storeId) return;
    try {
      const counts = {};
      const brandsToCount = duplicateBrandGroups.flatMap((group) => group.members);
      await Promise.all(brandsToCount.map(async (brand) => {
        const snapshot = await getCountFromServer(
          query(collection(db, 'stores', storeId, 'products'), where('brandId', '==', brand.id))
        );
        counts[brand.id] = snapshot.data().count;
      }));
      setBrandProductCounts(counts);

      // 既定の統合先 = 商品数が最も多いブランド(同数なら先頭)。
      setBrandMergeTargets((current) => {
        const next = { ...current };
        duplicateBrandGroups.forEach((group) => {
          if (next[group.key] && group.members.some((member) => member.id === next[group.key])) return;
          const sorted = [...group.members].sort((a, b) => (counts[b.id] || 0) - (counts[a.id] || 0));
          next[group.key] = sorted[0]?.id || '';
        });
        return next;
      });
    } catch (error) {
      console.error('failed to count products per brand', error);
    }
  };

  const executeBrandMerge = async (group, targetIdOverride = '') => {
    const targetId = targetIdOverride || brandMergeTargets[group.key] || group.members[0]?.id;
    const target = group.members.find((member) => member.id === targetId);
    const sources = group.members.filter((member) => member.id !== targetId);
    if (!storeId || !target || sources.length === 0 || brandMergeBusy) return;

    const countText = (id) => (
      brandProductCounts[id] === undefined ? '?' : Number(brandProductCounts[id]).toLocaleString()
    );
    const sourceProductCount = sources.reduce((sum, member) => sum + (brandProductCounts[member.id] || 0), 0);

    const message = [
      `統合先: ${target.name}（商品 ${countText(target.id)}件）`,
      '',
      '統合元（統合後に削除されます）:',
      ...sources.map((member) => `・${member.name}（商品 ${countText(member.id)}件）`),
      '',
      `商品 ${sourceProductCount.toLocaleString()}件のブランドを「${target.name}」へ付け替えます。`,
      '実行してよろしいですか？'
    ].join('\n');

    if (!(await appConfirm(message, { title: 'ブランドの重複統合', okLabel: '統合する', tone: 'danger' }))) return;

    setBrandMergeBusy(true);
    try {
      const result = await mergeProductBrands(storeId, {
        targetBrandId: target.id,
        sourceBrandIds: sources.map((member) => member.id)
      });

      // 統合で消えたブランドを編集中だった場合は編集状態を解除する。
      if (editingId && sources.some((member) => member.id === editingId)) {
        setEditingId('');
        setDraft({ ...blank });
      }

      // 手動選択に統合済みブランドが残っていたら取り除く。
      setManualBrandSelection((current) => current.filter((selected) => !sources.some((member) => member.id === selected.id)));

      alert(`「${target.name}」へ統合しました。商品 ${result.updatedProducts.toLocaleString()}件を付け替え / ブランド ${result.deletedBrands.toLocaleString()}件を削除`);
      onSaved?.();
    } catch (error) {
      console.error('failed to merge duplicate brands', error);
      alert(`ブランド統合に失敗しました: ${error?.message || error}`);
    } finally {
      setBrandMergeBusy(false);
    }
  };

  const brandMergeModalNode = brandMergeOpen ? createPortal((
    <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-gray-950/50 px-4 py-6 backdrop-blur-sm">
      <div className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-[2rem] bg-white shadow-2xl">
        <div className="flex items-start justify-between gap-4 border-b border-gray-100 px-6 py-5">
          <div className="min-w-0">
            <h3 className="text-xl font-black text-gray-900">ブランドの重複統合</h3>
            <p className="mt-1 text-xs font-bold leading-relaxed text-gray-500">
              同じ名前のブランドを1つに統合します。統合先を選んで実行すると、商品の紐付けが統合先へ移り、残りのブランドは削除されます。
            </p>
          </div>
          <button
            type="button"
            onClick={() => setBrandMergeOpen(false)}
            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-gray-100 text-xl font-black text-gray-500 transition hover:bg-gray-200"
            aria-label="閉じる"
          >
            ×
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
          {duplicateBrandGroups.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-gray-200 bg-gray-50 px-4 py-8 text-center text-sm font-bold text-gray-500">
              重複しているブランドはありません。
            </div>
          ) : (
            duplicateBrandGroups.map((group) => {
              const selectedTargetId = brandMergeTargets[group.key] || '';

              return (
                <div key={group.key} className="rounded-2xl border border-gray-200 bg-gray-50/60 p-4">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 truncate text-sm font-black text-gray-900">
                      「{group.label}」 × {group.members.length.toLocaleString()}件
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        disabled={brandMergeBusy}
                        onClick={() => dismissBrandGroup(group)}
                        className="inline-flex h-9 items-center justify-center rounded-xl border border-gray-200 bg-white px-3 text-xs font-black text-gray-500 transition hover:border-gray-300 hover:text-gray-700 disabled:opacity-40"
                        title="重複ではない組み合わせを候補から外します（保存され、次回以降も表示されません）"
                      >
                        重複ではない
                      </button>
                      <button
                        type="button"
                        disabled={brandMergeBusy || !selectedTargetId}
                        onClick={() => executeBrandMerge(group)}
                        className="inline-flex h-9 items-center justify-center rounded-xl bg-gray-900 px-4 text-xs font-black text-white transition hover:bg-gray-700 disabled:bg-gray-200 disabled:text-gray-400"
                      >
                        {brandMergeBusy ? '統合中...' : 'このグループを統合'}
                      </button>
                    </div>
                  </div>

                  <div className="mt-3 space-y-2">
                    {group.members.map((member) => (
                      <label
                        key={member.id}
                        className={classNames(
                          'flex cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 transition',
                          selectedTargetId === member.id
                            ? 'border-ui bg-ui-50/70'
                            : 'border-gray-200 bg-white hover:border-ui-100'
                        )}
                      >
                        <input
                          type="radio"
                          name={`brand-merge-${group.key}`}
                          checked={selectedTargetId === member.id}
                          onChange={() => setBrandMergeTargets((current) => ({ ...current, [group.key]: member.id }))}
                          className="h-4 w-4 accent-ui"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-black text-gray-800">{member.name}</span>
                            {selectedTargetId === member.id && (
                              <span className="shrink-0 rounded-full bg-gray-900 px-2 py-0.5 text-[10px] font-black text-white">統合先</span>
                            )}
                          </div>
                          <div className="mt-0.5 text-[11px] font-bold text-gray-500">
                            仕入先: {member.supplierName || '未設定'}
                            {member.defaultSalesAreaName ? ` ・既定売場: ${member.defaultSalesAreaName}` : ''}
                          </div>
                        </div>
                        <div className="shrink-0 rounded-full bg-gray-100 px-2.5 py-1 text-[11px] font-black text-gray-500">
                          商品 {brandProductCounts[member.id] === undefined ? '…' : Number(brandProductCounts[member.id]).toLocaleString()}件
                        </div>
                      </label>
                    ))}
                  </div>
                </div>
              );
            })
          )}

          {(() => {
            const effectiveManualTargetId = manualBrandSelection.some((selected) => selected.id === manualBrandTargetId)
              ? manualBrandTargetId
              : (manualBrandSelection[0]?.id || '');

            return (
              <div className="rounded-2xl border border-dashed border-gray-300 bg-white p-4">
                <div className="text-sm font-black text-gray-900">手動で選んで統合</div>
                <p className="mt-1 text-[11px] font-bold leading-relaxed text-gray-500">
                  表記が違って候補に出ない重複（例: goodyear と グッドイヤー）は、ここで2つ以上選んで統合できます。
                </p>

                <SearchField className="mt-3" value={manualBrandKeyword} onChange={setManualBrandKeyword} placeholder="ブランド名・かなで検索して追加" />

                {manualBrandKeyword.trim() !== '' && (
                  <div className="mt-2 max-h-44 space-y-1 overflow-y-auto rounded-xl border border-gray-100 bg-gray-50/60 p-2">
                    {manualBrandMatches.length === 0 ? (
                      <div className="px-2 py-3 text-xs font-bold text-gray-500">一致するブランドがありません。</div>
                    ) : (
                      manualBrandMatches.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => addManualBrand(item)}
                          className="flex w-full items-center justify-between gap-3 rounded-lg bg-white px-3 py-2 text-left transition hover:bg-ui-50"
                        >
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-black text-gray-800">{item.name}</span>
                            <span className="block truncate text-[11px] font-bold text-gray-500">仕入先: {item.supplierName || '未設定'}</span>
                          </span>
                          <span className="shrink-0 rounded-full bg-gray-900 px-2.5 py-1 text-[10px] font-black text-white">追加</span>
                        </button>
                      ))
                    )}
                  </div>
                )}

                {manualBrandSelection.length > 0 && (
                  <div className="mt-3 space-y-2">
                    {manualBrandSelection.map((member) => (
                      <label
                        key={member.id}
                        className={classNames(
                          'flex cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 transition',
                          effectiveManualTargetId === member.id
                            ? 'border-ui bg-ui-50/70'
                            : 'border-gray-200 bg-white hover:border-ui-100'
                        )}
                      >
                        <input
                          type="radio"
                          name="brand-merge-manual"
                          checked={effectiveManualTargetId === member.id}
                          onChange={() => setManualBrandTargetId(member.id)}
                          className="h-4 w-4 accent-ui"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-black text-gray-800">{member.name}</span>
                            {effectiveManualTargetId === member.id && (
                              <span className="shrink-0 rounded-full bg-gray-900 px-2 py-0.5 text-[10px] font-black text-white">統合先</span>
                            )}
                          </div>
                          <div className="mt-0.5 text-[11px] font-bold text-gray-500">
                            仕入先: {member.supplierName || '未設定'}
                            {member.defaultSalesAreaName ? ` ・既定売場: ${member.defaultSalesAreaName}` : ''}
                          </div>
                        </div>
                        <div className="shrink-0 rounded-full bg-gray-100 px-2.5 py-1 text-[11px] font-black text-gray-500">
                          商品 {brandProductCounts[member.id] === undefined ? '…' : Number(brandProductCounts[member.id]).toLocaleString()}件
                        </div>
                        <button
                          type="button"
                          onClick={(event) => {
                            event.preventDefault();
                            removeManualBrand(member.id);
                          }}
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-gray-300 transition hover:bg-red-50 hover:text-red-500"
                          title="選択から外す"
                          aria-label={`${member.name}を選択から外す`}
                        >
                          <X size={14} strokeWidth={3} />
                        </button>
                      </label>
                    ))}

                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setManualBrandSelection([])}
                        className="inline-flex h-9 items-center justify-center rounded-xl bg-gray-100 px-4 text-xs font-black text-gray-500 transition hover:bg-gray-200"
                      >
                        選択をクリア
                      </button>
                      <button
                        type="button"
                        disabled={brandMergeBusy || manualBrandSelection.length < 2 || !effectiveManualTargetId}
                        onClick={() => executeBrandMerge(
                          { key: '__manual__', label: '手動選択', members: manualBrandSelection },
                          effectiveManualTargetId
                        )}
                        className="inline-flex h-9 items-center justify-center rounded-xl bg-gray-900 px-4 text-xs font-black text-white transition hover:bg-gray-700 disabled:bg-gray-200 disabled:text-gray-400"
                      >
                        {brandMergeBusy ? '統合中...' : '選択したブランドを統合'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-100 bg-white px-6 py-4">
          <div className="min-w-0 text-[11px] font-bold text-gray-500">
            {brandMergeExclusions.size > 0 ? (
              <span className="inline-flex flex-wrap items-center gap-2">
                <span>「重複ではない」として除外中: {brandMergeExclusions.size.toLocaleString()}ペア</span>
                <button
                  type="button"
                  onClick={resetBrandMergeExclusions}
                  className="rounded-lg bg-gray-100 px-2.5 py-1 text-[11px] font-black text-gray-500 transition hover:bg-gray-200"
                >
                  すべて解除
                </button>
              </span>
            ) : null}
          </div>
          <button
            type="button"
            onClick={() => setBrandMergeOpen(false)}
            className="inline-flex h-11 items-center justify-center rounded-2xl bg-gray-100 px-5 text-sm font-black text-gray-500 transition hover:bg-gray-200"
          >
            閉じる
          </button>
        </div>
      </div>
    </div>
  ), document.body) : null;

  return (
    <div className="min-h-0 space-y-6">
      {formOpen && (
      <div className="overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-sm">
        <SettingsCardHeader
          icon={null}
          title={editingId ? `${label}を編集` : `新しい${label}を追加`}
          meta={editingId ? (draft.name || '') : null}
          actions={
            <button type="button" onClick={closeForm} className="flex h-11 items-center gap-2 rounded-full px-4 text-sm font-black text-gray-500 transition-all hover:bg-gray-100 hover:text-gray-900" aria-label="閉じる">
              <span>閉じる</span>
              <X size={20} />
            </button>
          }
        />
        <div className="p-8">
        <div className="space-y-4">
          {fields.map((field) => (
            field.type === 'taxRateSelect' ? (
              <label key={field.id} className="block">
                <FieldLabel>{field.label}</FieldLabel>
                <select
                  value={normalizeMasterTaxRateType(draft[field.id])}
                  disabled={!canEdit}
                  onChange={(event) => {
                    const nextType = normalizeMasterTaxRateType(event.target.value);
                    setDraft((current) => ({
                      ...current,
                      [field.id]: nextType,
                      taxRate: resolveMasterTaxRate(nextType, current.taxRate)
                    }));
                    onSaved?.();
                  }}
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 mt-1 h-11 w-full rounded-2xl px-4 text-sm font-black text-gray-700 transition disabled:bg-gray-50 disabled:text-gray-400 outline-none focus:border-ui"
                >
                  {getMasterTaxRateOptions(defaultTaxRate).map((option) => (
                    <option key={option.id} value={option.id}>{option.label}</option>
                  ))}
                </select>
                <p className="mt-1 text-[11px] font-bold leading-relaxed text-gray-500">
                  標準税率を使用する場合は、税・価格設定の標準税率に追従します。例外だけ 8% / 10% / 0% を指定します。
                </p>
              </label>
            ) : field.type === 'categoryGroupMultiSelect' ? (
              <div key={field.id} className="space-y-2">
                <FieldLabel>{field.label}</FieldLabel>
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {(productCategoryGroups || []).map((group) => {
                    const groupName = String(group.name || '').trim();
                    const checked = Array.isArray(draft.allowedCategoryGroupNames)
                      && draft.allowedCategoryGroupNames.includes(groupName);

                    return (
                      <label
                        key={group.id || groupName}
                        className={classNames(
                          'flex items-center gap-2 rounded-xl border px-3 py-2 text-sm font-bold transition',
                          !canEdit ? 'cursor-default opacity-70' : 'cursor-pointer',
                          checked
                            ? 'border-gray-900 bg-gray-900 text-white'
                            : 'border-gray-200 bg-white text-gray-700 hover:border-ui-100'
                        )}
                      >
                        <input
                          type="checkbox"
                          className="h-4 w-4"
                          checked={checked}
                          disabled={!canEdit}
                          onChange={() => toggleAllowedCategoryGroupName(groupName)}
                        />
                        <span>{groupName}</span>
                      </label>
                    );
                  })}
                </div>
                {(productCategoryGroups || []).length === 0 && (
                  <div className="text-xs font-bold text-gray-500">
                    先にカテゴリーグループを登録してください。
                  </div>
                )}
              </div>
            ) : field.type === 'categorySelect' ? (
              <PosModalSelect
                key={field.id}
                label={field.label}
                value={draft[field.id]}
                options={productCategories}
                disabled={!canEdit}
                placeholder="親カテゴリーを選択"
                searchPlaceholder="カテゴリー名・IDで検索"
                createLabel="カテゴリーを新規作成"
                onCreateSave={undefined}
                createFields={[
                  { id: 'name', label: 'カテゴリー名' }
                ]}
                createInitialValue={{ name: '', sortOrder: 0, taxRateType: 'inherit', taxRate: null, isActive: true }}
                onCreate={reset}
                getOptionLabel={(option) => {
                  const groupName = option.groupName || productCategoryGroups.find((group) => group.id === option.groupId)?.name || '';
                  return groupName ? `${groupName} / ${option.name}` : option.name;
                }}
                getOptionSubLabel={(option) => option.id}
                onChange={(value, category) => {
                  const group = productCategoryGroups.find((item) => item.id === category?.groupId);
                  setDraft((current) => ({
                    ...current,
                    [field.id]: value,
                    categoryName: category?.name || '',
                    categoryGroupId: category?.groupId || '',
                    categoryGroupName: group?.name || category?.groupName || category?.categoryGroupName || '',
                    groupId: category?.groupId || '',
                    groupName: group?.name || category?.groupName || category?.categoryGroupName || ''
                  }));
                  onSaved?.();
                }}
              />
            ) : field.type === 'categoryGroupSelect' ? (
              <PosModalSelect
                key={field.id}
                label={field.label}
                value={draft[field.id]}
                options={productCategoryGroups}
                disabled={!canEdit}
                placeholder="カテゴリーグループを選択"
                searchPlaceholder="グループ名・IDで検索"
                createLabel="グループを新規作成"
                onCreateSave={onSaveCategoryGroup}
                createFields={[
                  { id: 'name', label: 'グループ名' },
                  { id: 'sortOrder', label: '並び順', type: 'number' },
                  { id: 'taxRateType', label: '税率', type: 'taxRateSelect' }
                ]}
                createInitialValue={{ name: '', sortOrder: 0, isActive: true }}
                onCreate={reset}
                getOptionLabel={(option) => option.name || option.id}
                getOptionSubLabel={(option) => option.smaregiCategoryGroupId || option.categoryGroupExternalId || option.externalCategoryGroupId || option.id}
                onChange={(value, group) => {
                  setDraft((current) => ({
                    ...current,
                    [field.id]: value,
                    groupName: group?.name || ''
                  }));
                  onSaved?.();
                }}
              />
            ) : field.type === 'supplierSelect' ? (
              <PosModalSelect
                key={field.id}
                label={field.label}
                value={draft[field.id]}
                options={suppliers}
                disabled={!canEdit}
                placeholder="仕入先を選択"
                searchPlaceholder="仕入先名・IDで検索"
                createLabel="仕入先を新規作成"
                onCreateSave={onSaveSupplier}
                createFields={[
                  { id: 'name', label: '仕入先名' },
                  { id: 'contactName', label: '担当者' },
                  { id: 'tel', label: '電話番号' },
                  { id: 'email', label: 'メール' },
                  { id: 'address', label: '住所' },
                  { id: 'defaultCostRate', label: '標準掛け率 %', type: 'number' },
                  {
                    id: 'paymentTerms',
                    label: '支払いサイト',
                    type: 'select',
                    placeholder: '支払いサイトを選択',
                    options: [
                      { value: '月末締め翌月末払い', label: '月末締め翌月末払い' },
                      { value: 'COD', label: 'COD' }
                    ]
                  }
                ]}
                createInitialValue={{ name: '', contactName: '', tel: '', email: '', address: '', defaultCostRate: '', paymentTerms: '月末締め翌月末払い', isActive: true }}
                getOptionLabel={(option) => option.name || option.id}
                getOptionSubLabel={(option) => option.smaregiSupplierId || option.supplierSmaregiId || option.contactName || option.tel || option.id}
                onChange={(value, supplier) => {
                  setDraft((current) => ({
                    ...current,
                    [field.id]: value,
                    supplierName: supplier?.name || ''
                  }));
                  onSaved?.();
                }}
              />
            ) : field.type === 'salesAreaSelect' ? (
              <div key={field.id}>
                <PosModalSelect
                  label={field.label}
                  value={draft[field.id]}
                  options={productSalesAreas}
                  disabled={!canEdit}
                  placeholder="売り場を選択"
                  searchPlaceholder="売り場名・IDで検索"
                  getOptionLabel={(option) => option.name || option.id}
                  getOptionSubLabel={(option) => option.id}
                  onChange={(value, salesArea) => {
                    setDraft((current) => ({
                      ...current,
                      [field.id]: value,
                      defaultSalesAreaName: salesArea?.name || ''
                    }));
                    onSaved?.();
                  }}
                />
                {field.helpText && (
                  <p className="mt-1 text-[11px] font-bold leading-relaxed text-gray-500">
                    {field.helpText}
                  </p>
                )}
              </div>
            ) : field.type === 'effectiveCostRateDisplay' ? (
              <SimpleDisplayField
                key={field.id}
                label={field.label}
                value={getEffectiveCostRateDisplay().value}
                muted={getEffectiveCostRateDisplay().muted}
                helpText={field.helpText || ''}
              />
            ) : field.type === 'select' ? (
              <SimpleOptionSelectInput
                key={field.id}
                label={field.label}
                value={draft[field.id]}
                options={field.options || []}
                disabled={!canEdit}
                placeholder={field.placeholder || '選択してください'}
                helpText={field.helpText || ''}
                onChange={(value) => setDraft((current) => ({ ...current, [field.id]: value }))}
              />
            ) : field.type === 'textarea' ? (
              <SimpleTextareaInput
                key={field.id}
                label={field.label}
                value={draft[field.id]}
                rows={field.rows || 6}
                disabled={!canEdit}
                helpText={field.helpText || ''}
                onChange={(value) => setDraft((current) => ({ ...current, [field.id]: value }))}
              />
            ) : (
              <SimpleTextInput
                key={field.id}
                label={field.label}
                type={field.type || 'text'}
                value={draft[field.id]}
                disabled={!canEdit}
                helpText={field.helpText || ''}
                onChange={(value) => setDraft((current) => ({ ...current, [field.id]: value }))}
              />
            )
          ))}

          {label === 'カテゴリーグループ' && editingId && (
            <div className="rounded-2xl border border-gray-100 bg-gray-50 p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-black text-gray-500">含まれるカテゴリー</div>
                  <div className="mt-0.5 text-[11px] font-bold text-gray-500">
                    ▲▼で並び順、「表示」で非表示を切り替え、下の「保存」で確定します。
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="rounded-full bg-white px-2.5 py-1 text-[11px] font-black text-gray-500 shadow-sm">
                    {getChildCategoriesForDraft().length}件
                  </span>
                  {canEdit && renderChildAddControl()}
                </div>
              </div>

              {getChildCategoriesForDraft().length > 0 ? (
                <div className="mt-3 space-y-2.5">
                  {getChildCategoriesForDraft().map((category, categoryIndex, childCategories) => {
                    const childSubCategories = getSubCategoriesForCategory(category);
                    const categoryHidden = category.isActive === false;

                    return (
                      <div
                        key={category.id || category.name}
                        className={classNames(
                          'rounded-2xl border px-3 py-3',
                          categoryHidden ? 'border-dashed border-gray-300 bg-gray-50' : 'border-gray-200 bg-white'
                        )}
                      >
                        <div className="flex items-center justify-between gap-3">
                          <div className={classNames('text-sm font-black', categoryHidden ? 'text-gray-400' : 'text-gray-700')}>
                            {category.name}
                          </div>
                          <div className="flex items-center gap-1.5">
                            {renderChildRowControls(childCategories, categoryIndex, category)}
                            <span className="rounded-full bg-gray-50 px-2 py-0.5 text-[10px] font-black text-gray-500">
                              {childSubCategories.length}件
                            </span>
                            {canEdit && category.id && (
                              <button
                                type="button"
                                onClick={() => handleUnlinkChild(category)}
                                className="flex h-6 w-6 items-center justify-center rounded-full text-gray-300 transition hover:bg-red-50 hover:text-red-500"
                                title="このグループから外す"
                                aria-label={`${category.name}をグループから外す`}
                              >
                                <X size={14} strokeWidth={3} />
                              </button>
                            )}
                          </div>
                        </div>

                        {childSubCategories.length > 0 ? (
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {childSubCategories.map((subCategory) => (
                              <span
                                key={subCategory.id || `${category.id || category.name}:${subCategory.name}`}
                                className="inline-flex items-center rounded-full border border-gray-200 bg-gray-50 px-2.5 py-1 text-[11px] font-black text-gray-600"
                              >
                                {subCategory.name}
                              </span>
                            ))}
                          </div>
                        ) : (
                          <div className="mt-2 text-[11px] font-bold text-gray-500">
                            サブカテゴリーなし
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="mt-3 rounded-xl border border-dashed border-gray-200 bg-white px-3 py-2 text-xs font-bold text-gray-500">
                  まだカテゴリーが紐付いていません。
                </div>
              )}
            </div>
          )}

          {label === 'カテゴリー' && editingId && (
            <div className="rounded-2xl border border-gray-100 bg-gray-50 p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-black text-gray-500">含まれるサブカテゴリー</div>
                  <div className="mt-0.5 text-[11px] font-bold text-gray-500">
                    ▲▼で並び順、「表示」で非表示を切り替え、下の「保存」で確定します。
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="rounded-full bg-white px-2.5 py-1 text-[11px] font-black text-gray-500 shadow-sm">
                    {getChildSubCategoriesForDraft().length}件
                  </span>
                  {canEdit && renderChildAddControl()}
                </div>
              </div>

              {getChildSubCategoriesForDraft().length > 0 ? (
                <div className="mt-3 space-y-2">
                  {getChildSubCategoriesForDraft().map((subCategory, subIndex, childSubs) => {
                    const subHidden = subCategory.isActive === false;
                    return (
                      <div
                        key={subCategory.id || subCategory.name}
                        className={classNames(
                          'flex items-center justify-between gap-3 rounded-2xl border px-3 py-2',
                          subHidden ? 'border-dashed border-gray-300 bg-gray-50' : 'border-gray-200 bg-white'
                        )}
                      >
                        <div className={classNames('text-sm font-black', subHidden ? 'text-gray-400' : 'text-gray-700')}>
                          {subCategory.name}
                        </div>
                        <div className="flex items-center gap-1.5">
                          {renderChildRowControls(childSubs, subIndex, subCategory)}
                          {canEdit && subCategory.id && (
                            <button
                              type="button"
                              onClick={() => handleUnlinkChild(subCategory)}
                              className="flex h-6 w-6 items-center justify-center rounded-full text-gray-300 transition hover:bg-red-50 hover:text-red-500"
                              title="このカテゴリーから外す"
                              aria-label={`${subCategory.name}をカテゴリーから外す`}
                            >
                              <X size={14} strokeWidth={3} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="mt-3 rounded-xl border border-dashed border-gray-200 bg-white px-3 py-2 text-xs font-bold text-gray-500">
                  まだサブカテゴリーが紐付いていません。
                </div>
              )}
            </div>
          )}

          <SimpleToggle
            label="有効"
            checked={draft.isActive !== false}
            disabled={!canEdit}
            onChange={(value) => setDraft((current) => ({ ...current, isActive: value }))}
          />
        </div>

        {/* 一覧の中で1件を編集する型: ［キャンセル］［保存］は画面下に固定したバー【10-10】 */}
        <FormActions
          saveType="button"
          onSave={save}
          onCancel={closeForm}
          loading={saving}
          disabled={editingId ? !isDirty : false}
          dirty={editingId ? isDirty : false}
          message={editingId ? `${label}を編集中` : `新しい${label}を追加中`}
        />

      </div>
      </div>
      )}

      {!formOpen && (
      <div className="min-h-0 min-w-0 overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-sm">
        {/* 見出し=設定画面共通の帯の形(タイトル＋件数・右に主ボタン) */}
        <div className="sticky top-0 z-10 space-y-4 border-b bg-[#F7F9FB] px-8 py-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <h3 className="text-xl font-black leading-tight tracking-tight text-gray-900">{label}</h3>
              <div className="mt-0.5 text-[11px] font-black tracking-[0.12em] text-gray-500">
                {filteredItems.length.toLocaleString()} / {items.length.toLocaleString()}件
              </div>
            </div>
            <button
              type="button"
              onClick={openCreate}
              className="inline-flex h-11 shrink-0 items-center gap-2 rounded-xl bg-gray-900 px-5 text-sm font-black text-white transition-colors hover:bg-gray-800 active:scale-95"
            >
              <Plus size={18} strokeWidth={3} />
              新しい{label}を追加
            </button>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <SearchField className="min-w-0 flex-1" value={keyword} onChange={setKeyword} placeholder={`${label}を検索`} />
            {label === 'ブランド' && productSalesAreas.length > 0 && (
              <select
                value={salesAreaFilter}
                onChange={(event) => setSalesAreaFilter(event.target.value)}
                className="border-2 border-gray-200 bg-white hover:border-gray-300 h-11 shrink-0 rounded-2xl px-3 text-sm font-bold text-gray-700 sm:w-52 outline-none focus:border-ui"
              >
                <option value="">売り場で絞り込む</option>
                {[...productSalesAreas]
                  .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0))
                  .map((area) => (
                    <option key={area.id} value={area.id}>{area.name}</option>
                  ))}
                <option value="__none__">（売場未設定）</option>
              </select>
            )}
            {label === 'ブランド' && (
              <button
                type="button"
                onClick={openBrandMergeModal}
                className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-2xl bg-amber-500 px-4 text-sm font-black text-white shadow-lg shadow-amber-500/20 transition hover:bg-amber-600"
                title="重複したブランドを1つに統合します（候補にない組み合わせは手動選択で統合できます）"
              >
                重複統合{duplicateBrandGroups.length > 0 ? `（${duplicateBrandGroups.length.toLocaleString()}）` : ''}
              </button>
            )}
            {isSortableMaster && (
              <button
                type="button"
                onClick={handleSortModeButton}
                className={classNames(
                  'inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-xl px-4 text-sm font-black transition',
                  sortEditMode
                    ? 'border-2 border-ui bg-ui-50 text-ui shadow-none'
                    : 'border-2 border-gray-200 bg-white text-gray-700 shadow-none hover:border-gray-300'
                )}
              >
                {sortEditMode ? '並び替えをやめる' : '並び替え'}
              </button>
            )}
          </div>
        </div>

        {guide?.items?.length > 0 && (
          <details open className="group border-b border-gray-100 px-8 py-4">
            <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-2 text-sm font-black text-gray-900 [&::-webkit-details-marker]:hidden">
              <Info size={18} strokeWidth={1.5} className="shrink-0 text-gray-500" />
              {guide.title || '使い方'}
              <ChevronDown size={16} strokeWidth={1.5} className="ml-auto shrink-0 text-gray-500 transition-transform group-open:rotate-180" />
            </summary>
            <ul className="mt-2 space-y-1.5 rounded-xl bg-gray-50 px-4 py-3">
              {guide.items.map((text) => (
                <li key={text} className="flex gap-2 text-xs font-bold leading-relaxed text-gray-500">
                  <span aria-hidden="true" className="mt-[0.55em] h-1 w-1 shrink-0 rounded-full bg-gray-400" />
                  <span>{text}</span>
                </li>
              ))}
            </ul>
          </details>
        )}

        {label === '売場' && salesAreasWithoutCostRate.length > 0 && (
          <div className="border-b border-gray-100 px-8 py-4">
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3">
              <div className="flex items-center gap-2 text-sm font-black text-amber-800">
                <AlertTriangle size={16} strokeWidth={1.5} className="shrink-0" />
                原価率（掛け率）が未設定の売場が {salesAreasWithoutCostRate.length} か所あります
              </div>
              <p className="mt-1 text-xs font-bold leading-relaxed text-amber-700">
                商品・ブランド・仕入先に掛け率が無い商品は、売場の原価率で原価を出します。未設定だと在高の原価は0円、日計・分析の粗利からは外れます。
              </p>
              <p className="mt-1 text-xs font-bold leading-relaxed text-amber-700">
                {salesAreasWithoutCostRate.map((area) => area.name).join('、')}
              </p>
            </div>
          </div>
        )}

        <div className="divide-y divide-gray-100">
          {displayItems.length === 0 ? (
            <div className="p-8 text-sm font-bold text-gray-500">
              {items.length === 0 ? 'まだ登録されていません。' : '検索条件に一致するデータがありません。'}
            </div>
          ) : (
            displayItems.map((item, itemIndex) => (
              <div
                key={item.id}
                role="button"
                tabIndex={0}
                onClick={() => startEdit(item)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    startEdit(item);
                  }
                }}
                className={classNames(
                  'flex min-w-0 cursor-pointer items-center justify-between gap-4 px-5 py-4 transition hover:bg-ui-50/40',
                  editingId === item.id ? 'bg-ui-50/70' : 'bg-white'
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-black text-gray-900">{item.name}</div>
                  {renderListSubInfo(item)}
                </div>
                <div className="flex shrink-0 gap-2">
                  {isSortableMaster && sortEditMode && (
                    <div className="flex gap-1">
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          moveItem(item, -1);
                        }}
                        disabled={saving || itemIndex === 0}
                        className="flex h-9 w-9 items-center justify-center rounded-xl bg-gray-100 text-gray-500 transition hover:bg-gray-200 disabled:opacity-30"
                        aria-label="上へ"
                        title="上へ"
                      >
                        <ArrowUp size={14} />
                      </button>
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          moveItem(item, 1);
                        }}
                        disabled={saving || itemIndex === displayItems.length - 1}
                        className="flex h-9 w-9 items-center justify-center rounded-xl bg-gray-100 text-gray-500 transition hover:bg-gray-200 disabled:opacity-30"
                        aria-label="下へ"
                        title="下へ"
                      >
                        <ArrowDown size={14} />
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      remove(item);
                    }}
                    className="flex h-9 w-9 items-center justify-center rounded-xl bg-red-50 text-red-500"
                    aria-label="削除"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
      )}

      {brandMergeModalNode}
      <ChangesBar dirty={sortOrderDirty} loading={saving && sortOrderDirty} onSave={saveSortOrder} onDiscard={discardSortOrder} message={`${label}の並び順を変更しました`} />
    </div>
  );
};

const ProductMasterSettings = ({
  storeId,
  products = [],
  productGroups = [],
  productCategories = [],
  productCategoryGroups = [],
  productSubCategories = [],
  productSalesAreas = [],
  brands = [],
  suppliers = [],
  loading,
  onSaveProduct,
  onDeleteProduct,
  onCreateShopifyDraftProduct,
  onUpdateShopifyProduct,
  onSaveCategory,
  onDeleteCategory,
  onSaveCategoryGroup,
  onDeleteCategoryGroup,
  onSaveSubCategory,
  onDeleteSubCategory,
  onSaveBrand,
  onDeleteBrand,
  onSaveSupplier,
  onDeleteSupplier,
  shopifySettings,
  onSaveShopifySettings,
  onSaved,
  defaultTaxRate = 10,
  externalKeyword,
  onExternalKeywordChange,
  labelPrinterSettings
}) => {
  const [activeTab, setActiveTab] = useState('products');
  const [internalKeyword, setInternalKeyword] = useState('');
  const keyword = typeof externalKeyword === 'string' ? externalKeyword : internalKeyword;
  const setKeyword = typeof onExternalKeywordChange === 'function' ? onExternalKeywordChange : setInternalKeyword;

  const filterItems = (items) => {
    const normalizedKeyword = keyword.trim().toLowerCase();
    if (!normalizedKeyword) return items;

    return items.filter((item) => JSON.stringify(item).toLowerCase().includes(normalizedKeyword));
  };

  const filteredProducts = useMemo(() => filterItems(products), [keyword, products]);
  const filteredCategories = useMemo(() => filterItems(productCategories), [keyword, productCategories]);
  const filteredGroups = useMemo(() => filterItems(productCategoryGroups), [keyword, productCategoryGroups]);
  const filteredSubCategories = useMemo(() => filterItems(productSubCategories), [keyword, productSubCategories]);
  const filteredBrands = useMemo(() => filterItems(brands), [keyword, brands]);
  const filteredSuppliers = useMemo(() => filterItems(suppliers), [keyword, suppliers]);
  const [headerSearchResults, setHeaderSearchResults] = useState([]);
  const [headerSearchLoading, setHeaderSearchLoading] = useState(false);
  const [headerSearchError, setHeaderSearchError] = useState('');
  // 検索語に実際に一致したSKUのid集合(兄弟SKU補完時のハイライト用)。空=ハイライトしない。
  const [headerMatchedProductIds, setHeaderMatchedProductIds] = useState(() => new Set());

  const headerSearchKeyword = useMemo(() => normalizeProductMasterSearchText(keyword), [keyword]);
  const isHeaderProductSearchActive = Boolean(storeId && headerSearchKeyword);

  useEffect(() => {
    if (!storeId || !headerSearchKeyword) {
      setHeaderSearchResults([]);
      setHeaderMatchedProductIds(new Set());
      setHeaderSearchError('');
      setHeaderSearchLoading(false);
      return undefined;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const searchTerms = buildProductMasterHeaderSearchTerms(headerSearchKeyword);
      const requiredTerms = buildProductMasterRequiredSearchTerms(headerSearchKeyword);

      if (!searchTerms.length) {
        if (!cancelled) {
          setHeaderSearchResults([]);
          setHeaderMatchedProductIds(new Set());
          setHeaderSearchError('');
          setHeaderSearchLoading(false);
        }
        return;
      }

      setHeaderSearchLoading(true);
      setHeaderSearchError('');

      try {
        const productsRef = collection(db, 'stores', storeId, 'products');

        const candidateTermGroups = requiredTerms.length > 1
          ? requiredTerms.map((term) => buildProductMasterHeaderSearchTerms(term).slice(0, 10)).filter((terms) => terms.length)
          : [searchTerms];

        const candidateSnapshots = await Promise.all(
          candidateTermGroups.map(async (candidateTerms) => {
            const candidateQuery = query(
              productsRef,
              where('searchKeywords', 'array-contains-any', candidateTerms),
              limit(PRODUCT_MASTER_HEADER_CANDIDATE_LIMIT)
            );
            const snapshot = await getDocs(candidateQuery);
            return {
              terms: candidateTerms,
              docs: snapshot.docs
            };
          })
        );

        // バーコード/SKU/品番は実フィールドを完全一致でも引く(POSと同じ経路)。
        // searchKeywords は語数上限で長い商品名だとコードが落ちることがあり、キーワード頼みだとスキャンで出ない。
        const codeVariants = requiredTerms.length === 1
          ? [...new Set([headerSearchKeyword, headerSearchKeyword.toUpperCase()])]
          : [];
        const directCodeSnapshots = await Promise.all(
          codeVariants.length
            ? PRODUCT_MASTER_DIRECT_CODE_FIELDS.map((fieldPath) => getDocs(query(
              productsRef,
              where(fieldPath, 'in', codeVariants),
              limit(PRODUCT_MASTER_HEADER_SEARCH_LIMIT)
            )))
            : []
        );

        const bestCandidate = candidateSnapshots
          .filter((candidate) => candidate.docs.length > 0)
          .sort((a, b) => a.docs.length - b.docs.length)[0];

        const sourceDocs = bestCandidate?.docs || [];

        const directMatches = new Map();
        directCodeSnapshots.forEach((snapshot) => snapshot.docs.forEach((docSnapshot) => {
          if (!directMatches.has(docSnapshot.id)) directMatches.set(docSnapshot.id, { id: docSnapshot.id, ...docSnapshot.data() });
        }));

        const keywordMatches = sourceDocs
          .map((docSnapshot) => ({
            id: docSnapshot.id,
            ...docSnapshot.data()
          }))
          .filter((product) => !directMatches.has(product.id) && productMatchesAllHeaderSearchTerms(product, requiredTerms));

        const matches = [...directMatches.values(), ...keywordMatches]
          .slice(0, PRODUCT_MASTER_HEADER_SEARCH_LIMIT);

        // ヒットしたグループが少数のときだけ、同グループの兄弟SKUを補完してグループ丸ごと表示する。
        // これによりバーコード/品番でのヒットが「裸の1行」ではなくグループ文脈で表示される。
        const matchedGroupIds = [...new Set(matches.map((product) => String(product.productGroupId || '')).filter(Boolean))];
        let merged = matches;
        let matchedIds = new Set();

        if (matchedGroupIds.length > 0 && matchedGroupIds.length <= PRODUCT_MASTER_SEARCH_MERGE_GROUP_CAP) {
          const groupChunks = [];
          for (let index = 0; index < matchedGroupIds.length; index += 30) {
            groupChunks.push(matchedGroupIds.slice(index, index + 30));
          }

          const siblingSnapshots = await Promise.all(
            groupChunks.map((chunk) => getDocs(query(
              productsRef,
              where('productGroupId', 'in', chunk),
              limit(PRODUCT_MASTER_HEADER_CANDIDATE_LIMIT)
            )))
          );

          const byId = new Map(matches.map((product) => [product.id, product]));
          siblingSnapshots.forEach((snapshot) => snapshot.docs.forEach((docSnapshot) => {
            if (!byId.has(docSnapshot.id)) byId.set(docSnapshot.id, { id: docSnapshot.id, ...docSnapshot.data() });
          }));

          merged = [...byId.values()];
          matchedIds = new Set(matches.map((product) => product.id));
        }

        if (!cancelled) {
          setHeaderSearchResults(merged);
          setHeaderMatchedProductIds(matchedIds);
        }
      } catch (searchError) {
        console.error('[product master header search] failed', searchError);
        if (!cancelled) {
          setHeaderSearchResults([]);
          setHeaderMatchedProductIds(new Set());
          setHeaderSearchError(searchError?.message || '全商品検索に失敗しました。');
        }
      } finally {
        if (!cancelled) {
          setHeaderSearchLoading(false);
        }
      }
    }, 350);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [headerSearchKeyword, storeId]);

  const displayedProducts = isHeaderProductSearchActive ? headerSearchResults : filteredProducts;


  return (
    <div className="space-y-5">
      {loading ? (
        <div className="flex h-32 items-center justify-center">
          <LoadingSpinner />
        </div>
      ) : (
        <>
          {activeTab === 'products' && (
            <>
              {isHeaderProductSearchActive && (
                <div className="mb-3 rounded-2xl border border-ui-100 bg-ui-50 px-4 py-3 text-sm font-bold text-gray-600">
                  {headerSearchLoading ? (
                    <span>全商品から検索中...</span>
                  ) : headerSearchError ? (
                    <span className="text-red-600">全商品検索エラー: {headerSearchError}</span>
                  ) : (
                    <span>
                      全商品検索: 「{headerSearchKeyword}」 / {displayedProducts.length.toLocaleString()}件表示
                      {headerSearchKeyword.includes(' ') || headerSearchKeyword.includes('　') ? '（複数ワードAND・代表候補検索）' : ''}
                      {displayedProducts.length >= PRODUCT_MASTER_HEADER_SEARCH_LIMIT ? `（表示上限${PRODUCT_MASTER_HEADER_SEARCH_LIMIT}件）` : ''}
                    </span>
                  )}
                </div>
              )}

              <ProductMasterTable
                products={displayedProducts}
                highlightedProductIds={isHeaderProductSearchActive ? headerMatchedProductIds : null}
                storeId={storeId}
                productGroups={productGroups}
                productCategories={productCategories}
                productCategoryGroups={productCategoryGroups}
                productSubCategories={productSubCategories}
                productSalesAreas={productSalesAreas}
                brands={brands}
                suppliers={suppliers}
                onSaveProduct={onSaveProduct}
                onDeleteProduct={onDeleteProduct}
                onCreateShopifyDraftProduct={onCreateShopifyDraftProduct}
                onUpdateShopifyProduct={onUpdateShopifyProduct}
                shopifyAutoSyncVariantFields={Boolean(shopifySettings?.autoSyncVariantCodes && shopifySettings?.autoSyncVariantPrice)}
                onSaveBrand={onSaveBrand}
                onSaveSupplier={onSaveSupplier}
                onSaved={onSaved}
                labelPrinterSettings={labelPrinterSettings}
              />
            </>
          )}

          {false && activeTab === 'products' && (
            <SimpleMasterPanel
              label="カテゴリー"
              blank={blankCategory}
              items={filteredCategories}
              fields={[
                { id: 'name', label: 'カテゴリー名' },
                { id: 'groupId', label: 'グループID' },
                { id: 'sortOrder', label: '並び順', type: 'number' },
                  { id: 'taxRateType', label: '税率', type: 'taxRateSelect' },
                { id: 'color', label: 'カラー' }
              ]}
              onSave={onSaveCategory}
              onDelete={onDeleteCategory}
              onSaved={onSaved}
              defaultTaxRate={defaultTaxRate}
            />
          )}

          {false && activeTab === 'subCategories' && (
            <SimpleMasterPanel
              label="サブカテゴリー"
              blank={blankCategory}
              items={filteredSubCategories}
              fields={[
                { id: 'name', label: 'サブカテゴリー名' },
                { id: 'categoryId', label: '親カテゴリーID' },
                { id: 'categoryName', label: '親カテゴリー名' },
                { id: 'categoryGroupName', label: 'カテゴリーグループ名' },
                { id: 'sortOrder', label: '並び順', type: 'number' },
                  { id: 'taxRateType', label: '税率', type: 'taxRateSelect' },
                { id: 'color', label: 'カラー' }
              ]}
              onSave={onSaveSubCategory}
              onDelete={onDeleteSubCategory}
              onSaved={onSaved}
              defaultTaxRate={defaultTaxRate}
            />
          )}

          {false && activeTab === 'groups' && (
            <SimpleMasterPanel
              label="カテゴリーグループ"
              blank={blankGroup}
              items={filteredGroups}
              fields={[
                { id: 'name', label: 'グループ名' },
                { id: 'sortOrder', label: '並び順', type: 'number' },
                  { id: 'taxRateType', label: '税率', type: 'taxRateSelect' }
              ]}
              onSave={onSaveCategoryGroup}
              onDelete={onDeleteCategoryGroup}
              onSaved={onSaved}
              defaultTaxRate={defaultTaxRate}
            />
          )}

          {false && activeTab === 'brands' && (
            <SimpleMasterPanel
              label="ブランド"
              blank={blankBrand}
              items={filteredBrands}
              fields={[
                { id: 'name', label: 'ブランド名' },
                { id: 'kana', label: 'かな' },
                { id: 'note', label: 'メモ' }
              ]}
              onSave={onSaveBrand}
              onDelete={onDeleteBrand}
              onSaved={onSaved}
              defaultTaxRate={defaultTaxRate}
            />
          )}

          {false && activeTab === 'suppliers' && (
            <SimpleMasterPanel
              label="仕入先"
              blank={blankSupplier}
              items={filteredSuppliers}
              fields={[
                { id: 'name', label: '仕入先名' },
                { id: 'kana', label: 'かな' },
                { id: 'contactName', label: '担当者' },
                { id: 'tel', label: '電話' },
                { id: 'email', label: 'メール' },
                { id: 'address', label: '住所' },
                { id: 'defaultCostRate', label: '標準掛け率 %', type: 'number' },
                { id: 'paymentTerms', label: '支払条件' },
                { id: 'note', label: 'メモ' }
              ]}
              onSave={onSaveSupplier}
              onDelete={onDeleteSupplier}
              onSaved={onSaved}
              defaultTaxRate={defaultTaxRate}
            />
          )}
        </>
      )}
    </div>
  );
};

export default ProductMasterSettings;
