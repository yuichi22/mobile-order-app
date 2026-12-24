// 在高確認・長期在庫の読み込み(在庫1以上の商品と、原価を決めるためのブランド・仕入先・売り場)。
import { collection, getDocs, query, where } from 'firebase/firestore';
import { db } from '../../../shared/api/firebase/client';
import { buildLookupMaps, toMillis } from './inventoryOverview';

// shopify_fulfillment = ネットの発送(2026-12-23〜)、shopify_sync = Shopify の在庫通知で減らした分(〜2026-12-23)。
const NET_SALE_MOVEMENT_TYPES = ['shopify_fulfillment', 'shopify_sync'];

const storeCollectionRef = (storeId, name) => collection(db, 'stores', storeId, name);
const docsOf = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() }));

export const loadInventoryOverviewData = async (storeId) => {
  if (!storeId || typeof storeId !== 'string') throw new Error('invalid storeId');
  const [productsSnap, netMovesSnap, brandsSnap, suppliersSnap, areasSnap, groupsSnap, categoriesSnap] = await Promise.all([
    getDocs(query(storeCollectionRef(storeId, 'products'), where('inventoryQuantity', '>', 0))),
    // ネットで売れた日: 商品に記録が無いので入出庫履歴から取る(長期在庫の「最後に売れた日」に足す)。
    getDocs(query(storeCollectionRef(storeId, 'stockMovements'), where('type', 'in', NET_SALE_MOVEMENT_TYPES))),
    getDocs(storeCollectionRef(storeId, 'brands')),
    getDocs(storeCollectionRef(storeId, 'suppliers')),
    getDocs(storeCollectionRef(storeId, 'productSalesAreas')),
    getDocs(storeCollectionRef(storeId, 'productCategoryGroups')),
    getDocs(storeCollectionRef(storeId, 'productCategories'))
  ]);
  const lastNetSold = new Map();
  netMovesSnap.docs.forEach((d) => {
    const m = d.data();
    if (!(Number(m.quantity) < 0) || !m.productId) return;
    const ms = toMillis(m.createdAt);
    if (ms > (lastNetSold.get(m.productId) || 0)) lastNetSold.set(m.productId, ms);
  });
  return {
    products: docsOf(productsSnap).map((p) => (lastNetSold.has(p.id) ? { ...p, lastShopifySoldAt: lastNetSold.get(p.id) } : p)),
    maps: buildLookupMaps({
      brands: docsOf(brandsSnap),
      suppliers: docsOf(suppliersSnap),
      salesAreas: docsOf(areasSnap),
      categoryGroups: docsOf(groupsSnap),
      categories: docsOf(categoriesSnap)
    }),
    loadedAt: Date.now()
  };
};
