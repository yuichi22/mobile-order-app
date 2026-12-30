import React, { useEffect, useMemo, useState } from 'react';
import { ChangesBar } from './SaveControls';
import SettingsCard from './SettingsCard';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';
import {
  ChevronDown,
  ChevronUp,
  GitBranch,
  Layers3,
  Plus,
  Save,
  Settings2,
  Sparkles,
  Trash2
} from 'lucide-react';

import { db } from '../../../../shared/api/firebase/client';
import LoadingSpinner from '../../../../shared/components/feedback/LoadingSpinner';
import {
  DEFAULT_INCLUDED_LABEL,
  INCLUDED_LABEL_PRESETS
} from '../../../../shared/utils/crossSellIncluded';

const createId = (prefix) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

const VISIBILITY_OPTIONS = [
  {
    value: 'always',
    label: '通常表示',
    description: '通常のカテゴリータブに表示します'
  },
  {
    value: 'crossSellOnly',
    label: 'クロスセル時のみ',
    description: '通常時は非表示、クロスセル提案中だけ表示します'
  },
  {
    value: 'hidden',
    label: '非表示',
    description: '顧客画面には表示しません'
  }
];

const STEP_TYPE_OPTIONS = [
  { value: 'category', label: 'カテゴリー' },
  { value: 'group', label: 'グループ' },
  { value: 'items', label: '商品を指定' }
];

const normalizeStepType = (type) => (
  type === 'group' || type === 'items' ? type : 'category'
);

// 「商品を指定」ステップの1品。included=代金をいただかない、price=セット価格（円）。
const normalizeStepItemEntry = (entry) => ({
  id: String(entry?.id || ''),
  name: String(entry?.name || ''),
  categoryId: String(entry?.categoryId || ''),
  included: entry?.included === true,
  price: Number.isFinite(Number(entry?.price)) ? Math.max(Math.round(Number(entry.price)), 0) : 0
});

const getCategoryName = (categories, categoryId) => (
  categories.find((category) => String(category.id) === String(categoryId))?.name || categoryId || '未設定'
);

const getGroupName = (groups, groupId) => (
  groups.find((group) => String(group.id) === String(groupId))?.name || groupId || '未設定'
);

const normalizeArray = (value) => (Array.isArray(value) ? value : []);

const createBlankGroup = () => ({
  id: createId('group'),
  name: '',
  categoryIds: []
});

const createBlankStep = () => ({
  id: createId('step'),
  type: 'category',
  categoryId: '',
  groupId: '',
  items: [],
  title: '',
  description: '',
  skipLabel: 'おすすめを閉じる',
  skipMode: 'skip',
  backLabel: '',
  includedInPrice: false,
  includedLabel: DEFAULT_INCLUDED_LABEL
});

const createBlankFlow = () => ({
  id: createId('flow'),
  enabled: true,
  name: '',
  triggerType: 'category',
  triggerCategoryId: '',
  triggerGroupId: '',
  serviceTimingEnabled: false,
  steps: [createBlankStep()]
});

const normalizeFlowForForm = (flow) => {
  const hasGroupTrigger = Boolean(flow?.triggerGroupId);

  return {
    id: flow?.id || createId('flow'),
    enabled: flow?.enabled !== false,
    name: flow?.name || '',
    triggerType: hasGroupTrigger ? 'group' : 'category',
    triggerCategoryId: flow?.triggerCategoryId || '',
    triggerGroupId: flow?.triggerGroupId || '',
    serviceTimingEnabled: flow?.serviceTimingEnabled === true,
    costInTrigger: flow?.costInTrigger === true,
    steps: normalizeArray(flow?.steps).length > 0
      ? normalizeArray(flow.steps).map((step) => ({
          id: step?.id || createId('step'),
          type: normalizeStepType(step?.type),
          categoryId: step?.categoryId || '',
          groupId: step?.groupId || '',
          items: normalizeArray(step?.items).map(normalizeStepItemEntry).filter((entry) => entry.id),
          title: step?.title || '',
          description: step?.description || '',
          skipLabel: step?.skipLabel || 'おすすめを閉じる',
          skipMode: step?.skipMode === 'backOnly' ? 'backOnly' : 'skip',
          backLabel: step?.backLabel || '',
          includedInPrice: step?.includedInPrice === true,
          includedLabel: step?.includedLabel || DEFAULT_INCLUDED_LABEL
        }))
      : [createBlankStep()]
  };
};

const prepareFlowForSave = (flow) => {
  const cleanSteps = normalizeArray(flow.steps)
    .map((step) => ({
      id: step.id || createId('step'),
      type: normalizeStepType(step.type),
      ...(step.type === 'group'
        ? { groupId: step.groupId || '' }
        : step.type === 'items'
          ? { items: normalizeArray(step.items).map(normalizeStepItemEntry).filter((entry) => entry.id) }
          : { categoryId: step.categoryId || '' }),
      ...(step.title ? { title: step.title } : {}),
      ...(step.description ? { description: step.description } : {}),
      skipLabel: step.skipLabel || 'おすすめを閉じる',
      skipMode: step.skipMode === 'backOnly' ? 'backOnly' : 'skip',
      ...(step.backLabel ? { backLabel: step.backLabel } : {}),
      includedInPrice: step.type !== 'items' && step.includedInPrice === true,
      ...(step.includedInPrice === true || (step.type === 'items' && normalizeArray(step.items).some((entry) => entry?.included))
        ? { includedLabel: String(step.includedLabel || '').trim() || DEFAULT_INCLUDED_LABEL }
        : {})
    }))
    .filter((step) => (
      step.type === 'group'
        ? Boolean(step.groupId)
        : step.type === 'items'
          ? step.items.length > 0
          : Boolean(step.categoryId)
    ));

  return {
    id: flow.id || createId('flow'),
    enabled: flow.enabled !== false,
    ...(flow.name ? { name: flow.name } : {}),
    ...(flow.triggerType === 'group'
      ? { triggerGroupId: flow.triggerGroupId || '' }
      : { triggerCategoryId: flow.triggerCategoryId || '' }),
    serviceTimingEnabled: flow.serviceTimingEnabled === true,
    // 原価はきっかけの商品にまとめる: このフローで入った0円の商品（セットの中身）は原価0で記録する
    costInTrigger: flow.costInTrigger === true,
    steps: cleanSteps
  };
};

const CategoryVisibilityEditor = ({
  categories,
  visibilityDraft,
  setVisibilityDraft
}) => {
  if (categories.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-gray-200 bg-gray-50 p-6 text-center text-sm font-bold text-gray-500">
        カテゴリーがまだありません
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {categories.map((category) => {
        const currentValue = visibilityDraft[category.id] || category.customerTabVisibility || 'always';

        return (
          <div
            key={category.id}
            className="rounded-2xl border border-gray-100 bg-white p-4 shadow-sm"
          >
            <div className="mb-3 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-black text-gray-800">
                  {category.name || category.id}
                </p>
                <p className="mt-1 text-xs font-bold text-gray-500">
                  ID: {category.id}
                </p>
              </div>

              <span className="rounded-full bg-gray-100 px-2.5 py-1 text-[10px] font-black text-gray-500">
                {VISIBILITY_OPTIONS.find((option) => option.value === currentValue)?.label || '通常表示'}
              </span>
            </div>

            <div className="grid grid-cols-3 gap-2">
              {VISIBILITY_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => {
                    setVisibilityDraft((previous) => ({
                      ...previous,
                      [category.id]: option.value
                    }));
                  }}
                  className={`rounded-xl border px-3 py-2 text-left transition-all ${
                    currentValue === option.value
                      ? 'border-ui bg-ui-50 text-ui ring-2 ring-ui-100'
                      : 'border-gray-100 bg-gray-50 text-gray-500 hover:bg-gray-100'
                  }`}
                >
                  <div className="text-xs font-black">
                    {option.label}
                  </div>
                  <div className="mt-1 text-[10px] font-bold leading-relaxed opacity-70">
                    {option.description}
                  </div>
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
};

const GroupEditor = ({
  groups,
  setGroups,
  categories
}) => {
  const addGroup = () => {
    setGroups((previous) => [...previous, createBlankGroup()]);
  };

  const updateGroup = (groupId, updater) => {
    setGroups((previous) => previous.map((group) => (
      group.id === groupId ? updater(group) : group
    )));
  };

  const removeGroup = (groupId) => {
    setGroups((previous) => previous.filter((group) => group.id !== groupId));
  };

  const toggleCategory = (groupId, categoryId) => {
    updateGroup(groupId, (group) => {
      const currentIds = normalizeArray(group.categoryIds).map(String);
      const targetId = String(categoryId);
      const nextIds = currentIds.includes(targetId)
        ? currentIds.filter((id) => id !== targetId)
        : [...currentIds, targetId];

      return {
        ...group,
        categoryIds: nextIds
      };
    });
  };

  return (
    <div className="space-y-4">
      {groups.map((group, index) => {
        const selectedIds = normalizeArray(group.categoryIds).map(String);

        return (
          <div
            key={group.id}
            className="rounded-[1.75rem] border border-gray-200 bg-white p-5 shadow-sm"
          >
            <div className="mb-3 flex justify-end">
              <button
                type="button"
                onClick={() => removeGroup(group.id)}
                className="rounded-xl bg-red-50 p-2 text-red-500 transition-colors hover:bg-red-100"
                aria-label="グループを削除"
              >
                <Trash2 size={16} />
              </button>
            </div>

            <label className="mb-4 block">
              <span className="mb-1 block text-xs font-black text-gray-500">
                グループ名
              </span>
              <input
                value={group.name}
                onChange={(event) => {
                  updateGroup(group.id, (current) => ({
                    ...current,
                    name: event.target.value
                  }));
                }}
                placeholder="例：ドリンク"
                className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-2xl px-4 py-3 text-sm font-bold transition-colors outline-none focus:border-ui"
              />
              <span className="mt-1 block text-[11px] font-bold text-gray-500">
                顧客画面では「ドリンクはいかがですか？」のように使われます。
              </span>
            </label>

            <div>
              <div className="mb-2 text-xs font-black text-gray-500">
                対象カテゴリー
              </div>

              <div className="grid grid-cols-2 gap-2">
                {categories.map((category) => {
                  const checked = selectedIds.includes(String(category.id));

                  return (
                    <button
                      key={category.id}
                      type="button"
                      onClick={() => toggleCategory(group.id, category.id)}
                      className={`rounded-2xl border px-3 py-3 text-left transition-all ${
                        checked
                          ? 'border-ui bg-ui-50 text-ui ring-2 ring-ui-100'
                          : 'border-gray-100 bg-gray-50 text-gray-500 hover:bg-gray-100'
                      }`}
                    >
                      <div className="truncate text-sm font-black">
                        {category.name || category.id}
                      </div>
                      <div className="mt-1 truncate text-[10px] font-bold opacity-70">
                        {category.id}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        );
      })}

      <button
        type="button"
        onClick={addGroup}
        className="flex h-14 w-full items-center justify-center gap-2 rounded-2xl border border-dashed border-gray-200 bg-gray-100 text-sm font-black text-gray-900 transition-colors hover:bg-gray-100"
      >
        <Plus size={18} />
        グループを追加
      </button>
    </div>
  );
};

// 種類「商品を指定」のステップで、商品を1品ずつ選び、品ごとに
// 「代金をいただかない（0円）」か「価格（セット価格）」を決める。
// 商品のカテゴリーは問わないので、0円の複製商品を専用カテゴリーに作らなくてよい。
// 候補は顧客画面に表示中の商品だけ。「非表示の商品も出す」で非表示の商品も選べる（このステップの中だけお客様に出る）。
const StepItemsEditor = ({
  step,
  menuItems,
  categories,
  onChange,
  onChangeLabel
}) => {
  const [pickerCategoryId, setPickerCategoryId] = useState('');
  const [keyword, setKeyword] = useState('');
  const [includeHidden, setIncludeHidden] = useState(false);

  const entries = normalizeArray(step.items);
  const selectedIds = new Set(entries.map((entry) => String(entry.id)));
  const menuById = useMemo(() => (
    Object.fromEntries(normalizeArray(menuItems).map((item) => [String(item.id), item]))
  ), [menuItems]);

  const candidates = useMemo(() => {
    const normalizedKeyword = keyword.trim().toLowerCase();
    return normalizeArray(menuItems)
      .filter((item) => includeHidden || (item.customerVisibility || 'visible') !== 'hidden')
      .filter((item) => !pickerCategoryId || String(item.category || item.categoryId || '') === pickerCategoryId)
      .filter((item) => !normalizedKeyword || String(item.name || '').toLowerCase().includes(normalizedKeyword))
      .slice(0, 60);
  }, [includeHidden, keyword, menuItems, pickerCategoryId]);

  const hasIncluded = entries.some((entry) => entry.included);

  const updateEntry = (entryId, patch) => {
    onChange(entries.map((entry) => (
      String(entry.id) === String(entryId) ? { ...entry, ...patch } : entry
    )));
  };

  const moveEntry = (index, delta) => {
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= entries.length) return;
    const next = [...entries];
    const [moved] = next.splice(index, 1);
    next.splice(nextIndex, 0, moved);
    onChange(next);
  };

  const addItem = (item) => {
    if (selectedIds.has(String(item.id))) return;
    const defaultPrice = Number.isFinite(Number(item.crossSellPrice)) && item.crossSellPrice !== null && item.crossSellPrice !== ''
      ? Number(item.crossSellPrice)
      : Number(item.price || 0);
    onChange([
      ...entries,
      {
        id: String(item.id),
        name: item.name || '',
        categoryId: String(item.category || item.categoryId || ''),
        included: true,
        price: defaultPrice
      }
    ]);
  };

  return (
    <div className="mt-3 space-y-3 rounded-2xl border-2 border-gray-200 bg-white p-4">
      <div>
        <p className="text-sm font-black text-gray-900">提案する商品（{entries.length}品）</p>
        <p className="mt-1 text-xs font-bold leading-relaxed text-gray-500">
          品ごとに「代金をいただかない」か価格を決めます。選べる数は、きっかけの商品と同じ数までです。顧客画面で非表示の商品は「非表示の商品も出す」で選べ、このステップの中だけお客様に出ます。
        </p>
      </div>

      {entries.length > 0 && (
        <ul className="divide-y divide-gray-100 rounded-xl border border-gray-100">
          {entries.map((entry, index) => {
            const menuItem = menuById[String(entry.id)];
            const missing = !menuItem;
            const isHidden = (menuItem?.customerVisibility || 'visible') === 'hidden';
            return (
              <li key={entry.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <div className="flex shrink-0 flex-col">
                  <button
                    type="button"
                    onClick={() => moveEntry(index, -1)}
                    disabled={index === 0}
                    className="text-gray-400 hover:text-gray-700 disabled:opacity-30"
                    aria-label="上へ"
                  >
                    <ChevronUp size={14} />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveEntry(index, 1)}
                    disabled={index === entries.length - 1}
                    className="text-gray-400 hover:text-gray-700 disabled:opacity-30"
                    aria-label="下へ"
                  >
                    <ChevronDown size={14} />
                  </button>
                </div>
                <div className="min-w-0 flex-1">
                  <p className={`truncate text-sm font-black ${missing ? 'text-red-500' : 'text-gray-900'}`}>
                    {menuItem?.name || entry.name || entry.id}
                  </p>
                  <p className="truncate text-[11px] font-bold text-gray-500">
                    {missing
                      ? 'メニューに見つかりません（削除された商品）'
                      : `${getCategoryName(categories, menuItem.category || menuItem.categoryId)}・通常 ¥${Number(menuItem.price || 0).toLocaleString()}${isHidden ? '・顧客画面では非表示' : ''}`}
                  </p>
                </div>
                <div className="flex shrink-0 items-center rounded-xl border border-gray-200 bg-gray-50 p-0.5 text-xs font-black">
                  <button
                    type="button"
                    onClick={() => updateEntry(entry.id, { included: true })}
                    className={`rounded-lg px-2.5 py-1.5 ${entry.included ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500'}`}
                  >
                    代金なし
                  </button>
                  <button
                    type="button"
                    onClick={() => updateEntry(entry.id, { included: false })}
                    className={`rounded-lg px-2.5 py-1.5 ${!entry.included ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500'}`}
                  >
                    価格
                  </button>
                </div>
                {!entry.included && (
                  <div className="relative w-24 shrink-0">
                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-xs font-bold text-gray-400">¥</span>
                    <input
                      type="number"
                      min="0"
                      value={entry.price ?? 0}
                      onChange={(event) => updateEntry(entry.id, { price: event.target.value })}
                      className="h-9 w-full rounded-xl border-2 border-gray-200 bg-white pl-6 pr-2 text-sm font-black outline-none focus:border-ui"
                      aria-label={`${entry.name || '商品'}のセット価格`}
                    />
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => onChange(entries.filter((candidate) => String(candidate.id) !== String(entry.id)))}
                  className="shrink-0 rounded-lg p-1.5 text-red-500 hover:bg-red-50"
                  aria-label={`${entry.name || '商品'}を外す`}
                >
                  <Trash2 size={14} />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {hasIncluded && (
        <div>
          <span className="mb-1 block text-xs font-black text-gray-500">
            「代金なし」の商品のお客様への表示（¥0 の代わりに出す文言）
          </span>
          <div className="mb-2 flex flex-wrap gap-2">
            {INCLUDED_LABEL_PRESETS.map((preset) => {
              const selected = (step.includedLabel || DEFAULT_INCLUDED_LABEL) === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => onChangeLabel(preset)}
                  className={`rounded-full border px-3 py-1.5 text-xs font-black transition-colors ${
                    selected
                      ? 'border-ui bg-white text-ui ring-2 ring-ui-100'
                      : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
                  }`}
                >
                  {preset}
                </button>
              );
            })}
          </div>
          <input
            value={step.includedLabel || ''}
            onChange={(event) => onChangeLabel(event.target.value)}
            placeholder={DEFAULT_INCLUDED_LABEL}
            maxLength={20}
            className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-2xl px-4 py-3 text-sm font-bold outline-none focus:border-ui"
          />
        </div>
      )}

      <div className="rounded-xl bg-gray-50 p-3">
        <p className="mb-2 text-xs font-black text-gray-500">商品を追加</p>
        <div className="mb-2 grid grid-cols-2 gap-2">
          <select
            value={pickerCategoryId}
            onChange={(event) => setPickerCategoryId(event.target.value)}
            className="h-10 rounded-xl border-2 border-gray-200 bg-white px-2 text-sm font-bold outline-none focus:border-ui"
          >
            <option value="">すべてのカテゴリー</option>
            {categories.map((category) => (
              <option key={category.id} value={category.id}>{category.name || category.id}</option>
            ))}
          </select>
          <input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="商品名で探す"
            className="h-10 rounded-xl border-2 border-gray-200 bg-white px-3 text-sm font-bold outline-none focus:border-ui"
          />
        </div>
        <label className="mb-2 flex items-center gap-2 text-xs font-bold text-gray-600">
          <input
            type="checkbox"
            checked={includeHidden}
            onChange={(event) => setIncludeHidden(event.target.checked)}
            className="h-4 w-4 accent-ui"
          />
          顧客画面で非表示の商品も出す
        </label>
        <div className="max-h-60 space-y-1 overflow-y-auto">
          {candidates.length === 0 ? (
            <p className="py-3 text-center text-xs font-bold text-gray-500">該当する商品がありません</p>
          ) : candidates.map((item) => {
            const added = selectedIds.has(String(item.id));
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => addItem(item)}
                disabled={added}
                className="flex w-full items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 text-left text-sm font-bold hover:bg-gray-100 disabled:opacity-40"
              >
                <span className="min-w-0 truncate">
                  {item.name || item.id}
                  <span className="ml-2 text-[11px] text-gray-500">
                    {getCategoryName(categories, item.category || item.categoryId)}・¥{Number(item.price || 0).toLocaleString()}
                    {(item.customerVisibility || 'visible') === 'hidden' ? '・非表示' : ''}
                  </span>
                </span>
                <span className="shrink-0 text-xs font-black text-ui">{added ? '追加済み' : '＋ 追加'}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};

const FlowStepEditor = ({
  flow,
  groups,
  categories,
  menuItems,
  updateFlow
}) => {
  const updateStep = (stepId, updater) => {
    updateFlow((current) => ({
      ...current,
      steps: normalizeArray(current.steps).map((step) => (
        step.id === stepId ? updater(step) : step
      ))
    }));
  };

  const addStep = () => {
    updateFlow((current) => ({
      ...current,
      steps: [...normalizeArray(current.steps), createBlankStep()]
    }));
  };

  const removeStep = (stepId) => {
    updateFlow((current) => ({
      ...current,
      steps: normalizeArray(current.steps).filter((step) => step.id !== stepId)
    }));
  };

  return (
    <div className="space-y-5">
      {normalizeArray(flow.steps).map((step, index) => (
        <div
          key={step.id}
          className="rounded-[1.75rem] border-2 border-gray-200 bg-white p-4 shadow-sm"
        >
          <div className="mb-4 flex items-center justify-between gap-3 border-b border-gray-200 pb-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="inline-flex shrink-0 items-center rounded-full bg-gray-900 px-3 py-1.5 text-xs font-black text-white shadow-sm">
                ステップ {index + 1}
              </div>
              <p className="truncate text-xs font-bold text-gray-900/70">
                この順番でお客様に提案します
              </p>
            </div>

            {normalizeArray(flow.steps).length > 1 && (
              <button
                type="button"
                onClick={() => removeStep(step.id)}
                className="shrink-0 rounded-xl bg-red-50 p-2 text-red-500 transition-colors hover:bg-red-100"
              >
                <Trash2 size={15} />
              </button>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label>
              <span className="mb-1 block text-xs font-black text-gray-500">
                種類
              </span>
              <select
                value={step.type}
                onChange={(event) => {
                  const nextType = event.target.value;
                  updateStep(step.id, (current) => ({
                    ...current,
                    type: nextType,
                    categoryId: '',
                    groupId: '',
                    items: []
                  }));
                }}
                className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-2xl px-3 py-3 text-sm font-bold outline-none focus:border-ui"
              >
                {STEP_TYPE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            {step.type === 'items' ? (
              <div className="flex items-end">
                <p className="text-xs font-bold leading-relaxed text-gray-500">
                  下で商品を1品ずつ選び、品ごとに「代金をいただかない」か価格を決めます。
                </p>
              </div>
            ) : step.type === 'group' ? (
              <label>
                <span className="mb-1 block text-xs font-black text-gray-500">
                  グループ
                </span>
                <select
                  value={step.groupId}
                  onChange={(event) => {
                    updateStep(step.id, (current) => ({
                      ...current,
                      groupId: event.target.value
                    }));
                  }}
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-2xl px-3 py-3 text-sm font-bold outline-none focus:border-ui"
                >
                  <option value="">選択してください</option>
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name || group.id}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <label>
                <span className="mb-1 block text-xs font-black text-gray-500">
                  カテゴリー
                </span>
                <select
                  value={step.categoryId}
                  onChange={(event) => {
                    updateStep(step.id, (current) => ({
                      ...current,
                      categoryId: event.target.value
                    }));
                  }}
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-2xl px-3 py-3 text-sm font-bold outline-none focus:border-ui"
                >
                  <option value="">選択してください</option>
                  {categories.map((category) => (
                    <option key={category.id} value={category.id}>
                      {category.name || category.id}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          {step.type === 'items' && (
            <StepItemsEditor
              step={step}
              menuItems={menuItems}
              categories={categories}
              onChange={(nextItems) => {
                updateStep(step.id, (current) => ({
                  ...current,
                  items: nextItems
                }));
              }}
              onChangeLabel={(nextLabel) => {
                updateStep(step.id, (current) => ({
                  ...current,
                  includedLabel: nextLabel
                }));
              }}
            />
          )}

          <div className="mt-3 grid grid-cols-1 gap-3">
            <label>
              <span className="mb-1 block text-xs font-black text-gray-500">
                表示タイトル 任意
              </span>
              <input
                value={step.title || ''}
                onChange={(event) => {
                  updateStep(step.id, (current) => ({
                    ...current,
                    title: event.target.value
                  }));
                }}
                placeholder={
                  step.type === 'group'
                    ? '未入力なら「グループ名はいかがですか？」'
                    : '未入力なら「カテゴリー名はいかがですか？」'
                }
                className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-2xl px-4 py-3 text-sm font-bold outline-none focus:border-ui"
              />
            </label>

            <label>
              <span className="mb-1 block text-xs font-black text-gray-500">
                説明文 任意
              </span>
              <input
                value={step.description || ''}
                onChange={(event) => {
                  updateStep(step.id, (current) => ({
                    ...current,
                    description: event.target.value
                  }));
                }}
                placeholder={
                  step.type === 'group'
                    ? '未入力なら「上のタブからお好きなグループ名をお選びください。」'
                    : 'カテゴリー単体では未入力推奨'
                }
                className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-2xl px-4 py-3 text-sm font-bold outline-none focus:border-ui"
              />
            </label>

            {step.type !== 'items' && (
            <div className={`rounded-2xl border-2 p-4 transition-colors ${
              step.includedInPrice ? 'border-ui bg-ui-50' : 'border-gray-200 bg-white'
            }`}>
              <label className="flex cursor-pointer items-start gap-3">
                <input
                  type="checkbox"
                  checked={step.includedInPrice === true}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    updateStep(step.id, (current) => ({
                      ...current,
                      includedInPrice: checked,
                      includedLabel: current.includedLabel || DEFAULT_INCLUDED_LABEL
                    }));
                  }}
                  className="mt-1 h-4 w-4 shrink-0"
                />
                <span className="min-w-0">
                  <span className="block text-sm font-black text-gray-900">
                    代金をいただかない（セット・コース料金に含む）
                  </span>
                  <span className="mt-1 block text-xs font-bold leading-relaxed text-gray-500">
                    このステップで選ばれた商品は0円で注文に入ります。いつものメニューをそのまま使えるので、0円の商品を別に作る必要はありません。選べる数は、きっかけの商品と同じ数までです。オプションの追加料金はいただきます。
                  </span>
                </span>
              </label>

              {step.includedInPrice && (
                <div className="mt-4">
                  <span className="mb-1 block text-xs font-black text-gray-500">
                    お客様への表示（¥0 の代わりに出す文言）
                  </span>
                  <div className="mb-2 flex flex-wrap gap-2">
                    {INCLUDED_LABEL_PRESETS.map((preset) => {
                      const selected = (step.includedLabel || DEFAULT_INCLUDED_LABEL) === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => {
                            updateStep(step.id, (current) => ({
                              ...current,
                              includedLabel: preset
                            }));
                          }}
                          className={`rounded-full border px-3 py-1.5 text-xs font-black transition-colors ${
                            selected
                              ? 'border-ui bg-white text-ui ring-2 ring-ui-100'
                              : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
                          }`}
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>
                  <input
                    value={step.includedLabel || ''}
                    onChange={(event) => {
                      updateStep(step.id, (current) => ({
                        ...current,
                        includedLabel: event.target.value
                      }));
                    }}
                    placeholder={DEFAULT_INCLUDED_LABEL}
                    maxLength={20}
                    className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-2xl px-4 py-3 text-sm font-bold outline-none focus:border-ui"
                  />
                </div>
              )}
            </div>
            )}

            <div>
              <span className="mb-1 block text-xs font-black text-gray-500">
                進み方
              </span>
              <div className="flex items-center rounded-2xl border border-gray-200 bg-gray-50 p-1 text-xs font-black">
                <button
                  type="button"
                  onClick={() => {
                    updateStep(step.id, (current) => ({
                      ...current,
                      skipMode: 'skip'
                    }));
                  }}
                  className={`flex-1 rounded-xl px-3 py-2 transition-colors ${
                    step.skipMode !== 'backOnly'
                      ? 'bg-white text-gray-800 shadow-sm'
                      : 'text-gray-500 hover:text-gray-600'
                  }`}
                >
                  スキップ可
                </button>
                <button
                  type="button"
                  onClick={() => {
                    updateStep(step.id, (current) => ({
                      ...current,
                      skipMode: 'backOnly'
                    }));
                  }}
                  className={`flex-1 rounded-xl px-3 py-2 transition-colors ${
                    step.skipMode === 'backOnly'
                      ? 'bg-white text-gray-800 shadow-sm'
                      : 'text-gray-500 hover:text-gray-600'
                  }`}
                >
                  スキップ禁止（戻る）
                </button>
              </div>
            </div>

            {step.skipMode === 'backOnly' ? (
              <div>
                <label>
                  <span className="mb-1 block text-xs font-black text-gray-500">
                    戻るボタンの文言
                  </span>
                  <input
                    value={step.backLabel || ''}
                    onChange={(event) => {
                      updateStep(step.id, (current) => ({
                        ...current,
                        backLabel: event.target.value
                      }));
                    }}
                    placeholder="戻る"
                    className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-2xl px-4 py-3 text-sm font-bold outline-none focus:border-ui"
                  />
                </label>
                <p className="mt-2 rounded-xl bg-amber-50 px-3 py-2 text-xs font-bold leading-relaxed text-amber-700">
                  お客様は商品を選ぶまで先へ進めません。ボタンは「戻る」になり、1つ前のステップ（最初のステップでは元のメニュー）に戻ります。
                </p>
              </div>
            ) : (
              <label>
                <span className="mb-1 block text-xs font-black text-gray-500">
                  スキップボタンの文言
                </span>
                <input
                  value={step.skipLabel || ''}
                  onChange={(event) => {
                    updateStep(step.id, (current) => ({
                      ...current,
                      skipLabel: event.target.value
                    }));
                  }}
                  placeholder="おすすめを閉じる"
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-2xl px-4 py-3 text-sm font-bold outline-none focus:border-ui"
                />
              </label>
            )}
          </div>
        </div>
      ))}

      <button
        type="button"
        onClick={addStep}
        className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl border border-dashed border-gray-300 bg-white text-sm font-black text-gray-500 transition-colors hover:bg-gray-50"
      >
        <Plus size={16} />
        ステップを追加
      </button>
    </div>
  );
};

const FlowEditor = ({
  flows,
  setFlows,
  groups,
  categories,
  menuItems
}) => {
  const [selectedFlowId, setSelectedFlowId] = useState('');

  useEffect(() => {
    if (!Array.isArray(flows) || flows.length === 0) {
      setSelectedFlowId('');
      return;
    }

    const selectedExists = flows.some((flow) => flow.id === selectedFlowId);

    if (!selectedFlowId || !selectedExists) {
      setSelectedFlowId(flows[0].id);
    }
  }, [flows, selectedFlowId]);

  const selectedFlow = flows.find((flow) => flow.id === selectedFlowId) || flows[0] || null;

  const addFlow = () => {
    const nextFlow = createBlankFlow();

    setFlows((previous) => [...previous, nextFlow]);
    setSelectedFlowId(nextFlow.id);
  };

  const updateFlowById = (flowId, updater) => {
    setFlows((previous) => previous.map((flow) => (
      flow.id === flowId ? updater(flow) : flow
    )));
  };

  const removeFlow = (flowId) => {
    setFlows((previous) => {
      const nextFlows = previous.filter((flow) => flow.id !== flowId);

      if (selectedFlowId === flowId) {
        setSelectedFlowId(nextFlows[0]?.id || '');
      }

      return nextFlows;
    });
  };

  if (!selectedFlow) {
    return (
      <div className="grid gap-6 lg:grid-cols-[18rem_minmax(0,1fr)]">
        <aside className="rounded-3xl border border-gray-100 bg-white p-4 shadow-sm">
          <div className="mb-4 flex items-center justify-between gap-3">
            <div>
              <h4 className="text-sm font-black text-gray-900">フロー一覧</h4>
              <p className="mt-1 text-[11px] font-bold text-gray-500">0件</p>
            </div>

            <button
              type="button"
              onClick={addFlow}
              className="flex h-10 w-10 items-center justify-center rounded-2xl bg-gray-900 text-white shadow-lg shadow-gray-200 transition-transform active:scale-95"
              aria-label="フローを追加"
            >
              <Plus size={18} strokeWidth={3} />
            </button>
          </div>
        </aside>

        <div className="flex min-h-[18rem] items-center justify-center rounded-3xl border border-dashed border-gray-200 bg-gray-50 p-8 text-center">
          <div>
            <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-3xl bg-white text-gray-500 shadow-sm">
              <GitBranch size={24} />
            </div>
            <h4 className="text-lg font-black text-gray-800">まだフローがありません</h4>
            <p className="mt-2 text-sm font-bold leading-relaxed text-gray-500">
              左上の＋から、クロスセルの流れを追加してください。
            </p>
          </div>
        </div>
      </div>
    );
  }

  const selectedIndex = flows.findIndex((flow) => flow.id === selectedFlow.id);
  const triggerLabel = selectedFlow.triggerType === 'group'
    ? `グループ：${getGroupName(groups, selectedFlow.triggerGroupId)}`
    : `カテゴリー：${getCategoryName(categories, selectedFlow.triggerCategoryId)}`;

  return (
    <div className="grid gap-6 lg:grid-cols-[18rem_minmax(0,1fr)]">
      <aside className="rounded-3xl border border-gray-100 bg-white p-4 shadow-sm">
        <div className="mb-4 flex items-center justify-between gap-3">
          <div>
            <h4 className="text-sm font-black text-gray-900">フロー一覧</h4>
            <p className="mt-1 text-[11px] font-bold text-gray-500">
              {flows.length}件
            </p>
          </div>

          <button
            type="button"
            onClick={addFlow}
            className="flex h-10 w-10 items-center justify-center rounded-2xl bg-gray-900 text-white shadow-lg shadow-gray-200 transition-transform active:scale-95"
            aria-label="フローを追加"
          >
            <Plus size={18} strokeWidth={3} />
          </button>
        </div>

        <div className="space-y-2">
          {flows.map((flow, index) => {
            const isSelected = selectedFlow.id === flow.id;
            const listTriggerLabel = flow.triggerType === 'group'
              ? getGroupName(groups, flow.triggerGroupId)
              : getCategoryName(categories, flow.triggerCategoryId);

            return (
              <button
                key={flow.id}
                type="button"
                onClick={() => setSelectedFlowId(flow.id)}
                className={`w-full rounded-2xl border p-3 text-left transition-all ${
                  isSelected
                    ? 'border-gray-200 bg-gray-100 shadow-sm'
                    : 'border-transparent bg-gray-50 hover:border-gray-200 hover:bg-white'
                }`}
              >
                <div className="flex items-start gap-3">
                  <div className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl ${
                    flow.enabled !== false
                      ? 'bg-gray-900 text-white'
                      : 'bg-gray-200 text-gray-500'
                  }`}>
                    <GitBranch size={16} />
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <p className={`truncate text-xs font-black ${
                        isSelected ? 'text-gray-900' : 'text-gray-800'
                      }`}>
                        {flow.name || `フロー ${index + 1}`}
                      </p>
                      <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9px] font-black ${
                        flow.enabled !== false
                          ? 'bg-gray-100 text-gray-900'
                          : 'bg-gray-100 text-gray-500'
                      }`}>
                        {flow.enabled !== false ? '有効' : '無効'}
                      </span>
                    </div>

                    <p className="mt-1 truncate text-[10px] font-bold text-gray-500">
                      {listTriggerLabel || '未設定'} → {normalizeArray(flow.steps).length}ステップ
                    </p>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </aside>

      <div className="overflow-hidden rounded-3xl border border-gray-100 bg-white shadow-sm">
        <div className="flex items-start justify-between gap-4 border-b border-gray-100 bg-white px-6 py-5">
          <div className="min-w-0">
            <div className="mb-2 flex items-center gap-2">
              <span className={`rounded-full px-2.5 py-1 text-[10px] font-black ${
                selectedFlow.enabled !== false
                  ? 'bg-gray-100 text-gray-900'
                  : 'bg-gray-100 text-gray-500'
              }`}>
                {selectedFlow.enabled !== false ? '有効' : '無効'}
              </span>
              <span className="text-[10px] font-black uppercase tracking-[0.18em] text-gray-300">
                FLOW {String(selectedIndex + 1).padStart(2, '0')}
              </span>
            </div>

            <h4 className="truncate text-sm font-black text-gray-900">
              {selectedFlow.name || `フロー ${selectedIndex + 1}`}
            </h4>

            <p className="mt-1 truncate text-sm font-bold text-gray-500">
              {triggerLabel} → {normalizeArray(selectedFlow.steps).length}ステップ
            </p>
          </div>

          <button
            type="button"
            onClick={() => removeFlow(selectedFlow.id)}
            className="rounded-2xl bg-red-50 p-3 text-red-500 transition-colors hover:bg-red-100"
            aria-label="フローを削除"
          >
            <Trash2 size={17} />
          </button>
        </div>

        <div className="space-y-5 bg-gray-50/60 p-5">
          <div className="grid grid-cols-1 gap-3">
            <label>
              <span className="mb-1 block text-xs font-black text-gray-500">
                フロー名 任意
              </span>
              <input
                value={selectedFlow.name || ''}
                onChange={(event) => {
                  updateFlowById(selectedFlow.id, (current) => ({
                    ...current,
                    name: event.target.value
                  }));
                }}
                placeholder="例：ランチ料理からドリンク・デザート"
                className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-2xl px-4 py-3 text-sm font-bold outline-none focus:border-ui"
              />
            </label>

            <label className="flex items-center justify-between gap-3 rounded-2xl border border-gray-100 bg-white px-4 py-3">
              <div>
                <p className="text-sm font-black text-gray-800">
                  このフローを有効にする
                </p>
                <p className="mt-1 text-xs font-bold text-gray-500">
                  無効にすると顧客画面では起動しません
                </p>
              </div>

              <input
                type="checkbox"
                checked={selectedFlow.enabled !== false}
                onChange={(event) => {
                  updateFlowById(selectedFlow.id, (current) => ({
                    ...current,
                    enabled: event.target.checked
                  }));
                }}
                className="h-5 w-5 accent-gray-900"
              />
            </label>

            <label className="flex items-center justify-between gap-3 rounded-2xl border border-gray-100 bg-white px-4 py-3">
              <div>
                <p className="text-sm font-black text-gray-800">
                  原価はきっかけの商品にまとめる
                </p>
                <p className="mt-1 text-xs font-bold leading-relaxed text-gray-500">
                  セット商品の原価に中身の分も入れているときに使います。このフローで入った0円の商品は原価0で記録します。
                </p>
              </div>

              <input
                type="checkbox"
                checked={selectedFlow.costInTrigger === true}
                onChange={(event) => {
                  updateFlowById(selectedFlow.id, (current) => ({
                    ...current,
                    costInTrigger: event.target.checked
                  }));
                }}
                className="h-5 w-5 accent-gray-900"
              />
            </label>

            <label className="flex items-center justify-between gap-3 rounded-2xl border border-ui-100 bg-ui-50/70 px-4 py-3">
              <div>
                <p className="text-sm font-black text-gray-800">
                  提供タイミングを表示する
                </p>
                <p className="mt-1 text-xs font-bold leading-relaxed text-gray-500">
                  このクロスセルで、対象カテゴリの商品に「食前・食事と一緒に・食後」を表示します。
                </p>
              </div>

              <input
                type="checkbox"
                checked={selectedFlow.serviceTimingEnabled === true}
                onChange={(event) => {
                  updateFlowById(selectedFlow.id, (current) => ({
                    ...current,
                    serviceTimingEnabled: event.target.checked
                  }));
                }}
                className="h-5 w-5 accent-ui"
              />
            </label>
          </div>

          <section className="rounded-3xl border border-ui-100 bg-ui-50/70 p-5">
            <div className="mb-4 flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-white text-ui shadow-sm">
                <GitBranch size={18} />
              </div>
              <div>
                <h5 className="text-sm font-black text-ui">トリガー設定</h5>
                <p className="mt-1 text-xs font-bold text-ui/70">
                  どの商品をきっかけに提案を始めるかを設定します。
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label>
                <span className="mb-1 block text-xs font-black text-ui">
                  トリガー種類
                </span>
                <select
                  value={selectedFlow.triggerType}
                  onChange={(event) => {
                    const nextType = event.target.value;
                    updateFlowById(selectedFlow.id, (current) => ({
                      ...current,
                      triggerType: nextType,
                      triggerCategoryId: '',
                      triggerGroupId: ''
                    }));
                  }}
                  className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-2xl px-3 py-3 text-sm font-bold outline-none focus:border-ui"
                >
                  <option value="category">カテゴリー</option>
                  <option value="group">グループ</option>
                </select>
              </label>

              {selectedFlow.triggerType === 'group' ? (
                <label>
                  <span className="mb-1 block text-xs font-black text-ui">
                    トリガーグループ
                  </span>
                  <select
                    value={selectedFlow.triggerGroupId}
                    onChange={(event) => {
                      updateFlowById(selectedFlow.id, (current) => ({
                        ...current,
                        triggerGroupId: event.target.value
                      }));
                    }}
                    className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-2xl px-3 py-3 text-sm font-bold outline-none focus:border-ui"
                  >
                    <option value="">選択してください</option>
                    {groups.map((group) => (
                      <option key={group.id} value={group.id}>
                        {group.name || group.id}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <label>
                  <span className="mb-1 block text-xs font-black text-ui">
                    トリガーカテゴリー
                  </span>
                  <select
                    value={selectedFlow.triggerCategoryId}
                    onChange={(event) => {
                      updateFlowById(selectedFlow.id, (current) => ({
                        ...current,
                        triggerCategoryId: event.target.value
                      }));
                    }}
                    className="border-2 border-gray-200 bg-white hover:border-gray-300 w-full rounded-2xl px-3 py-3 text-sm font-bold outline-none focus:border-ui"
                  >
                    <option value="">選択してください</option>
                    {categories.map((category) => (
                      <option key={category.id} value={category.id}>
                        {category.name || category.id}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          </section>

          <section className="rounded-3xl border border-gray-200 bg-gray-100/70 p-5">
            <div className="mb-4 flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-white text-gray-900 shadow-sm">
                <Layers3 size={18} />
              </div>
              <div>
                <h5 className="text-sm font-black text-gray-900">ステップ設定</h5>
                <p className="mt-1 text-xs font-bold text-gray-900/70">
                  提案する順番や対象カテゴリを設定します。
                </p>
              </div>
            </div>

            <FlowStepEditor
              flow={selectedFlow}
              groups={groups}
              categories={categories}
              menuItems={menuItems}
              updateFlow={(updater) => updateFlowById(selectedFlow.id, updater)}
            />
          </section>
        </div>
      </div>
    </div>
  );
};


const CrossSellSettings = ({ storeId, onSaved }) => {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  // 読み込み直後の値を基準に、変更があるときだけ下のバーを出す【10-10】
  const [crossBaseline, setCrossBaseline] = useState(null);

  const [categories, setCategories] = useState([]);
  const [enabled, setEnabled] = useState(false);
  const [groups, setGroups] = useState([]);
  const [menuItems, setMenuItems] = useState([]);
  const [flows, setFlows] = useState([]);
  const [visibilityDraft, setVisibilityDraft] = useState({});
  const [activeSection, setActiveSection] = useState('categories');

  const sectionTabs = [
    {
      id: 'categories',
      label: 'カテゴリ表示',
      description: 'クロスセル時だけ表示するカテゴリを設定'
    },
    {
      id: 'groups',
      label: 'グループ設定',
      description: 'ドリンク・スイーツなどのまとまりを設定'
    },
    {
      id: 'flows',
      label: 'フロー設定',
      description: 'どの商品から何を提案するかを設定'
    }
  ];

  useEffect(() => {
    if (!storeId) return undefined;

    let mounted = true;

    const loadSettings = async () => {
      setLoading(true);

      try {
        const [categoriesSnapshot, crossSellSnapshot, menuSnapshot] = await Promise.all([
          getDoc(doc(db, 'stores', storeId, 'settings', 'categories')),
          getDoc(doc(db, 'stores', storeId, 'settings', 'crossSell')),
          getDocs(collection(db, 'stores', storeId, 'menuItems')).catch((menuError) => {
            console.error('Failed to load menu items for cross sell:', menuError);
            return null;
          })
        ]);

        if (!mounted) return;

        setMenuItems(
          (menuSnapshot?.docs || [])
            .map((menuDoc) => ({ id: menuDoc.id, ...menuDoc.data() }))
            .sort((left, right) => (
              Number(left.sortOrder ?? 999999) - Number(right.sortOrder ?? 999999)
              || String(left.name || '').localeCompare(String(right.name || ''), 'ja')
            ))
        );

        const categoriesData = categoriesSnapshot.exists() ? categoriesSnapshot.data() : {};
        const rawCategories = Array.isArray(categoriesData.list) ? categoriesData.list : [];

        const nextCategories = rawCategories
          .map((category, index) => ({
            id: category.id || category.categoryId || String(index),
            ...category
          }))
          .sort((left, right) => Number(left.order ?? 0) - Number(right.order ?? 0));

        setCategories(nextCategories);

        setVisibilityDraft(() => {
          const next = {};

          nextCategories.forEach((category) => {
            next[category.id] = category.customerTabVisibility || 'always';
          });

          return next;
        });

        if (crossSellSnapshot.exists()) {
          const data = crossSellSnapshot.data();

          setEnabled(Boolean(data.enabled));
          setGroups(normalizeArray(data.groups).map((group) => ({
            id: group.id || createId('group'),
            name: group.name || '',
            categoryIds: normalizeArray(group.categoryIds)
          })));
          setFlows(normalizeArray(data.flows).map(normalizeFlowForForm));
        } else {
          setEnabled(false);
          setGroups([]);
          setFlows([]);
        }
      } catch (error) {
        console.error('Failed to load cross sell settings:', error);
        setCategories([]);
        setEnabled(false);
        setGroups([]);
        setFlows([]);
      } finally {
        if (mounted) {
          setLoading(false);
        }
      }
    };

    loadSettings();

    return () => {
      mounted = false;
    };
  }, [storeId]);

  const handleSave = async () => {
    if (!storeId) return;

    setSaving(true);
    try {
      const cleanGroups = groups
        .map((group) => ({
          id: group.id || createId('group'),
          name: group.name || '',
          categoryIds: normalizeArray(group.categoryIds).filter(Boolean)
        }))
        .filter((group) => group.name || group.categoryIds.length > 0);

      const cleanFlows = flows
        .map(prepareFlowForSave)
        .filter((flow) => {
          const hasTrigger = Boolean(flow.triggerCategoryId || flow.triggerGroupId);
          const hasSteps = normalizeArray(flow.steps).length > 0;
          return hasTrigger && hasSteps;
        });

      await setDoc(
        doc(db, 'stores', storeId, 'settings', 'crossSell'),
        {
          enabled,
          groups: cleanGroups,
          flows: cleanFlows,
          updatedAt: serverTimestamp()
        },
        { merge: true }
      );

      const categoriesWithVisibility = categories.map((category) => ({
        ...category,
        customerTabVisibility: visibilityDraft[category.id] || category.customerTabVisibility || 'always'
      }));

        await setDoc(
        doc(db, 'stores', storeId, 'settings', 'categories'),
        {
            list: categoriesWithVisibility,
            updatedAt: serverTimestamp()
        },
        { merge: true }
        );

      setCategories(categoriesWithVisibility);

      setCrossBaseline(JSON.stringify({ enabled, groups, flows, visibilityDraft }));
      onSaved?.();

      window.setTimeout(() => {
          }, 2500);
    } catch (error) {
      console.error('Failed to save cross sell settings:', error);
      alert('クロスセル設定の保存に失敗しました。');
    } finally {
      setSaving(false);
    }
  };

  const crossSnapshot = JSON.stringify({ enabled, groups, flows, visibilityDraft });
  useEffect(() => {
    if (!loading && crossBaseline === null) setCrossBaseline(crossSnapshot);
  }, [loading, crossBaseline, crossSnapshot]);
  const crossDirty = crossBaseline !== null && crossSnapshot !== crossBaseline;
  const discardCross = () => {
    const base = JSON.parse(crossBaseline);
    setEnabled(base.enabled); setGroups(base.groups); setFlows(base.flows); setVisibilityDraft(base.visibilityDraft);
  };

  if (!storeId) {
    return (
      <div className="rounded-3xl border border-gray-100 bg-white p-6 text-sm font-bold text-gray-500">
        店舗情報を読み込み中です。
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex min-h-[240px] items-center justify-center rounded-3xl border border-gray-100 bg-white">
        <LoadingSpinner size={32} colorClass="text-gray-500" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <SettingsCard
        icon={Sparkles}
        title="クロスセル設定"
        meta="カートに入れた後に、関連する商品を提案します"
        actions={
          <label className="flex shrink-0 items-center gap-3 rounded-2xl bg-white px-4 py-3 shadow-sm ring-1 ring-gray-200">
            <div className="text-right">
              <p className="text-sm font-black text-gray-800">
                機能を有効化
              </p>
              <p className="text-xs font-bold text-gray-500">
                顧客画面に反映
              </p>
            </div>

            <input
              type="checkbox"
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
              className="h-5 w-5 accent-gray-900"
            />
          </label>
        }
      >
        <p className="max-w-2xl text-sm font-bold leading-relaxed text-gray-500">
          商品をカートに追加した後に、関連カテゴリーやグループへ自然に誘導します。
          ランチのセットドリンク、デザート追加などに利用できます。
        </p>
      </SettingsCard>

      <div className="sticky top-0 z-10 -mx-1 mb-6 rounded-[2rem] border border-gray-100 bg-white/90 p-2 shadow-sm backdrop-blur">
        <div className="grid grid-cols-3 gap-2">
          {sectionTabs.map((tab) => {
            const isActive = activeSection === tab.id;

            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveSection(tab.id)}
                className={`rounded-2xl px-4 py-3 text-left transition-all ${
                  isActive
                    ? 'bg-ui text-white' // 選択中=スチールブルー
                    : 'bg-gray-50 text-gray-500 hover:bg-gray-100 hover:text-gray-900'
                }`}
              >
                <div className="text-sm font-black leading-tight">{tab.label}</div>
                <div className={`mt-1 text-[10px] font-bold leading-snug ${
                  isActive ? 'text-white/80' : 'text-gray-500'
                }`}>
                  {tab.description}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {activeSection === 'categories' && (
        <section className="rounded-3xl border border-gray-100 bg-white p-6 shadow-sm">
        <div className="mb-5 flex items-start gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-gray-100 text-gray-600">
            <Settings2 size={20} />
          </div>

          <div>
            <h3 className="text-sm font-black text-gray-900">
              カテゴリー表示設定
            </h3>
            <p className="mt-1 text-sm font-bold text-gray-500">
              通常タブに出すか、クロスセル時だけ出すかを設定します。
            </p>
          </div>
        </div>

        <CategoryVisibilityEditor
          categories={categories}
          visibilityDraft={visibilityDraft}
          setVisibilityDraft={setVisibilityDraft}
        />
        </section>
      )}

      {activeSection === 'groups' && (
        <section className="rounded-3xl border border-gray-200 bg-gray-100/60 p-6 shadow-sm">
        <div className="mb-5 flex items-start gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-white text-gray-900 shadow-sm">
            <Layers3 size={20} />
          </div>

          <div>
            <h3 className="text-sm font-black text-gray-900">
              グループ設定
            </h3>
            <p className="mt-1 text-sm font-bold text-gray-500">
              複数カテゴリーをまとめて、1つの提案対象にします。
            </p>
          </div>
        </div>

        <GroupEditor
          groups={groups}
          setGroups={setGroups}
          categories={categories}
        />
        </section>
      )}

      {activeSection === 'flows' && (
        <section className="rounded-3xl border border-gray-100 bg-white p-6 shadow-sm">
        <div className="mb-5 flex items-start gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-gray-100 text-gray-900">
            <GitBranch size={20} />
          </div>

          <div>
            <h3 className="text-sm font-black text-gray-900">
              フロー設定
            </h3>
            <p className="mt-1 text-sm font-bold text-gray-500">
              どの商品カテゴリーをきっかけに、どの順番で提案するかを設定します。
            </p>
          </div>
        </div>

        <FlowEditor
          flows={flows}
          setFlows={setFlows}
          groups={groups}
          categories={categories}
          menuItems={menuItems}
        />
        </section>
      )}

      <ChangesBar dirty={crossDirty} loading={saving} onSave={handleSave} onDiscard={discardCross} message="クロスセル設定を変更しました" />
    </div>
  );
};

export default CrossSellSettings;