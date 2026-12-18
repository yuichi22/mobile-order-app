import { useEffect, useState } from 'react';
import { collection, documentId, getDocs, query, where, Timestamp } from 'firebase/firestore';

import { db } from '../../../../shared/api/firebase/client';
import { toDate } from '../utils/analyticsHelpers';
import { useAnalyticsEmbed } from '../embed/analyticsEmbedContext';

const getItemQuantity = (item) => {
  const quantity = Number(item?.quantity ?? 1);
  return Number.isFinite(quantity) && quantity > 0 ? quantity : 1;
};

const getItemBaseTotal = (item) => {
  const directTotal = Number(item?.totalPrice ?? item?.totalAmount);
  if (Number.isFinite(directTotal) && directTotal > 0) return directTotal;

  const unitPrice = Number(item?.unitPrice || 0) || 0;
  return unitPrice * getItemQuantity(item);
};

const getTransactionOrderWeights = (transaction) => {
  const weights = {};

  if (!Array.isArray(transaction?.items)) return weights;

  transaction.items.forEach((item) => {
    const details = Array.isArray(item?.details) ? item.details : [];

    if (details.length > 0) {
      details.forEach((detail) => {
        const key = String(detail?.key || '');
        const orderId = key.includes('-') ? key.split('-').slice(0, -1).join('-') : '';
        if (!orderId) return;

        const quantity = getItemQuantity(detail);
        const unitPrice = Number(detail?.unitPrice ?? item?.unitPrice ?? 0) || 0;
        weights[orderId] = (weights[orderId] || 0) + (unitPrice * quantity);
      });
      return;
    }

    const orderId =
      String(item?.orderId || item?.sourceOrderId || '').trim();

    if (!orderId) return;

    weights[orderId] = (weights[orderId] || 0) + getItemBaseTotal(item);
  });

  return weights;
};

const getTransactionItemsForOrder = (transaction, orderId) => {
  if (!Array.isArray(transaction?.items)) return [];

  const normalizedOrderId = String(orderId || '').trim();
  if (!normalizedOrderId) return [];

  return transaction.items
    .map((item) => {
      const details = Array.isArray(item?.details)
        ? item.details.filter((detail) => {
            const key = String(detail?.key || '');
            return key.startsWith(`${normalizedOrderId}-`);
          })
        : [];

      if (details.length === 0) {
        const itemOrderId = String(item?.orderId || item?.sourceOrderId || '').trim();
        return itemOrderId === normalizedOrderId ? item : null;
      }

      const quantity = details.reduce((sum, detail) => sum + getItemQuantity(detail), 0);
      const totalPrice = details.reduce((sum, detail) => {
        const detailQuantity = getItemQuantity(detail);
        const detailUnitPrice = Number(detail?.unitPrice ?? item?.unitPrice ?? 0) || 0;
        return sum + (detailUnitPrice * detailQuantity);
      }, 0);

      return {
        ...item,
        details,
        quantity,
        totalPrice
      };
    })
    .filter(Boolean);
};

const allocateTransactionAmountByOrder = (transaction, orderIds) => {
  const normalizedOrderIds = (orderIds || [])
    .map((orderId) => String(orderId || '').trim())
    .filter(Boolean);

  const weights = getTransactionOrderWeights(transaction);
  const transactionTotal = Number(transaction?.totalAmount ?? transaction?.totalPrice ?? 0) || 0;
  const totalWeight = normalizedOrderIds.reduce((sum, orderId) => sum + Number(weights[orderId] || 0), 0);

  if (transactionTotal <= 0 || totalWeight <= 0) {
    return normalizedOrderIds.reduce((acc, orderId) => {
      acc[orderId] = 0;
      return acc;
    }, {});
  }

  let allocated = 0;
  const allocations = {};

  normalizedOrderIds.forEach((orderId, index) => {
    if (index === normalizedOrderIds.length - 1) {
      allocations[orderId] = Math.max(0, transactionTotal - allocated);
      return;
    }

    const amount = Math.round((transactionTotal * Number(weights[orderId] || 0)) / totalWeight);
    allocations[orderId] = amount;
    allocated += amount;
  });

  return allocations;
};


const getLinkedOrderIds = (transaction) => {
  if (!Array.isArray(transaction?.customerSummaries)) return [];

  return [
    ...new Set(
      transaction.customerSummaries
        .flatMap((summary) => Array.isArray(summary?.orderIds) ? summary.orderIds : [])
        .map((orderId) => String(orderId || '').trim())
        .filter(Boolean)
    )
  ];
};

const buildOrderAnalyticsRecord = (order, transaction, allocatedAmount = 0, transactionItems = []) => ({
  id: order.id,
  transactionId: transaction.id,
  sessionId: order.sessionId || transaction.sessionId || '',
  tableId: order.tableId || transaction.tableId || '',
  timestamp:
    (order.paidAt?.toDate ? order.paidAt.toDate() : toDate(order.paidAt)) ||
    (transaction.paidAt?.toDate ? transaction.paidAt.toDate() : toDate(transaction.paidAt)) ||
    (transaction.timestamp?.toDate ? transaction.timestamp.toDate() : toDate(transaction.timestamp)) ||
    (order.timestamp?.toDate ? order.timestamp.toDate() : toDate(order.timestamp)) ||
    new Date(),
  paidAt:
    (order.paidAt?.toDate ? order.paidAt.toDate() : toDate(order.paidAt)) ||
    (transaction.paidAt?.toDate ? transaction.paidAt.toDate() : toDate(transaction.paidAt)) ||
    null,
  // 時間帯・時間軸の集計は「注文時刻(提供時刻)」で行う。会計(paidAt)ではなく注文時刻を使い、
  // 遅い時間にまとめて会計した過去の注文が支払時間帯に誤計上されるのを防ぐ(日計と同一)。
  orderedAt:
    toDate(order.timestamp) ||
    toDate(order.createdAt) ||
    toDate(transaction.timestamp) ||
    toDate(order.paidAt) ||
    toDate(transaction.paidAt) ||
    new Date(),
  totalAmount: Number(allocatedAmount || 0) || 0,
  guestCount: Number(transaction.guestCount || 0) || 0,
  items: Array.isArray(transactionItems) && transactionItems.length > 0
    ? transactionItems
    : Array.isArray(order.items)
      ? order.items
      : []
});

export const useAnalyticsOrders = ({
  storeId,
  period,
  currentDate,
  customRange,
  weeklyBaseDate,
  selectedPeriodId = 'all'
}) => {
  // 読み込み中かどうかは「いま表示している結果がどの条件のものか」で判断する（期間を変えた直後は読み込み中）。
  const requestKey = [
    storeId || '',
    period,
    toDate(currentDate)?.getTime() || 0,
    toDate(customRange?.start)?.getTime() || 0,
    toDate(customRange?.end)?.getTime() || 0,
    toDate(weeklyBaseDate)?.getTime() || 0,
    selectedPeriodId || ''
  ].join('|');
  const [result, setResult] = useState({ key: null, orders: [] });
  const setOrders = (next) => setResult({ key: requestKey, orders: next });
  // 埋め込み(閲覧専用)では取引・EC注文・注文を関数(getEmbedAnalytics)から受け取る。
  const embed = useAnalyticsEmbed();
  const embedLoad = embed?.load || null;

  useEffect(() => {
    if (!storeId) {
      setOrders([]);
      return undefined;
    }

    let isActive = true;

    const loadAnalyticsOrders = async () => {
      let start = toDate(currentDate) || new Date();
      let end = toDate(currentDate) || new Date();

      if (period === 'daily') {
        start.setHours(0, 0, 0, 0);

        end = new Date(start);
        end.setHours(23, 59, 59, 999);
      } else if (period === 'monthly') {
        start.setDate(1);
        start.setHours(0, 0, 0, 0);

        end = new Date(start);
        end.setMonth(end.getMonth() + 1);
        end.setDate(0);
        end.setHours(23, 59, 59, 999);
      } else if (period === 'weekly') {
        end = toDate(weeklyBaseDate || currentDate) || new Date();
        end.setHours(23, 59, 59, 999);

        start = new Date(end);
        start.setDate(start.getDate() - (53 * 7) + 1);
        start.setHours(0, 0, 0, 0);
      } else if (period === 'custom') {
        start = toDate(customRange.start) || new Date();
        start.setHours(0, 0, 0, 0);

        end = toDate(customRange.end) || new Date();
        end.setHours(23, 59, 59, 999);
      }

      const startTimestamp = Timestamp.fromDate(start);
      const endTimestamp = Timestamp.fromDate(end);

      // 埋め込みは1回の呼び出しで取引とEC注文をまとめて受け取る（同じ paidAt の範囲）。
      // 長い期間を1回で頼むと応答が関数の上限（約32MB）を超えて失敗し、0円に見えていた（2026-12-18、HAUS の任意期間）。
      // 14日ずつに分けて3本ずつ並べて受け取り、つなげる。
      let embedRangePromise = null;
      const loadEmbedRange = () => {
        if (!embedRangePromise) {
          const DAY = 86400000;
          const STEP = 14 * DAY;
          const windows = [];
          for (let t = start.getTime(); t <= end.getTime(); t += STEP) {
            windows.push({ start: new Date(t), end: new Date(Math.min(t + STEP - 1, end.getTime())) });
          }
          embedRangePromise = (async () => {
            const parts = new Array(windows.length);
            let next = 0;
            await Promise.all(Array.from({ length: Math.min(3, windows.length) }, async () => {
              while (next < windows.length) {
                const i = next++;
                parts[i] = await embedLoad('transactions', { start: windows[i].start.toISOString(), end: windows[i].end.toISOString() });
              }
            }));
            return {
              transactions: parts.flatMap((part) => part?.transactions || []),
              ecOrders: parts.flatMap((part) => part?.ecOrders || []),
            };
          })();
        }
        return embedRangePromise;
      };
      const fetchTransactionDocs = async () => {
        if (embedLoad) return (await loadEmbedRange()).transactions || [];
        // 取引は paidAt(売上日時) の単一レンジクエリで取得する。会計取引は必ず
        // paidAt を持つ(POSの会計時に serverTimestamp で付与)ため、旧来の timestamp 併用
        // (paidAt 欠落の保険)は不要。クエリを1本にして読み取り量を約半減させる。
        const snapshot = await getDocs(query(
          collection(db, 'stores', storeId, 'transactions'),
          where('paidAt', '>=', startTimestamp),
          where('paidAt', '<=', endTimestamp)
        ));
        return snapshot.docs.map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }));
      };
      const fetchEcOrderDocs = async () => {
        if (embedLoad) return (await loadEmbedRange()).ecOrders || [];
        const snapshot = await getDocs(query(
          collection(db, 'stores', storeId, 'ecOrders'),
          where('paidAt', '>=', startTimestamp),
          where('paidAt', '<=', endTimestamp)
        ));
        return snapshot.docs.map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }));
      };
      const fetchOrderDocsByIds = async (ids) => {
        if (embedLoad) return (await embedLoad('orders', { ids })).orders || [];
        const ordersCollection = collection(db, 'stores', storeId, 'orders');
        const chunks = [];
        for (let i = 0; i < ids.length; i += 30) {
          chunks.push(ids.slice(i, i + 30));
        }
        const orderSnapshots = await Promise.all(
          chunks.map((chunk) => getDocs(query(ordersCollection, where(documentId(), 'in', chunk))))
        );
        return orderSnapshots.flatMap((snapshot) => snapshot.docs.map((orderDoc) => ({ id: orderDoc.id, ...orderDoc.data() })));
      };

      const mapTransactionDoc = ({ id, ...data }) => {

        const paidAt = data.paidAt?.toDate
          ? data.paidAt.toDate()
          : toDate(data.paidAt);

        const timestamp = paidAt ||
          (data.timestamp?.toDate ? data.timestamp.toDate() : toDate(data.timestamp)) ||
          new Date();

        return {
          id,
          ...data,
          timestamp,
          paidAt
        };
      };

      try {
        const transactionDocs = await fetchTransactionDocs();

        if (!isActive) return;

        const fetched = transactionDocs
          .map(mapTransactionDoc)
          .filter((transaction) => transaction.isPaid !== false);

        // ── EC(Shopify)売上を第2ソースとして取得しマージ ──────────────────
        // ecOrders は分析専用コレクション(レジ締め/POS履歴は読まない)。取引と同じ paidAt レンジで
        // 取得し、buildAnalyticsSummary が食える形(totalAmount/items/taxAmount/paidAt)へ正規化する。
        // EC取得の失敗が店頭分析を巻き込まないよう独立 try/catch。空なら店頭数値は現状と完全一致。
        let ecFetched = [];
        try {
          const ecDocs = await fetchEcOrderDocs();
          if (!isActive) return;
          ecFetched = ecDocs
            .map(({ id: ecId, ...data }) => {
              const paidAt = data.paidAt?.toDate ? data.paidAt.toDate() : toDate(data.paidAt);
              // EC売上は返金差引後(ネット)を正とする。ポータル(Core)へ送る
              // salesSync の normalizeEcOrder と同じ基準に揃え、分析とポータルの
              // EC売上が一致するようにする。
              const ecNetTotal = Number(data.totalAmount || 0) - Number(data.totalRefunded || 0);
              return {
                id: ecId,
                ...data,
                totalAmount: ecNetTotal,
                salesChannel: 'shopify',
                timestamp: paidAt || new Date(),
                paidAt,
                orderAnalyticsRecords: []
              };
            })
            .filter((record) => record.isPaid !== false);
        } catch (ecError) {
          console.error('Firestore Error (Analytics EC Orders):', ecError);
          ecFetched = [];
        }

        // 月次・週次・任意期間（かつ提供時間帯フィルタ無し）は、グラフの粒度が日/週/月のため
        // order単位の「時刻」配分が不要。注文の取得を丸ごと省いて表示を高速化する。
        // 集計(buildAnalyticsSummary)は orderAnalyticsRecords が空なら取引レベル
        // (totalAmount/items/取引日時)で同値に集計する。order取得が要るのは日次の
        // 時間帯グラフと、提供時間帯フィルタ(selectedPeriodId)使用時のみ。
        const needsOrderRecords =
          period === 'daily'
          || (Boolean(selectedPeriodId) && String(selectedPeriodId) !== 'all');

        if (!needsOrderRecords) {
          if (isActive) {
            setOrders([
              ...fetched.map((transaction) => ({ ...transaction, orderAnalyticsRecords: [] })),
              ...ecFetched
            ]);
          }
          return;
        }

        // 紐づく注文を一括取得(N+1回避)。全取引の注文IDをまとめ、documentId in の
        // 30件チャンクでバッチ取得する。日次(useDailyTransactions)と同じ最適化で、
        // 月次・週次のように取引が多い期間の往復回数を大幅に削減する。
        const allOrderIds = Array.from(new Set(
          fetched.flatMap((transaction) => getLinkedOrderIds(transaction))
        )).filter(Boolean);

        const orderMap = new Map();
        if (allOrderIds.length > 0) {
          const orderDocs = await fetchOrderDocsByIds(allOrderIds);

          if (!isActive) return;

          orderDocs.forEach((orderDoc) => {
            orderMap.set(orderDoc.id, orderDoc);
          });
        }

        const withOrderAnalyticsRecords = fetched.map((transaction) => {
          const orderIds = getLinkedOrderIds(transaction);

          if (orderIds.length === 0) {
            return { ...transaction, orderAnalyticsRecords: [] };
          }

          const existingOrders = orderIds
            .map((orderId) => orderMap.get(orderId))
            .filter(Boolean);

          const amountByOrderId = allocateTransactionAmountByOrder(
            transaction,
            existingOrders.map((order) => order.id)
          );

          const orderAnalyticsRecords = existingOrders.map((order) => buildOrderAnalyticsRecord(
            order,
            transaction,
            amountByOrderId[order.id] || 0,
            getTransactionItemsForOrder(transaction, order.id)
          ));

          return { ...transaction, orderAnalyticsRecords };
        });

        if (isActive) {
          setOrders([...withOrderAnalyticsRecords, ...ecFetched]);
        }
      } catch (error) {
        console.error('Firestore Error (Analytics Transactions):', error);
        if (isActive) setOrders([]);
      }
    };

    loadAnalyticsOrders();

    return () => {
      isActive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- requestKey は下の値から作る
  }, [storeId, embedLoad, period, currentDate, customRange, weeklyBaseDate, selectedPeriodId]);

  return {
    orders: result.orders,
    loading: Boolean(storeId) && result.key !== requestKey
  };
};