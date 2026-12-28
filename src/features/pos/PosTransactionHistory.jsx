import React, { useEffect, useMemo, useRef, useState } from 'react';
import { buildPosReceiptPrintPayload } from '../../shared/utils/posReceiptPrint';
import { openPosReceiptBrowserPrint } from '../../shared/utils/posReceiptBrowserPrint';
import { describeDrawerError, isCashDrawerSupported, issueReceipt, openCashDrawer, printPayloadByMode, resolveReceiptMode } from '../../shared/utils/receiptPrinting';
import { recordCashDrawerLog } from '../../shared/utils/cashDrawerLog';
import { getTableDisplayName } from '../../shared/utils/tableDisplay';
import {
  CalendarClock, CheckCircle2, ChevronLeft, ChevronRight, CreditCard, Filter, PauseCircle, Printer, QrCode, Receipt, Search, Tag, XCircle, LogOut, RotateCcw, ShoppingCart
} from 'lucide-react';
import { collection, limit, onSnapshot, orderBy, query, doc, getDoc, getDocs, increment, serverTimestamp, where, writeBatch, Timestamp, arrayUnion, deleteField } from 'firebase/firestore';

import { db, functionsApi } from '../../shared/api/firebase/client';
import { httpsCallable } from 'firebase/functions';
import LoadingSpinner from '../../shared/components/feedback/LoadingSpinner';
import { appConfirm } from '../../shared/components/feedback/AppConfirmDialog';
import { useStoreSettings } from '../store/hooks';
import { pushInventoryToShopify } from '../store/services/storeDataService';
import { getAuth } from 'firebase/auth';
import {
  CORRECTION_TYPES,
  getJstBusinessDate,
  isDayLocked,
  buildReversalItems,
  buildReversalTransaction,
  isAutoFollowedLine,
  buildRemainingTaxFields,
  resolveCancelQuantities
} from './corrections/correctionModel';
import { isRecheckoutEligibleTransaction, RECHECKOUT_REASON } from './corrections/recheckoutModel';
import SearchField from '../../shared/components/SearchField';
import { DatePanel } from '../../shared/components/akuto/DateField';

const formatInvoiceNumber = (value) => {
  const normalized = String(value || '').trim();
  if (!normalized) return '';
  return normalized.startsWith('T') ? normalized : `T${normalized}`;
};

const getJstDateInputValue = (date = new Date()) => {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });

  return formatter.format(date);
};


const toDateValue = (value) => {
  if (!value) return null;
  if (typeof value?.toDate === 'function') return value.toDate();
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (typeof value?.seconds === 'number') {
    return new Date(value.seconds * 1000);
  }
  return null;
};

const formatDateTimeShort = (value) => {
  const date = toDateValue(value);

  if (!date) return '';

  return new Intl.DateTimeFormat('ja-JP', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).format(date);
};

const resolveCancelDateValue = (ticket = {}) => (
  toDateValue(ticket.cancelledAt) ||
  toDateValue(ticket.canceledAt) ||
  toDateValue(ticket.cancelAt) ||
  toDateValue(ticket.voidedAt) ||
  toDateValue(ticket.refundedAt) ||
  toDateValue(ticket.closedAt) ||
  toDateValue(ticket.updatedAt) ||
  null
);

const resolvePaidDateValue = (ticket = {}) => (
  toDateValue(ticket.paidAt) ||
  toDateValue(ticket.completedAt) ||
  null
);

const resolveOrderDateValue = (ticket = {}) => (
  toDateValue(ticket.timestamp) ||
  toDateValue(ticket.createdAt) ||
  toDateValue(ticket.updatedAt) ||
  null
);

const resolveHistoryDateValue = (ticket = {}) => {
  if (ticket?.status === 'cancelled') {
    return resolveCancelDateValue(ticket) || resolveOrderDateValue(ticket);
  }

  if (ticket?.status === 'paid') {
    return resolvePaidDateValue(ticket) || resolveOrderDateValue(ticket);
  }

  return resolveOrderDateValue(ticket);
};

const formatTransactionDateTime = (ticket = {}) => {
  const date = resolveCancelDateValue(ticket);

  return formatDateTimeShort(date);
};


const buildDateRangeFromInput = (dateInputValue) => {
  if (!dateInputValue) return null;

  const [year, month, day] = String(dateInputValue).split('-').map((value) => Number(value));
  if (!year || !month || !day) return null;

  const start = new Date(year, month - 1, day, 0, 0, 0, 0);
  const end = new Date(year, month - 1, day + 1, 0, 0, 0, 0);

  return {
    start,
    end,
    startTimestamp: Timestamp.fromDate(start),
    endTimestamp: Timestamp.fromDate(end)
  };
};

// 選択日の伝票(orders/transactions)を画面の外に持っておくキャッシュ。
// POS はカートに商品を入れるたびに履歴ペインを外し、会計後に付け直す(=毎回読み直し)。
// 店×日付ごとに前回の結果を覚えておき、付け直したときは即表示して裏で読み直す。
const HISTORY_CACHE_MAX_ENTRIES = 8;
const historyOrdersCache = new Map();
const historyTransactionsCache = new Map();
const buildHistoryCacheKey = (storeId, dateValue) => (
  storeId && dateValue ? `${storeId}|${dateValue}` : ''
);
const writeHistoryCache = (cache, key, value) => {
  if (!key) return;
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > HISTORY_CACHE_MAX_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
};

// 履歴の閲覧レジ切替で「全体(全レジ横断)」を表す擬似ID。
const ALL_REGISTERS_ID = '__all__';

// 伝票検索用: 開始日〜終了日(両端含む)のタイムスタンプ範囲。
const buildRangeFromTo = (fromValue, toValue) => {
  const from = buildDateRangeFromInput(fromValue);
  const to = buildDateRangeFromInput(toValue);
  if (!from || !to) return null;
  const start = from.start <= to.start ? from.start : to.start;
  const endBase = from.end >= to.end ? from.end : to.end; // 終了日の翌0時
  return { startTimestamp: Timestamp.fromDate(start), endTimestamp: Timestamp.fromDate(endBase) };
};

const mergeDocsById = (...docLists) => {
  const map = new Map();

  docLists.flat().forEach((docSnap) => {
    if (!docSnap?.id || map.has(docSnap.id)) return;
    map.set(docSnap.id, docSnap);
  });

  return Array.from(map.values());
};

const chunkArray = (items = [], size = 10) => {
  const chunks = [];

  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }

  return chunks;
};

const hydrateOrderSessions = async (ordersCollection, docs = []) => {
  const sessionIds = [
    ...new Set(
      docs
        .map((docSnap) => String(docSnap.data()?.sessionId || '').trim())
        .filter((sessionId) => sessionId && !sessionId.startsWith('single-'))
    )
  ];

  if (sessionIds.length === 0) return docs;

  const sessionSnapshots = await Promise.all(
    chunkArray(sessionIds, 10).map((sessionIdChunk) => (
      getDocs(query(
        ordersCollection,
        where('sessionId', 'in', sessionIdChunk),
        limit(1000)
      ))
    ))
  );

  return mergeDocsById(
    docs,
    ...sessionSnapshots.map((snapshot) => snapshot.docs)
  );
};


const formatPaymentMethod = (method) => {
  if (method === 'mixed') return '混在';
  if (method === 'cash') return '現金';
  if (method === 'card' || method === 'credit') return 'カード';
  if (method === 'qr' || method === 'paypay') return 'QR決済';
  return method || '未設定';
};

const getPaymentMethodKey = (value) => {
  const method = String(value || '').trim();
  if (method === 'credit') return 'card';
  if (method === 'paypay') return 'qr';
  if (['cash', 'card', 'qr'].includes(method)) return method;
  return method || 'other';
};

const buildPaymentBreakdown = (transactions = []) => {
  const map = new Map();

  transactions.forEach((transaction) => {
    if (transaction?.isPaid === false) return;

    const method = getPaymentMethodKey(transaction.paymentMethodGroup || transaction.paymentMethod);
    const current = map.get(method) || {
      method,
      label: formatPaymentMethod(method),
      count: 0,
      total: 0
    };

    current.count += 1;
    current.total += Number(transaction.totalAmount || transaction.totalPrice || transaction.amount || 0);
    map.set(method, current);
  });

  return Array.from(map.values()).filter((entry) => Number(entry.total || 0) !== 0 || Number(entry.count || 0) > 0);
};

const resolveTicketPaymentMethod = (paymentBreakdown = [], fallbackMethod = '') => {
  if (paymentBreakdown.length === 0) return fallbackMethod || '';
  if (paymentBreakdown.length === 1) return paymentBreakdown[0].method;
  return 'mixed';
};

const formatPaymentBreakdownText = (paymentBreakdown = []) => (
  paymentBreakdown
    .map((entry) => `${entry.label} ¥${Number(entry.total || 0).toLocaleString()}`)
    .join(' / ')
);

const buildPaymentSummaryFromTickets = (tickets = []) => {
  const base = {
    cash: { method: 'cash', label: '現金', count: 0, total: 0 },
    card: { method: 'card', label: 'カード', count: 0, total: 0 },
    qr: { method: 'qr', label: 'QR決済', count: 0, total: 0 }
  };

  tickets.forEach((ticket) => {
    const breakdown = Array.isArray(ticket.paymentBreakdown) && ticket.paymentBreakdown.length > 0
      ? ticket.paymentBreakdown
      : [{
          method: getPaymentMethodKey(ticket.paymentMethod),
          count: 1,
          total: Number(ticket.totalPrice || 0)
        }];

    breakdown.forEach((entry) => {
      const method = getPaymentMethodKey(entry.method);
      if (!base[method]) return;

      base[method].count += Number(entry.count || 0);
      base[method].total += Number(entry.total || 0);
    });
  });

  return [base.cash, base.card, base.qr];
};

const isRetailExtraItem = (item) => (
  item?.isOrderRetailExtra === true ||
  item?.sourceType === 'retail' ||
  String(item?.id || '').startsWith('order-retail:')
);

const buildTicketItemKey = (item) => {
  const optionsKey = Array.isArray(item?.options) ? item.options.join('|') : '';
  const ld = item?.lineDiscount;
  const lineDiscountKey = ld && Number(ld.amount || 0) > 0
    ? `${ld.type || ''}:${ld.value || ''}:${ld.accountingCategory || ''}`
    : '';
  return [
    isRetailExtraItem(item) ? 'retail' : 'order',
    item?.productId || item?.id || item?.name || '',
    Number(item?.unitPrice || 0),
    item?.isTakeout === true ? 'takeout' : 'store',
    item?.taxRate || '',
    optionsKey,
    lineDiscountKey
  ].join('::');
};

const consolidateTicketItems = (items = []) => {
  const grouped = new Map();

  items.forEach((item) => {
    const key = buildTicketItemKey(item);
    const quantity = Number(item?.quantity || 1);

    if (!grouped.has(key)) {
      grouped.set(key, {
        ...item,
        quantity,
        totalPrice: Number(item?.unitPrice || 0) * quantity
      });
      return;
    }

    const existing = grouped.get(key);
    const nextQuantity = Number(existing.quantity || 0) + quantity;
    grouped.set(key, {
      ...existing,
      quantity: nextQuantity,
      totalPrice: Number(existing.unitPrice || 0) * nextQuantity
    });
  });

  return Array.from(grouped.values());
};

const resolveTicketTaxRates = (items = [], settings = {}) => {
  const reducedFromItems = items.find((item) => item?.isTakeout === true && Number.isFinite(Number(item?.taxRate)))?.taxRate;
  const standardFromItems = items.find((item) => item?.isTakeout !== true && Number.isFinite(Number(item?.taxRate)))?.taxRate;

  return {
    reducedRate: Number(reducedFromItems || settings?.taxRateReduced || 8),
    standardRate: Number(standardFromItems || settings?.taxRate || 10)
  };
};

const buildReceiptRows = (items) => consolidateTicketItems(items).map((item) => `
  <div class="row item-row">
    <div class="item-info">
      <div class="item-name">${item.name || '未設定商品'}</div>
      <div class="item-sub">¥${Number(item.unitPrice || 0).toLocaleString()} x ${Number(item.quantity || 1)}</div>
    </div>
    <div class="item-price">¥${(Number(item.unitPrice || 0) * Number(item.quantity || 1)).toLocaleString()}</div>
  </div>
`).join('');

  const printReceipt = async (ticket, settings) => {
    try {
      await issueReceipt({ data: ticket, settings, mode: resolveReceiptMode(ticket) });
      return;
    } catch (error) {
      const errorText = error?.message || error?.errorMessage || error?.code || JSON.stringify(error) || String(error);
      console.error('[pos transaction receipt print error]', errorText, error);

      const shouldFallback = await appConfirm(
        `レシートプリンターへの印刷に失敗しました。\n\n${errorText}\n\nブラウザ印刷を開きますか？`,
        { title: 'レシート印刷', okLabel: 'ブラウザ印刷を開く' }
      );

      if (!shouldFallback) {
        return;
      }
    }
    const payload = buildPosReceiptPrintPayload({
      ...ticket,
      tableName: getTableDisplayName(ticket) || 'テイクアウト'
    }, settings);

    openPosReceiptBrowserPrint(payload);
  };

  const buildPaymentReceiptTicket = (payment = {}, parentTicket = {}) => ({
    ...parentTicket,
    ...payment,
    id: payment.id || payment.sourceTransactionId || parentTicket.id,
    sourceTransactionId: payment.sourceTransactionId || payment.id || parentTicket.sourceTransactionId,
    sessionId: parentTicket.sessionId || payment.sessionId || parentTicket.sourceSessionId || '',
    tableId: parentTicket.tableId || payment.tableId || '',
    tableDisplayName:
      parentTicket.tableDisplayName ||
      parentTicket.tableName ||
      payment.tableDisplayName ||
      payment.tableName ||
      '',
    tableName:
      parentTicket.tableName ||
      parentTicket.tableDisplayName ||
      payment.tableName ||
      payment.tableDisplayName ||
      '',
    timestamp: payment.timestamp || payment.paidAt || parentTicket.timestamp || null,
    paidAt: payment.paidAt || payment.timestamp || parentTicket.paidAt || null,
    status: 'paid',
    title: payment.title || '領収書',
    receiptType: payment.receiptType || 'partial',
    receiptScopeLabel: payment.receiptScopeLabel || '個別会計',
    totalPrice: Number(payment.totalPrice ?? payment.totalAmount ?? payment.amount ?? 0) || 0,
    totalAmount: Number(payment.totalPrice ?? payment.totalAmount ?? payment.amount ?? 0) || 0,
    subtotal: Number(payment.subtotal ?? payment.subTotal ?? payment.totalPrice ?? payment.totalAmount ?? 0) || 0,
    subTotal: Number(payment.subtotal ?? payment.subTotal ?? payment.totalPrice ?? payment.totalAmount ?? 0) || 0,
    taxAmountReduced: Number(payment.taxAmountReduced || 0),
    taxAmountStandard: Number(payment.taxAmountStandard || 0),
    taxAmount: Number(payment.taxAmount || payment.tax || 0),
    // 税率別の税込対象額を出すため、フラット値を引き継ぐ(payment優先、無ければ親ticket)。nested内訳も保険で残す。
    taxableIncludedReduced: Number(payment.taxableIncludedReduced ?? parentTicket.taxableIncludedReduced ?? 0),
    taxableIncludedStandard: Number(payment.taxableIncludedStandard ?? parentTicket.taxableIncludedStandard ?? 0),
    taxBreakdown: payment.taxBreakdown || parentTicket.taxBreakdown || null,
    taxSummary: payment.taxSummary || parentTicket.taxSummary || null,
    // 支払い内訳の券名(おまっち等)/分割内訳を出すため、payment優先で無ければ親ticketから引き継ぐ。
    voucherAmount: Number(payment.voucherAmount ?? parentTicket.voucherAmount ?? 0),
    // お預かり/おつり(現金釣銭・金券お釣り)を再印字レシートに出すため引き継ぐ。
    voucherChangeAmount: Number(payment.voucherChangeAmount ?? parentTicket.voucherChangeAmount ?? 0),
    receivedAmount: Number(payment.receivedAmount ?? parentTicket.receivedAmount ?? 0),
    changeAmount: Number(payment.changeAmount ?? parentTicket.changeAmount ?? 0),
    vouchers: (Array.isArray(payment.vouchers) && payment.vouchers.length > 0)
      ? payment.vouchers
      : (Array.isArray(parentTicket.vouchers) ? parentTicket.vouchers : []),
    payments: Array.isArray(payment.payments) ? payment.payments : (Array.isArray(parentTicket.payments) ? parentTicket.payments : null),
    discountAmount: Number(payment.discountAmount || 0),
    paymentMethod: payment.paymentMethod || parentTicket.paymentMethod,
    paymentMethodGroup: payment.paymentMethod || parentTicket.paymentMethod,
    items: Array.isArray(payment.items) ? payment.items : [],
    lineItems: Array.isArray(payment.items) ? payment.items : []
  });

  const printPaymentReceipt = async (payment, parentTicket, settings) => {
    await printReceipt(buildPaymentReceiptTicket(payment, parentTicket), settings);
  };

  const buildTicketStatementPayload = (ticket = {}, settings = {}) => {
    const paymentRows = Array.isArray(ticket.paidOrders) && ticket.paidOrders.length > 0
      ? ticket.paidOrders
      : Array.isArray(ticket.paymentBreakdown)
        ? ticket.paymentBreakdown.map((entry, index) => ({
            id: `${ticket.id || 'payment'}-${entry.method || 'payment'}-${index}`,
            sourceTransactionId: entry.sourceTransactionId || '',
            paymentMethod: entry.method,
            totalPrice: Number(entry.total || 0),
            paidAt: ticket.paidAt || ticket.timestamp,
            timestamp: ticket.timestamp
          }))
        : [];

    const totalAmount = Number(ticket.totalPrice || ticket.totalAmount || 0);
    const tableName = getTableDisplayName(ticket) || ticket.tableName || ticket.tableDisplayName || 'テイクアウト';

    const statementItems = paymentRows.map((payment, index) => {
      const method = payment.paymentMethod || payment.method || '';
      const paidAtText = formatDateTimeShort(payment.paidAt || payment.timestamp) || '';
      const sourceId = String(payment.sourceTransactionId || payment.id || '').slice(-8);

      return {
        id: payment.id || payment.sourceTransactionId || `${ticket.id || 'payment'}-${index}`,
        name: `${index + 1}. ${formatPaymentMethod(method)} ${sourceId ? `/${sourceId}` : ''}`,
        unitPrice: Number(payment.totalPrice ?? payment.totalAmount ?? payment.total ?? payment.amount ?? 0) || 0,
        quantity: 1,
        totalPrice: Number(payment.totalPrice ?? payment.totalAmount ?? payment.total ?? payment.amount ?? 0) || 0,
        options: paidAtText ? [`会計 ${paidAtText}`] : []
      };
    });

    return {
      title: '会計明細',
      receiptScopeLabel: '会計明細',
      // 未設定でも自社サービス名は印字しない（他社テナントの領収書に出るため）。
      storeName: settings?.name || '',
      address: settings?.address || '',
      tel: settings?.tel || '',
      tableName,
      tableDisplayName: tableName,
      issuedAtText: new Date().toLocaleString('ja-JP'),
      paymentMethod: '複数',
      items: statementItems,
      lineItems: statementItems,
      totalPrice: totalAmount,
      totalAmount,
      subtotal: totalAmount,
      subTotal: totalAmount,
      taxAmount: 0,
      taxAmountReduced: 0,
      taxAmountStandard: 0,
      discountAmount: 0,
      note: 'これは領収書ではなく、同一伝票内の支払い内訳を確認するための会計明細です。',
      recipientLabel: '',
      provisoLabel: '',
      hideRecipientAndProviso: true
    };
  };

  const printTicketStatement = async (ticket = {}, settings = {}) => {
    const payload = buildTicketStatementPayload(ticket, settings);

    try {
      await printPayloadByMode({ payload, settings, mode: resolveReceiptMode(ticket) });
    } catch (error) {
      console.error('[pos statement print error]', error, { ticket, payload });
      openPosReceiptBrowserPrint(payload);
    }
  };

export const PosTransactionHistory = ({
  storeId,
  ownRegisterId = null,
  registers = [],
  posHolds = [],
  onResumeHold = null,
  onDeleteHold = null,
  // groom(予約アプリ)からの会計依頼伝票(親がpending/claimed限定で購読)と呼出/解除の操作。
  checkoutRequests = [],
  activeCheckoutRequestId = null,
  onClaimCheckoutRequest = null,
  onReleaseCheckoutRequest = null,
  // 「取消してカートに戻す」(再会計)。POSレジだけ親が渡す。取消が確定した後に
  // { transactions, entries } で呼ばれ、親がカートへ読み込む。
  onRecheckout = null,
  // カートに仮伝票が残っている間は再会計を始めない(読み込みで上書きしないため)。
  isRecheckoutBlocked = false
}) => {
  // 履歴は登録レジ単位。既定は自レジ(ownRegisterId)。「その他のレジ」で他レジを閲覧可。
  const [viewingRegisterId, setViewingRegisterId] = useState(ownRegisterId);
  const [pickingRegister, setPickingRegister] = useState(false);
  // 自レジが変わったら自レジ表示へ戻す。
  useEffect(() => {
    setViewingRegisterId(ownRegisterId);
    setPickingRegister(false);
  }, [ownRegisterId]);
  // 通常履歴は「このレジ単位」(既定=自レジ、他レジ閲覧可)。
  // 「全体」= 全レジ横断表示(絞り込みなし)。
  const isViewingAllRegisters = viewingRegisterId === ALL_REGISTERS_ID;
  const viewedRegister = registers.find((register) => register.id === viewingRegisterId) || null;
  const viewedRegisterMode = viewedRegister?.registerMode || null;
  const isViewingOtherRegister = Boolean(ownRegisterId) && viewingRegisterId !== ownRegisterId;
  const transactionMatchesViewingRegister = (transaction) => {
    if (isViewingAllRegisters) return true;
    const rid = String(transaction?.registerId || '');
    if (!rid) return viewingRegisterId === ownRegisterId;
    return rid === viewingRegisterId;
  };
  // 伝票検索は「自レジの所属部門全体」を横断対象にする(別レジで会計した伝票も探せる)。
  const ownRegister = registers.find((register) => register.id === ownRegisterId) || null;
  const ownDepartmentId = String(ownRegister?.departmentId || '');
  const ownDepartmentName = ownRegister?.departmentName || '';
  const departmentRegisterIds = useMemo(
    () => new Set(
      registers
        .filter((register) => String(register.departmentId || '') === ownDepartmentId)
        .map((register) => String(register.id))
    ),
    [registers, ownDepartmentId]
  );
  const transactionMatchesDepartment = (transaction) => {
    const rid = String(transaction?.registerId || '');
    if (!rid) return true;
    if (departmentRegisterIds.size > 0 && departmentRegisterIds.has(rid)) return true;
    if (ownDepartmentId && String(transaction?.departmentId || '') === ownDepartmentId) return true;
    return departmentRegisterIds.size === 0; // 部門情報が無ければ全件表示
  };
  const [orders, setOrders] = useState([]);
  const [transactions, setTransactions] = useState([]);
  // loading=orders(未会計・テーブル伝票)、transactionsLoading=会計済み取引。
  // 会計済みタブは取引だけで描けるので、orders の読み込み(5本＋セッション補完)を待たない。
  const [loading, setLoading] = useState(true);
  const [transactionsLoading, setTransactionsLoading] = useState(true);
  // 今の orders / transactions がどの「店|日付」のものか(キャッシュへ書き戻す先)。
  const ordersCacheKeyRef = useRef('');
  const transactionsCacheKeyRef = useRef('');
  // 会計済み取引(paidAt の範囲)を読み終えた「店|日付」。orders はこれが揃ってから読む
  // (同時に読むと iPad の回線を取り合って会計済みの表示が遅れるため)。
  const [transactionsLoadedKey, setTransactionsLoadedKey] = useState('');
  // 展開中の伝票ID(複数同時に開ける)。クリックした場所でその場展開/収納し、
  // 開いた伝票はタブを切り替えるまで開きっぱなしにする。
  const [expandedTicketIds, setExpandedTicketIds] = useState(() => new Set());
  const [selectedPaidDate, setSelectedPaidDate] = useState(() => getJstDateInputValue());
  const selectedPaidDateRange = useMemo(() => buildDateRangeFromInput(selectedPaidDate), [selectedPaidDate]);
  const [paidPaymentFilter, setPaidPaymentFilter] = useState('all');
  const todayDateValue = useMemo(() => getJstDateInputValue(), []);
  const isSelectedPaidDateToday = Boolean(selectedPaidDate) && selectedPaidDate === todayDateValue;
  // 日計と同じ曜日表示（日〜土）＋日付ピッカー起動用ref。
  const [paidDatePickerOpen, setPaidDatePickerOpen] = useState(false);
  const paidDateWeekLabel = useMemo(() => (
    selectedPaidDate
      ? ['日', '月', '火', '水', '木', '金', '土'][new Date(`${selectedPaidDate}T00:00:00+09:00`).getDay()]
      : ''
  ), [selectedPaidDate]);
  const openPaidDatePicker = () => setPaidDatePickerOpen(true);

  // --- 伝票検索(履歴検索モーダル) -----------------------------------------
  // 期間(from〜to)＋ワード(商品名/バーコード/金額/伝票ID)＋支払方法で過去伝票を横断検索。
  // 過去N日(今日含む)の開始日をJSTで返す。既定/「過去30日」ボタンに使う。
  const daysAgoValue = (n) => getJstDateInputValue(new Date(Date.now() - (n - 1) * 86400000));
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchFrom, setSearchFrom] = useState(() => daysAgoValue(30)); // 既定=過去30日
  const [searchTo, setSearchTo] = useState(() => getJstDateInputValue());
  // 期間モード: 'last30'(過去30日=青) / 'custom'(日付指定=青)。既定は過去30日。
  const [periodMode, setPeriodMode] = useState('last30');
  const [searchPicker, setSearchPicker] = useState(null); // 'from' | 'to' | null
  const searchFromRef = useRef(null);
  const searchToRef = useRef(null);
  const openDatePickerRef = (ref) => {
    const el = ref.current;
    if (!el) return;
    if (typeof el.showPicker === 'function') el.showPicker();
    else el.click();
  };
  const shortMD = (value) => {
    // 年も表示(例: 2026/6/4)。
    const parts = String(value || '').split('-');
    return parts.length === 3 ? `${Number(parts[0])}/${Number(parts[1])}/${Number(parts[2])}` : '';
  };
  const setSearchLast30Days = () => {
    setSearchFrom(daysAgoValue(30));
    setSearchTo(getJstDateInputValue());
    setPeriodMode('last30');
  };
  const [searchWord, setSearchWord] = useState('');
  const [searchDiscountId, setSearchDiscountId] = useState('all'); // 割引フィルタ(割引id)
  const [searchCancelStatus, setSearchCancelStatus] = useState('all'); // all/cancelled/active
  const [discountOptions, setDiscountOptions] = useState([]);
  // 検索の対象部門。既定=自部門。'all'=全体(全部門横断)。
  const [searchDepartmentId, setSearchDepartmentId] = useState(ownDepartmentId);
  // 検索モーダルを開くたび、部門は「自レジの部門」を既定にする。
  // (初期 useState は registers 非同期ロードで空になり得るため、開くタイミングで確定させる)
  useEffect(() => {
    if (searchOpen && ownDepartmentId) setSearchDepartmentId(ownDepartmentId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchOpen, ownDepartmentId]);
  const departmentOptions = useMemo(() => {
    const map = new Map();
    (Array.isArray(registers) ? registers : []).forEach((r) => {
      const id = String(r?.departmentId || '');
      if (id && !map.has(id)) map.set(id, r.departmentName || id);
    });
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [registers]);
  const searchDeptLabel = searchDepartmentId === 'all'
    ? '全体'
    : (departmentOptions.find((d) => d.id === searchDepartmentId)?.name || ownDepartmentName || '部門');
  const [searchResults, setSearchResults] = useState([]);

  // 割引マスターをモーダル初回オープン時に一度だけ読み込む(割引フィルタの選択肢)。
  useEffect(() => {
    if (!searchOpen || !storeId || discountOptions.length > 0) return undefined;
    let active = true;
    (async () => {
      try {
        const snap = await getDocs(collection(db, 'stores', storeId, 'discounts'));
        if (active) setDiscountOptions(snap.docs.map((d) => ({ id: d.id, name: d.data()?.name || '(無名)' })));
      } catch (error) {
        console.error('[discount options load error]', error);
      }
    })();
    return () => { active = false; };
  }, [searchOpen, storeId, discountOptions.length]);

  // 取引が特定の割引を使ったか(id一致)。appliedDiscounts/promoExpenseItems/vouchers/lineDiscount を横断。
  const transactionUsedDiscount = (tx, discountId) => {
    if (!discountId || discountId === 'all') return true;
    const target = String(discountId);
    const inList = (arr) => (Array.isArray(arr) ? arr : []).some((d) => (
      String(d?.id || '') === target
      || (Array.isArray(d?.items) && d.items.some((it) => String(it?.id || '') === target))
    ));
    if (inList(tx.appliedDiscounts) || inList(tx.promoExpenseItems) || inList(tx.vouchers)) return true;
    if (String(tx.appliedDiscount?.id || '') === target) return true;
    return (Array.isArray(tx.items) ? tx.items : []).some((it) => String(it?.lineDiscount?.id || '') === target);
  };

  // 取引が取消/返品済みか(元伝票側のマーカー)。
  const transactionHasCancellation = (tx) => (
    tx.hasReversal === true
    || tx.status === 'cancelled'
    || tx.paymentStatus === 'cancelled'
    || tx.hasCancellations === true
    || (Array.isArray(tx.cancellations) && tx.cancellations.length > 0)
  );
  // searchMode: 検索結果を右ペイン全体に表示中。クリアで通常表示へ戻る。
  const [searchMode, setSearchMode] = useState(false);
  const [searchSummary, setSearchSummary] = useState('');
  // 期間クエリの生結果(反対仕訳除外・レジ絞りまで)。ワード/支払方法は下で即時フィルタして件数を出す。
  const [searchRawResults, setSearchRawResults] = useState([]);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);

  // モーダルが開いている間、期間が変わるたびに期間クエリを実行(生結果をキャッシュ)。
  useEffect(() => {
    if (!searchOpen || !storeId) return undefined;
    const range = buildRangeFromTo(searchFrom, searchTo);
    if (!range) { setSearchRawResults([]); return undefined; }
    let active = true;
    setIsPreviewLoading(true);
    (async () => {
      try {
        const col = collection(db, 'stores', storeId, 'transactions');
        const snap = await getDocs(query(
          col,
          where('paidAt', '>=', range.startTimestamp),
          where('paidAt', '<', range.endTimestamp),
          orderBy('paidAt', 'desc'),
          limit(500)
        ));
        if (!active) return;
        // 購読と同じく timestamp/paidAt を Date に変換(描画がDate前提のためTimestampだとクラッシュ)。
        const rows = snap.docs.map((docSnap) => {
          const data = docSnap.data();
          return {
            id: docSnap.id,
            ...data,
            timestamp: data.timestamp?.toDate ? data.timestamp.toDate() : new Date(),
            paidAt: data.paidAt?.toDate ? data.paidAt.toDate() : null
          };
        })
          .filter((tx) => !tx.isReversal && !tx.reversalOf && !tx.isMethodAdjustment)
          // 会計済み一覧(paidSessionTickets)と件数を一致させるため、全額取消(isPaid=false)は除外。
          .filter((tx) => tx.isPaid !== false)
          .filter((tx) => {
            // 選択した対象部門で絞る。'all'=全体は無絞り。
            if (searchDepartmentId === 'all') return true;
            const rid = String(tx?.registerId || '');
            const deptIds = new Set((Array.isArray(registers) ? registers : [])
              .filter((r) => String(r?.departmentId || '') === searchDepartmentId)
              .map((r) => String(r.id)));
            if (!rid) return true;
            if (deptIds.size > 0 && deptIds.has(rid)) return true;
            if (String(tx?.departmentId || '') === searchDepartmentId) return true;
            return deptIds.size === 0;
          });
        setSearchRawResults(rows);
      } catch (error) {
        console.error('[history search preview error]', error);
        if (active) setSearchRawResults([]);
      } finally {
        if (active) setIsPreviewLoading(false);
      }
    })();
    return () => { active = false; };
  }, [searchOpen, searchFrom, searchTo, storeId, viewingRegisterId, ownRegisterId, searchDepartmentId, registers]);

  // ワード＋割引＋取消状態で即時フィルタ(件数リアルタイム表示に使う)。
  // 支払方法は検索結果(右ペイン)の すべて/現金/カード/QR トグルで絞るため、ここでは絞らない。
  const previewResults = useMemo(() => {
    const word = searchWord.trim();
    const wordLower = word.toLowerCase();
    const wordAmount = Number(word.replace(/[,¥\s]/g, ''));
    const hasAmount = word !== '' && Number.isFinite(wordAmount) && wordAmount > 0;
    return searchRawResults.filter((tx) => {
      if (!transactionUsedDiscount(tx, searchDiscountId)) return false;
      if (searchCancelStatus === 'cancelled' && !transactionHasCancellation(tx)) return false;
      if (searchCancelStatus === 'active' && transactionHasCancellation(tx)) return false;
      if (!word) return true;
      const items = Array.isArray(tx.items) ? tx.items : [];
      if (items.some((it) => String(it?.name || '').toLowerCase().includes(wordLower))) return true;
      if (items.some((it) => String(it?.barcode || it?.productCode || '').toLowerCase() === wordLower)) return true;
      if (hasAmount && Number(tx.totalAmount || 0) === wordAmount) return true;
      if (String(tx.id).toLowerCase().includes(wordLower)) return true;
      return false;
    });
  }, [searchRawResults, searchWord, searchDiscountId, searchCancelStatus]);

  // 件数は「伝票(セッション)単位」で数える。分割/個別会計で同一セッションに複数取引がある
  // 場合も1件。右ペインの伝票グルーピング(session単位)と件数を一致させる。
  const previewTicketCount = useMemo(() => {
    const keys = new Set();
    previewResults.forEach((tx) => {
      const sessionKey = String(tx.sourceSessionId || tx.sessionId || '').trim();
      keys.add(sessionKey ? `session-${sessionKey}` : `tx-${tx.id}`);
    });
    return keys.size;
  }, [previewResults]);

  // モーダルの絞り込み条件を初期状態(過去30日/自部門/条件なし)に戻す。
  const resetHistorySearchForm = () => {
    setSearchLast30Days();
    setSearchWord('');
    setSearchDiscountId('all');
    setSearchCancelStatus('all');
    setSearchDepartmentId(ownDepartmentId);
  };

  const clearHistorySearch = () => {
    setSearchMode(false);
    setSearchResults([]);
    setSearchSummary('');
    setPaidPaymentFilter('all');
    // クリアで検索条件も初期化。以降モーダルを開き直すまで条件は保持される。
    resetHistorySearchForm();
  };

  // 押下時は再クエリせず、プレビュー結果をそのまま右ペイン一覧へ。
  const executeHistorySearch = () => {
    if (!buildRangeFromTo(searchFrom, searchTo)) { window.alert('期間を正しく選んでください。'); return; }
    const word = searchWord.trim();
    const discLabel = searchDiscountId === 'all' ? '' : ` / ${discountOptions.find((d) => d.id === searchDiscountId)?.name || '割引'}`;
    const cancelLabel = searchCancelStatus === 'cancelled' ? ' / 取消・返品' : searchCancelStatus === 'active' ? ' / 通常' : '';
    const rangeLabel = searchFrom === searchTo ? searchFrom : `${searchFrom}〜${searchTo}`;
    setSearchResults(previewResults);
    setSearchSummary(`${rangeLabel}${word ? ` / 「${word}」` : ''}${discLabel}${cancelLabel}`);
    setSearchMode(true);
    setFilter('paid');
    // 支払方法の絞り込みは右ペインのトグルで行うため、検索開始時は「すべて」から。
    setPaidPaymentFilter('all');
    setSearchOpen(false);
  };

  const shiftSelectedPaidDate = (days) => {
    const baseValue = selectedPaidDate || todayDateValue;
    const baseDate = new Date(`${baseValue}T00:00:00+09:00`);
    if (Number.isNaN(baseDate.getTime())) return;

    baseDate.setDate(baseDate.getDate() + days);
    const nextValue = getJstDateInputValue(baseDate);

    if (nextValue > todayDateValue) return;
    setSelectedPaidDate(nextValue);
  };
  const [closeTicketTarget, setCloseTicketTarget] = useState(null);
  const [isClosingTicket, setIsClosingTicket] = useState(false);
  const closeTicketTimerRef = useRef(null);
  // 待機既定: POS自レジ=保留(センターレジで売上履歴を常時見せない), POS他レジ=会計済み, ORDER=未会計。
  const [filter, setFilter] = useState(() => {
    const own = registers.find((register) => register.id === ownRegisterId);
    return own?.registerMode === 'order' ? 'unpaid' : 'hold';
  });
  // 表示中レジのモード/自他が定まる/変わるたびに既定タブへ寄せる。
  useEffect(() => {
    if (!viewedRegisterMode) return;
    if (viewedRegisterMode === 'pos') {
      setFilter(isViewingOtherRegister ? 'paid' : 'hold');
    } else {
      setFilter('unpaid');
    }
  }, [viewedRegisterMode, isViewingOtherRegister]);
  // タブ(filter)を切り替えたら、開いていた伝票はすべて閉じる。
  useEffect(() => {
    setExpandedTicketIds((prev) => (prev.size === 0 ? prev : new Set()));
  }, [filter]);
  const { settings } = useStoreSettings(storeId);

  // 会計後キャンセル（全額/一部）。cancelTarget={transactions:[束ねた全取引], entries:[{key,txnId,index,item}]}、
  // cancelQty={`${txnId}#${index}`:取消数量}。同一テーブルの個別会計をまとめた履歴伝票は塊ごと取消する。
  const [cancelTarget, setCancelTarget] = useState(null);
  const [cancelQty, setCancelQty] = useState({});
  // 値引き行(マイナス明細)は売上の明細に連動させた実効値。取消の計算・表示はこちらを使う。
  const effectiveCancelQty = useMemo(
    () => resolveCancelQuantities(cancelTarget?.entries || [], cancelQty),
    [cancelTarget, cancelQty]
  );
  // 返品・取消タスクシートのチェック状態(現金返金/カード取消/金券返却/売掛取消)。
  const [taskChecks, setTaskChecks] = useState({});
  const [cancelReason, setCancelReason] = useState('');
  const [isCancelling, setIsCancelling] = useState(false);
  // 取消モード: 'cancel'(会計取消) or 'return'(返品) or 'recheckout'(取消してカートに戻す)。
  // 返品は在庫を戻す/戻さないを選べる。再会計は全額取消(在庫は戻す)＋カートへ読み込み。
  const [cancelMode, setCancelMode] = useState('cancel');
  const [returnRestoreStock, setReturnRestoreStock] = useState(true);
  const isReturnMode = cancelMode === 'return';
  const isRecheckoutMode = cancelMode === 'recheckout';

  // 支払方法の訂正。methodEditTarget={ticket, rows:[{txnId,currentMethod,amount,businessDate,isSplit}]}、
  // methodEditChoices={txnId:新method}。当日=元伝票を直接訂正 / 締め後=当日付の付替え伝票。
  const [methodEditTarget, setMethodEditTarget] = useState(null);
  const [methodEditChoices, setMethodEditChoices] = useState({});
  const [isEditingMethod, setIsEditingMethod] = useState(false);

  // 締め状態(dailyClosings/{dateKey}.status)。対象伝票の営業日がロック済み(締め後/過去日)なら
  // 取消は「その場減額」ではなく「操作日のマイナス伝票(反対仕訳)」で計上する(設計 D1/P1)。
  const [closingsByDate, setClosingsByDate] = useState({});
  useEffect(() => {
    if (!storeId) return undefined;
    const unsubscribe = onSnapshot(
      collection(db, 'stores', storeId, 'dailyClosings'),
      (snapshot) => {
        const map = {};
        snapshot.forEach((closingDoc) => { map[closingDoc.id] = { status: closingDoc.data()?.status }; });
        setClosingsByDate(map);
      }
    );
    return () => unsubscribe();
  }, [storeId]);

  const openCancelModal = async (ticket, mode = 'cancel') => {
    // 同一テーブルの個別会計をまとめた履歴伝票では、束ねた全取引の明細を取消対象にする。
    // (履歴表示の ticket.items は消費統合されて元取引との対応が失われるため、
    //  取消は元取引の生 items から txnId+index 付きで組み立てる)
    const txIds = Array.isArray(ticket?.sourceTransactionIds) && ticket.sourceTransactionIds.length > 0
      ? ticket.sourceTransactionIds
      : (ticket?.sourceTransactionId ? [ticket.sourceTransactionId] : []);

    // 本体 transactions は「選択中の日付」だけを読み込むため、検索で別日付/未読込の
    // 伝票を開くとローカルに存在しない。無いものは ID で個別取得して返品可能にする。
    const resolved = [];
    for (const txId of txIds) {
      let tx = transactions.find((item) => item.id === txId);
      if (!tx && storeId) {
        try {
          const snap = await getDoc(doc(db, 'stores', storeId, 'transactions', txId));
          if (snap.exists()) {
            const data = snap.data();
            tx = {
              id: snap.id,
              ...data,
              timestamp: data.timestamp?.toDate ? data.timestamp.toDate() : new Date(),
              paidAt: data.paidAt?.toDate ? data.paidAt.toDate() : null
            };
          }
        } catch (error) {
          console.error('[cancel] 伝票の個別取得に失敗', txId, error);
        }
      }
      if (tx) resolved.push(tx);
    }

    const targetTransactions = resolved
      // 反対仕訳(マイナス伝票)自体は取消対象にしない。
      .filter((tx) => tx && !tx.isReversal && !tx.reversalOf && Array.isArray(tx.items) && tx.items.length > 0);

    if (targetTransactions.length === 0) {
      window.alert('取消対象の取引明細が見つかりません。');
      return;
    }

    if (mode === 'recheckout') {
      if (!onRecheckout || !targetTransactions.every(isRecheckoutEligibleTransaction)) {
        window.alert('この会計はカートに戻せません（POSレジの会計だけが対象です）。');
        return;
      }
      if (isRecheckoutBlocked) {
        window.alert('レジに仮伝票が残っています。会計・保留・クリアのどれかをしてから戻してください。');
        return;
      }
    }

    // すでに反対仕訳で取消済みの数量を明細ごとに集計(再取消の二重計上を防ぐ)。
    const reversedQtyOf = (tx, index) => (Array.isArray(tx.reversalEntries) ? tx.reversalEntries : [])
      .filter((entry) => Number(entry?.itemIndex) === index)
      .reduce((sum, entry) => sum + Math.abs(Number(entry?.quantity || 0)), 0);

    const entries = [];
    const initial = {};
    targetTransactions.forEach((tx) => {
      // 割引後率(取引の純額 / 明細グロス合計)。返金額を割引後にするため各行に持たせる。
      const grossTotal = (tx.items || []).reduce((sum, it) => sum + (Number(it.totalPrice) || 0), 0) || 0;
      const netRatio = grossTotal > 0 ? (Number(tx.totalAmount) || 0) / grossTotal : 1;
      tx.items.forEach((item, index) => {
        const maxQty = (Number(item.quantity || 0) || 1) - reversedQtyOf(tx, index);
        if (maxQty <= 0) return; // 全数取消済みの明細は出さない
        const key = `${tx.id}#${index}`;
        entries.push({ key, txnId: tx.id, index, item, maxQty, netRatio });
        // 再会計は全額取消のみ(一部だけ戻すと割引の按分が残る)。最初から全数を選んでおく。
        initial[key] = mode === 'recheckout' ? maxQty : 0;
      });
    });

    if (entries.length === 0) {
      window.alert('取消できる明細がありません（すべて取消済みです）。');
      return;
    }

    setCancelMode(mode === 'return' || mode === 'recheckout' ? mode : 'cancel');
    setReturnRestoreStock(true);
    setCancelTarget({ ticketId: ticket?.id || '', transactions: targetTransactions, entries });
    setCancelQty(initial);
    setCancelReason('');
    setTaskChecks({});
  };

  const closeCancelModal = () => {
    if (isCancelling) return;
    setCancelTarget(null);
    setCancelQty({});
    setCancelReason('');
    setCancelMode('cancel');
  };

  // --- 取消の取消(戻す) ---------------------------------------------------
  // 締め後取消(反対仕訳)を戻す。未締めなら反対仕訳伝票を削除して元伝票のマーカーを解除。
  // 締め後(反対仕訳を作った営業日が締め済み)は戻せない(U1=B)。
  const [undoTarget, setUndoTarget] = useState(null);
  const [isUndoing, setIsUndoing] = useState(false);

  const openUndoModal = (ticket) => {
    const reversalTxnId = ticket?.reversalTxnId;
    const reversalTxn = transactions.find((item) => item.id === reversalTxnId);
    if (!reversalTxn) {
      window.alert('戻す対象の取消伝票が見つかりません。');
      return;
    }
    setUndoTarget({ ticket, reversalTxn });
  };

  const closeUndoModal = () => {
    if (isUndoing) return;
    setUndoTarget(null);
  };

  const executeUndoReversal = async () => {
    if (!undoTarget || isUndoing || !storeId) return;
    const { reversalTxn } = undoTarget;
    const num = (value) => Number(value || 0);
    const today = getJstBusinessDate();

    // 反対仕訳を作った営業日が締め済みなら戻せない(過去確定を動かさないため)。
    if (isDayLocked(reversalTxn.businessDate, { closings: closingsByDate, today })) {
      window.alert('この取消は締め済みのため戻せません。');
      return;
    }

    setIsUndoing(true);
    try {
      const batch = writeBatch(db);

      // 反対仕訳伝票を削除。
      batch.delete(doc(db, 'stores', storeId, 'transactions', reversalTxn.id));

      // 元伝票は過去日で現在の transactions state に無いことがあるため、ID で直接取得して更新する。
      // (ローカルの find に頼ると原本のマーカー解除が抜け、「取消済み」が残る不具合になる)
      let originalPatch = null;
      const originalId = reversalTxn.reversalOf;
      if (originalId) {
        const originalRef = doc(db, 'stores', storeId, 'transactions', originalId);
        const originalSnap = await getDoc(originalRef);
        if (originalSnap.exists()) {
          const original = { id: originalSnap.id, ...originalSnap.data() };
          const remainingEntries = (Array.isArray(original.reversalEntries) ? original.reversalEntries : [])
            .filter((entry) => entry.reversalTransactionId !== reversalTxn.id);
          const remainingTxnIds = (Array.isArray(original.reversalTransactionIds) ? original.reversalTransactionIds : [])
            .filter((id) => id !== reversalTxn.id);
          const reversedByIndex = {};
          remainingEntries.forEach((entry) => {
            reversedByIndex[entry.itemIndex] = (reversedByIndex[entry.itemIndex] || 0) + Math.abs(num(entry.quantity));
          });
          const stillFully = remainingEntries.length > 0
            && (original.items || []).every((it, i) => (reversedByIndex[i] || 0) >= (num(it.quantity) || 1));

          const cleared = remainingEntries.length === 0;
          const dbPayload = cleared
            ? {
              reversalEntries: [],
              reversalTransactionIds: [],
              hasReversal: false,
              reversalStatus: deleteField(),
              reversedAt: deleteField(),
              updatedAt: serverTimestamp()
            }
            : {
              reversalEntries: remainingEntries,
              reversalTransactionIds: remainingTxnIds,
              hasReversal: true,
              reversalStatus: stillFully ? 'fully_reversed' : 'partially_reversed',
              updatedAt: serverTimestamp()
            };
          batch.update(originalRef, dbPayload);

          // ローカル反映用(deleteField/serverTimestamp のセンチネルは含めない)。
          originalPatch = cleared
            ? { ...original, reversalEntries: [], reversalTransactionIds: [], hasReversal: false, reversalStatus: undefined, reversedAt: undefined }
            : { ...original, reversalEntries: remainingEntries, reversalTransactionIds: remainingTxnIds, hasReversal: true, reversalStatus: stillFully ? 'fully_reversed' : 'partially_reversed' };
        }
      }

      // 在庫: 取消時に戻した retail 在庫を再度引き落とす(戻し取消=売れた状態に戻す)。
      const redeductByProduct = new Map();
      (reversalTxn.items || []).forEach((item) => {
        if (item.sourceType === 'retail') {
          const productId = String(item.productId || item.id || '').replace(/^product:/, '');
          if (productId) redeductByProduct.set(productId, (redeductByProduct.get(productId) || 0) + Math.abs(num(item.quantity)));
        }
      });
      redeductByProduct.forEach((qty, productId) => {
        batch.update(doc(db, 'stores', storeId, 'products', productId), {
          inventoryQuantity: increment(-qty),
          quantity: increment(-qty),
          updatedAt: serverTimestamp()
        });
      });

      await batch.commit();

      if (redeductByProduct.size > 0) {
        const productIds = [...redeductByProduct.keys()];
        void (async () => {
          try {
            const idToken = await getAuth().currentUser?.getIdToken?.();
            if (idToken) await pushInventoryToShopify({ storeId, productIds, idToken });
          } catch (shopifyError) {
            console.error('Shopify在庫反映エラー(取消戻し):', shopifyError);
          }
        })();
      }

      // ローカル反映: 反対仕訳を除去し、元伝票を patch。
      setTransactions((prev) => prev
        .filter((item) => item.id !== reversalTxn.id)
        .map((item) => (originalPatch && item.id === originalPatch.id ? originalPatch : item)));
      setUndoTarget(null);
    } catch (error) {
      console.error('[pos undo reversal error]', error);
      window.alert(`取消の戻しに失敗しました${error?.message ? `: ${error.message}` : ''}`);
    } finally {
      setIsUndoing(false);
    }
  };

  // --- 支払方法の訂正 -----------------------------------------------------
  const openMethodEditModal = (ticket) => {
    const txIds = Array.isArray(ticket?.sourceTransactionIds) && ticket.sourceTransactionIds.length > 0
      ? ticket.sourceTransactionIds
      : (ticket?.sourceTransactionId ? [ticket.sourceTransactionId] : []);
    const rows = txIds
      .map((txId) => transactions.find((item) => item.id === txId))
      .filter((tx) => tx && !tx.isReversal && !tx.reversalOf && !tx.isMethodAdjustment)
      .map((tx) => ({
        txnId: tx.id,
        currentMethod: getPaymentMethodKey(tx.paymentMethodGroup || tx.paymentMethod),
        amount: Number(tx.totalAmount || 0),
        businessDate: tx.businessDate || '',
        isSplit: Array.isArray(tx.payments) && tx.payments.length > 1
      }));
    if (rows.length === 0) {
      window.alert('支払方法を修正できる会計が見つかりません。');
      return;
    }
    const initial = {};
    rows.forEach((row) => { initial[row.txnId] = row.currentMethod; });
    setMethodEditTarget({ ticket, rows });
    setMethodEditChoices(initial);
  };

  const closeMethodEditModal = () => {
    if (isEditingMethod) return;
    setMethodEditTarget(null);
    setMethodEditChoices({});
  };

  const executeMethodEdit = async () => {
    if (!methodEditTarget || isEditingMethod || !storeId) return;
    const today = getJstBusinessDate();
    const opRegister = registers.find((register) => register.id === ownRegisterId) || null;
    const changed = methodEditTarget.rows.filter(
      (row) => !row.isSplit && methodEditChoices[row.txnId] && methodEditChoices[row.txnId] !== row.currentMethod
    );
    if (changed.length === 0) {
      window.alert('変更する支払方法を選んでください。');
      return;
    }

    setIsEditingMethod(true);
    try {
      const batch = writeBatch(db);
      const localPatches = new Map();
      const newAdjustmentTxns = [];
      const methodLabel = (m) => (m === 'cash' ? '現金' : m === 'card' ? 'カード' : m === 'qr' ? 'QR決済' : m);

      changed.forEach((row) => {
        const transaction = transactions.find((item) => item.id === row.txnId);
        if (!transaction) return;
        const newMethod = methodEditChoices[row.txnId];
        const locked = isDayLocked(row.businessDate, { closings: closingsByDate, today });

        const adjustmentLog = {
          from: row.currentMethod,
          to: newMethod,
          amount: Math.abs(Number(row.amount || 0)),
          businessDate: today,
          sameDay: !locked
        };

        if (!locked) {
          // 当日・未締め: 元伝票の支払方法を直接訂正(その日の入金内訳が正しくなる)。
          const nextAdjustments = [...(Array.isArray(transaction.methodAdjustments) ? transaction.methodAdjustments : []), adjustmentLog];
          batch.update(doc(db, 'stores', storeId, 'transactions', transaction.id), {
            paymentMethod: newMethod,
            paymentMethodGroup: newMethod,
            methodAdjustments: nextAdjustments,
            methodCorrectedAt: serverTimestamp(),
            updatedAt: serverTimestamp()
          });
          localPatches.set(transaction.id, {
            ...transaction,
            paymentMethod: newMethod,
            paymentMethodGroup: newMethod,
            methodAdjustments: nextAdjustments
          });
          return;
        }

        // 締め後: 過去日は動かさず、当日付の付替え伝票(売上ゼロ・方法振替)を起こす。
        const amount = Math.abs(Number(row.amount || 0));
        const adjRef = doc(collection(db, 'stores', storeId, 'transactions'));
        const adjPayload = {
          sessionId: transaction.sessionId || '',
          tableId: transaction.tableId || '',
          tableName: transaction.tableName || transaction.tableDisplayName || '',
          registerId: ownRegisterId || transaction.registerId || '',
          registerName: opRegister?.name || opRegister?.registerName || transaction.registerName || '',
          departmentId: transaction.departmentId || '',
          departmentName: transaction.departmentName || '',
          registerMode: transaction.registerMode || 'order',
          salesChannel: transaction.salesChannel || '',
          isMethodAdjustment: true,
          adjustmentOf: transaction.id,
          originalBusinessDate: transaction.businessDate || '',
          methodFrom: row.currentMethod,
          methodTo: newMethod,
          items: [],
          totalAmount: 0,
          subTotal: 0,
          taxAmount: 0,
          taxAmountReduced: 0,
          taxAmountStandard: 0,
          discountAmount: 0,
          promoExpenseAmount: 0,
          voucherAmount: 0,
          settlementAdjustmentTotal: 0,
          paymentMethod: 'mixed',
          paymentMethodGroup: 'mixed',
          payments: [
            { method: row.currentMethod, amount: -amount },
            { method: newMethod, amount }
          ],
          isSplitPayment: true,
          customerIds: [],
          guestCount: 0,
          isPaid: true,
          status: 'method_adjustment',
          paymentStatus: 'method_adjustment',
          businessDate: today,
          reversalReason: `支払方法訂正: ${methodLabel(row.currentMethod)}→${methodLabel(newMethod)}`,
          timestamp: serverTimestamp(),
          paidAt: serverTimestamp(),
          createdAt: serverTimestamp()
        };
        batch.set(adjRef, adjPayload);
        newAdjustmentTxns.push({ ...adjPayload, id: adjRef.id, timestamp: new Date(), paidAt: new Date() });

        // 元伝票(過去日)は金額不変、監査マーカーだけ付ける(履歴に「付替え済み」を出すため)。
        const nextAdjustments = [...(Array.isArray(transaction.methodAdjustments) ? transaction.methodAdjustments : []), { ...adjustmentLog, adjustmentTxnId: adjRef.id }];
        batch.update(doc(db, 'stores', storeId, 'transactions', transaction.id), {
          methodAdjustments: nextAdjustments,
          updatedAt: serverTimestamp()
        });
        localPatches.set(transaction.id, { ...transaction, methodAdjustments: nextAdjustments });
      });

      await batch.commit();

      setTransactions((prev) => [
        ...prev.map((item) => (localPatches.has(item.id) ? localPatches.get(item.id) : item)),
        ...newAdjustmentTxns
      ]);
      setMethodEditTarget(null);
      setMethodEditChoices({});
    } catch (error) {
      console.error('[pos method edit error]', error);
      window.alert(`支払方法の訂正に失敗しました${error?.message ? `: ${error.message}` : ''}`);
    } finally {
      setIsEditingMethod(false);
    }
  };

  // cashRefundAmount: 現金で返す額(返品・取消タスクの「現金を返金」と同じ値)。取消が確定したらドロワーを開ける。
  const executeCancellation = async ({ cashRefundAmount = 0 } = {}) => {
    if (!cancelTarget || isCancelling || !storeId) return;
    const targetTransactions = Array.isArray(cancelTarget.transactions) ? cancelTarget.transactions : [];
    if (targetTransactions.length === 0) return;
    const num = (value) => Number(value || 0);

    // 取消 or 返品。返品は「在庫を戻す/戻さない」を選べる(取消は常に戻す)。
    // 再会計(カートに戻す)は取消として計上する。理由は「再会計のため」を必ず残す。
    const correctionType = isReturnMode ? CORRECTION_TYPES.RETURN : CORRECTION_TYPES.CANCEL;
    const shouldRestoreStock = !isReturnMode || returnRestoreStock;
    const recheckoutRequested = isRecheckoutMode && typeof onRecheckout === 'function';
    const reasonText = recheckoutRequested
      ? [RECHECKOUT_REASON, cancelReason.trim()].filter(Boolean).join(' / ')
      : cancelReason.trim();
    // 再会計はカートへ読み込む明細を取消前の状態で控えておく(取消後は cancelTarget を消すため)。
    const recheckoutEntries = recheckoutRequested ? (cancelTarget.entries || []) : [];

    // 束ねた各取引ごとに「取消後の明細」と取消記録を算出する。取消数量は
    // cancelQty[`${txnId}#${index}`] で取引×明細単位に持つ。
    const today = getJstBusinessDate();
    const opRegister = registers.find((register) => register.id === ownRegisterId) || null;
    const operator = {
      registerId: ownRegisterId || '',
      registerName: opRegister?.name || opRegister?.registerName || ''
    };
    const perTransaction = [];
    const restoreByProduct = new Map();
    let anyCancel = false;

    targetTransactions.forEach((transaction) => {
      const items = Array.isArray(transaction.items) ? transaction.items : [];
      const cancelledEntries = [];
      const reversalSourceEntries = []; // {item, quantity} 反対仕訳の元(締め後用)
      let txnHasCancel = false;

      // すでに反対仕訳で取消済みの数量(明細index別)。再取消の二重計上を防ぐキャップ。
      const reversedQtyOf = (index) => (Array.isArray(transaction.reversalEntries) ? transaction.reversalEntries : [])
        .filter((entry) => Number(entry?.itemIndex) === index)
        .reduce((sum, entry) => sum + Math.abs(Number(entry?.quantity || 0)), 0);

      // 割引反映用の純額率: 明細は割引前グロス(item.totalPrice)を持つが、実際の決済額は
      // transaction.totalAmount(割引後・税込)。取消/返品金額はこの純額率で割引後にする。
      const grossTotal = items.reduce((sum, it) => sum + num(it.totalPrice), 0) || 0;
      const txnNet = num(transaction.totalAmount);
      const netRatio = grossTotal > 0 ? txnNet / grossTotal : 1;

      const updatedItems = items.map((item, index) => {
        const key = `${transaction.id}#${index}`;
        const qty = num(item.quantity) || 1;
        const available = qty - reversedQtyOf(index); // 取消可能な残数
        const cQty = Math.min(Math.max(num(effectiveCancelQty[key]), 0), Math.max(available, 0));
        if (cQty <= 0) return item;
        txnHasCancel = true;
        anyCancel = true;
        reversalSourceEntries.push({ item, index, quantity: cQty });
        const remainingQty = qty - cQty;
        const ratio = qty > 0 ? remainingQty / qty : 0;
        const scale = (value) => Math.round(num(value) * ratio);
        const grossPortion = num(item.totalPrice) - scale(item.totalPrice); // 取消ぶんの割引前グロス
        cancelledEntries.push({
          name: item.name || '商品',
          // 在庫戻し先は実商品docのID。明細の id は `product:<docId>`(UI用キー)なので
          // productId を優先し、保険で `product:` プレフィックスを剥がす(既存取引も救済)。
          productId: String(item.productId || item.id || '').replace(/^product:/, ''),
          sourceType: item.sourceType || '',
          index,
          quantity: cQty,
          // 返品で在庫へ戻さなかった分は、入庫ロット原価(costLayers)を消化したままにする。
          stockRestored: shouldRestoreStock,
          grossAmount: grossPortion,
          amount: Math.round(grossPortion * netRatio) // 割引後の返金額
        });
        if (remainingQty <= 0) return null;
        return {
          ...item,
          quantity: remainingQty,
          totalPrice: scale(item.totalPrice),
          taxIncludedAmount: scale(item.taxIncludedAmount),
          salesTaxIncludedAmount: scale(item.salesTaxIncludedAmount),
          salesTaxExcludedAmount: scale(item.salesTaxExcludedAmount),
          salesTaxAmount: scale(item.salesTaxAmount),
          costTaxIncludedAmount: scale(item.costTaxIncludedAmount),
          costTaxExcludedAmount: scale(item.costTaxExcludedAmount),
          costTaxAmount: scale(item.costTaxAmount),
          grossProfitTaxIncluded: scale(item.grossProfitTaxIncluded),
          grossProfitTaxExcluded: scale(item.grossProfitTaxExcluded)
        };
      }).filter((item) => item !== null);

      if (!txnHasCancel) return; // この取引は取消なし → 更新しない

      // 返金額・残額を「取引の純額(割引後)」を基準に按分する(割引を正しく反映)。
      const cancelledTotal = cancelledEntries.reduce((sum, entry) => sum + num(entry.amount), 0); // 割引後の返金額
      const grossCancelled = cancelledEntries.reduce((sum, entry) => sum + num(entry.grossAmount), 0);
      const ratioCancelled = grossTotal > 0 ? grossCancelled / grossTotal : 1;
      const remainingRatio = Math.max(0, 1 - ratioCancelled);
      const refundSubTotal = Math.round(num(transaction.subTotal) * ratioCancelled);
      const refundTaxStandard = Math.round(num(transaction.taxAmountStandard) * ratioCancelled);
      const refundTaxReduced = Math.round(num(transaction.taxAmountReduced) * ratioCancelled);

      // 在庫戻し(retailのみ)。返品で「戻さない」を選んだ時は在庫を戻さない。
      if (shouldRestoreStock) {
        cancelledEntries.forEach((entry) => {
          if (entry.sourceType === 'retail' && entry.productId) {
            restoreByProduct.set(entry.productId, (restoreByProduct.get(entry.productId) || 0) + entry.quantity);
          }
        });
      }

      // 対象伝票の営業日がロック済み(締め後/過去日)か。ロック時は元伝票を触らず反対仕訳。
      const locked = isDayLocked(transaction.businessDate, { closings: closingsByDate, today });

      const remaining = {
        totalAmount: txnNet - cancelledTotal,
        subTotal: num(transaction.subTotal) - refundSubTotal,
        taxAmountStandard: num(transaction.taxAmountStandard) - refundTaxStandard,
        taxAmountReduced: num(transaction.taxAmountReduced) - refundTaxReduced,
        discountAmount: Math.round(num(transaction.discountAmount) * remainingRatio),
        promoExpenseAmount: Math.round(num(transaction.promoExpenseAmount) * remainingRatio),
        voucherAmount: Math.round(num(transaction.voucherAmount) * remainingRatio)
      };

      // ── ポイント利用のある伝票の返却 ──
      // ポイントは売上値引き(sales_discount)なので、取消では値引きも按分で戻る
      // (remaining.discountAmount / netRatio が既にそれを見ている)。
      // よって返すポイントも同じ割合にする。⚠金券のような「現金優先」は不要
      //   （金券は課税ベースを減らさないため別扱いが要ったが、値引きは一緒に戻る）。
      // 締め後(反対仕訳)は元伝票を減らさないので、返却済み累計を差し引いて二重返却を防ぐ。
      const crmPointsTotal = Math.floor(num(transaction.crmPointsRedeemed));
      let crmPointsRefund = 0;
      if (crmPointsTotal > 0) {
        const alreadyRefunded = Math.floor(num(transaction.crmPointsRefunded));
        const remainingPoints = Math.max(0, crmPointsTotal - alreadyRefunded);
        // 反対仕訳は元伝票を減らさないため、これまでに取消済みのグロスも含めて割合を出す。
        const alreadyReversedGross = items.reduce((sum, item, index) => {
          const qty = num(item.quantity) || 1;
          const already = reversedQtyOf(index);
          return already > 0 ? sum + Math.round((num(item.totalPrice) * already) / qty) : sum;
        }, 0);
        const cumulativeRatio = grossTotal > 0
          ? Math.min(1, (alreadyReversedGross + grossCancelled) / grossTotal)
          : 1;
        const shouldHaveRefunded = Math.round(crmPointsTotal * cumulativeRatio);
        crmPointsRefund = Math.max(0, Math.min(remainingPoints, shouldHaveRefunded - alreadyRefunded));
      }

      // クーポン(LINE 配信): 会計を全部取り消したら使える状態に戻す(一部取消では戻さない)。
      // 締め後の反対仕訳は元伝票の明細が減らないので、これまでの取消ぶんも足して全部かを見る。
      const reversedGrossSoFar = items.reduce((sum, item, index) => {
        const qty = num(item.quantity) || 1;
        const already = reversedQtyOf(index);
        return already > 0 ? sum + Math.round((num(item.totalPrice) * already) / qty) : sum;
      }, 0);
      const couponRestore = Boolean(transaction.crmCoupon?.code) && (
        updatedItems.length === 0 || (locked && grossTotal > 0 && reversedGrossSoFar + grossCancelled >= grossTotal - 1)
      );

      perTransaction.push({
        transaction,
        couponRestore,
        locked,
        updatedItems,
        cancelledEntries,
        reversalSourceEntries,
        netRatio,
        cancelledTotal, // 割引後の返金額
        crmPointsRefund,
        refundSubTotal,
        refundTaxStandard,
        refundTaxReduced,
        // 一部取消(その場減額)後に残す取引の各額(純額ベースで按分)。
        remaining,
        fullyCancelled: updatedItems.length === 0
      });
    });

    if (!anyCancel) {
      window.alert('取消する数量を選択してください。');
      return;
    }

    setIsCancelling(true);
    try {
      const batch = writeBatch(db);

      // 在庫を戻す（retail商品のみ／全取引分をまとめて）。在庫は会計日と切り離し操作日に戻す。
      restoreByProduct.forEach((qty, productId) => {
        batch.update(doc(db, 'stores', storeId, 'products', productId), {
          inventoryQuantity: increment(qty),
          quantity: increment(qty),
          updatedAt: serverTimestamp()
        });
      });

      // 取引ごとに更新内容を作成しバッチに積む＋ローカル反映用パッチを用意。
      const localPatches = new Map();
      const newReversalTxns = [];
      // 戻すポイント(現金優先ルールで算出済み)。batch.commit() の直前にまとめて Core へ返す。
      const crmPointRefunds = [];
      perTransaction.forEach(({
        transaction, locked, updatedItems, cancelledEntries, reversalSourceEntries,
        netRatio, cancelledTotal, crmPointsRefund, refundSubTotal, refundTaxStandard, refundTaxReduced, remaining, fullyCancelled
      }) => {
        if (locked) {
          // 締め後/過去日: 元伝票は数値を触らず、操作日付のマイナス伝票(反対仕訳)を新規作成する。
          // 明細は割引後(netRatio)にスケールし、合計は取引の純額按分を使う(割引を正しく反映)。
          const reversalItems = buildReversalItems(reversalSourceEntries, netRatio);
          const totals = {
            totalAmount: cancelledTotal,
            subTotal: refundSubTotal,
            taxAmountReduced: refundTaxReduced,
            taxAmountStandard: refundTaxStandard,
            taxAmount: refundTaxReduced + refundTaxStandard,
            // 取消分の値引き/販促費/金券・売掛(＝原値 − 残額)。反対仕訳に負で載せ、
            // 日計の「取消・返品」欄が金券/売掛の充当分まで含めて計上できるようにする。
            discountAmount: num(transaction.discountAmount) - num(remaining.discountAmount),
            promoExpenseAmount: num(transaction.promoExpenseAmount) - num(remaining.promoExpenseAmount),
            voucherAmount: num(transaction.voucherAmount) - num(remaining.voucherAmount)
          };
          const reversalPayload = buildReversalTransaction({
            original: transaction,
            reversalItems,
            totals,
            correctionType,
            reason: reasonText,
            operator,
            businessDate: today
          });
          const reversalRef = doc(collection(db, 'stores', storeId, 'transactions'));
          if (crmPointsRefund > 0 && transaction.personId) {
            crmPointRefunds.push({
              personId: transaction.personId,
              points: crmPointsRefund,
              // 一部取消は複数回ありうるので冪等キーは取消ごとにユニークにする。
              txId: `${transaction.id}#${reversalRef.id}`
            });
          }
          batch.set(reversalRef, {
            ...reversalPayload,
            timestamp: serverTimestamp(),
            paidAt: serverTimestamp(),
            createdAt: serverTimestamp(),
            ...(crmPointsRefund > 0 ? { crmPointsRefunded: crmPointsRefund } : {})
          });

          // 元伝票は数値・isPaid不変(過去日の売上/締めを動かさない)。取消記録は
          // `cancellations`(その場減額用)とは別の `reversalEntries` に明細index付きで残す。
          // これにより履歴表示が二重計上せず、再取消の残数キャップにも使える。
          const newReversalEntries = cancelledEntries.map((entry) => ({
            name: entry.name,
            itemIndex: entry.index,
            quantity: entry.quantity,
            amount: entry.amount,
            stockRestored: entry.stockRestored,
            reversalTransactionId: reversalRef.id,
            businessDate: today,
            reason: reasonText
          }));
          const nextReversalEntries = [
            ...(Array.isArray(transaction.reversalEntries) ? transaction.reversalEntries : []),
            ...newReversalEntries
          ];
          // 全明細が全数取消済みになったか(履歴の「取消済み」判定用)。
          const reversedTotalByIndex = {};
          nextReversalEntries.forEach((entry) => {
            reversedTotalByIndex[entry.itemIndex] = (reversedTotalByIndex[entry.itemIndex] || 0) + Math.abs(num(entry.quantity));
          });
          const fullyReversed = (transaction.items || [])
            .every((it, i) => (reversedTotalByIndex[i] || 0) >= (num(it.quantity) || 1));

          batch.update(doc(db, 'stores', storeId, 'transactions', transaction.id), {
            // 返却済みポイントの累計。元伝票を減らさないので、次の一部取消で
            // 「もう戻した分」を二重に戻さないためのキー。
            ...(crmPointsRefund > 0
              ? { crmPointsRefunded: (Number(transaction.crmPointsRefunded) || 0) + crmPointsRefund }
              : {}),
            reversedAt: serverTimestamp(),
            hasReversal: true,
            reversalStatus: fullyReversed ? 'fully_reversed' : 'partially_reversed',
            reversalTransactionIds: arrayUnion(reversalRef.id),
            reversalEntries: nextReversalEntries,
            updatedAt: serverTimestamp()
          });

          localPatches.set(transaction.id, {
            ...transaction,
            reversedAt: new Date(),
            hasReversal: true,
            reversalStatus: fullyReversed ? 'fully_reversed' : 'partially_reversed',
            reversalTransactionIds: [...(transaction.reversalTransactionIds || []), reversalRef.id],
            reversalEntries: nextReversalEntries
          });
          newReversalTxns.push({ ...reversalPayload, id: reversalRef.id, timestamp: new Date(), paidAt: new Date() });
          return;
        }

        // 当日・未締め: 従来どおり元伝票をその場で減額する。
        // 返金内訳(現金/カード/QR + 金券/売掛)を保存する。voucherAmount は下で0化されるため、
        // 取消時点の値(原値−残額)から算出して残す。表示の「返金 カード ¥/返金 おまっち ¥」に使う。
        const refunds = [];
        if (cancelledTotal > 0) {
          refunds.push({ kind: 'payment', method: getPaymentMethodKey(transaction.paymentMethod), amount: cancelledTotal });
        }
        const refundVoucherPortion = num(transaction.voucherAmount) - num(remaining.voucherAmount);
        if (refundVoucherPortion > 0) {
          const rawVoucherName = String(
            transaction.appliedDiscount?.name
            || (Array.isArray(transaction.vouchers) && transaction.vouchers[0]?.name)
            || '金券/売掛'
          );
          const voucherName = rawVoucherName.replace(/\s*[×✕ｘxX]\s*\d+\s*枚\s*$/, '').trim() || '金券/売掛';
          refunds.push({ kind: 'voucher', name: voucherName, amount: refundVoucherPortion });
        }
        if (crmPointsRefund > 0) {
          refunds.push({ kind: 'points', name: 'ポイント返却', amount: crmPointsRefund });
        }
        const cancellationLog = {
          cancelledAt: new Date().toISOString(),
          reason: reasonText,
          amount: cancelledTotal,
          type: fullyCancelled ? 'full' : 'partial',
          correctionType,
          items: cancelledEntries,
          refunds,
          ...(crmPointsRefund > 0 ? { crmPointsRefunded: crmPointsRefund } : {})
        };
        const nextCancellations = [
          ...(Array.isArray(transaction.cancellations) ? transaction.cancellations : []),
          cancellationLog
        ];
        if (crmPointsRefund > 0 && transaction.personId) {
          crmPointRefunds.push({
            personId: transaction.personId,
            points: crmPointsRefund,
            // 一部取消は複数回ありうるので冪等キーは取消ごとにユニークにする。
            txId: `${transaction.id}#c${nextCancellations.length}`
          });
        }
        // 残額は取引の純額(割引後)ベースで按分した値を使う(割引を保つ)。
        const remainingFields = {
          totalAmount: remaining.totalAmount,
          subTotal: remaining.subTotal,
          taxAmountStandard: remaining.taxAmountStandard,
          taxAmountReduced: remaining.taxAmountReduced,
          taxAmount: remaining.taxAmountStandard + remaining.taxAmountReduced,
          discountAmount: remaining.discountAmount,
          promoExpenseAmount: remaining.promoExpenseAmount,
          voucherAmount: remaining.voucherAmount,
          // 税率別(taxSummary/taxBreakdown)も残額に合わせる。日計の税率別売上はここを読む。
          ...buildRemainingTaxFields({
            transaction,
            cancelledEntries,
            remainingTax: { standard: remaining.taxAmountStandard, reduced: remaining.taxAmountReduced }
          })
        };
        const crmRefundFields = crmPointsRefund > 0
          ? { crmPointsRefunded: (Number(transaction.crmPointsRefunded) || 0) + crmPointsRefund }
          : {};
        const updatePayload = {
          items: updatedItems,
          ...remainingFields,
          ...crmRefundFields,
          cancellations: nextCancellations,
          hasCancellations: true,
          updatedAt: serverTimestamp()
        };
        if (fullyCancelled) {
          updatePayload.status = 'cancelled';
          updatePayload.paymentStatus = 'cancelled';
          updatePayload.isPaid = false;
          updatePayload.voidedAt = serverTimestamp();
        }
        batch.update(doc(db, 'stores', storeId, 'transactions', transaction.id), updatePayload);
        localPatches.set(transaction.id, {
          ...transaction,
          items: updatedItems,
          ...remainingFields,
          ...crmRefundFields,
          cancellations: nextCancellations,
          hasCancellations: true,
          ...(fullyCancelled
            ? { status: 'cancelled', paymentStatus: 'cancelled', isPaid: false, voidedAt: new Date() }
            : {})
        });
      });

      // クーポンを使える状態に戻す(会計を全部取り消したとき)。失敗したら取消ごと中断する。
      for (const { transaction, couponRestore } of perTransaction) {
        if (!couponRestore) continue;
        try {
          await httpsCallable(functionsApi, 'crmRedeemCoupon')({
            storeId, code: transaction.crmCoupon.code, txId: transaction.id, refund: true
          });
        } catch (couponError) {
          console.error('クーポン戻しエラー:', couponError);
          window.alert(`クーポンを戻せませんでした。取消を中止します。\n${couponError?.message || ''}`);
          return;
        }
      }

      // ポイントの返却。⚠必ず batch.commit() の直前(会計時の利用と同じ思想)。
      // 失敗したら取消ごと中断する。伝票だけ取消してポイントが戻らない状態を作らない。
      for (const refund of crmPointRefunds) {
        try {
          await httpsCallable(functionsApi, 'crmRedeemPoints')({
            storeId,
            personId: refund.personId,
            points: refund.points,
            txId: refund.txId,
            refund: true
          });
        } catch (refundError) {
          console.error('ポイント返却エラー:', refundError);
          window.alert(`ポイントを返却できませんでした。取消を中止します。\n${refundError?.message || ''}`);
          return; // batch 未commit = 伝票は変更されない(finally で isCancelling は戻る)
        }
      }

      await batch.commit();
      // 永続化の確証用(検証中): コミット成功なら反対仕訳ID・更新元IDをコンソールに出す。
      console.info('[cancel] committed', {
        reversalTxnIds: newReversalTxns.map((txn) => txn.id),
        patchedTxnIds: [...localPatches.keys()],
        storeId
      });

      // 取消で在庫を戻したretail商品を Shopify へ反映する(在庫連携ON=prodのみ。関数側でゲート)。
      // 戻し後のFirestore在庫を絶対値pushするので、Shopify側も戻って増える。
      if (restoreByProduct.size > 0) {
        const restoredProductIds = [...restoreByProduct.keys()];
        void (async () => {
          try {
            const idToken = await getAuth().currentUser?.getIdToken?.();
            if (idToken) {
              await pushInventoryToShopify({ storeId, productIds: restoredProductIds, idToken });
            }
          } catch (shopifyError) {
            console.error('Shopify在庫反映エラー(取消):', shopifyError);
          }
        })();
      }

      // ローカル(getDocs取得)を即時反映。締め後の反対仕訳は新規伝票として追加する。
      setTransactions((prev) => [
        ...prev.map((item) => (localPatches.has(item.id) ? localPatches.get(item.id) : item)),
        ...newReversalTxns
      ]);
      setCancelTarget(null);
      setCancelQty({});
      setCancelReason('');

      // 現金返金はドロワーを開けて渡す。会計の外の開放なので cashDrawerLogs に type=refund で残し、
      // 日計の「ドロワーを開けた記録」に出す(手動ボタンで「その他」として開けずに済むように)。
      if (Number(cashRefundAmount) > 0 && isCashDrawerSupported()) {
        const drawerMode = opRegister?.registerMode || resolveReceiptMode(targetTransactions[0]?.registerMode, 'pos');
        let drawerError = null;
        try {
          await openCashDrawer({ settings, mode: drawerMode });
        } catch (err) {
          drawerError = err;
          console.error('[cash drawer open error] refund', err);
        }
        await recordCashDrawerLog(storeId, {
          type: 'refund',
          reason: correctionType,
          reasonLabel: isReturnMode ? '返品の現金返金' : '取消の現金返金',
          note: reasonText,
          amount: cashRefundAmount,
          transactionIds: targetTransactions.map((txn) => txn.id),
          ok: !drawerError,
          error: drawerError ? describeDrawerError(drawerError) : '',
          registerMode: drawerMode,
          registerId: operator.registerId,
          registerName: operator.registerName
        });
        if (drawerError) {
          window.alert(`取消は完了しましたが、ドロワーを開けませんでした。「ドロワー」ボタンから開けてください。\n${describeDrawerError(drawerError)}`);
        }
      }

      // 再会計: 取消が確定してからカートへ読み込む(取消に失敗したらカートには入れない)。
      // 読み込みに失敗しても取消は成立済みなので、その旨を出して手で打ち直してもらう。
      if (recheckoutRequested) {
        setCancelMode('cancel');
        try {
          await onRecheckout({ transactions: targetTransactions, entries: recheckoutEntries });
        } catch (recheckoutError) {
          console.error('[recheckout] カートへの読み込みに失敗', recheckoutError);
          window.alert(`取消は完了しましたが、カートへ戻せませんでした。商品を打ち直してください。\n${recheckoutError?.message || ''}`);
        }
      }
    } catch (error) {
      console.error('[pos cancel error]', error);
      window.alert(`取消に失敗しました${error?.message ? `: ${error.message}` : ''}`);
    } finally {
      setIsCancelling(false);
    }
  };

  // 返品/取消の可否は「返金額>0」ではなく「返品数量を選んだか」で判定する。
  // 全額売掛・全額手入力・大幅値引きで totalAmount(=返金按分の分子)が0でも、
  // 売上取消・在庫戻しのために返品自体は実行できる必要があるため。
  const cancelSelectedCount = (() => {
    if (!cancelTarget) return 0;
    return (Array.isArray(cancelTarget.entries) ? cancelTarget.entries : []).reduce((sum, { key, item, maxQty }) => {
      const cap = Number(maxQty ?? (item?.quantity || 0)) || 1;
      return sum + Math.min(Math.max(Number(effectiveCancelQty[key] || 0), 0), cap);
    }, 0);
  })();

  const selectAllForCancel = () => {
    if (!cancelTarget) return;
    const all = {};
    (cancelTarget.entries || []).forEach(({ key, item, maxQty }) => {
      all[key] = Number(maxQty ?? (item.quantity || 0)) || 1;
    });
    setCancelQty(all);
  };

  // 返品・取消の「お客様対応タスク」を支払い構成から算出する。
  // 現金/カード/QR は差引後(純額)を各支払い方法で戻す。金券(定型金額)は返却、
  // 売掛(手入力/全額売掛など)は債権取消。値引き(売上値引・販促費)は返すものが無い。
  const returnTasks = useMemo(() => {
    if (!cancelTarget) return [];
    const num = (v) => Number(v || 0);
    const acc = { cash: 0, card: 0, qr: 0 };
    const voucherByKey = new Map(); // 券名+種別ごとに集計。key=`${kind}:${name}`
    (cancelTarget.transactions || []).forEach((tx) => {
      const items = Array.isArray(tx.items) ? tx.items : [];
      const grossTotal = items.reduce((sum, it) => sum + num(it.totalPrice), 0) || 0;
      const netRatio = grossTotal > 0 ? num(tx.totalAmount) / grossTotal : 1;
      let grossCancelled = 0;
      items.forEach((it, index) => {
        const key = `${tx.id}#${index}`;
        const qty = num(it.quantity) || 1;
        const c = Math.min(Math.max(num(effectiveCancelQty[key]), 0), qty);
        if (c <= 0) return;
        const ratio = qty > 0 ? (qty - c) / qty : 0;
        grossCancelled += num(it.totalPrice) - Math.round(num(it.totalPrice) * ratio);
      });
      if (grossCancelled <= 0) return;
      const ratioCancelled = grossTotal > 0 ? grossCancelled / grossTotal : 1;
      const netRefund = Math.round(grossCancelled * netRatio);
      const voucherPortion = Math.round(num(tx.voucherAmount) * ratioCancelled);
      const pm = String(tx.paymentMethod || 'cash');
      if (netRefund > 0) {
        if (pm === 'card') acc.card += netRefund;
        else if (pm === 'qr') acc.qr += netRefund;
        else acc.cash += netRefund;
      }
      if (voucherPortion > 0) {
        // 券名に焼き込まれた「× N枚」表記は返却処理では不要なので取り除く(手入力は枚数概念なし)。
        const rawVoucherName = String(tx.appliedDiscount?.name || (Array.isArray(tx.vouchers) && tx.vouchers[0]?.name) || '金券');
        const voucherName = rawVoucherName.replace(/\s*[×✕ｘxX]\s*\d+\s*枚\s*$/, '').trim() || '金券';
        // 券(金券)は定型金額・手入力を問わず「返却処理」(紙は回収/デジタルは処理)。
        // 純粋な売掛(全額売掛=full_credit)だけ債権取消にする。
        const isPureCredit = String(tx.appliedDiscount?.id || '') === 'full_credit'
          || String(tx.appliedDiscount?.type || '') === 'full_credit';
        const kind = isPureCredit ? 'reverse' : 'return';
        const mapKey = `${kind}:${voucherName}`;
        const prev = voucherByKey.get(mapKey) || { kind, name: voucherName, amount: 0 };
        prev.amount += voucherPortion;
        voucherByKey.set(mapKey, prev);
      }
    });
    const tasks = [];
    if (acc.cash > 0) tasks.push({ key: 'cash', label: '現金を返金', amount: acc.cash });
    if (acc.card > 0) tasks.push({ key: 'card', label: 'カードを取消', amount: acc.card });
    if (acc.qr > 0) tasks.push({ key: 'qr', label: 'QRを取消', amount: acc.qr });
    voucherByKey.forEach((v, mapKey) => {
      tasks.push({
        key: `voucher:${mapKey}`,
        label: v.kind === 'return' ? `${v.name} の返却処理` : `${v.name} を取消（売掛）`,
        amount: v.amount
      });
    });
    return tasks;
  }, [cancelTarget, effectiveCancelQty]);

  const allTasksDone = returnTasks.every((task) => taskChecks[task.key]);

  // 対象伝票が締め後/過去日か。UI で「本日のマイナス伝票として計上」の注意表示に使う。
  const cancelTargetLocked = (() => {
    if (!cancelTarget) return false;
    const today = getJstBusinessDate();
    return (cancelTarget.transactions || []).some(
      (transaction) => isDayLocked(transaction.businessDate, { closings: closingsByDate, today })
    );
  })();

  // 今の表示条件(店×日付)のキー。日付なし(直近の購読)は live。
  const currentHistoryKey = buildHistoryCacheKey(storeId, selectedPaidDateRange ? selectedPaidDate : '')
    || (storeId ? `${storeId}|live` : '');
  // 未会計・取消タブは orders が主役なのですぐ読む。それ以外は会計済み取引の後。
  const ordersFetchAllowed = filter === 'unpaid'
    || filter === 'cancelled'
    || (Boolean(currentHistoryKey) && transactionsLoadedKey === currentHistoryKey);

  useEffect(() => {
    if (!storeId) return undefined;

    const cacheKey = buildHistoryCacheKey(storeId, selectedPaidDateRange ? selectedPaidDate : '');
    const cachedOrders = cacheKey ? historyOrdersCache.get(cacheKey) : null;
    if (cachedOrders) {
      // 前回の結果を即表示し、下で読み直して差し替える。
      ordersCacheKeyRef.current = cacheKey;
      setOrders(cachedOrders);
      setLoading(false);
    } else {
      ordersCacheKeyRef.current = '';
      setLoading(true);
    }

    // 会計済み取引を読み終えるまで orders(5本＋セッション補完)は読み始めない。
    if (!ordersFetchAllowed) return undefined;

    const ordersCollection = collection(db, 'stores', storeId, 'orders');

    const mapOrderDoc = (orderDoc) => ({
      id: orderDoc.id,
      ...orderDoc.data(),
      timestamp: orderDoc.data().timestamp?.toDate ? orderDoc.data().timestamp.toDate() : new Date(),
      paidAt: orderDoc.data().paidAt?.toDate ? orderDoc.data().paidAt.toDate() : null
    });

    if (!selectedPaidDateRange) {
      const ordersQuery = query(
        ordersCollection,
        orderBy('timestamp', 'desc'),
        limit(300)
      );

      return onSnapshot(ordersQuery, (snapshot) => {
        ordersCacheKeyRef.current = '';
        setOrders(snapshot.docs.map(mapOrderDoc));
        setLoading(false);
      });
    }

    let isActive = true;

    const buildRangeQuery = (fieldName) => query(
      ordersCollection,
      where(fieldName, '>=', selectedPaidDateRange.startTimestamp),
      where(fieldName, '<', selectedPaidDateRange.endTimestamp),
      orderBy(fieldName, 'desc'),
      limit(1000)
    );

    const loadOrdersForSelectedDate = async () => {
      try {
        const [
          paidAtSnapshot,
          timestampSnapshot,
          cancelledAtSnapshot,
          closedAtSnapshot,
          updatedAtSnapshot
        ] = await Promise.all([
          getDocs(buildRangeQuery('paidAt')),
          getDocs(buildRangeQuery('timestamp')),
          getDocs(buildRangeQuery('cancelledAt')),
          getDocs(buildRangeQuery('closedAt')),
          getDocs(buildRangeQuery('updatedAt'))
        ]);

        if (!isActive) return;

        const mergedDocs = await hydrateOrderSessions(
          ordersCollection,
          mergeDocsById(
            paidAtSnapshot.docs,
            timestampSnapshot.docs,
            cancelledAtSnapshot.docs,
            closedAtSnapshot.docs,
            updatedAtSnapshot.docs
          )
        );

        if (!isActive) return;

        ordersCacheKeyRef.current = cacheKey;
        setOrders(mergedDocs.map(mapOrderDoc));
      } catch (error) {
        console.error('[PosTransactionHistory] failed to load orders for selected date', error);
        // キャッシュを出しているときはそのまま残す(通信エラーで一覧を空にしない)。
        if (isActive && !cachedOrders) setOrders([]);
      } finally {
        if (isActive) setLoading(false);
      }
    };

    loadOrdersForSelectedDate();

    return () => {
      isActive = false;
    };
    // selectedPaidDate は selectedPaidDateRange と一緒に変わる(キャッシュキー用)。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeId, selectedPaidDateRange, ordersFetchAllowed]);

  useEffect(() => {
    if (!storeId) return undefined;

    const transactionsCollection = collection(db, 'stores', storeId, 'transactions');

    const cacheKey = buildHistoryCacheKey(storeId, selectedPaidDateRange ? selectedPaidDate : '');
    const cachedTransactions = cacheKey ? historyTransactionsCache.get(cacheKey) : null;
    const loadedKey = cacheKey || `${storeId}|live`;
    if (cachedTransactions) {
      transactionsCacheKeyRef.current = cacheKey;
      setTransactions(cachedTransactions);
      setTransactionsLoading(false);
      setTransactionsLoadedKey(loadedKey);
    } else {
      transactionsCacheKeyRef.current = '';
      setTransactionsLoading(true);
    }

    const mapTransactionDoc = (transactionDoc) => {
      const data = transactionDoc.data();

      return {
        id: transactionDoc.id,
        ...data,
        timestamp: data.timestamp?.toDate ? data.timestamp.toDate() : new Date(),
        paidAt: data.paidAt?.toDate ? data.paidAt.toDate() : null
      };
    };

    if (!selectedPaidDateRange) {
      const transactionsQuery = query(
        transactionsCollection,
        orderBy('timestamp', 'desc'),
        limit(300)
      );

      return onSnapshot(transactionsQuery, (snapshot) => {
        transactionsCacheKeyRef.current = '';
        setTransactions(snapshot.docs.map(mapTransactionDoc));
        setTransactionsLoading(false);
        setTransactionsLoadedKey(loadedKey);
      });
    }

    let isActive = true;

    const loadTransactionsForSelectedDate = async () => {
      try {
        const paidAtQuery = query(
          transactionsCollection,
          where('paidAt', '>=', selectedPaidDateRange.startTimestamp),
          where('paidAt', '<', selectedPaidDateRange.endTimestamp),
          orderBy('paidAt', 'desc'),
          limit(1000)
        );

        const timestampQuery = query(
          transactionsCollection,
          where('timestamp', '>=', selectedPaidDateRange.startTimestamp),
          where('timestamp', '<', selectedPaidDateRange.endTimestamp),
          orderBy('timestamp', 'desc'),
          limit(1000)
        );

        // 会計時は timestamp と paidAt を同時に書くので、ほぼ全件が両方の範囲に入る。
        // 2本を同時に読むと同じ伝票を2回ダウンロードすることになるため、
        // paidAt の結果で先に一覧を出し、timestamp 側は後から「足りない分だけ」足す
        // (paidAt を持たない古い伝票などの取りこぼし防止)。
        const paidAtSnapshot = await getDocs(paidAtQuery);

        if (!isActive) return;

        transactionsCacheKeyRef.current = cacheKey;
        setTransactions(paidAtSnapshot.docs.map(mapTransactionDoc));
        setTransactionsLoading(false);
        setTransactionsLoadedKey(loadedKey);

        const timestampSnapshot = await getDocs(timestampQuery);

        if (!isActive) return;

        const paidAtIds = new Set(paidAtSnapshot.docs.map((docSnap) => docSnap.id));
        const extraDocs = timestampSnapshot.docs.filter((docSnap) => !paidAtIds.has(docSnap.id));
        if (extraDocs.length > 0) {
          const extraTransactions = extraDocs.map(mapTransactionDoc);
          // その場の更新(取消など)を消さないよう、まだ無い ID だけ足す。
          setTransactions((prev) => {
            const knownIds = new Set(prev.map((transaction) => transaction.id));
            const additions = extraTransactions.filter((transaction) => !knownIds.has(transaction.id));
            return additions.length > 0 ? [...prev, ...additions] : prev;
          });
        }
      } catch (error) {
        console.error('[PosTransactionHistory] failed to load transactions for selected date', error);
        if (isActive && !cachedTransactions) setTransactions([]);
      } finally {
        if (isActive) {
          setTransactionsLoading(false);
          setTransactionsLoadedKey(loadedKey);
        }
      }
    };

    loadTransactionsForSelectedDate();

    return () => {
      isActive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeId, selectedPaidDateRange]);

  // 読み込み結果とその場の更新(取消・支払方法の訂正など)をキャッシュへ書き戻す。
  useEffect(() => {
    writeHistoryCache(historyOrdersCache, ordersCacheKeyRef.current, orders);
  }, [orders]);
  useEffect(() => {
    writeHistoryCache(historyTransactionsCache, transactionsCacheKeyRef.current, transactions);
  }, [transactions]);

  const transactionsBySession = useMemo(() => {
    const map = new Map();

    transactions.forEach((transaction) => {
      const sessionKey = transaction.sessionId || `single-transaction-${transaction.id}`;
      if (!map.has(sessionKey)) map.set(sessionKey, []);
      map.get(sessionKey).push(transaction);
    });

    return map;
  }, [transactions]);


  const paymentMethodByOrderId = useMemo(() => {
    const map = new Map();

    transactions.forEach((transaction) => {
      const method = getPaymentMethodKey(transaction.paymentMethodGroup || transaction.paymentMethod);

      if (Array.isArray(transaction.customerSummaries)) {
        transaction.customerSummaries.forEach((summary) => {
          if (!Array.isArray(summary?.orderIds)) return;

          summary.orderIds.forEach((orderId) => {
            const normalizedOrderId = String(orderId || '').trim();
            if (normalizedOrderId) {
              map.set(normalizedOrderId, method);
            }
          });
        });
      }
    });

    return map;
  }, [transactions]);

  const toDateInputValue = (dateObj) => {
    // Date / Firestore Timestamp / 文字列 いずれでも安全にDate化してから整形する。
    const d = dateObj instanceof Date ? dateObj : toDateValue(dateObj);
    if (!d) return '';
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };

  const groupedTickets = useMemo(() => {
    const grouped = new Map();

    orders.forEach((order) => {
      const sessionKey = order.sessionId || `single-${order.id}`;

      if (!grouped.has(sessionKey)) {
        grouped.set(sessionKey, {
          id: sessionKey,
          sessionId: order.sessionId || '',
          tableId: order.tableId,
          tableDisplayName: order.tableDisplayName || order.tableName || '',
          tableName: order.tableName || order.tableDisplayName || '',
          timestamp: order.timestamp,
          paidAt: order.paidAt,
          cancelledAt: resolveCancelDateValue(order),
          status: 'paid',
          totalPrice: 0,
          subtotal: 0,
          taxAmountReduced: 0,
          taxAmountStandard: 0,
          taxableIncludedReduced: 0,
          taxableIncludedStandard: 0,
          discountAmount: 0,
          guestCount: Number(
            order.guestCount ||
            order.numberOfGuests ||
            order.partySize ||
            order.customerCount ||
            0
          ),
          paymentMethod: order.paymentMethod,
          orderIds: [],
          items: []
        });
      }

      const ticket = grouped.get(sessionKey);
      if (order.id && !ticket.orderIds.includes(order.id)) ticket.orderIds.push(order.id);
      if (!ticket.sessionId && order.sessionId) ticket.sessionId = order.sessionId;
      if (order.timestamp < ticket.timestamp) ticket.timestamp = order.timestamp;
      if (order.paidAt && (!ticket.paidAt || order.paidAt > ticket.paidAt)) ticket.paidAt = order.paidAt;

      const orderCancelledAt = resolveCancelDateValue(order);
      if (orderCancelledAt && (!ticket.cancelledAt || orderCancelledAt > ticket.cancelledAt)) {
        ticket.cancelledAt = orderCancelledAt;
      }

      const isCancelled = order.status === 'cancelled' || order.paymentStatus === 'cancelled';

      if (isCancelled) {
        ticket.status = 'cancelled';
      } else if (ticket.status !== 'cancelled' && order.paymentStatus !== 'paid') {
        ticket.status = 'unpaid';
      }

      ticket.totalPrice += Number(order.totalPrice || 0);
      ticket.subtotal += Number(order.subtotal || 0);
      ticket.taxAmountReduced += Number(order.taxAmountReduced || 0);
      ticket.taxAmountStandard += Number(order.taxAmountStandard || 0);
      ticket.taxableIncludedReduced += Number(order.taxBreakdown?.reduced?.sales ?? order.taxSummary?.reducedTaxIncluded ?? 0);
      ticket.taxableIncludedStandard += Number(order.taxBreakdown?.standard?.sales ?? order.taxSummary?.standardTaxIncluded ?? 0);
      ticket.discountAmount += Number(order.discountAmount || 0);
      ticket.guestCount = Math.max(
        Number(ticket.guestCount || 0),
        Number(
          order.guestCount ||
          order.numberOfGuests ||
          order.partySize ||
          order.customerCount ||
          0
        )
      );
      if (Array.isArray(order.items)) {
        ticket.items = [...ticket.items, ...order.items];
      }
      if (order.paymentMethod) ticket.paymentMethod = order.paymentMethod;
    });

    return Array.from(grouped.values())
      .map((ticket) => {
        const sessionTransactions = transactionsBySession.get(ticket.id) || [];
        const paymentBreakdown = buildPaymentBreakdown(sessionTransactions);
        const paymentMethod = resolveTicketPaymentMethod(paymentBreakdown, ticket.paymentMethod);

        return {
          ...ticket,
          paymentMethod,
          paymentBreakdown,
          items: consolidateTicketItems(ticket.items)
        };
      })
      .map((ticket) => ({
        ...ticket,
        taxRates: resolveTicketTaxRates(ticket.items, settings)
      }));
  }, [orders, settings, transactionsBySession]);

  const paidSessionTickets = useMemo(() => {
    const orderById = new Map();
    const ordersBySession = new Map();

    orders.forEach((order) => {
      if (order?.id) orderById.set(order.id, order);

      const sessionKey = String(order?.sessionId || '').trim();
      if (sessionKey) {
        if (!ordersBySession.has(sessionKey)) ordersBySession.set(sessionKey, []);
        ordersBySession.get(sessionKey).push(order);
      }
    });

    const resolveLinkedOrders = (transaction) => {
      const linkedOrderIds = [];

      if (Array.isArray(transaction?.customerSummaries)) {
        transaction.customerSummaries.forEach((summary) => {
          if (!Array.isArray(summary?.orderIds)) return;

          summary.orderIds.forEach((orderId) => {
            const normalizedOrderId = String(orderId || '').trim();
            if (normalizedOrderId && !linkedOrderIds.includes(normalizedOrderId)) {
              linkedOrderIds.push(normalizedOrderId);
            }
          });
        });
      }

      const linkedOrders = linkedOrderIds
        .map((orderId) => orderById.get(orderId))
        .filter(Boolean);

      if (linkedOrders.length > 0) return linkedOrders;

      const sessionKey = String(transaction?.sessionId || transaction?.sourceSessionId || '').trim();
      return sessionKey ? (ordersBySession.get(sessionKey) || []) : [];
    };

    // 検索中は元を検索結果に差し替え(右ペイン全体を検索結果ビューにする)。
    const sourceTransactions = searchMode ? searchResults : transactions;
    const transactionTickets = sourceTransactions
      .filter((transaction) => transaction && transaction?.isPaid !== false)
      // 反対仕訳(締め後取消)や支払方法の付替え伝票は「会計済み」履歴には出さない。
      .filter((transaction) => !transaction.isReversal && !transaction.reversalOf && !transaction.isMethodAdjustment)
      .filter((transaction) => {
        // 表示中の登録レジの取引のみ（自レジ or 選択した他レジ）。
        if (!searchMode && ownRegisterId && !transactionMatchesViewingRegister(transaction)) return false;

        const transactionDate =
          toDateInputValue(transaction.paidAt) ||
          toDateInputValue(transaction.timestamp);

        if (!searchMode && selectedPaidDate && transactionDate !== selectedPaidDate) return false;

        // 分割会計は内訳のいずれかが絞り込み手段に一致すれば表示する。
        const paymentMethodKeys = Array.isArray(transaction.payments) && transaction.payments.length > 0
          ? transaction.payments.map((payment) => getPaymentMethodKey(payment.method))
          : [getPaymentMethodKey(transaction.paymentMethodGroup || transaction.paymentMethod)];
        // 会計済みタブ・検索結果とも、右ペインの支払方法トグルで絞る。
        if (paidPaymentFilter !== 'all' && !paymentMethodKeys.includes(paidPaymentFilter)) return false;

        return true;
      })
      .map((transaction) => {
        const linkedOrders = resolveLinkedOrders(transaction);
        const primaryOrder = linkedOrders[0] || null;
        const paymentMethod = getPaymentMethodKey(transaction.paymentMethodGroup || transaction.paymentMethod);
        const transactionTotal = Number(transaction.totalAmount || transaction.totalPrice || transaction.amount || 0);

        const transactionItems = Array.isArray(transaction.items) && transaction.items.length > 0
          ? transaction.items
          : linkedOrders.flatMap((order) => Array.isArray(order.items) ? order.items : []);

        const items = consolidateTicketItems(transactionItems);

        const hasCancelledLinkedOrder = linkedOrders.some((order) => (
          order?.status === 'cancelled' ||
          order?.paymentStatus === 'cancelled'
        ));

        const orderIds = linkedOrders
          .map((order) => order?.id)
          .filter(Boolean);

        return {
          id: `paid-transaction-${transaction.id}`,
          sourceTransactionId: transaction.id,
          sourceSessionId: transaction.sessionId || transaction.sourceSessionId || '',
          sessionId: transaction.sessionId || transaction.sourceSessionId || '',
          tableId: transaction.tableId || primaryOrder?.tableId || 'takeout',
          tableDisplayName:
            transaction.tableDisplayName ||
            transaction.tableName ||
            primaryOrder?.tableDisplayName ||
            primaryOrder?.tableName ||
            (transaction.isTakeout ? 'テイクアウト' : ''),
          tableName:
            transaction.tableName ||
            transaction.tableDisplayName ||
            primaryOrder?.tableName ||
            primaryOrder?.tableDisplayName ||
            (transaction.isTakeout ? 'テイクアウト' : ''),
          timestamp:
            transaction.timestamp ||
            primaryOrder?.timestamp ||
            transaction.paidAt ||
            null,
          paidAt:
            transaction.paidAt ||
            transaction.timestamp ||
            primaryOrder?.paidAt ||
            null,
          status: 'paid',
          receiptType: transaction.receiptType || (transaction.isSessionComplete ? 'final' : 'partial'),
          receiptScopeLabel:
            transaction.receiptScopeLabel ||
            (transaction.receiptType === 'final' || transaction.isSessionComplete ? '最終会計' : '個別会計'),
          title: transaction.title || '領収書',
          totalPrice: transactionTotal,
          totalAmount: transactionTotal,
          subtotal: Number(transaction.subTotal || transaction.subtotal || transactionTotal || 0),
          subTotal: Number(transaction.subTotal || transaction.subtotal || transactionTotal || 0),
          taxAmount: Number(transaction.taxAmount || 0),
          taxAmountReduced: Number(transaction.taxAmountReduced || 0),
          taxAmountStandard: Number(transaction.taxAmountStandard || 0),
          // 税率別の税込対象額を再印刷でも出すため、伝票の税内訳からフラット値で引き継ぐ。
          taxableIncludedReduced: Number(transaction.taxBreakdown?.reduced?.sales ?? transaction.taxSummary?.reducedTaxIncluded ?? 0),
          taxableIncludedStandard: Number(transaction.taxBreakdown?.standard?.sales ?? transaction.taxSummary?.standardTaxIncluded ?? 0),
          discountAmount: Number(transaction.discountAmount || 0),
          promoExpenseAmount: Number(transaction.promoExpenseAmount || 0),
          voucherAmount: Number(transaction.voucherAmount || 0),
          // お預かり/おつり(現金釣銭・金券お釣り)。履歴表示と再印字レシートの両方で使う。
          // 保存が無い旧取引は0のままで、表示側は出さない。
          voucherChangeAmount: Number(transaction.voucherChangeAmount || 0),
          paymentAmount: Number(transaction.paymentAmount ?? transaction.receivedAmount ?? 0),
          receivedAmount: Number(transaction.receivedAmount ?? transaction.paymentAmount ?? 0),
          changeAmount: Number(transaction.changeAmount || 0),
          payments: Array.isArray(transaction.payments) ? transaction.payments : null,
          // 再印刷レシートでも使用レジ名・割引内訳を出すため、取引の元データを引き継ぐ。
          registerName: transaction.registerName || '',
          registerMode: transaction.registerMode || '',
          appliedDiscounts: Array.isArray(transaction.appliedDiscounts) && transaction.appliedDiscounts.length > 0
            ? transaction.appliedDiscounts
            : (transaction.appliedDiscount ? [transaction.appliedDiscount] : []),
          promoExpenseItems: Array.isArray(transaction.promoExpenseItems) ? transaction.promoExpenseItems : [],
          vouchers: Array.isArray(transaction.vouchers) ? transaction.vouchers : [],
          discountLabelName: String(transaction.appliedDiscount?.name || transaction.discountName || '').trim(),
          promoLabelName: (Array.isArray(transaction.promoExpenseItems)
            ? transaction.promoExpenseItems.map((entry) => entry?.name).filter(Boolean).join('、')
            : '').trim(),
          voucherLabelName: (Array.isArray(transaction.vouchers)
            ? transaction.vouchers.map((entry) => entry?.name).filter(Boolean).join('、')
            : '').trim(),
          guestCount: Number(
            transaction.guestCount ||
            primaryOrder?.guestCount ||
            primaryOrder?.numberOfGuests ||
            primaryOrder?.partySize ||
            primaryOrder?.customerCount ||
            0
          ),
          paymentMethod,
          paymentBreakdown: [{
            method: paymentMethod,
            label: formatPaymentMethod(paymentMethod),
            count: 1,
            total: transactionTotal,
            sourceTransactionId: transaction.id
          }],
          // 現金＋カード/QR の分割会計は、表示用に内訳を持たせる(1取引=1レシートのまま)。
          splitPayments: Array.isArray(transaction.payments) && transaction.payments.length > 1
            ? transaction.payments.map((payment) => {
                const method = getPaymentMethodKey(payment.method);
                return {
                  method,
                  label: formatPaymentMethod(method),
                  total: Number(payment.amount || 0)
                };
              })
            : null,
          orderIds,
          sourceTransactionIds: [transaction.id].filter(Boolean),
          items,
          paidOrders: [{
            id: transaction.id,
            sourceTransactionId: transaction.id,
            totalPrice: transactionTotal,
            totalAmount: transactionTotal,
            subtotal: Number(transaction.subTotal || transaction.subtotal || transactionTotal || 0),
            subTotal: Number(transaction.subTotal || transaction.subtotal || transactionTotal || 0),
            taxAmount: Number(transaction.taxAmount || 0),
            taxAmountReduced: Number(transaction.taxAmountReduced || 0),
            taxAmountStandard: Number(transaction.taxAmountStandard || 0),
            taxableIncludedReduced: Number(transaction.taxBreakdown?.reduced?.sales ?? transaction.taxSummary?.reducedTaxIncluded ?? 0),
            taxableIncludedStandard: Number(transaction.taxBreakdown?.standard?.sales ?? transaction.taxSummary?.standardTaxIncluded ?? 0),
            discountAmount: Number(transaction.discountAmount || 0),
            // 支払い内訳の券名(おまっち等)を再印刷でも出すため引き継ぐ。
            voucherAmount: Number(transaction.voucherAmount || 0),
            vouchers: Array.isArray(transaction.vouchers) ? transaction.vouchers : [],
            payments: Array.isArray(transaction.payments) ? transaction.payments : null,
            paymentMethod,
            receiptType: transaction.receiptType || (transaction.isSessionComplete ? 'final' : 'partial'),
            receiptScopeLabel:
              transaction.receiptScopeLabel ||
              (transaction.receiptType === 'final' || transaction.isSessionComplete ? '最終会計' : '個別会計'),
            title: transaction.title || '領収書',
            timestamp: transaction.timestamp,
            paidAt: transaction.paidAt || transaction.timestamp,
            status: 'paid',
            paymentStatus: 'paid',
            items
          }],
          excludedOrders: [],
          hasCancelledLinkedOrder,
          cancellations: Array.isArray(transaction.cancellations) ? transaction.cancellations : [],
          // 締め後の反対仕訳(取消・返品)の明細記録。履歴伝票に「取消済み」表示するために持つ。
          reversalEntries: Array.isArray(transaction.reversalEntries) ? transaction.reversalEntries : [],
          hasReversal: transaction.hasReversal === true,
          reversalStatus: transaction.reversalStatus || '',
          // 支払方法の訂正履歴(監査用)。履歴伝票に「現金→カード」を出す。
          methodAdjustments: Array.isArray(transaction.methodAdjustments) ? transaction.methodAdjustments : [],
          isTakeout:
            transaction?.isTakeout === true ||
            transaction?.orderType === 'takeout' ||
            transaction?.serviceType === 'takeout' ||
            String(transaction?.tableId || '').toLowerCase() === 'takeout',
          taxRates: resolveTicketTaxRates(items, settings)
        };
      });

    return transactionTickets.sort((left, right) => {
      const leftTime = left.paidAt?.getTime?.() || left.timestamp?.getTime?.() || 0;
      const rightTime = right.paidAt?.getTime?.() || right.timestamp?.getTime?.() || 0;
      return rightTime - leftTime;
    });
  }, [orders, paidPaymentFilter, selectedPaidDate, settings, transactions, ownRegisterId, viewingRegisterId, searchMode, searchResults]);

  // 会計後キャンセルをキャンセルタブ用のチケットに変換。
  // (a) 当日・未締めの「その場減額」取消 + (b) 締め後の反対仕訳(マイナス伝票)。
  const cancelledTransactionTickets = useMemo(() => {
    const matchesViewingRegister = (transaction) => {
      if (!ownRegisterId || isViewingAllRegisters) return true;
      const rid = String(transaction.registerId || '');
      if (!rid) return viewingRegisterId === ownRegisterId;
      return rid === viewingRegisterId;
    };

    // (a) その場減額(当日・未締め)。反対仕訳は(b)で扱う。
    const inPlace = transactions
      .filter((transaction) => !transaction.isReversal && Array.isArray(transaction.cancellations) && transaction.cancellations.length > 0)
      .filter(matchesViewingRegister)
      .flatMap((transaction) => (transaction.cancellations || []).map((cancellation, index) => {
        const when = toDateValue(cancellation.cancelledAt)
          || toDateValue(transaction.voidedAt)
          || toDateValue(transaction.paidAt)
          || null;
        const items = Array.isArray(cancellation.items)
          ? cancellation.items.map((ci) => ({
            name: ci.name || '商品',
            quantity: Number(ci.quantity || 0),
            totalPrice: Number(ci.amount || 0),
            unitPrice: Number(ci.quantity) > 0
              ? Math.round(Number(ci.amount || 0) / Number(ci.quantity))
              : Number(ci.amount || 0)
          }))
          : [];
        return {
          id: `cancel-${transaction.id}-${index}`,
          status: 'cancelled',
          correctionKind: 'in_place',
          correctionType: cancellation.correctionType || 'cancel',
          sourceTransactionId: transaction.id,
          sourceTransactionIds: [transaction.id],
          tableId: transaction.tableId || 'takeout',
          tableDisplayName: transaction.tableDisplayName || transaction.tableName || (transaction.isTakeout ? 'テイクアウト' : ''),
          tableName: transaction.tableName || transaction.tableDisplayName || (transaction.isTakeout ? 'テイクアウト' : ''),
          totalPrice: Number(cancellation.amount || 0),
          totalAmount: Number(cancellation.amount || 0),
          timestamp: when,
          paidAt: when,
          cancelledAt: when,
          items,
          // 返金内訳(現金/カード/QR + 金券/売掛)。取消時に保存済み。旧データ用に支払方法も持たせる。
          refunds: Array.isArray(cancellation.refunds) ? cancellation.refunds : [],
          paymentMethod: transaction.paymentMethod || '',
          paymentMethodGroup: transaction.paymentMethodGroup || transaction.paymentMethod || '',
          cancelType: cancellation.type || 'full',
          cancelReason: cancellation.reason || '',
          paidOrders: [],
          paymentBreakdown: [],
          excludedOrders: [],
          taxRates: {}
        };
      }));

    // (b) 締め後取消 = 反対仕訳(マイナス伝票)。操作日の「取消」として表示し、戻せる。
    const reversals = transactions
      .filter((transaction) => transaction.isReversal && Array.isArray(transaction.items) && transaction.items.length > 0)
      .filter(matchesViewingRegister)
      .map((transaction) => {
        const when = toDateValue(transaction.paidAt) || toDateValue(transaction.timestamp) || null;
        return {
          id: `reversal-${transaction.id}`,
          status: 'cancelled',
          correctionKind: 'reversal',
          correctionType: transaction.correctionType || 'cancel',
          reversalTxnId: transaction.id,
          reversalOf: transaction.reversalOf || '',
          businessDate: transaction.businessDate || '',
          originalBusinessDate: transaction.originalBusinessDate || '',
          sourceTransactionId: transaction.reversalOf || '',
          tableId: transaction.tableId || 'takeout',
          tableDisplayName: transaction.tableName || transaction.tableDisplayName || (String(transaction.tableId || '').toLowerCase() === 'takeout' ? 'テイクアウト' : ''),
          tableName: transaction.tableName || transaction.tableDisplayName || (String(transaction.tableId || '').toLowerCase() === 'takeout' ? 'テイクアウト' : ''),
          totalPrice: Math.abs(Number(transaction.totalAmount || 0)),
          totalAmount: Math.abs(Number(transaction.totalAmount || 0)),
          timestamp: when,
          paidAt: when,
          cancelledAt: when,
          items: (transaction.items || []).map((it) => ({
            name: it.name || '商品',
            quantity: Math.abs(Number(it.quantity || 0)),
            totalPrice: Math.abs(Number(it.totalPrice || 0)),
            unitPrice: Number(it.unitPrice || 0)
          })),
          cancelType: 'reversal',
          cancelReason: transaction.reversalReason || '',
          paymentMethod: transaction.paymentMethod || '',
          paidOrders: [],
          paymentBreakdown: [],
          excludedOrders: [],
          taxRates: {}
        };
      });

    return [...inPlace, ...reversals];
  }, [transactions, ownRegisterId, viewingRegisterId]);

  const clearCloseTicketLongPress = () => {
    if (closeTicketTimerRef.current) {
      window.clearTimeout(closeTicketTimerRef.current);
      closeTicketTimerRef.current = null;
    }
  };

  const startCloseTicketLongPress = (event, ticket) => {
    event?.stopPropagation?.();

    if (!ticket || ticket.status === 'paid' || ticket.status === 'cancelled' || isClosingTicket) return;

    clearCloseTicketLongPress();

    closeTicketTimerRef.current = window.setTimeout(() => {
      closeTicketTimerRef.current = null;
      setCloseTicketTarget(ticket);
    }, 850);
  };

  const closeCloseTicketModal = () => {
    if (isClosingTicket) return;
    setCloseTicketTarget(null);
  };

  const executeCloseUnpaidTicket = async () => {
    if (!closeTicketTarget || isClosingTicket || !storeId) return;

    const targetSessionId = closeTicketTarget.sessionId || closeTicketTarget.id;
    const targetOrderIds = Array.isArray(closeTicketTarget.orderIds) ? closeTicketTarget.orderIds : [];
    const targetTableId = String(closeTicketTarget.tableId || '').trim();

    if (!targetSessionId && targetOrderIds.length === 0) {
      alert('対象の伝票情報が見つかりません');
      return;
    }

    setIsClosingTicket(true);

    try {
      const batch = writeBatch(db);
      const closedAt = serverTimestamp();

      targetOrderIds.forEach((orderId) => {
        batch.update(doc(db, 'stores', storeId, 'orders', orderId), {
          status: 'cancelled',
          paymentStatus: 'cancelled',
          cancelledAt: closedAt,
          closedAt,
          closeReason: 'pos_history_manual_close',
          updatedAt: closedAt
        });
      });

      if (targetSessionId && !String(targetSessionId).startsWith('single-')) {
        batch.set(doc(db, 'stores', storeId, 'sessions', targetSessionId), {
          status: 'cancelled',
          paymentStatus: 'cancelled',
          cancelledAt: closedAt,
          closedAt,
          closeReason: 'pos_history_manual_close',
          updatedAt: closedAt
        }, { merge: true });
      }

      if (targetTableId) {
        batch.set(doc(db, 'stores', storeId, 'tables', targetTableId), {
          tableId: targetTableId,
          currentSessionId: null,
          currentSessionStatus: 'idle',
          updatedAt: closedAt
        }, { merge: true });

        batch.set(doc(db, 'stores', storeId, 'tableSessions', targetTableId), {
          tableId: targetTableId,
          sessionId: null,
          status: 'idle',
          updatedAt: closedAt,
          lastClosedSessionId: targetSessionId || '',
          lastClosedAt: closedAt
        }, { merge: true });

        batch.delete(doc(db, 'stores', storeId, 'tableEntryGuards', targetTableId));
      }

      if (targetSessionId && !String(targetSessionId).startsWith('single-')) {
        const inviteQuery = query(
          collection(db, 'stores', storeId, 'sessionInvites'),
          where('sessionId', '==', targetSessionId)
        );
        const inviteSnapshot = await getDocs(inviteQuery);
        inviteSnapshot.forEach((inviteDoc) => batch.delete(inviteDoc.ref));

        const requestQuery = query(
          collection(db, 'stores', storeId, 'serviceRequests'),
          where('sessionId', '==', targetSessionId)
        );
        const requestSnapshot = await getDocs(requestQuery);
        requestSnapshot.forEach((requestDoc) => {
          batch.update(requestDoc.ref, {
            status: 'completed',
            completedAt: closedAt,
            closeReason: 'pos_history_manual_close',
            updatedAt: closedAt
          });
        });
      }

      await batch.commit();

      const closedTicketId = closeTicketTarget.id;
      setCloseTicketTarget(null);
      setExpandedTicketIds((prev) => {
        if (!prev.has(closedTicketId)) return prev;
        const next = new Set(prev);
        next.delete(closedTicketId);
        return next;
      });
    } catch (error) {
      console.error('未会計伝票クローズエラー:', error);
      alert('伝票を閉じる処理に失敗しました');
    } finally {
      setIsClosingTicket(false);
    }
  };




  const getTicketBusinessDate = (ticket) => {
    const targetDate = resolvePaidDateValue(ticket) || resolveOrderDateValue(ticket);
    return toDateInputValue(targetDate);
  };

  const getTicketCancelDate = (ticket) => {
    const targetDate = resolveCancelDateValue(ticket) || resolveOrderDateValue(ticket);
    return toDateInputValue(targetDate);
  };

  const getTicketHistoryDate = (ticket) => {
    const targetDate = resolveHistoryDateValue(ticket);
    return toDateInputValue(targetDate);
  };

  const ticketMatchesPaidPaymentFilter = (ticket) => {
    if (paidPaymentFilter === 'all') return true;

    const breakdown = Array.isArray(ticket?.paymentBreakdown)
      ? ticket.paymentBreakdown
      : [];

    if (breakdown.length > 0) {
      return breakdown.some((entry) => entry?.method === paidPaymentFilter);
    }

    const method = getPaymentMethodKey(ticket?.paymentMethod);
    return method === paidPaymentFilter;
  };

  const filteredTickets = useMemo(() => {
    if (filter === 'paid') {
      return paidSessionTickets;
    }

    if (filter === 'unpaid') {
      return groupedTickets
        .filter((ticket) => ticket.status === 'unpaid')
        .filter((ticket) => !selectedPaidDate || getTicketHistoryDate(ticket) === selectedPaidDate);
    }

    if (filter === 'cancelled') {
      return [
        ...groupedTickets.filter((ticket) => ticket.status === 'cancelled'),
        ...cancelledTransactionTickets
      ]
        .filter((ticket) => !selectedPaidDate || getTicketCancelDate(ticket) === selectedPaidDate)
        .sort((left, right) => {
          const leftTime = (resolveCancelDateValue(left) || resolveOrderDateValue(left))?.getTime?.() || 0;
          const rightTime = (resolveCancelDateValue(right) || resolveOrderDateValue(right))?.getTime?.() || 0;
          return rightTime - leftTime;
        });
    }

    return groupedTickets
      .filter((ticket) => !selectedPaidDate || getTicketHistoryDate(ticket) === selectedPaidDate)
      .sort((left, right) => {
        const leftTime = resolveHistoryDateValue(left)?.getTime?.() || 0;
        const rightTime = resolveHistoryDateValue(right)?.getTime?.() || 0;
        return rightTime - leftTime;
      });
  }, [filter, groupedTickets, paidSessionTickets, selectedPaidDate, cancelledTransactionTickets]);



  // 会計済み(検索結果含む)は取引だけ、未会計は orders だけ、取消は両方を待つ。
  const listLoading = filter === 'paid'
    ? (!searchMode && transactionsLoading)
    : filter === 'cancelled'
      ? (loading || transactionsLoading)
      : loading;

  const displayTickets = useMemo(() => {
    if (filter !== 'paid') return filteredTickets;

    const grouped = new Map();

    const isTakeoutTicket = (ticket = {}) => (
      ticket.isTakeout === true ||
      String(ticket.tableId || '').toLowerCase() === 'takeout' ||
      String(ticket.sessionId || ticket.sourceSessionId || '').startsWith('takeout-')
    );

    const getTicketAmount = (ticket = {}) => (
      Number(ticket.totalPrice ?? ticket.totalAmount ?? ticket.amount ?? 0) || 0
    );

    const getTicketPaymentMethod = (ticket = {}) => (
      getPaymentMethodKey(ticket.paymentMethodGroup || ticket.paymentMethod)
    );

    const addPaymentBreakdown = (target, method, amount) => {
      const normalizedMethod = getPaymentMethodKey(method);
      const normalizedAmount = Number(amount || 0) || 0;

      const existing = target.paymentBreakdown.find((entry) => entry.method === normalizedMethod);
      if (existing) {
        existing.count += 1;
        existing.total += normalizedAmount;
        return;
      }

      target.paymentBreakdown.push({
        method: normalizedMethod,
        label: formatPaymentMethod(normalizedMethod),
        count: 1,
        total: normalizedAmount
      });
    };

    filteredTickets.forEach((ticket) => {
      const sessionKey = String(ticket.sourceSessionId || ticket.sessionId || '').trim();
      const orderKey = Array.isArray(ticket.orderIds) && ticket.orderIds.length > 0
        ? `orders-${ticket.orderIds.map((orderId) => String(orderId || '').trim()).filter(Boolean).sort().join('|')}`
        : '';

      // 会計済み履歴は、同一伝票の支払い内訳を表示するため sessionId を最優先でまとめる。
      // テイクアウトでも sessionId がある場合は同じ伝票としてまとめる。
      // sessionId がない古いデータだけ orderIds / ticket.id にフォールバックする。
      const groupKey = sessionKey
        ? `session-${sessionKey}`
        : orderKey || `ticket-${ticket.id}`;

      if (!grouped.has(groupKey)) {
        grouped.set(groupKey, {
          ...ticket,
          id: `display-${groupKey}`,
          sourceDisplayTicketIds: [],
          sourceTransactionIds: [],
          orderIds: [],
          items: [],
          paidOrders: [],
          excludedOrders: [],
          // 束ねる各取引ぶんを下で集約するので初期化(重複防止)。
          cancellations: [],
          reversalEntries: [],
          methodAdjustments: [],
          hasReversal: false,
          totalPrice: 0,
          subtotal: 0,
          taxAmountReduced: 0,
          taxAmountStandard: 0,
          taxableIncludedReduced: 0,
          taxableIncludedStandard: 0,
          discountAmount: 0,
          promoExpenseAmount: 0,
          voucherAmount: 0,
          vouchers: [],
          paymentBreakdown: [],
          paymentMethod: '',
          hasCancelledLinkedOrder: false
        });
      }

      const groupedTicket = grouped.get(groupKey);
      const ticketAmount = getTicketAmount(ticket);
      const ticketPaymentMethod = getTicketPaymentMethod(ticket);

      groupedTicket.sourceDisplayTicketIds = [
        ...new Set([
          ...(Array.isArray(groupedTicket.sourceDisplayTicketIds) ? groupedTicket.sourceDisplayTicketIds : []),
          ticket.id
        ].filter(Boolean))
      ];

      groupedTicket.sourceTransactionIds = [
        ...new Set([
          ...(Array.isArray(groupedTicket.sourceTransactionIds) ? groupedTicket.sourceTransactionIds : []),
          ...(Array.isArray(ticket.sourceTransactionIds) ? ticket.sourceTransactionIds : []),
          ticket.sourceTransactionId
        ].filter(Boolean))
      ];

      groupedTicket.orderIds = [
        ...new Set([
          ...(Array.isArray(groupedTicket.orderIds) ? groupedTicket.orderIds : []),
          ...(Array.isArray(ticket.orderIds) ? ticket.orderIds : [])
        ].filter(Boolean))
      ];

      groupedTicket.items = [
        ...(Array.isArray(groupedTicket.items) ? groupedTicket.items : []),
        ...(Array.isArray(ticket.items) ? ticket.items : [])
      ];

      groupedTicket.paidOrders = [
        ...(Array.isArray(groupedTicket.paidOrders) ? groupedTicket.paidOrders : []),
        ...(Array.isArray(ticket.paidOrders) ? ticket.paidOrders : [])
      ];

      groupedTicket.excludedOrders = [
        ...(Array.isArray(groupedTicket.excludedOrders) ? groupedTicket.excludedOrders : []),
        ...(Array.isArray(ticket.excludedOrders) ? ticket.excludedOrders : [])
      ];

      // 取消記録は束ねた全取引ぶんを集約する({...ticket}スプレッドだと先頭取引ぶんしか
      // 残らず、別取引で取消した商品(例:別会計のデミカツ)が履歴に出ない不具合になる)。
      groupedTicket.cancellations = [
        ...(Array.isArray(groupedTicket.cancellations) ? groupedTicket.cancellations : []),
        ...(Array.isArray(ticket.cancellations) ? ticket.cancellations : [])
      ];
      groupedTicket.reversalEntries = [
        ...(Array.isArray(groupedTicket.reversalEntries) ? groupedTicket.reversalEntries : []),
        ...(Array.isArray(ticket.reversalEntries) ? ticket.reversalEntries : [])
      ];
      groupedTicket.methodAdjustments = [
        ...(Array.isArray(groupedTicket.methodAdjustments) ? groupedTicket.methodAdjustments : []),
        ...(Array.isArray(ticket.methodAdjustments) ? ticket.methodAdjustments : [])
      ];
      groupedTicket.hasReversal = groupedTicket.hasReversal || ticket.hasReversal === true;

      groupedTicket.totalPrice += ticketAmount;
      groupedTicket.subtotal += Number(ticket.subtotal || ticket.subTotal || ticketAmount || 0) || 0;
      groupedTicket.taxAmountReduced += Number(ticket.taxAmountReduced || 0);
      groupedTicket.taxAmountStandard += Number(ticket.taxAmountStandard || 0);
      groupedTicket.taxableIncludedReduced = Number(groupedTicket.taxableIncludedReduced || 0) + Number(ticket.taxableIncludedReduced || 0);
      groupedTicket.taxableIncludedStandard = Number(groupedTicket.taxableIncludedStandard || 0) + Number(ticket.taxableIncludedStandard || 0);
      groupedTicket.discountAmount += Number(ticket.discountAmount || 0);
      groupedTicket.promoExpenseAmount += Number(ticket.promoExpenseAmount || 0);
      groupedTicket.voucherAmount += Number(ticket.voucherAmount || 0);
      // 券名(おまっち等)を再印刷で出すため、束ねる各取引の vouchers を集約する。
      groupedTicket.vouchers = [
        ...(Array.isArray(groupedTicket.vouchers) ? groupedTicket.vouchers : []),
        ...(Array.isArray(ticket.vouchers) ? ticket.vouchers : [])
      ];
      // 割引/クーポン名は最初に出たものを採用(同一伝票内の代表名)。
      if (!groupedTicket.discountLabelName && ticket.discountLabelName) groupedTicket.discountLabelName = ticket.discountLabelName;
      if (!groupedTicket.promoLabelName && ticket.promoLabelName) groupedTicket.promoLabelName = ticket.promoLabelName;
      if (!groupedTicket.voucherLabelName && ticket.voucherLabelName) groupedTicket.voucherLabelName = ticket.voucherLabelName;

      groupedTicket.guestCount = Math.max(
        Number(groupedTicket.guestCount || 0),
        Number(ticket.guestCount || 0)
      );

      if (ticket.hasCancelledLinkedOrder) {
        groupedTicket.hasCancelledLinkedOrder = true;
      }

      if (ticket.timestamp && (!groupedTicket.timestamp || ticket.timestamp < groupedTicket.timestamp)) {
        groupedTicket.timestamp = ticket.timestamp;
      }

      if (ticket.paidAt && (!groupedTicket.paidAt || ticket.paidAt > groupedTicket.paidAt)) {
        groupedTicket.paidAt = ticket.paidAt;
      }

      const breakdown = Array.isArray(ticket.paymentBreakdown) && ticket.paymentBreakdown.length > 0
        ? ticket.paymentBreakdown
        : [{ method: ticketPaymentMethod, total: ticketAmount }];

      breakdown.forEach((entry) => {
        addPaymentBreakdown(groupedTicket, entry.method, Number(entry.total || 0));
      });

      groupedTicket.paymentMethod = groupedTicket.paymentBreakdown.length === 1
        ? groupedTicket.paymentBreakdown[0].method
        : 'mixed';
    });

    return Array.from(grouped.values())
      .map((ticket) => {
        const items = consolidateTicketItems(ticket.items);

        const paymentBreakdown = ticket.paymentBreakdown.sort((left, right) => {
          const order = { cash: 1, card: 2, qr: 3, other: 4, mixed: 5 };
          return (order[left.method] || 99) - (order[right.method] || 99);
        });

        const displayPaidOrders = Array.isArray(ticket.paidOrders) && ticket.paidOrders.length > 0
          ? ticket.paidOrders.map((payment, index) => ({
              ...payment,
              id: payment.id || payment.sourceTransactionId || `${ticket.id || 'payment'}-${index}`,
              sourceTransactionId: payment.sourceTransactionId || payment.id || '',
              paymentMethod: getPaymentMethodKey(payment.paymentMethod || payment.paymentMethodGroup),
              totalPrice: Number(payment.totalPrice ?? payment.totalAmount ?? payment.amount ?? 0) || 0,
              totalAmount: Number(payment.totalPrice ?? payment.totalAmount ?? payment.amount ?? 0) || 0,
              subtotal: Number(payment.subtotal ?? payment.subTotal ?? payment.totalPrice ?? payment.totalAmount ?? 0) || 0,
              subTotal: Number(payment.subtotal ?? payment.subTotal ?? payment.totalPrice ?? payment.totalAmount ?? 0) || 0,
              taxAmount: Number(payment.taxAmount || 0),
              taxAmountReduced: Number(payment.taxAmountReduced || 0),
              taxAmountStandard: Number(payment.taxAmountStandard || 0),
              taxableIncludedReduced: Number(payment.taxableIncludedReduced || 0),
              taxableIncludedStandard: Number(payment.taxableIncludedStandard || 0),
              discountAmount: Number(payment.discountAmount || 0),
              voucherAmount: Number(payment.voucherAmount || 0),
              vouchers: Array.isArray(payment.vouchers) ? payment.vouchers : [],
              payments: Array.isArray(payment.payments) ? payment.payments : null,
              receiptType: payment.receiptType || 'partial',
              receiptScopeLabel: payment.receiptScopeLabel || '個別会計',
              timestamp: payment.timestamp || ticket.timestamp,
              paidAt: payment.paidAt || ticket.paidAt,
              items: Array.isArray(payment.items) ? payment.items : []
            }))
          : paymentBreakdown.map((entry, index) => ({
              id: `${ticket.id || 'payment'}-${entry.method || 'payment'}-${index}`,
              paymentMethod: entry.method,
              totalPrice: Number(entry.total || 0),
              totalAmount: Number(entry.total || 0),
              timestamp: ticket.timestamp,
              paidAt: ticket.paidAt,
              isDisplayPaymentBreakdown: true,
              label: entry.label || formatPaymentMethod(entry.method),
              items
            }));

        return {
          ...ticket,
          items,
          taxRates: resolveTicketTaxRates(items, settings),
          paymentBreakdown,
          paidOrders: displayPaidOrders
        };
      })
      .sort((left, right) => {
        const leftTime = left.paidAt?.getTime?.() || left.timestamp?.getTime?.() || 0;
        const rightTime = right.paidAt?.getTime?.() || right.timestamp?.getTime?.() || 0;
        return rightTime - leftTime;
      });
  }, [filter, filteredTickets, settings]);


  const paidPaymentSummary = useMemo(() => {
    const base = {
      cash: { method: 'cash', label: '現金', count: 0, total: 0 },
      card: { method: 'card', label: 'カード', count: 0, total: 0 },
      qr: { method: 'qr', label: 'QR決済', count: 0, total: 0 }
    };

    transactions.forEach((transaction) => {
      if (!transaction || transaction?.isPaid === false) return;

      // 売上履歴の支払サマリは、リスト(伝票)と同じく「表示中レジ」のみを対象にする。
      // (これが無いと他レジ・他部門の売上まで合算され、締め/日計とズレる)
      if (!transactionMatchesViewingRegister(transaction)) return;

      const transactionDate =
        toDateInputValue(transaction.paidAt) ||
        toDateInputValue(transaction.timestamp);

      if (selectedPaidDate && transactionDate !== selectedPaidDate) return;

      // 分割会計(現金＋カード/QR)は payments[] の内訳を手段ごとに加算する。
      // 締め/日計(dailyClosingHelpers)と同じ集計にして、履歴と締めの支払方法別をズラさない。
      // 単一手段・旧データ(payments無し)は従来通り会計総額を1手段に加算する。
      //   totalAmount が 0 の取引(全額売掛・0円会計など)は実際の決済額が0なので 0 とする。
      //   `||` だと 0 を欠損扱いして totalPrice/raw を拾い、締め/日計(totalAmount基準)と乖離する。
      //   旧データで totalAmount 自体が無い場合のみ totalPrice/amount にフォールバックする。
      const paymentEntries = Array.isArray(transaction.payments) && transaction.payments.length > 0
        ? transaction.payments.map((payment) => ({
            method: getPaymentMethodKey(payment.method),
            amount: Number(payment.amount || 0)
          }))
        : [{
            method: getPaymentMethodKey(transaction.paymentMethodGroup || transaction.paymentMethod),
            amount: Number(transaction.totalAmount ?? transaction.totalPrice ?? transaction.amount ?? 0)
          }];

      paymentEntries.forEach(({ method, amount }) => {
        if (paidPaymentFilter !== 'all' && method !== paidPaymentFilter) return;
        if (!base[method]) return;
        base[method].count += 1;
        base[method].total += amount;
      });
    });

    return [base.cash, base.card, base.qr];
  }, [paidPaymentFilter, selectedPaidDate, transactions, viewingRegisterId, ownRegisterId]);

  const paidPaymentSummaryTotal = paidPaymentSummary.reduce((sum, entry) => (
    sum + Number(entry.total || 0)
  ), 0);

  const formatOrderStatusLabel = (order) => {
    if (order?.status === 'cancelled' || order?.paymentStatus === 'cancelled') return 'キャンセル';
    if (order?.paymentStatus === 'paid') return '会計済み';
    if (order?.paymentStatus === 'unpaid') return '未会計';
    return order?.status || order?.paymentStatus || '未処理';
  };

  const formatOrderStatusClass = (order) => {
    if (order?.status === 'cancelled' || order?.paymentStatus === 'cancelled') {
      return 'bg-red-50 text-red-600';
    }

    if (order?.paymentStatus === 'paid') {
      return 'bg-gray-100 text-gray-900';
    }

    return 'bg-ui-50 text-ui';
  };

  const formatPaymentBadgeClass = (method) => {
    const key = getPaymentMethodKey(method);

    if (key === 'cash') {
      return 'border-gray-300 bg-gray-100 text-gray-900';
    }

    if (key === 'card') {
      return 'border-ui-100 bg-ui-50 text-ui';
    }

    if (key === 'qr') {
      return 'border-ui-100 bg-ui-50 text-ui';
    }

    return 'border-gray-200 bg-gray-50 text-gray-600';
  };

  const formatShortOrderId = (orderId) => {
    const value = String(orderId || '');
    return value ? value.slice(0, 6) : '------';
  };

  const formatSourceSessionLabel = (ticket) => {
    const value = String(ticket?.sourceSessionId || ticket?.sessionId || '').trim();
    if (!value || value.startsWith('single-')) return '';

    return value.slice(0, 8);
  };

  const formatGuestCount = (ticket) => {
    const count = Number(ticket?.guestCount || 0);
    return count > 0 ? `${count}名` : '人数未設定';
  };

  const isDifferentHistoryDate = (ticket, isPaid, isCancelled) => {
    const orderDate = toDateInputValue(resolveOrderDateValue(ticket));
    const historyDate = isCancelled
      ? toDateInputValue(resolveCancelDateValue(ticket))
      : isPaid
        ? toDateInputValue(resolvePaidDateValue(ticket))
        : '';

    return Boolean(orderDate && historyDate && orderDate !== historyDate);
  };

  const formatTicketPaidTime = (ticket, isPaid, isCancelled) => {
    if (isCancelled) {
      const cancelledTime = formatTransactionDateTime(ticket);
      return cancelledTime || '日時未記録';
    }

    if (!isPaid) return '未会計';
    return formatTime(ticket?.paidAt);
  };

  const formatTime = (dateObj) => {
    if (!dateObj) return '---';
    return dateObj.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  };

  return (
    <div className="flex h-full flex-col overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-sm">
      <div className="flex min-h-[72px] shrink-0 items-center justify-between gap-3 border-b bg-gray-50 px-4 py-3 font-black text-gray-700">
        <div className="flex min-w-0 items-center gap-2">
          {searchMode ? (
            <>
              <Search size={16} className="shrink-0 text-gray-500" />
              <span className="shrink-0 text-sm font-black text-gray-700">検索結果</span>
              {searchSummary && (
                <span className="truncate text-xs font-bold text-gray-500">{searchSummary}</span>
              )}
            </>
          ) : (
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              className="flex h-11 shrink-0 items-center rounded-lg bg-gray-800 px-4 text-sm font-black text-white shadow-sm transition-colors hover:bg-gray-900"
            >
              履歴
            </button>
          )}
        </div>

        {searchMode && (
          <button
            type="button"
            onClick={clearHistorySearch}
            className="flex shrink-0 items-center gap-1.5 rounded-lg bg-gray-200 px-4 py-2 text-xs font-black text-gray-700 transition-colors hover:bg-gray-300"
          >
            <XCircle size={14} />
            クリア
          </button>
        )}

        {!searchMode && (filter === 'paid' || filter === 'cancelled') && (
          <div className="flex min-h-[40px] shrink-0 items-center gap-2">
            {/* 日付ステッパー（chevron・オーバル日付＋曜日）。日計と統一。 */}
            <button
              type="button"
              onClick={() => shiftSelectedPaidDate(-1)}
              className="flex h-10 w-10 items-center justify-center rounded-full bg-white text-gray-600 shadow-sm ring-1 ring-gray-100 transition-colors hover:bg-ui-50 hover:text-ui"
              aria-label="前日"
            >
              <ChevronLeft size={18} strokeWidth={3} />
            </button>

            {/* カレンダーはこの箱を基準に開く(relative が無いと画面外に出て見えなかった)。右端寄せ。 */}
            <div className="relative [&>.ak-picker]:left-auto [&>.ak-picker]:right-0">
              <button
                type="button"
                onClick={openPaidDatePicker}
                className="min-w-[150px] rounded-full bg-white px-4 py-2.5 text-center text-xs font-black text-gray-800 shadow-sm ring-1 ring-gray-100 transition-colors hover:bg-ui-50 hover:text-ui"
              >
                {selectedPaidDate ? `${selectedPaidDate}（${paidDateWeekLabel}）` : '日付を選択'}
              </button>
              {paidDatePickerOpen && (
                <DatePanel
                  value={selectedPaidDate || ''}
                  max={todayDateValue}
                  onPick={setSelectedPaidDate}
                  onClose={() => setPaidDatePickerOpen(false)}
                  label="日付を選ぶ"
                  closeOnOutside
                />
              )}
            </div>

            <button
              type="button"
              onClick={() => shiftSelectedPaidDate(1)}
              disabled={isSelectedPaidDateToday}
              className="flex h-10 w-10 items-center justify-center rounded-full bg-white text-gray-600 shadow-sm ring-1 ring-gray-100 transition-colors hover:bg-ui-50 hover:text-ui disabled:cursor-not-allowed disabled:text-gray-400 disabled:opacity-40"
              aria-label="翌日"
            >
              <ChevronRight size={18} strokeWidth={3} />
            </button>

            {/* 今日（右端）。当日表示中は黒枠・黒文字で控えめに強調。 */}
            <button
              type="button"
              onClick={() => setSelectedPaidDate(todayDateValue)}
              className={`h-10 rounded-full px-4 text-xs font-black shadow-sm ring-1 transition-colors ${
                isSelectedPaidDateToday
                  ? 'bg-white text-gray-900 ring-gray-900'
                  : 'bg-white text-gray-500 ring-gray-200 hover:bg-gray-50 hover:text-gray-800'
              }`}
            >
              今日
            </button>
          </div>
        )}
        {filter === 'unpaid' && (
          <div
            aria-hidden="true"
            className="pointer-events-none invisible flex min-h-[40px] shrink-0 items-center gap-2"
          >
            <span className="h-10 w-10 rounded-full" />
            <span className="h-10 w-[150px] rounded-full" />
            <span className="h-10 w-10 rounded-full" />
            <span className="h-10 w-[64px] rounded-full" />
          </div>
        )}
      </div>

      {!searchMode && (
      <div className="flex shrink-0 gap-1 border-b border-gray-200 bg-white px-2">
        {viewedRegisterMode === 'pos' && !isViewingOtherRegister && (
          <button
            type="button"
            onClick={() => setFilter('hold')}
            className={`flex flex-1 items-center justify-center gap-1 border-b-2 -mb-px py-2.5 text-xs font-black transition-colors ${
              filter === 'hold'
                ? 'border-ui text-ui'
                : 'border-transparent text-gray-500 hover:text-gray-900'
            }`}
          >
            <PauseCircle size={14} />
            保留{posHolds.length > 0 ? `（${posHolds.length}）` : ''}
          </button>
        )}
        {viewedRegisterMode === 'pos' && !isViewingOtherRegister && (
          <button
            type="button"
            onClick={() => setFilter('groom')}
            className={`flex flex-1 items-center justify-center gap-1 border-b-2 -mb-px py-2.5 text-xs font-black transition-colors ${
              filter === 'groom'
                ? 'border-ui text-ui'
                : 'border-transparent text-gray-500 hover:text-gray-900'
            }`}
          >
            <CalendarClock size={14} />
            予約会計{checkoutRequests.length > 0 ? `（${checkoutRequests.length}）` : ''}
          </button>
        )}
        {Boolean(viewedRegisterMode) && viewedRegisterMode !== 'pos' && (
          <button
            type="button"
            onClick={() => setFilter('unpaid')}
            className={`flex flex-1 items-center justify-center gap-1 border-b-2 -mb-px py-2.5 text-xs font-black transition-colors ${
              filter === 'unpaid' ? 'border-ui text-ui' : 'border-transparent text-gray-500 hover:text-gray-900'
            }`}
          >
            <Filter size={14} />
            未会計
          </button>
        )}

        <button
          type="button"
          onClick={() => setFilter('paid')}
          className={`flex flex-1 items-center justify-center gap-1 border-b-2 -mb-px py-2.5 text-xs font-black transition-colors ${
            filter === 'paid' ? 'border-ui text-ui' : 'border-transparent text-gray-500 hover:text-gray-900'
          }`}
        >
          <CheckCircle2 size={14} />
          会計済み
        </button>
        <button
          type="button"
          onClick={() => setFilter('cancelled')}
          className={`flex flex-1 items-center justify-center gap-1 border-b-2 -mb-px py-2.5 text-xs font-black transition-colors ${
            filter === 'cancelled' ? 'border-ui text-ui' : 'border-transparent text-gray-500 hover:text-gray-900'
          }`}
        >
          <XCircle size={14} />
          取消
        </button>
      </div>
      )}

      <div className="shrink-0 border-b border-gray-100 bg-white px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          {/* 左: 検索中=対象部門 / 通常=レジ切替(名前＋▸のみ) */}
          <div className="flex min-w-0 items-center gap-2">
            {searchMode ? (
              <span className="truncate text-sm font-black text-gray-800">
                <span className="mr-1 text-xs font-bold text-gray-500">対象</span>
                {searchDeptLabel}
              </span>
            ) : registers.length > 1 ? (
              <button
                type="button"
                onClick={() => setPickingRegister((value) => !value)}
                className="flex min-w-0 items-center gap-1 rounded-lg px-1.5 py-1 text-sm font-black text-gray-800 hover:bg-gray-50"
              >
                <span className="truncate">
                  {isViewingAllRegisters ? '全体' : (viewedRegister?.name || '自レジ')}
                </span>
                <ChevronRight
                  size={15}
                  className={`shrink-0 text-gray-500 transition-transform ${pickingRegister ? 'rotate-90' : ''}`}
                />
              </button>
            ) : (
              <span className="truncate text-sm font-black text-gray-800">
                {viewedRegister?.name || '自レジ'}
              </span>
            )}
          </div>
          {/* 検索は上部ヘッダーの「🔍履歴」ボタンに集約(重複ボタン廃止)。 */}
        </div>

        {!searchMode && pickingRegister && registers.length > 1 && (
          <div className="mt-2.5 space-y-2">
            {/* 戻る動線: 何も選ばなくても自レジ(元の表示)へ戻れる */}
            <button
              type="button"
              onClick={() => { setViewingRegisterId(ownRegisterId); setPickingRegister(false); }}
              className="flex w-full items-center gap-1 rounded-lg px-1.5 py-1 text-xs font-bold text-gray-500 hover:bg-gray-50"
            >
              <ChevronLeft size={14} />
              {ownRegister?.name || '自レジ'}（{isViewingOtherRegister ? '自レジに戻る' : '閉じる'}）
            </button>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => { setViewingRegisterId(ALL_REGISTERS_ID); setPickingRegister(false); setFilter('paid'); }}
                className={`rounded-lg border px-3 py-2 text-left text-xs font-black ${
                  isViewingAllRegisters
                    ? 'border-gray-900 text-gray-900'
                    : 'border-gray-200 bg-white text-gray-700 hover:border-gray-400 hover:bg-gray-50'
                }`}
              >
                全体
                <span className="block text-[10px] font-bold text-gray-500">全レジ横断</span>
              </button>
              {registers.filter((register) => register.id !== ownRegisterId).map((register) => (
                <button
                  key={register.id}
                  type="button"
                  onClick={() => { setViewingRegisterId(register.id); setPickingRegister(false); }}
                  className={`rounded-lg border px-3 py-2 text-left text-xs font-bold ${
                    viewingRegisterId === register.id
                      ? 'border-ui text-ui'
                      : 'border-gray-200 bg-white text-gray-700 hover:border-ui-100 hover:bg-ui-50'
                  }`}
                >
                  {register.name}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {(filter === 'paid' || filter === 'cancelled') && (
        <div className="shrink-0 border-b border-gray-100 bg-white px-3 py-2">
          <div className="mb-2 grid grid-cols-4 gap-1.5">
              {[
                {
                  id: 'all',
                  label: 'すべて',
                  activeClassName: 'bg-ui text-white ring-2 ring-ui',
                  inactiveClassName: 'bg-white text-gray-700 ring-1 ring-gray-200 hover:bg-gray-50'
                },
                {
                  id: 'cash',
                  label: '現金',
                  activeClassName: 'bg-gray-950 text-white ring-2 ring-gray-950',
                  inactiveClassName: 'bg-white text-gray-700 ring-1 ring-gray-200 hover:bg-gray-50'
                },
                {
                  id: 'card',
                  label: 'カード',
                  activeClassName: 'bg-[#2563EB] text-white ring-2 ring-[#2563EB]',
                  inactiveClassName: 'bg-white text-gray-700 ring-1 ring-gray-200 hover:bg-gray-50'
                },
                {
                  id: 'qr',
                  label: 'QR',
                  activeClassName: 'bg-[#9333EA] text-white ring-2 ring-[#9333EA]',
                  inactiveClassName: 'bg-white text-gray-700 ring-1 ring-gray-200 hover:bg-gray-50'
                }
              ].map((option) => (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => setPaidPaymentFilter(option.id)}
                  className={`rounded-lg px-2 py-1.5 text-xs font-black transition-colors ${
                    paidPaymentFilter === option.id ? option.activeClassName : option.inactiveClassName
                  }`}
                >
                  {option.label}
                </button>
              ))}
          </div>

          {/* 合計・支払方法別集計は日付単位の集計なので、検索結果表示中は非表示にする。 */}
          {!searchMode && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-[11px] font-bold text-gray-900">
              <span className="font-black">
                合計 ¥{Number(paidPaymentSummaryTotal || 0).toLocaleString()}
              </span>
              {paidPaymentSummary.map((entry) => (
                <span key={entry.method} className="tabular-nums">
                  {entry.label} ¥{Number(entry.total || 0).toLocaleString()}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="flex-grow space-y-3 overflow-y-auto bg-gray-50/50 p-3">
        {filter === 'hold' && posHolds.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center text-center text-gray-300">
            <PauseCircle size={56} strokeWidth={1.5} />
            <p className="mt-3 text-sm font-black">
              保留中の伝票はありません
            </p>
          </div>
        )}

        {filter === 'hold' && posHolds.map((hold) => {
          const cart = Array.isArray(hold.cart) ? hold.cart : [];
          const count = cart.reduce((sum, item) => sum + Number(item.quantity || 1), 0);
          const total = cart.reduce(
            (sum, item) => sum + Number(item.totalPrice ?? (Number(item.unitPrice || item.price || 0) * Number(item.quantity || 1))),
            0
          );
          return (
            <div key={hold.id} className="rounded-2xl border border-amber-100 bg-white p-3 shadow-sm">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate text-sm font-black text-gray-800">{hold.title || '保留'}</div>
                  <div className="text-xs font-bold text-gray-500">{count}点 ・ ¥{total.toLocaleString()}</div>
                </div>
                <div className="flex shrink-0 gap-2">
                  <button
                    type="button"
                    onClick={() => onDeleteHold?.(hold.id)}
                    className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs font-black text-gray-500 hover:bg-gray-50"
                  >
                    削除
                  </button>
                  <button
                    type="button"
                    onClick={() => onResumeHold?.(hold.id)}
                    className="rounded-lg bg-amber-500 px-4 py-2 text-xs font-black text-white shadow-sm hover:bg-amber-600"
                  >
                    復帰
                  </button>
                </div>
              </div>
            </div>
          );
        })}

        {filter === 'groom' && checkoutRequests.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center text-center text-gray-300">
            <CalendarClock size={56} strokeWidth={1.5} />
            <p className="mt-3 text-sm font-black">
              予約の会計依頼はありません
            </p>
            <p className="mt-1 text-xs font-bold text-gray-300">
              Groomの会計送信・メガネカルテのPOS送信で届きます
            </p>
          </div>
        )}

        {filter === 'groom' && checkoutRequests.map((request) => {
          const isExpired = request.isExpired === true;
          const isClaimed = request.status === 'claimed';
          const claimedByOwn = isClaimed && String(request.claimedBy || '') === String(ownRegisterId || '');
          const claimedRegisterName = isClaimed
            ? (registers.find((register) => register.id === request.claimedBy)?.name || '他のレジ')
            : '';
          const requestedAt = request.createdAt?.toDate
            ? request.createdAt.toDate().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
            : '';
          // お渡し予定日(メガネカルテ等の予約販売)。今日以前は強調(isHandoverDueは購読側で判定済み)。
          const handoverLabel = request.handoverDate
            ? new Date(`${request.handoverDate}T00:00:00`).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric', weekday: 'short' })
            : '';
          const lineSummary = (Array.isArray(request.lines) ? request.lines : [])
            .map((line) => line.name)
            .filter(Boolean)
            .join('・');
          return (
            <div
              key={request.id}
              className={`rounded-2xl border bg-white p-3 shadow-sm ${
                isExpired ? 'border-gray-200 opacity-60' : activeCheckoutRequestId === request.id ? 'border-ui-100 ring-1 ring-ui-100' : 'border-ui-100'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-black text-gray-800">
                      {request.customerName ? `${request.customerName} 様` : '予約のお客様'}
                    </span>
                    {handoverLabel && (
                      <span className={`shrink-0 rounded-lg px-2 py-0.5 text-sm font-black ${
                        isExpired ? 'bg-gray-100 text-gray-500' : request.isHandoverDue ? 'bg-amber-100 text-amber-700' : 'bg-gray-100 text-gray-600'
                      }`}>
                        お渡し {handoverLabel}{!isExpired && request.isHandoverToday ? '（本日）' : ''}
                      </span>
                    )}
                    {isExpired ? (
                      <span className="shrink-0 rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-black text-gray-500">期限切れ</span>
                    ) : isClaimed ? (
                      <span className="shrink-0 rounded-full bg-ui-50 px-2 py-0.5 text-[10px] font-black text-ui">
                        呼出中{claimedByOwn ? '' : `・${claimedRegisterName}`}
                      </span>
                    ) : null}
                  </div>
                  <div className="truncate text-xs font-bold text-gray-500">
                    {requestedAt && `${requestedAt} ・ `}¥{Number(request.totalAmount || 0).toLocaleString()}
                    {lineSummary && ` ・ ${lineSummary}`}
                  </div>
                  {request.note && (
                    <div className="truncate text-[11px] font-bold text-gray-500">{request.note}</div>
                  )}
                </div>
                <div className="flex shrink-0 gap-2">
                  {claimedByOwn && (
                    <button
                      type="button"
                      onClick={() => onReleaseCheckoutRequest?.(request)}
                      className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs font-black text-gray-500 hover:bg-gray-50"
                    >
                      戻す
                    </button>
                  )}
                  {isExpired ? (
                    <span className="self-center text-[11px] font-bold text-gray-500">送信元から再送で復活</span>
                  ) : isClaimed && !claimedByOwn ? (
                    // 呼出したレジが戻さずに離れても止まらないよう、他のレジから引き継げる
                    <button
                      type="button"
                      onClick={() => onClaimCheckoutRequest?.(request, { takeover: true })}
                      className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs font-black text-gray-700 shadow-sm hover:bg-gray-50"
                    >
                      引き継いで呼出
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onClaimCheckoutRequest?.(request)}
                      className="rounded-lg bg-gray-900 px-4 py-2 text-xs font-black text-white shadow-sm hover:bg-gray-800"
                    >
                      呼出
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}

        {filter !== 'hold' && filter !== 'groom' && listLoading && (
          <div className="py-10 text-center">
              <LoadingSpinner size={32} className="inline" />
          </div>
        )}

        {filter !== 'hold' && filter !== 'groom' && !listLoading && displayTickets.length === 0 && (() => {
          // 空の表示は保留・予約会計と同じ形（大きなアイコン＋一文＋補足）。
          const paymentLabel = { cash: '現金', card: 'カード', qr: 'QR' }[paidPaymentFilter] || '';
          const dateLabel = selectedPaidDate
            ? `${Number(selectedPaidDate.split('-')[1])}/${Number(selectedPaidDate.split('-')[2])}(${paidDateWeekLabel})`
            : '';
          let Icon = Filter;
          let title = '該当する履歴はありません';
          let note = '';
          if (searchMode) {
            Icon = Search;
            title = '検索に一致する伝票はありません';
          } else if (filter === 'paid') {
            Icon = CheckCircle2;
            title = paymentLabel ? `${paymentLabel}の会計済み伝票はありません` : '会計済みの伝票はありません';
            note = dateLabel ? `${dateLabel} の会計` : '';
          } else if (filter === 'cancelled') {
            Icon = XCircle;
            title = '取消・返品の履歴はありません';
            note = dateLabel ? `${dateLabel} の取消・返品` : '';
          } else if (filter === 'unpaid') {
            title = '未会計の伝票はありません';
          }
          return (
            <div className="flex h-full flex-col items-center justify-center text-center text-gray-300">
              <Icon size={56} strokeWidth={1.5} />
              <p className="mt-3 text-sm font-black">{title}</p>
              {note && (
                <p className="mt-1 text-xs font-bold text-gray-300">{note}</p>
              )}
            </div>
          );
        })()}

        {filter !== 'hold' && filter !== 'groom' && !listLoading && displayTickets.map((ticket) => {
          const isExpanded = expandedTicketIds.has(ticket.id);
          const isPaid = ticket.status === 'paid';
          const isCancelled = ticket.status === 'cancelled';
          // 締め後取消(反対仕訳)か / 取消済みの原本(会計済みだが反対仕訳で取消された)か。
          const isReversalCancel = ticket.correctionKind === 'reversal';
          const isReversedOriginal = isPaid && ticket.hasReversal === true;
          // 日付ラベル(YYYY-MM-DD → M/D)。取消済み原本=取消された日、締め後取消=元売上の日。
          const monthDay = (dateKey) => {
            const parts = String(dateKey || '').split('-');
            return parts.length === 3 ? `${Number(parts[1])}/${Number(parts[2])}` : '';
          };
          const reversedOnLabel = monthDay(
            Array.isArray(ticket.reversalEntries) && ticket.reversalEntries[0]?.businessDate
          );
          const reversalOriginLabel = monthDay(ticket.originalBusinessDate);
          const correctionWord = ticket.correctionType === 'return' ? '返品' : '取消';
          const methodAdjustments = Array.isArray(ticket.methodAdjustments) ? ticket.methodAdjustments : [];
          const methodLabelOf = (m) => (m === 'cash' ? '現金' : m === 'card' ? 'カード' : m === 'qr' ? 'QR' : m || '—');
          const hasDifferentHistoryDate = isDifferentHistoryDate(ticket, isPaid, isCancelled);
          // 表示用の「合計」は満額(金券/売掛の充当前)。totalPrice=受取額(全額金券だと0)なので
          // voucherAmount を戻して満額にする。レシート表示と一致させる(集計・ドロワーは別ロジック)。
          const ticketVoucherAmount = Number(ticket.voucherAmount || 0);
          const ticketGrossTotal = Number(ticket.totalPrice || 0) + ticketVoucherAmount;
          const totalItemsCount = ticket.items?.reduce((sum, item) => sum + Number(item.quantity || 1), 0) || 0;
          // 取消数量を商品名ごとに集計（商品行を「元の数量」で表示するために残数へ足し戻す）。
          const cancelledByName = new Map();
          let cancelledTotalCount = 0;
          (Array.isArray(ticket.cancellations) ? ticket.cancellations : []).forEach((cancellation) => {
            (cancellation.items || []).forEach((cItem) => {
              const q = Number(cItem.quantity || 0);
              cancelledByName.set(cItem.name, (cancelledByName.get(cItem.name) || 0) + q);
              cancelledTotalCount += q;
            });
          });
          // 当日取消は元伝票の totalAmount/items が0/空になるため、金額・品名を取消記録(cancellations[])から復元して表示する。
          const cancelledAmountTotal = (Array.isArray(ticket.cancellations) ? ticket.cancellations : [])
            .reduce((sum, c) => sum + Math.abs(Number(c.amount || 0)), 0);
          const cancelledItemsSummary = [...cancelledByName.entries()]
            .map(([name, qty]) => `${name} ×${qty}`)
            .join('、');
          // 返金内訳(現金/カード/QR + 金券/売掛)。inPlace取消ticketは ticket.refunds、原本は cancellations[].refunds に持つ。
          const refundByLabel = new Map();
          const refundMethodLabel = (m) => (m === 'cash' ? '現金' : m === 'card' ? 'カード' : m === 'qr' ? 'QR決済' : m || '現金');
          const addRefundList = (list) => {
            (Array.isArray(list) ? list : []).forEach((r) => {
              if (Number(r.amount || 0) <= 0) return;
              // ⚠kind:'points' は「ポイントの返却」であって現金ではない。kind を見ずに
              //   method でラベルを決めると、method を持たないポイント行が既定の「現金」に
              //   落ちて「返金 現金 ¥366」と出る(2026-10-06 の実機テストで発生)。
              //   単位も円ではなく pt（付与率次第で円額とは一致しない）。
              const isPoints = r.kind === 'points';
              const label = r.kind === 'voucher'
                ? (r.name || '金券/売掛')
                : isPoints
                  ? (r.name || 'ポイント返却')
                  : refundMethodLabel(r.method);
              const prev = refundByLabel.get(label);
              refundByLabel.set(label, { amount: Number(prev?.amount || 0) + Number(r.amount), isPoints });
            });
          };
          addRefundList(ticket.refunds);
          (Array.isArray(ticket.cancellations) ? ticket.cancellations : []).forEach((c) => addRefundList(c.refunds));
          // 旧データ(refunds未保存)は受領分のみ、元伝票の支払方法で推定表示(金券分は復元不可)。
          if (refundByLabel.size === 0) {
            const fallbackAmt = Number(ticketGrossTotal || 0)
              || (Array.isArray(ticket.cancellations) ? ticket.cancellations : []).reduce((s, c) => s + Number(c.amount || 0), 0);
            if (fallbackAmt > 0) {
              refundByLabel.set(
                refundMethodLabel(getPaymentMethodKey(ticket.paymentMethodGroup || ticket.paymentMethod)),
                { amount: fallbackAmt, isPoints: false }
              );
            }
          }
          const refundEntries = [...refundByLabel.entries()];
          const refundAmountLabel = (v) => (v.isPoints
            ? `${Number(v.amount).toLocaleString()}pt`
            : `¥${Number(v.amount).toLocaleString()}`);
          const paymentRowsCount = Array.isArray(ticket.paidOrders) ? ticket.paidOrders.length : 0;
          const breakdownRowsCount = Array.isArray(ticket.paymentBreakdown)
            ? ticket.paymentBreakdown.reduce((sum, entry) => sum + Math.max(Number(entry?.count || 1), 1), 0)
            : 0;
          const sourceTransactionRowsCount = Array.isArray(ticket.sourceTransactionIds) ? ticket.sourceTransactionIds.length : 0;
          const hasMultiplePayments = isPaid && Math.max(paymentRowsCount, breakdownRowsCount, sourceTransactionRowsCount) > 1;
          const ticketCardDomId = `pos-ticket-card-${String(ticket.id || '').replace(/[^a-zA-Z0-9_-]/g, '-')}`;

          return (
            <div
              id={ticketCardDomId}
              key={ticket.id}
              className={`relative overflow-hidden rounded-xl border bg-white ${
                isExpanded ? 'z-10 border-gray-200 shadow-lg ring-1 ring-gray-200' : 'border-gray-200 hover:border-gray-300 hover:shadow-sm'
              } ${isReversedOriginal ? "before:absolute before:bottom-3 before:left-0 before:top-3 before:w-1 before:bg-red-400 before:content-['']" : isReversalCancel ? "before:absolute before:bottom-3 before:left-0 before:top-3 before:w-1 before:bg-amber-400 before:content-['']" : ''}`}
            >
              <div
                className="group flex cursor-pointer select-none items-center justify-between p-4"
                onClick={() => {
                  // クリックした場所でその場展開/収納。並べ替えやスクロールはしない。
                  setExpandedTicketIds((prev) => {
                    const next = new Set(prev);
                    if (next.has(ticket.id)) next.delete(ticket.id);
                    else next.add(ticket.id);
                    return next;
                  });
                }}
              >
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center gap-2">
                    <span className="text-lg font-black leading-none text-gray-800">
                      {(getTableDisplayName(ticket) || 'テイクアウト').replace('POSレジ', 'POS')}
                    </span>
                  </div>
                  {/* ステータス系バッジは iPad 幅対策で2列グリッド(3個目は2行目へ)。アイコン/送り仮名は省略。 */}
                  <div className="grid grid-cols-2 gap-1">
                    <span
                      className={`rounded px-2 py-0.5 text-center text-[10px] font-black tracking-wider ${
                        isCancelled
                          ? isReversalCancel
                            ? 'bg-amber-50 text-amber-700 ring-1 ring-amber-200'
                            : 'bg-red-50 text-red-600'
                          : isPaid
                            ? getPaymentMethodKey(ticket.paymentMethod) === 'cash'
                              ? 'bg-gray-100 text-gray-900 ring-1 ring-gray-200'
                              : getPaymentMethodKey(ticket.paymentMethod) === 'card'
                                ? 'bg-[#2563EB]/10 text-[#1D4ED8] ring-1 ring-[#2563EB]/20'
                                : getPaymentMethodKey(ticket.paymentMethod) === 'qr'
                                  ? 'bg-[#9333EA]/10 text-[#7E22CE] ring-1 ring-[#9333EA]/20'
                                  : 'bg-gray-100 text-gray-900'
                            : 'bg-ui-50 text-ui'
                      }`}
                    >
                      {isCancelled
                        ? (isReversalCancel
                          ? `締め後${correctionWord}${reversalOriginLabel ? `（${reversalOriginLabel}分）` : ''}`
                          : correctionWord)
                        : isPaid ? '会計済' : '未会計'}
                    </span>
                    {isReversedOriginal && (
                      <span className="rounded px-2 py-0.5 text-center text-[10px] font-black tracking-wider bg-red-50 text-red-600 ring-1 ring-red-100">
                        {reversedOnLabel ? `${reversedOnLabel} ` : ''}取消済
                      </span>
                    )}
                    {isPaid && methodAdjustments.length > 0 && (
                      <span className="rounded px-2 py-0.5 text-center text-[10px] font-black tracking-wider bg-ui-50 text-ui ring-1 ring-ui-100">
                        支払訂正
                      </span>
                    )}
                    {isPaid && ticket.hasCancelledLinkedOrder && (
                      <span className="rounded px-2 py-0.5 text-center text-[10px] font-black tracking-wider bg-red-50 text-red-600 ring-1 ring-red-100">
                        注文取消
                      </span>
                    )}
                    {(Number(ticket.discountAmount || 0) > 0
                      || Number(ticket.promoExpenseAmount || 0) > 0
                      || Number(ticket.voucherAmount || 0) > 0) && (
                      <span className="rounded px-2 py-0.5 text-center text-[10px] font-black tracking-wider bg-red-50 text-red-600 ring-1 ring-red-100">
                        割引・クーポン
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-bold tabular-nums text-gray-500">
                    <span>注文 {formatDateTimeShort(ticket.timestamp) || formatTime(ticket.timestamp)}</span>
                    <span className="h-1 w-1 rounded-full bg-gray-300" />
                    <span>{isCancelled ? '取消' : '会計'} {formatTicketPaidTime(ticket, isPaid, isCancelled)}</span>
                    {hasDifferentHistoryDate && (
                      <>
                        <span className="h-1 w-1 rounded-full bg-gray-300" />
                        <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-black text-amber-700 ring-1 ring-amber-100">
                          注文日違い
                        </span>
                      </>
                    )}
                    {viewedRegisterMode !== 'pos' && (
                      <>
                        <span className="h-1 w-1 rounded-full bg-gray-300" />
                        <span>{formatGuestCount(ticket)}</span>
                      </>
                    )}
                    <span className="h-1 w-1 rounded-full bg-gray-300" />
                    <span>{totalItemsCount}点</span>
                    {isCancelled && !isReversalCancel && cancelledItemsSummary && (
                      <>
                        <span className="h-1 w-1 rounded-full bg-gray-300" />
                        <span className="font-bold text-red-500">取消: {cancelledItemsSummary}</span>
                      </>
                    )}
                    {isCancelled && !isReversalCancel && refundEntries.length > 0 && (
                      <>
                        <span className="h-1 w-1 rounded-full bg-gray-300" />
                        <span className="font-bold text-ui">
                          {refundEntries.map(([label, v]) => `返金 ${label} ${refundAmountLabel(v)}`).join(' / ')}
                        </span>
                      </>
                    )}
                    {Array.isArray(ticket.splitPayments) && ticket.splitPayments.length > 1 && (
                      <>
                        <span className="h-1 w-1 rounded-full bg-gray-300" />
                        <span className="font-black text-gray-600">
                          {ticket.splitPayments.map((entry) => `${entry.label} ¥${Number(entry.total || 0).toLocaleString()}`).join(' / ')}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-3">
                  <div className="flex flex-col items-end">
                    {isCancelled && !isReversalCancel && cancelledAmountTotal > 0 ? (
                      <span className="text-xl font-black leading-none tabular-nums text-red-600">
                        −¥{cancelledAmountTotal.toLocaleString()}
                      </span>
                    ) : (
                      <span className="text-xl font-black leading-none tabular-nums text-gray-900">
                        ¥{ticketGrossTotal.toLocaleString()}
                      </span>
                    )}
                  </div>

                  {isPaid && (
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();

                        if (hasMultiplePayments) {
                          try {
                            void printTicketStatement(ticket, settings);
                          } catch (error) {
                            console.error('[pos statement print click error]', error, { ticket });
                            alert('会計明細の印刷処理に失敗しました。');
                          }
                          return;
                        }

                        const firstPayment = Array.isArray(ticket.paidOrders) ? ticket.paidOrders[0] : null;
                        if (firstPayment) {
                          printPaymentReceipt(firstPayment, ticket, settings);
                          return;
                        }

                        printReceipt(ticket, settings);
                      }}
                      title={hasMultiplePayments ? '明細印刷' : 'レシート再印刷'}
                      aria-label={hasMultiplePayments ? '明細印刷' : 'レシート再印刷'}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-gray-200 bg-white text-gray-600 shadow-sm transition-colors hover:border-ui-100 hover:bg-ui-50 hover:text-ui"
                    >
                      <Printer size={16} />
                    </button>
                  )}
                </div>
              </div>

              {isExpanded && (
                <div className="border-t border-gray-100 bg-gray-50/50 px-5 pb-5 pt-2">
                  <div className="space-y-4">
                    {!isPaid && !isCancelled && (
                      <button
                        type="button"
                        onPointerDown={(event) => startCloseTicketLongPress(event, ticket)}
                        onPointerUp={clearCloseTicketLongPress}
                        onPointerLeave={clearCloseTicketLongPress}
                        onPointerCancel={clearCloseTicketLongPress}
                        onContextMenu={(event) => event.preventDefault()}
                        disabled={isClosingTicket}
                        className="mt-3 flex w-full touch-none select-none items-center justify-center gap-2 rounded-xl border border-red-100 bg-white px-4 py-2.5 text-xs font-black text-red-500 shadow-sm transition-all hover:bg-red-50 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <LogOut size={15} />
                        長押しでこの未会計伝票を閉じる
                      </button>
                    )}

                    {isCancelled && isReversalCancel && (
                      <button
                        type="button"
                        onClick={(event) => { event.stopPropagation(); openUndoModal(ticket); }}
                        className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl border border-amber-200 bg-white py-2.5 text-xs font-black text-amber-600 shadow-sm transition-colors hover:bg-amber-50"
                      >
                        <XCircle size={14} />
                        この{correctionWord}を戻す
                      </button>
                    )}

                    {isPaid && Array.isArray(ticket.paidOrders) && ticket.paidOrders.length > 0 && (
                      <div className="mt-4 rounded-xl border border-gray-200 bg-gray-100/50 p-4 shadow-sm">
                        <div className="mb-3 flex items-center justify-between border-b border-gray-200 pb-2">
                          <div>
                            <h4 className="text-[10px] font-black uppercase tracking-widest text-gray-900">
                              この会計に含まれる支払い
                            </h4>
                            {formatSourceSessionLabel(ticket) && (
                              <p className="mt-1 text-[10px] font-bold text-gray-900">
                                同一伝票: {formatSourceSessionLabel(ticket)}
                              </p>
                            )}
                          </div>
                          <span className="text-[10px] font-black tabular-nums text-gray-900">
                            {Array.isArray(ticket.splitPayments) && ticket.splitPayments.length > 1
                              ? `${ticket.splitPayments.length}種別`
                              : `${ticket.paidOrders.length}件`}
                          </span>
                        </div>

                        {Array.isArray(ticket.splitPayments) && ticket.splitPayments.length > 1 ? (
                          <div className="space-y-2">
                            {ticket.splitPayments.map((entry, index) => (
                              <div
                                key={`${ticket.id}-split-${entry.method}-${index}`}
                                className="flex items-center justify-between rounded-xl bg-white px-3 py-2 text-xs shadow-sm"
                              >
                                <span className="font-black text-gray-700">
                                  {entry.label}での支払い
                                </span>
                                <div className="flex shrink-0 items-center gap-2 pl-3">
                                  <span className={`hidden rounded-full border px-2 py-0.5 text-[10px] font-black sm:inline-flex ${formatPaymentBadgeClass(entry.method)}`}>
                                    {entry.label}
                                  </span>
                                  <span className="text-sm font-black tabular-nums text-gray-900">
                                    ¥{Number(entry.total || 0).toLocaleString()}
                                  </span>
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                        <div className="space-y-2">
                          {ticket.paidOrders.map((order) => (
                            <div
                              key={`${ticket.id}-paid-${order.id}`}
                              className="flex items-center justify-between rounded-xl bg-white px-3 py-2 text-xs shadow-sm"
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className="font-black tabular-nums text-gray-700">
                                    支払い {formatShortOrderId(order.id)}
                                  </span>
                                </div>
                              </div>

                              <div className="flex shrink-0 items-center gap-2 pl-3">
                                <span className={`hidden rounded-full border px-2 py-0.5 text-[10px] font-black sm:inline-flex ${formatPaymentBadgeClass(order.paymentMethod)}`}>
                                  {formatPaymentMethod(order.paymentMethod)}
                                </span>
                                <span className="text-sm font-black tabular-nums text-gray-900">
                                  ¥{Number(order.totalPrice || 0).toLocaleString()}
                                </span>
                                {hasMultiplePayments && (
                                  <button
                                    type="button"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      printPaymentReceipt(order, ticket, settings);
                                    }}
                                    className="rounded-lg border border-gray-200 bg-white px-2 py-1 text-[10px] font-black text-gray-500 shadow-sm transition-colors hover:border-ui-100 hover:bg-ui-50 hover:text-ui"
                                  >
                                    レシート再印刷
                                  </button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                        )}

                        {(ticket.sourceTransactionId || (Array.isArray(ticket.sourceTransactionIds) && ticket.sourceTransactionIds.length > 0)) && (
                          <div className="mt-3 flex gap-2">
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                openCancelModal(ticket, 'cancel');
                              }}
                              className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-red-200 bg-white py-2.5 text-xs font-black text-red-500 shadow-sm transition-colors hover:bg-red-50"
                            >
                              <XCircle size={14} />
                              この会計を取消
                            </button>
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                openCancelModal(ticket, 'return');
                              }}
                              className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-gray-200 bg-white py-2.5 text-xs font-black text-gray-900 shadow-sm transition-colors hover:bg-gray-100"
                            >
                              <RotateCcw size={14} />
                              返品
                            </button>
                          </div>
                        )}

                        {onRecheckout && (ticket.sourceTransactionId || (Array.isArray(ticket.sourceTransactionIds) && ticket.sourceTransactionIds.length > 0)) && (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              openCancelModal(ticket, 'recheckout');
                            }}
                            className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-xl border border-gray-200 bg-white py-2.5 text-xs font-black text-gray-900 shadow-sm transition-colors hover:bg-gray-50"
                          >
                            <ShoppingCart size={14} />
                            取消してカートに戻す
                          </button>
                        )}

                        {(ticket.sourceTransactionId || (Array.isArray(ticket.sourceTransactionIds) && ticket.sourceTransactionIds.length > 0)) && (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              openMethodEditModal(ticket);
                            }}
                            className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-xl border border-gray-200 bg-white py-2.5 text-xs font-black text-gray-500 shadow-sm transition-colors hover:bg-gray-50"
                          >
                            <CreditCard size={14} />
                            支払方法を修正
                          </button>
                        )}
                      </div>
                    )}

                    {isPaid && Array.isArray(ticket.excludedOrders) && ticket.excludedOrders.length > 0 && (
                      <div className="mt-4 rounded-xl border border-gray-100 bg-white p-4 shadow-sm">
                        <div className="mb-3 flex items-center justify-between border-b border-gray-100 pb-2">
                          <h4 className="text-[10px] font-black uppercase tracking-widest text-gray-500">
                            除外された注文
                          </h4>
                          <span className="text-[10px] font-black tabular-nums text-gray-500">
                            {ticket.excludedOrders.length}件
                          </span>
                        </div>

                        <div className="space-y-2">
                          {ticket.excludedOrders.map((order) => (
                            <div
                              key={`${ticket.id}-excluded-${order.id}`}
                              className="flex items-center justify-between rounded-xl bg-gray-50 px-3 py-2 text-xs"
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className={`rounded px-2 py-0.5 text-[10px] font-black ${formatOrderStatusClass(order)}`}>
                                    {formatOrderStatusLabel(order)}
                                  </span>
                                  <span className="font-black tabular-nums text-gray-600">
                                    注文 {formatShortOrderId(order.id)}
                                  </span>
                                </div>
                                <div className="mt-1 flex items-center gap-2 text-[10px] font-bold text-gray-500">
                                  <span>注文 {formatTime(order.timestamp)}</span>
                                  {order.paidAt && (
                                    <>
                                      <span>/</span>
                                      <span>会計 {formatTime(order.paidAt)}</span>
                                    </>
                                  )}
                                </div>
                              </div>

                              <span className="shrink-0 pl-3 text-sm font-black tabular-nums text-gray-500">
                                ¥{Number(order.totalPrice || 0).toLocaleString()}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {((ticket.items && ticket.items.length > 0)
                      || (Array.isArray(ticket.cancellations) && ticket.cancellations.length > 0)
                      || (Array.isArray(ticket.reversalEntries) && ticket.reversalEntries.length > 0)) && (
                      <div className="mt-4 rounded-xl border border-gray-100 bg-white p-4 shadow-sm">
                        <div className="mb-3 flex items-end justify-between border-b-2 border-dashed border-gray-200 pb-2">
                          <h4 className="text-[10px] font-black uppercase tracking-widest text-gray-500">注文内容</h4>
                          <span className="text-[10px] font-bold tabular-nums text-gray-500">計 {totalItemsCount + cancelledTotalCount} 点</span>
                        </div>

                        <ul className="space-y-3">
                          {(ticket.items || []).map((item, index) => {
                            const isTakeoutItem = item.isTakeout === true;
                            const isRetailItem = isRetailExtraItem(item);
                            const itemTaxRate = item.taxRate || (
                              isTakeoutItem ? ticket.taxRates.reducedRate : ticket.taxRates.standardRate
                            );
                            // 商品行は「元の数量」(残数＋取消数)で表示。取消分は下の取消記録で差し引く。
                            const originalQty = Number(item.quantity || 1) + (cancelledByName.get(item.name) || 0);

                            return (
                              <li key={`${ticket.id}-${index}`} className="flex items-start justify-between py-1.5 text-sm">
                                <div className="pr-4">
                                  <div className="flex flex-col">
                                    <div className="flex items-center gap-2">
                                      <span className="font-bold leading-tight text-gray-700">{item.name}</span>
                                      {isRetailItem && (
                                        <span className="shrink-0 rounded border border-gray-200 bg-gray-100 px-1 py-0.5 text-[9px] font-bold leading-none text-gray-900">
                                          物販
                                        </span>
                                      )}
                                      {isTakeoutItem && (
                                        <span className="shrink-0 rounded border border-ui-100 bg-ui-50 px-1 py-0.5 text-[9px] font-bold leading-none text-ui">
                                          軽減税率 {itemTaxRate}%
                                        </span>
                                      )}
                                    </div>
                                    <span className="mt-1 text-[11px] font-medium tabular-nums text-gray-500">
                                      ¥{Number(item.unitPrice || 0).toLocaleString()} x {originalQty}
                                    </span>
                                    {item.lineDiscount && Number(item.lineDiscount.amount || 0) > 0 && (
                                      <span className="mt-1 inline-flex items-center gap-1 text-[11px] font-bold text-red-500">
                                        <Tag size={10} />
                                        <span>
                                          {item.lineDiscount.accountingCategory === 'promo_expense' ? '販促費' : '売上値引'}
                                          {item.lineDiscount.type === 'percent' && Number(item.lineDiscount.value) > 0
                                            ? `（${Number(item.lineDiscount.value)}%）`
                                            : ''}
                                        </span>
                                        <span className="tabular-nums">-¥{Number(item.lineDiscount.amount || 0).toLocaleString()}</span>
                                      </span>
                                    )}
                                    {Array.isArray(item.options) && item.options.length > 0 && (
                                      <span className="mt-1 text-[11px] text-gray-500">
                                        オプション: {item.options.join(' / ')}
                                      </span>
                                    )}
                                  </div>
                                </div>
                                <span className="shrink-0 font-black tabular-nums text-gray-800">
                                  ¥{(Number(item.unitPrice || 0) * originalQty).toLocaleString()}
                                </span>
                              </li>
                            );
                          })}
                        </ul>

                        {Array.isArray(ticket.cancellations) && ticket.cancellations.length > 0 && (
                          <ul className="mt-2 space-y-1.5 border-t border-dashed border-red-200 pt-3">
                            {ticket.cancellations.flatMap((cancellation, ci) =>
                              (cancellation.items || []).map((cItem, ii) => (
                                <li key={`cx-${ci}-${ii}`} className="flex items-start justify-between text-sm text-red-600">
                                  <span className="font-bold leading-tight">
                                    {cItem.name} 取消 {Number(cItem.quantity || 0)}点
                                  </span>
                                  <span className="shrink-0 font-black tabular-nums">
                                    −¥{Number(cItem.amount || 0).toLocaleString()}
                                  </span>
                                </li>
                              ))
                            )}
                          </ul>
                        )}

                        {isCancelled && !isReversalCancel && refundEntries.length > 0 && (
                          <div className="mt-2 rounded-lg border border-dashed border-ui-100 bg-ui-50/40 p-3">
                            <div className="mb-1 text-[10px] font-black uppercase tracking-wider text-ui">返金内訳</div>
                            <ul className="space-y-1">
                              {refundEntries.map(([label, v]) => (
                                <li key={`refund-${label}`} className="flex items-center justify-between text-sm font-bold text-ui">
                                  <span>返金 {label}</span>
                                  <span className="tabular-nums">{refundAmountLabel(v)}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {Array.isArray(ticket.reversalEntries) && ticket.reversalEntries.length > 0 && (
                          <div className="mt-2 rounded-xl border border-dashed border-red-300 bg-red-50/40 p-3">
                            <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-black uppercase tracking-wider text-red-500">
                              <XCircle size={12} />
                              取消・返品（本日のマイナス伝票で計上）
                            </div>
                            <ul className="space-y-1">
                              {ticket.reversalEntries.map((entry, ri) => (
                                <li key={`rev-${ri}`} className="flex items-start justify-between text-sm text-red-600">
                                  <span className="font-bold leading-tight">
                                    {entry.name || '商品'} 取消 {Math.abs(Number(entry.quantity || 0))}点
                                  </span>
                                  <span className="shrink-0 font-black tabular-nums">
                                    −¥{Math.abs(Number(entry.amount || 0)).toLocaleString()}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {methodAdjustments.length > 0 && (
                          <div className="mt-2 rounded-xl border border-dashed border-ui-100 bg-ui-50/40 p-3">
                            <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-black uppercase tracking-wider text-ui">
                              <CreditCard size={12} />
                              支払方法の訂正
                            </div>
                            <ul className="space-y-1">
                              {methodAdjustments.map((adj, ai) => (
                                <li key={`madj-${ai}`} className="flex items-center justify-between text-sm text-ui">
                                  <span className="font-bold leading-tight">
                                    {methodLabelOf(adj.from)} → {methodLabelOf(adj.to)}
                                    {adj.sameDay ? '' : `（${monthDay(adj.businessDate)} 付替え）`}
                                  </span>
                                  <span className="shrink-0 font-black tabular-nums">¥{Number(adj.amount || 0).toLocaleString()}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}

                        <div className="mt-6 space-y-2 border-t-2 border-dashed border-gray-200 pt-4 text-xs font-bold text-gray-500">
                          {(() => {
                            // 使用した割引を個別名で表示。多重クーポン(appliedDiscount.items)は内訳を展開して
                            // 「スタンプカード値引き」「街のクーポン券」等を分けて出す。
                            // 商品ごとのline割引は各商品の下に既出なのでここには含めない。
                            const lines = [];
                            // 同一割引が appliedDiscounts と promoExpenseItems/vouchers の両方に入る取引が
                            // あるため、id(無ければ名前)＋金額で重複を除外して1回だけ表示する。
                            const seen = new Set();
                            // 商品ごとのline割引は各商品の下に既出。settlement側(promoExpenseItems/vouchers)には
                            // line割引の金額が別名で混入することがあるため、区分別に控除して二重表示を防ぐ。
                            const lineByCat = { promo_expense: 0, voucher_payment: 0, sales_discount: 0 };
                            (Array.isArray(ticket.items) ? ticket.items : []).forEach((it) => {
                              const amt = Number(it?.lineDiscount?.amount || 0);
                              if (amt <= 0) return;
                              const c = it.lineDiscount.accountingCategory === 'promo_expense' ? 'promo_expense'
                                : it.lineDiscount.accountingCategory === 'voucher_payment' ? 'voucher_payment' : 'sales_discount';
                              lineByCat[c] += amt;
                            });
                            const push = (name, amount, cat, id) => {
                              let a = Number(amount || 0);
                              if (!name || a <= 0) return;
                              const c = cat === 'promo_expense' ? 'promo_expense'
                                : cat === 'voucher_payment' ? 'voucher_payment' : 'sales_discount';
                              if (lineByCat[c] > 0) {
                                const used = Math.min(lineByCat[c], a);
                                lineByCat[c] -= used;
                                a -= used;
                              }
                              if (a <= 0) return;
                              const key = `${id || name}:${a}`;
                              if (seen.has(key)) return;
                              seen.add(key);
                              lines.push({ name, amount: a, cat });
                            };
                            const addEntry = (d) => {
                              if (Array.isArray(d?.items) && d.items.length > 0) {
                                d.items.forEach((it) => push(it.name, it.amount, it.accountingCategory, it.id));
                              } else {
                                push(d?.name, d?.amount, d?.accountingCategory, d?.id);
                              }
                            };
                            (Array.isArray(ticket.appliedDiscounts) ? ticket.appliedDiscounts : []).forEach(addEntry);
                            (Array.isArray(ticket.promoExpenseItems) ? ticket.promoExpenseItems : []).forEach((d) => push(d.name, d.amount, 'promo_expense', d.id));
                            // 金券/売掛(voucher)は「使った割引/券」の名前が分かるよう小計前に出す。
                            // ただし値引きではなく「お支払い(充当)」なのでマイナス表記にはしない(合計は満額のまま)。
                            (Array.isArray(ticket.vouchers) ? ticket.vouchers : []).forEach((d) => push(d.name, d.amount, 'voucher_payment', d.id));
                            const colorOf = (cat) => (cat === 'promo_expense' ? 'text-gray-900'
                              : cat === 'voucher_payment' ? 'text-ui' : 'text-red-500');
                            return lines.map((line, i) => {
                              const isVoucher = line.cat === 'voucher_payment';
                              return (
                                <div key={`disc-${i}`} className={`flex justify-between pb-1 ${colorOf(line.cat)}`}>
                                  <div className="flex items-center gap-1">
                                    <Tag size={12} />
                                    <span>{line.name}{isVoucher ? '（金券/売掛 充当）' : ''}</span>
                                  </div>
                                  <span className="tabular-nums">{isVoucher ? '' : '-'}¥{line.amount.toLocaleString()}</span>
                                </div>
                              );
                            });
                          })()}
                          <div className="flex justify-between">
                            <span>小計 (税抜)</span>
                            <span className="tabular-nums">¥{Number(ticket.subtotal || 0).toLocaleString()}</span>
                          </div>
                          {Number(ticket.taxAmountReduced || 0) > 0 && (
                            <div className="flex justify-between text-ui/80">
                              <span>消費税 {ticket.taxRates.reducedRate}% (軽減税率)</span>
                              <span className="tabular-nums">¥{Number(ticket.taxAmountReduced || 0).toLocaleString()}</span>
                            </div>
                          )}
                          {Number(ticket.taxAmountStandard || 0) > 0 && (
                            <div className="flex justify-between">
                              <span>消費税 {ticket.taxRates.standardRate}%</span>
                              <span className="tabular-nums">¥{Number(ticket.taxAmountStandard || 0).toLocaleString()}</span>
                            </div>
                          )}
                        </div>

                        <div className="mt-4 flex items-end justify-between border-t-2 border-gray-800 pt-3">
                          <span className="font-black tracking-widest text-gray-800">合計 (税込)</span>
                          <span className="text-xl font-black tabular-nums text-gray-900">
                            ¥{ticketGrossTotal.toLocaleString()}
                          </span>
                        </div>
                        {ticketVoucherAmount > 0 && Number(ticket.totalPrice || 0) > 0 && (
                          <div className="mt-2 flex justify-between text-xs font-bold text-gray-500">
                            <span>お支払い（現金/カード等）</span>
                            <span className="tabular-nums">¥{Number(ticket.totalPrice || 0).toLocaleString()}</span>
                          </div>
                        )}
                        {(() => {
                          // お預かり/おつり。おつりは現金の釣銭＋金券お釣り(額面超過の現金払い戻し)の合算。
                          // 預かり金の保存が無い旧伝票では出さない(receivedAmount保存は2026-07以降の取引)。
                          const isCashTicket = (ticket.paymentMethod || ticket.paymentMethodGroup) === 'cash';
                          const receivedAmount = isCashTicket ? Number(ticket.receivedAmount ?? ticket.paymentAmount ?? 0) : 0;
                          const changeTotal = (isCashTicket ? Number(ticket.changeAmount || 0) : 0)
                            + Math.max(0, Number(ticket.voucherChangeAmount || 0));
                          if (receivedAmount <= 0 && changeTotal <= 0) return null;
                          return (
                            <div className="mt-2 space-y-1 text-xs font-bold text-gray-500">
                              {receivedAmount > 0 && (
                                <div className="flex justify-between">
                                  <span>お預かり（現金）</span>
                                  <span className="tabular-nums">¥{receivedAmount.toLocaleString()}</span>
                                </div>
                              )}
                              <div className="flex justify-between text-ui">
                                <span>おつり{Number(ticket.voucherChangeAmount || 0) > 0 ? '（金券お釣り含む）' : ''}</span>
                                <span className="tabular-nums">¥{changeTotal.toLocaleString()}</span>
                              </div>
                            </div>
                          );
                        })()}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {closeTicketTarget && (
        <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/60 p-6 backdrop-blur-md">
          <div className="w-full max-w-sm rounded-[2rem] border border-red-100 bg-white p-8 text-center shadow-2xl">
            <div className="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-full bg-red-50 text-red-500">
              <LogOut size={34} strokeWidth={2.5} />
            </div>

            <h3 className="text-xl font-black tracking-tight text-gray-900">
              未会計伝票を閉じますか？
            </h3>

            <p className="mt-3 text-sm font-bold leading-relaxed text-gray-500">
              <span className="mb-1 block text-base text-gray-800">
                {getTableDisplayName(closeTicketTarget) || 'テーブル未設定'}
              </span>
              この未会計伝票をキャンセル扱いにして、席を待機中に戻します。
              <br />
              会計済みの伝票には影響しません。
            </p>

            <div className="mt-7 flex gap-3">
              <button
                type="button"
                onClick={closeCloseTicketModal}
                disabled={isClosingTicket}
                className="flex-1 rounded-2xl bg-gray-100 py-4 text-sm font-black text-gray-500 transition-colors hover:bg-gray-200 disabled:opacity-50"
              >
                やめる
              </button>

              <button
                type="button"
                onClick={executeCloseUnpaidTicket}
                disabled={isClosingTicket}
                className="flex-1 rounded-2xl bg-red-500 py-4 text-sm font-black text-white shadow-lg shadow-red-100 transition-colors hover:bg-red-600 disabled:opacity-50"
              >
                閉じる
              </button>
            </div>
          </div>
        </div>
      )}

      {cancelTarget && (
        <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/60 p-6 backdrop-blur-md">
          <div className="flex max-h-[88vh] w-full max-w-md flex-col rounded-[2rem] border border-red-100 bg-white shadow-2xl">
            <div className="flex items-start justify-between gap-3 border-b border-gray-100 p-5">
              <div className="min-w-0">
                <h3 className="text-lg font-black text-gray-900">
                  {isRecheckoutMode ? '取消してカートに戻す' : isReturnMode ? '返品' : '会計の取消'}
                </h3>
                {isRecheckoutMode && (
                  <p className="mt-1.5 text-[11px] font-bold leading-snug text-gray-500">
                    この会計を全額取消して、商品・割引・会員をレジのカートに戻します。直してから会計し直してください。
                  </p>
                )}
                {cancelTargetLocked && (
                  <p className="mt-1.5 rounded-lg bg-amber-50 px-2.5 py-1 text-[11px] font-black leading-snug text-amber-700">
                    締め済みのため本日の「取消」に表示・計上されます。
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={closeCancelModal}
                disabled={isCancelling}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gray-100 text-gray-500 hover:bg-gray-200 disabled:opacity-50"
                aria-label="閉じる"
              >
                <XCircle size={18} />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-5">
              {(cancelTarget.entries || []).map(({ key, txnId, item, maxQty }) => {
                const qty = Number(maxQty ?? (item.quantity || 0)) || 1;
                const sel = Math.min(Math.max(Number(effectiveCancelQty[key] || 0), 0), qty);
                const autoFollowed = isAutoFollowedLine(cancelTarget.entries || [], { txnId, item });
                return (
                  <div key={key} className="flex items-center justify-between gap-3 rounded-xl border border-gray-100 bg-gray-50 p-3">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-black text-gray-800">{item.name || '商品'}</div>
                      <div className="text-xs font-bold text-gray-500">
                        ¥{Number(item.totalPrice || 0).toLocaleString()} / {qty}点
                      </div>
                    </div>
                    {isRecheckoutMode ? (
                      <span className="shrink-0 text-base font-black tabular-nums text-gray-900">{sel}点</span>
                    ) : autoFollowed ? (
                      <span className="shrink-0 text-right text-xs font-bold text-gray-500">
                        {sel > 0 ? `${sel}点（一緒に取消）` : '商品を全部選ぶと一緒に取消'}
                      </span>
                    ) : (
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setCancelQty((prev) => ({ ...prev, [key]: Math.max(sel - 1, 0) }))}
                        className="flex h-8 w-8 items-center justify-center rounded-lg border border-gray-200 bg-white font-black text-gray-600 hover:bg-gray-50"
                      >
                        −
                      </button>
                      <span className="w-7 text-center text-base font-black tabular-nums text-gray-900">{sel}</span>
                      <button
                        type="button"
                        onClick={() => setCancelQty((prev) => ({ ...prev, [key]: Math.min(sel + 1, qty) }))}
                        className="flex h-8 w-8 items-center justify-center rounded-lg border border-gray-200 bg-white font-black text-red-500 hover:bg-red-50"
                      >
                        ＋
                      </button>
                    </div>
                    )}
                  </div>
                );
              })}

              {!isRecheckoutMode && (
              <button
                type="button"
                onClick={selectAllForCancel}
                className={`mt-1 w-full rounded-xl py-2 text-xs font-black ${
                  isReturnMode ? 'bg-gray-100 text-gray-900 hover:bg-gray-100' : 'bg-red-50 text-red-600 hover:bg-red-100'
                }`}
              >
                {isReturnMode ? '全部返品（すべて選択）' : '全額取消（すべて選択）'}
              </button>
              )}

              {isReturnMode && (
                <button
                  type="button"
                  onClick={() => setReturnRestoreStock((prev) => !prev)}
                  className="mt-2 flex w-full items-center justify-between rounded-xl border border-gray-200 px-3 py-2.5 text-sm font-black text-gray-700"
                >
                  <span>在庫を戻す（物販のみ）</span>
                  <span className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${returnRestoreStock ? 'bg-gray-900' : 'bg-gray-300'}`}>
                    <span className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${returnRestoreStock ? 'translate-x-5' : 'translate-x-1'}`} />
                  </span>
                </button>
              )}

              <textarea
                value={cancelReason}
                onChange={(event) => setCancelReason(event.target.value)}
                placeholder={isRecheckoutMode ? '直す理由（任意・「再会計のため」は自動で残ります）' : isReturnMode ? '返品理由（任意）' : '取消理由（任意）'}
                rows={2}
                className="border-2 border-gray-200 bg-white hover:border-gray-300 mt-2 w-full rounded-xl p-2 text-sm font-bold focus:border-red-300 outline-none focus:border-ui"
              />
            </div>

            <div className="border-t border-gray-100 p-5">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-black text-gray-500">
                  {isReturnMode ? 'お客様対応タスク' : '取消タスク'}
                </span>
                <span className="text-[10px] font-bold text-gray-500">
                  {returnTasks.length > 0 ? '完了したらチェック' : ''}
                </span>
              </div>

              {returnTasks.length > 0 ? (
                <div className="mb-3 space-y-2">
                  {returnTasks.map((task) => {
                    const checked = !!taskChecks[task.key];
                    return (
                      <label
                        key={task.key}
                        className={`flex cursor-pointer items-center gap-3 rounded-xl border-2 p-3 transition-colors ${
                          checked ? 'border-gray-200 bg-gray-100' : 'border-gray-100 bg-gray-50 hover:border-gray-200'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(event) => setTaskChecks((prev) => ({ ...prev, [task.key]: event.target.checked }))}
                          className="h-5 w-5 shrink-0 accent-gray-900"
                        />
                        <span className="flex-1 text-sm font-black text-gray-800">{task.label}</span>
                        <span className={`font-mono text-base font-black ${checked ? 'text-gray-900' : 'text-gray-600'}`}>
                          ¥{task.amount.toLocaleString()}
                        </span>
                      </label>
                    );
                  })}
                </div>
              ) : cancelSelectedCount > 0 ? (
                <div className="mb-3 rounded-xl bg-gray-50 p-3 text-xs font-bold text-gray-500">
                  返金・返却の対応はありません（売上の取消のみ）。
                </div>
              ) : null}

              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={closeCancelModal}
                  disabled={isCancelling}
                  className="flex-1 rounded-2xl bg-gray-100 py-4 text-sm font-black text-gray-500 hover:bg-gray-200 disabled:opacity-50"
                >
                  やめる
                </button>
                <button
                  type="button"
                  onClick={() => executeCancellation({ cashRefundAmount: returnTasks.find((task) => task.key === 'cash')?.amount || 0 })}
                  disabled={isCancelling || cancelSelectedCount <= 0 || !allTasksDone}
                  className={`flex-1 rounded-2xl py-4 text-sm font-black text-white shadow-lg transition-colors disabled:cursor-not-allowed disabled:bg-gray-300 disabled:text-gray-500 disabled:shadow-none ${
                    isReturnMode ? 'bg-gray-900 shadow-gray-200 hover:bg-gray-900' : 'bg-red-500 shadow-red-100 hover:bg-red-600'
                  }`}
                >
                  {isCancelling
                    ? (isReturnMode ? '返品処理中...' : '取消処理中...')
                    : (isRecheckoutMode ? '取消してカートに戻す' : isReturnMode ? '返品処理完了' : '取消処理完了')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {undoTarget && (
        <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/60 p-6 backdrop-blur-md">
          <div className="w-full max-w-sm rounded-[2rem] border border-amber-100 bg-white p-6 shadow-2xl">
            <h3 className="text-lg font-black text-gray-900">取消を戻す</h3>
            <p className="mt-1 text-xs font-bold text-gray-500">
              この締め後取消（本日のマイナス伝票）を取り消して、元の会計を戻します。
            </p>
            <div className="mt-4 rounded-xl border border-gray-100 bg-gray-50 p-3">
              <div className="mb-1 text-sm font-black text-gray-800">
                {getTableDisplayName(undoTarget.ticket) || 'テイクアウト'} / ¥{Number(undoTarget.ticket?.totalAmount || 0).toLocaleString()}
              </div>
              <ul className="space-y-0.5">
                {(undoTarget.ticket?.items || []).map((item, i) => (
                  <li key={`undo-${i}`} className="flex justify-between text-xs font-bold text-gray-500">
                    <span>{item.name} × {Number(item.quantity || 0)}</span>
                    <span className="tabular-nums">¥{Number(item.totalPrice || 0).toLocaleString()}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-[11px] font-bold text-amber-600">
                戻すと在庫は再度引き落とされます（売れた状態に戻ります）。
              </p>
            </div>
            <div className="mt-5 flex gap-3">
              <button
                type="button"
                onClick={closeUndoModal}
                disabled={isUndoing}
                className="flex-1 rounded-2xl bg-gray-100 py-4 text-sm font-black text-gray-500 hover:bg-gray-200 disabled:opacity-50"
              >
                やめる
              </button>
              <button
                type="button"
                onClick={executeUndoReversal}
                disabled={isUndoing}
                className="flex-1 rounded-2xl bg-amber-500 py-4 text-sm font-black text-white shadow-lg shadow-amber-100 transition-colors hover:bg-amber-600 disabled:cursor-not-allowed disabled:bg-gray-300"
              >
                {isUndoing ? '戻し処理中...' : '取消を戻す'}
              </button>
            </div>
          </div>
        </div>
      )}

      {methodEditTarget && (
        <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/60 p-6 backdrop-blur-md">
          <div className="flex max-h-[88vh] w-full max-w-md flex-col rounded-[2rem] border border-gray-100 bg-white shadow-2xl">
            <div className="border-b border-gray-100 p-5">
              <h3 className="text-lg font-black text-gray-900">支払方法を修正</h3>
              <p className="mt-1 text-xs font-bold text-gray-500">
                打ち間違えた支払方法を正しい方法に変更します。締め済みの会計は、本日の付替え伝票で振り替えます（過去の売上は変わりません）。
              </p>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
              {methodEditTarget.rows.map((row) => {
                const locked = isDayLocked(row.businessDate, { closings: closingsByDate, today: getJstBusinessDate() });
                const methods = [
                  { key: 'cash', label: '現金' },
                  { key: 'card', label: 'カード' },
                  { key: 'qr', label: 'QR' }
                ];
                return (
                  <div key={row.txnId} className="rounded-xl border border-gray-100 bg-gray-50 p-3">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-xs font-black text-gray-500">
                        支払い {formatShortOrderId(row.txnId)} / ¥{Number(row.amount || 0).toLocaleString()}
                      </span>
                      {locked && (
                        <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-black text-amber-700">締め後→付替え</span>
                      )}
                    </div>
                    {row.isSplit ? (
                      <div className="text-xs font-bold text-gray-500">分割会計のため個別修正は非対応です。</div>
                    ) : (
                      <div className="grid grid-cols-3 gap-2">
                        {methods.map((m) => (
                          <button
                            key={m.key}
                            type="button"
                            onClick={() => setMethodEditChoices((prev) => ({ ...prev, [row.txnId]: m.key }))}
                            className={`rounded-lg py-2 text-sm font-black transition-colors ${
                              methodEditChoices[row.txnId] === m.key
                                ? 'bg-ui text-white'
                                : 'bg-white text-gray-500 ring-1 ring-gray-200 hover:bg-gray-100'
                            }`}
                          >
                            {m.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="border-t border-gray-100 p-5">
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={closeMethodEditModal}
                  disabled={isEditingMethod}
                  className="flex-1 rounded-2xl bg-gray-100 py-4 text-sm font-black text-gray-500 hover:bg-gray-200 disabled:opacity-50"
                >
                  やめる
                </button>
                <button
                  type="button"
                  onClick={executeMethodEdit}
                  disabled={isEditingMethod}
                  className="flex-1 rounded-2xl bg-gray-800 py-4 text-sm font-black text-white shadow-lg transition-colors hover:bg-gray-900 disabled:cursor-not-allowed disabled:bg-gray-300"
                >
                  {isEditingMethod ? '修正中...' : '支払方法を修正'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {searchOpen && (
        <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/60 p-4 backdrop-blur-md">
          <div className="flex max-h-[90vh] w-full max-w-lg flex-col rounded-[2rem] border border-gray-100 bg-white shadow-2xl">
            <div className="flex items-start justify-between gap-3 border-b border-gray-100 p-5">
              <div className="min-w-0">
                <h3 className="flex items-center gap-1.5 text-lg font-black text-gray-900">
                  <Search size={18} /> 履歴検索
                </h3>
                <p className="mt-1 text-xs font-bold text-gray-500">
                  期間とワード（商品名・バーコード・金額・伝票ID）で過去の伝票を探します。
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSearchOpen(false)}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gray-100 text-gray-500 hover:bg-gray-200"
                aria-label="閉じる"
              >
                <XCircle size={18} />
              </button>
            </div>

            <div className="border-b border-gray-100 p-5">
              {/* 対象部門（全体＋各部門）。既定=自部門。 */}
              <div className="mb-3">
                <div className="mb-1 text-[10px] font-black text-gray-500">対象部門</div>
                <div className="flex flex-wrap gap-1">
                  {[{ id: 'all', name: '全体' }, ...departmentOptions].map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => setSearchDepartmentId(d.id)}
                      className={`rounded-lg px-3 py-2 text-xs font-black transition-colors ${
                        searchDepartmentId === d.id ? 'bg-ui text-white' : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
                      }`}
                    >
                      {d.name}
                    </button>
                  ))}
                </div>
              </div>

              {/* 期間: [過去30日] と [日付から〜日付まで] を同サイズで並べ、選択中を青で示す。 */}
              <div className="mb-5 flex items-stretch gap-2">
                {/* 過去30日(既定=青 / 日付指定中はグレー) */}
                <button
                  type="button"
                  onClick={setSearchLast30Days}
                  className={`h-12 flex-1 rounded-xl text-sm font-black transition-colors ${
                    periodMode === 'last30'
                      ? 'bg-ui text-white shadow-sm'
                      : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                  }`}
                >
                  過去30日
                </button>

                {/* 日付指定ブロック(日付から 〜 日付まで)。透明なdate入力をラベルに重ねてクリックで確実に開く。 */}
                <div className={`flex flex-1 items-center gap-1 rounded-xl p-1 ${
                  periodMode === 'custom' ? 'bg-ui' : 'bg-gray-100'
                }`}>
                  <div className="relative flex-1">
                    <button
                      type="button"
                      onClick={() => setSearchPicker('from')}
                      className={`flex h-10 w-full items-center justify-center rounded-lg text-xs font-black ${
                        periodMode === 'custom' ? 'bg-white/15 text-white' : 'text-gray-600'
                      }`}
                    >
                      {periodMode === 'custom' ? shortMD(searchFrom) : '日付から'}
                    </button>
                    {searchPicker === 'from' && (
                      <DatePanel
                        value={periodMode === 'custom' ? searchFrom : ''}
                        max={todayDateValue}
                        onPick={(value) => { setSearchFrom(value); setPeriodMode('custom'); }}
                        onClose={() => setSearchPicker(null)}
                        label="日付から"
                        closeOnOutside
                      />
                    )}
                  </div>
                  <span className={`text-xs font-black ${periodMode === 'custom' ? 'text-white' : 'text-gray-500'}`}>〜</span>
                  <div className="relative flex-1">
                    <button
                      type="button"
                      onClick={() => setSearchPicker('to')}
                      className={`flex h-10 w-full items-center justify-center rounded-lg text-xs font-black ${
                        periodMode === 'custom' ? 'bg-white/15 text-white' : 'text-gray-600'
                      }`}
                    >
                      {periodMode === 'custom' ? shortMD(searchTo) : '日付まで'}
                    </button>
                    {searchPicker === 'to' && (
                      <div className="absolute right-0 top-0">
                        <DatePanel
                          value={periodMode === 'custom' ? searchTo : ''}
                          max={todayDateValue}
                          onPick={(value) => { setSearchTo(value); setPeriodMode('custom'); }}
                          onClose={() => setSearchPicker(null)}
                          label="日付まで"
                          closeOnOutside
                        />
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* ワード（右端にクリアのバツ） */}
              {/* Enter で検索(日本語変換の確定の Enter では検索しない) */}
              <SearchField
                className="mb-3"
                value={searchWord}
                onChange={setSearchWord}
                onSubmit={() => executeHistorySearch()}
                placeholder="商品名・バーコード・金額・伝票ID"
              />

              {/* 支払方法での絞り込みは検索結果(右ペイン)の すべて/現金/カード/QR トグルで行う。 */}

              {/* 割引フィルタ（登録済み割引で絞る） */}
              <div className="mb-3">
                <select
                  value={searchDiscountId}
                  onChange={(e) => setSearchDiscountId(e.target.value)}
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-xl px-3 py-2.5 text-sm font-bold text-gray-800 outline-none focus:border-ui"
                >
                  <option value="all">すべての割引</option>
                  {discountOptions.map((d) => (
                    <option key={d.id} value={d.id}>{d.name}</option>
                  ))}
                </select>
              </div>

              {/* 取消・返品フィルタ */}
              <div className="mb-3 flex gap-1">
                {[
                  { key: 'all', label: 'すべて' },
                  { key: 'cancelled', label: '取消・返品' },
                  { key: 'active', label: '通常' }
                ].map((c) => (
                  <button
                    key={c.key}
                    type="button"
                    onClick={() => setSearchCancelStatus(c.key)}
                    className={`flex-1 rounded-lg py-2 text-xs font-black transition-colors ${
                      searchCancelStatus === c.key ? 'bg-ui text-white' : 'bg-gray-100 text-gray-500 hover:bg-gray-200'
                    }`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>

              {/* リアルタイム件数(押す前に絞り込み結果を確認) */}
              <div className="mb-2 flex items-center justify-center gap-1.5 text-sm font-black text-gray-700">
                {isPreviewLoading ? (
                  <span className="text-gray-500">集計中…</span>
                ) : (
                  <>
                    <span>該当</span>
                    <span className="text-ui">{previewTicketCount}</span>
                    <span>件</span>
                  </>
                )}
              </div>

              <button
                type="button"
                onClick={executeHistorySearch}
                disabled={isPreviewLoading || previewTicketCount === 0}
                className="w-full rounded-xl bg-gray-900 py-3 text-sm font-black text-white shadow-sm transition-colors hover:bg-gray-800 disabled:cursor-not-allowed disabled:bg-gray-300"
              >
                {previewTicketCount > 0 ? `この${previewTicketCount}件を一覧表示` : '一覧表示'}
              </button>
              <p className="mt-2 text-center text-[11px] font-bold text-gray-500">
                期間・ワード・支払方法を変えると件数がリアルタイムに更新されます。
              </p>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};
