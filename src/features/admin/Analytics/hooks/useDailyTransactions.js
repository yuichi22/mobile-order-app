import { useEffect, useState } from 'react';
import { collection, documentId, getDocs, query, where, Timestamp } from 'firebase/firestore';

import { db } from '../../../../shared/api/firebase/client';

const toStartOfDay = (date) => {
  const next = new Date(date || new Date());
  next.setHours(0, 0, 0, 0);
  return next;
};

const toEndOfDay = (date) => {
  const next = new Date(date || new Date());
  next.setHours(23, 59, 59, 999);
  return next;
};

const toDate = (value) => {
  if (!value) return null;

  if (value?.toDate && typeof value.toDate === 'function') {
    const date = value.toDate();
    return Number.isNaN(date.getTime()) ? null : date;
  }

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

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
    toDate(order.paidAt) ||
    toDate(transaction.paidAt) ||
    toDate(transaction.timestamp) ||
    toDate(order.timestamp) ||
    new Date(),
  // 時間帯別売上は「注文が入った時刻(提供時刻)」で集計する。会計(paidAt)ではなく注文時刻を
  // 使うことで、遅い時間にまとめて会計した過去の注文が支払時間帯に誤計上されるのを防ぐ。
  orderedAt:
    toDate(order.timestamp) ||
    toDate(order.createdAt) ||
    toDate(transaction.timestamp) ||
    toDate(order.paidAt) ||
    toDate(transaction.paidAt) ||
    new Date(),
  paidAt: toDate(order.paidAt) || toDate(transaction.paidAt) || null,
  totalAmount: Number(allocatedAmount || 0) || 0,
  guestCount: Number(transaction.guestCount || 0) || 0,
  items: Array.isArray(transactionItems) && transactionItems.length > 0
    ? transactionItems
    : Array.isArray(order.items)
      ? order.items
      : []
});

// endDate を渡すと targetDate〜endDate の期間（両端の日を含む）で読む。省略時は targetDate の1日。
export const useDailyTransactions = ({ storeId, targetDate, endDate = null }) => {
  const [transactions, setTransactions] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!storeId) {
      setTransactions([]);
      setLoading(false);
      return undefined;
    }

    let isActive = true;
    setLoading(true);

    const start = toStartOfDay(targetDate);
    const end = toEndOfDay(endDate && endDate > start ? endDate : targetDate);
    const startTimestamp = Timestamp.fromDate(start);
    const endTimestamp = Timestamp.fromDate(end);
    const transactionsCollection = collection(db, 'stores', storeId, 'transactions');

    const mapTransactionDoc = (transactionDoc) => {
      const data = transactionDoc.data();

      return {
        id: transactionDoc.id,
        ...data,
        timestamp: toDate(data.paidAt) || toDate(data.timestamp) || null,
        paidAt: toDate(data.paidAt) || null
      };
    };

    const mergeDocsById = (...docLists) => {
      const map = new Map();

      docLists.flat().forEach((docSnap) => {
        if (!docSnap?.id || map.has(docSnap.id)) return;
        map.set(docSnap.id, docSnap);
      });

      return Array.from(map.values());
    };

    const loadTransactions = async () => {
      try {
        const paidAtQuery = query(
          transactionsCollection,
          where('paidAt', '>=', startTimestamp),
          where('paidAt', '<=', endTimestamp)
        );

        const timestampQuery = query(
          transactionsCollection,
          where('timestamp', '>=', startTimestamp),
          where('timestamp', '<=', endTimestamp)
        );

        const [paidAtSnapshot, timestampSnapshot] = await Promise.all([
          getDocs(paidAtQuery),
          getDocs(timestampQuery)
        ]);

        if (!isActive) return;

        const fetched = mergeDocsById(paidAtSnapshot.docs, timestampSnapshot.docs)
          .map(mapTransactionDoc)
          .sort((left, right) => {
            const leftTime =
              left.paidAt?.getTime?.() ||
              left.timestamp?.getTime?.() ||
              0;
            const rightTime =
              right.paidAt?.getTime?.() ||
              right.timestamp?.getTime?.() ||
              0;
            return leftTime - rightTime;
          });

        if (!isActive) return;

        // フェーズ1: 取引本体だけで即時表示する。
        // 売上・支払方法・原価/粗利・割引・税は取引(items)から計算でき、時間帯別も
        // 取引の periodId で暫定集計できる(buildDailyClosingSummary のフォールバック)。
        // 注文(orderAnalyticsRecords)取得を待たずに描画し、遅い回線での体感を改善する。
        setTransactions(fetched.map((transaction) => ({ ...transaction, orderAnalyticsRecords: [] })));
        setLoading(false);

        // フェーズ2: 紐づく注文を背景取得し、時間帯別を「提供/注文時刻ベース」に精緻化する。
        // 注文紐付けが無ければフェーズ1で確定なので、ここで終了する。
        const allOrderIds = Array.from(new Set(
          fetched.flatMap((transaction) => getLinkedOrderIds(transaction))
        )).filter(Boolean);

        if (allOrderIds.length === 0) return;

        const ordersCollection = collection(db, 'stores', storeId, 'orders');
        const chunks = [];
        for (let i = 0; i < allOrderIds.length; i += 30) {
          chunks.push(allOrderIds.slice(i, i + 30));
        }
        const orderSnapshots = await Promise.all(
          chunks.map((chunk) => getDocs(query(ordersCollection, where(documentId(), 'in', chunk))))
        );

        if (!isActive) return;

        const orderMap = new Map();
        orderSnapshots.forEach((snapshot) => {
          snapshot.forEach((orderDoc) => {
            orderMap.set(orderDoc.id, { id: orderDoc.id, ...orderDoc.data() });
          });
        });

        const transactionsWithOrders = fetched.map((transaction) => {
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

        if (!isActive) return;

        setTransactions(transactionsWithOrders);
      } catch (error) {
        console.error('Firestore Error (DailyTransactions):', error);
        if (isActive) {
          setTransactions([]);
          setLoading(false);
        }
      }
    };

    loadTransactions();

    return () => {
      isActive = false;
    };
  }, [storeId, targetDate, endDate]);

  return { transactions, loading };
};
