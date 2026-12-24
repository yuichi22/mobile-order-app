import React from 'react';
import { Plus, Utensils } from 'lucide-react';

import { getAllergenLabel } from '../../../shared/constants/menuMetadata';
import { resolvePhotoLabelStyle } from '../../../shared/constants/photoLabelColors';

const getPhotoLabelClassName = (labelSize = 'md') => {
  const sizeMap = {
    sm: 'max-w-[74%] rounded-br-xl pl-[15px] pr-2.5 py-1 text-[9px]',
    md: 'max-w-[72%] rounded-br-2xl pl-[22px] pr-3.5 py-1.5 text-[10px]',
    wide: 'max-w-[74%] rounded-br-[1.05rem] pl-[22px] pr-4 py-2 text-[11px]',
    lg: 'max-w-[76%] rounded-br-[1.1rem] pl-[22px] pr-4 py-2 text-[11px]'
  };

  return sizeMap[labelSize] || sizeMap.md;
};

const MenuImage = ({
  src,
  alt,
  isSoldOut,
  labelText,
  labelColor,
  labelSize = 'md',
  className,
  themeColor
}) => (
  <div className={`relative overflow-hidden bg-gray-50 ${className}`}>
    {src ? (
      <img
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        className="h-full w-full object-cover"
      />
    ) : (
      <div className="flex h-full w-full items-center justify-center text-gray-200">
        <Utensils
          size={className.includes('h-56') || className.includes('h-[340px]') ? 40 : 24}
          strokeWidth={1.5}
        />
      </div>
    )}

    {labelText && (
      <div
        className={`absolute left-0 top-0 z-20 font-black tracking-[0.08em] shadow-sm ${getPhotoLabelClassName(labelSize)}`}
        style={resolvePhotoLabelStyle(labelColor, themeColor)}
      >
        <span className="block truncate">
          {labelText}
        </span>
      </div>
    )}

    {isSoldOut && (
      <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/50">
        <span className="rounded-full bg-white/95 px-3 py-1 text-[10px] font-black uppercase tracking-[0.16em] text-gray-900 shadow-sm">
          SOLD OUT
        </span>
      </div>
    )}
  </div>
);

const AllergenChips = ({ allergens = [] }) => {
  const labels = allergens
    .map((allergenId) => getAllergenLabel(allergenId))
    .filter(Boolean);

  if (!labels.length) return null;

  return (
    <div className="mt-2 max-w-full">
      <div className="inline-flex max-w-full items-center overflow-hidden rounded-full border border-amber-200 bg-amber-50 px-2.5 py-1 text-[10px] font-black leading-none text-amber-700 shadow-sm">
        <span className="mr-1.5 shrink-0 text-amber-500">アレルギー</span>
        <span className="min-w-0 truncate">
          {labels.join('｜')}
        </span>
      </div>
    </div>
  );
};

// 写真の上に乗る追加ボタンは、半透明の白に黒の「＋」(店のテーマ色は使わない)。料理写真を主役にするため(2026-10-08)。
// ⚠背景ぼかし(backdrop-blur)は使わない。商品の数だけスクロール中に毎フレーム再計算され、iPhone でスクロールが重くなった(2026-10-24)。
// カード全体のタップは確認シートを開くだけ。このボタンだけが「すぐカートに入れる」。
// 店のテーマ色は「カートに追加」「追加注文」など大きい増やすボタン側に残す。
const OrderButton = ({ onClick, disabled, size = 'md' }) => {
  const sizeClasses = {
    sm: 'h-11 w-11',
    md: 'h-12 w-12',
    lg: 'h-12 w-12'
  };

  const iconSizeMap = {
    sm: 18,
    md: 20,
    lg: 22
  };

  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        onClick?.();
      }}
      disabled={disabled}
      className={`${sizeClasses[size]} flex shrink-0 items-center justify-center rounded-full font-black leading-none transition-all active:scale-90 ${
        disabled
          ? 'bg-gray-100 text-gray-300 ring-1 ring-[rgba(15,23,42,0.06)]'
          : 'bg-white/90 text-gray-900 shadow-[0_2px_8px_rgba(15,23,42,0.12)] ring-1 ring-white/50'
      }`}
      aria-label="カートに追加"
      title="カートに追加"
    >
      <Plus size={iconSizeMap[size] || 20} strokeWidth={2.5} />
    </button>
  );
};

const MetaChips = ({ item }) => {
  const chips = [];

  if (item.allowsTakeout === false) {
    chips.push({
      key: 'eat-in',
      label: '店内のみ',
      className: 'bg-slate-100 text-slate-500'
    });
  }

  if (Number(item.orderLimitPerOrder) > 0) {
    chips.push({
      key: 'limit',
      label: `1回 ${Number(item.orderLimitPerOrder)} 点まで`,
      className: 'bg-slate-100 text-slate-500'
    });
  }

  const hasRemainingQuantity =
    item.remainingQuantity !== null
    && item.remainingQuantity !== undefined
    && item.remainingQuantity !== ''
    && Number.isFinite(Number(item.remainingQuantity));

  if (!item.isSoldOut && hasRemainingQuantity) {
    chips.push({
      key: 'remaining',
      label: Number(item.remainingQuantity) > 0
        ? `残り ${Number(item.remainingQuantity)} 点`
        : '売り切れ',
      className: Number(item.remainingQuantity) > 0
        ? 'bg-[#D9C08A]/20 text-[#8A6D2F]'
        : 'bg-gray-100 text-gray-500'
    });
  }

  if (!chips.length) return null;

  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {chips.slice(0, 2).map((chip) => (
        <span
          key={chip.key}
          className={`inline-flex items-center rounded-full px-2 py-0.5 text-[9px] font-bold ${chip.className}`}
        >
          {chip.label}
        </span>
      ))}
    </div>
  );
};

const PriceDisplay = ({ item, className = '', labelSize = 'md', priceMode = 'normal', priceModeResolver = null, displayPriceResolver = null }) => {
  const labelClassName = labelSize === 'sm'
    ? 'text-[9px]'
    : 'text-[10px]';

  const resolvedPriceMode = typeof priceModeResolver === 'function' ? priceModeResolver(item) : priceMode;
  const resolvedDisplay = typeof displayPriceResolver === 'function' ? displayPriceResolver(item) : null;
  const { price, label, includedText } = resolvedDisplay || resolveDisplayPrice(item, resolvedPriceMode);

  // 「代金をいただかない（セット・コース料金に含む）」ステップの商品は ¥0 ではなく文言を出す
  if (includedText) {
    return (
      <span className={`inline-flex items-baseline font-black tracking-tight text-gray-900 ${className}`}>
        <span className="text-[0.8em] leading-tight">{includedText}</span>
      </span>
    );
  }

  return (
    <span className={`inline-flex items-baseline gap-1.5 font-black tracking-tight text-gray-900 ${className}`}>
      {label && (
        <span className={`${labelClassName} relative -top-[1px] font-black tracking-normal text-gray-500`}>
          {label}
        </span>
      )}
      <span>
        ¥{Number(price || 0).toLocaleString()}
      </span>
    </span>
  );
};

const resolveDisplayPrice = (item, priceMode = 'normal') => {
  if (priceMode === 'crossSell' && Number(item.crossSellPrice) > 0) {
    return {
      price: Number(item.crossSellPrice),
      label: item.crossSellPriceLabelText || 'セット価格'
    };
  }

  return {
    price: Number(item.price || 0),
    label: item.priceLabelText || ''
  };
};


// カード全体のタップ: 確認シート(数量・オプション・カートに追加)を開く。
// ⚠すぐカートに入れない(写真を見ようと触れただけで入る誤タップを防ぐ)。売り切れ・受付停止中は反応しない。
const getCardTapProps = (item, onOpen, orderingDisabled) => {
  if (!onOpen || item.isSoldOut || orderingDisabled) return {};
  return {
    role: 'button',
    tabIndex: 0,
    onClick: () => onOpen(item),
    onKeyDown: (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onOpen(item);
      }
    },
    'aria-label': `${item.name || '商品'}を選ぶ`
  };
};

const WideCard = ({ item, onAdd, onOpen, orderingDisabled, priceMode, priceModeResolver, displayPriceResolver, customerThemeColor }) => (
  <div
    {...getCardTapProps(item, onOpen, orderingDisabled)}
    className={`flex flex-col overflow-hidden rounded-3xl bg-white shadow-[0_8px_28px_rgba(15,23,42,0.06)] animate-in fade-in duration-500 ${
      item.isSoldOut ? 'opacity-70 grayscale' : ''
    }`}
  >
    <div className="relative">
<MenuImage
  src={item.image}
  alt={item.name || 'メニュー画像'}
  isSoldOut={item.isSoldOut}
  labelText={item.photoLabelText}
  labelColor={item.photoLabelColor}
  themeColor={customerThemeColor}
  labelSize="wide"
  className="h-56 w-full"
/>

      <div className="absolute bottom-4 right-4 z-20">
        <OrderButton
          onClick={() => onAdd(item)}
          size="md"
          disabled={item.isSoldOut || orderingDisabled}
        />
      </div>
    </div>

    <div className="px-5 pb-5 pt-4">
      <div className="flex items-start justify-between gap-4">
        <h3 className="min-w-0 flex-1 whitespace-pre-line line-clamp-2 text-[15px] font-black leading-snug tracking-tight text-gray-900">
          {item.name || 'メニュー名'}
        </h3>

<PriceDisplay
  item={item}
  priceMode={priceMode}
  priceModeResolver={priceModeResolver}
  displayPriceResolver={displayPriceResolver}
  className="shrink-0 text-lg leading-tight"
/>
      </div>

      {item.description && (
        <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-gray-500">
          {item.description}
        </p>
      )}

      <MetaChips item={item} />
      <AllergenChips allergens={item.allergens || []} />
    </div>
  </div>
);

const ListCard = ({ item, onAdd, onOpen, orderingDisabled, priceMode, priceModeResolver, displayPriceResolver, customerThemeColor }) => (
  <div
    {...getCardTapProps(item, onOpen, orderingDisabled)}
    className={`flex items-center gap-4 rounded-3xl bg-white p-3 shadow-[0_4px_18px_rgba(15,23,42,0.05)] animate-in fade-in duration-300 ${
      item.isSoldOut ? 'opacity-60' : ''
    }`}
  >
<MenuImage
  src={item.image}
  alt={item.name || 'メニュー画像'}
  isSoldOut={item.isSoldOut}
  labelText={item.photoLabelText}
  labelColor={item.photoLabelColor}
  themeColor={customerThemeColor}
  labelSize="sm"
  className="h-[104px] w-[104px] shrink-0 rounded-xl"
/>

    <div className="min-w-0 flex-grow">
      <h3 className="whitespace-pre-line line-clamp-2 text-sm font-black leading-snug tracking-tight text-gray-900">
        {item.name || 'メニュー名'}
      </h3>

      {item.description && (
        <p className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-gray-500">
          {item.description}
        </p>
      )}

      <MetaChips item={item} />

      <div className="mt-3 flex items-center justify-between gap-3">
<PriceDisplay
  item={item}
  priceMode={priceMode}
  priceModeResolver={priceModeResolver}
  displayPriceResolver={displayPriceResolver}
  className="text-lg"
/>

        <OrderButton
          onClick={() => onAdd(item)}
          size="md"
          disabled={item.isSoldOut || orderingDisabled}
        />
      </div>
    </div>
  </div>
);

const GridCard = ({ item, onAdd, onOpen, orderingDisabled, priceMode, priceModeResolver, displayPriceResolver, customerThemeColor }) => (
  <div
    {...getCardTapProps(item, onOpen, orderingDisabled)}
    className={`flex h-full flex-col overflow-hidden rounded-3xl bg-white shadow-[0_4px_16px_rgba(15,23,42,0.05)] animate-in fade-in duration-300 ${
      item.isSoldOut ? 'opacity-60' : ''
    }`}
  >
    <div className="relative">
      <MenuImage
        src={item.image}
        alt={item.name || 'メニュー画像'}
        isSoldOut={item.isSoldOut}
        labelText={item.photoLabelText}
        labelColor={item.photoLabelColor}
  themeColor={customerThemeColor}
        labelSize="sm"
        className="aspect-square w-full"
      />

      <div className="absolute bottom-3 right-3 z-20">
        <OrderButton
          onClick={() => onAdd(item)}
          size="sm"
          disabled={item.isSoldOut || orderingDisabled}
        />
      </div>
    </div>

    <div className="flex flex-grow flex-col px-3.5 pb-4 pt-3.5">
      <h3 className="whitespace-pre-line line-clamp-2 text-[13px] font-black leading-snug tracking-tight text-gray-900">
        {item.name || 'メニュー名'}
      </h3>

      {item.description && (
        <p className="mt-1.5 line-clamp-1 text-[10px] leading-relaxed text-gray-500">
          {item.description}
        </p>
      )}

      <MetaChips item={item} />
      <AllergenChips allergens={item.allergens || []} />

      <div className="mt-auto flex justify-end pt-2">
<PriceDisplay
  item={item}
  priceMode={priceMode}
  priceModeResolver={priceModeResolver}
  displayPriceResolver={displayPriceResolver}
  labelSize="sm"
  className="text-[16px] leading-tight"
/>
      </div>
    </div>
  </div>
);

const LimitedCard = ({ item, onAdd, onOpen, orderingDisabled, priceMode, priceModeResolver, displayPriceResolver, customerThemeColor }) => (
  <div
    {...getCardTapProps(item, onOpen, orderingDisabled)}
    className={`overflow-hidden rounded-3xl bg-white shadow-[0_10px_34px_rgba(15,23,42,0.08)] animate-in fade-in duration-500 ${
      item.isSoldOut ? 'opacity-70 grayscale' : ''
    }`}
  >
    <div className="relative">
      <MenuImage
        src={item.image}
        alt={item.name || 'メニュー画像'}
        isSoldOut={item.isSoldOut}
        labelText={item.photoLabelText}
        labelColor={item.photoLabelColor}
  themeColor={customerThemeColor}
        labelSize="lg"
        className="h-[340px] w-full"
      />

      <div className="absolute bottom-4 right-4 z-20">
        <OrderButton
          onClick={() => onAdd(item)}
          size="lg"
          disabled={item.isSoldOut || orderingDisabled}
        />
      </div>
    </div>

    <div className="px-5 pb-5 pt-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h3 className="whitespace-pre-line line-clamp-2 text-lg font-black leading-snug tracking-tight text-gray-900">
            {item.name || 'メニュー名'}
          </h3>

          {item.description && (
            <p className="mt-2 line-clamp-3 text-sm leading-relaxed text-gray-500">
              {item.description}
            </p>
          )}
        </div>

<PriceDisplay
  item={item}
  priceMode={priceMode}
  priceModeResolver={priceModeResolver}
  displayPriceResolver={displayPriceResolver}
  className="shrink-0 text-xl leading-tight"
/>
      </div>

      <MetaChips item={item} />
      <AllergenChips allergens={item.allergens || []} />
    </div>
  </div>
);

const MenuLayoutRenderer = ({
  layoutMode = 'grid',
  items = [],
  onAdd,
  onOpen,
  orderingDisabled = false,
  priceMode = 'normal',
  priceModeResolver = null,
  displayPriceResolver = null,
  customerThemeColor = ''
}) => {
  if (!items || items.length === 0) {
    return <div className="py-10 text-center text-gray-500">メニューがありません。</div>;
  }

  const configs = {
    wide: { container: 'flex flex-col gap-8', Component: WideCard },
    list: { container: 'flex flex-col gap-3.5', Component: ListCard },
    grid: { container: 'grid grid-cols-2 gap-3.5', Component: GridCard },
    limited: { container: 'flex flex-col gap-5', Component: LimitedCard }
  };

  const { container, Component } = configs[layoutMode] || configs.grid;

  return (
    <div className={`animate-in slide-in-from-bottom-4 p-4 pb-32 fade-in duration-700 ${container}`}>
      {items.map((item) => (
<Component
  key={item.id}
  item={item}
  onAdd={onAdd}
  onOpen={onOpen}
  orderingDisabled={orderingDisabled}
  priceMode={priceMode}
  priceModeResolver={priceModeResolver}
  displayPriceResolver={displayPriceResolver}
  customerThemeColor={customerThemeColor}
/>
      ))}
    </div>
  );
};

export default MenuLayoutRenderer;