import { Fragment, useEffect, useMemo, useState } from 'react';
import type { DragEvent } from 'react';
import { Button, Input, Modal, Select, Spin, Switch, Tag, TextArea, Toast } from '@douyinfe/semi-ui';
import { FieldType } from '@lark-base-open/js-sdk';
import type {
  DocInferRow,
  DocInferRule,
  DocMapping,
  DocSource,
  DocSubConfig,
  FieldMetaLite,
  LinkRule,
  PluginData,
  RelatedPickRule,
  TableMetaLite,
  UserFieldRule,
} from '../../types';
import { emptyDocConfig, updateDoc } from '../../utils/configOps';
import { isEditableType, isLinkType, isReadonlyType, isSearchableType, listFields, listSelectOptions, type SelectOptionLite } from '../../services/baseService';
import { collectFieldTexts } from '../../services/recordService';
import { FieldConditionDialog } from './FieldConditionDialog';

const FT = FieldType as any;

interface Props {
  config: PluginData;
  fields: FieldMetaLite[];
  tables: TableMetaLite[];
  onChange: (next: PluginData) => void;
}

const AUTO = '';
const NONE = '__none__';

interface SubDragState {
  index: number;
  fieldId: string;
}

interface SubDropHint {
  index: number;
  /** 插入间隙，0 ~ 该子表字段数 */
  gap: number;
}

/**
 * 配置面板中的一条「关联记录取值」规则。
 * index ≥ 0 表示已写入 doc.relatedPickRules 的规则行；
 * index = -1（persisted=false）表示按表字段自动检测出的规则行，首次编辑时才落盘。
 */
interface PickRuleEntry {
  rule: RelatedPickRule;
  index: number;
  persisted: boolean;
}

interface SourceGroup {
  src: DocSource;
  label: string;
  fields: FieldMetaLite[];
}

function isSource(v: string): v is DocSource {
  return v === 'main' || v === 'hop1' || v === 'hop2';
}

/** 更新单个目标字段的带出来源：自动同名 / 指定来源字段 / 不带出 */
function setMapping(
  mapping: DocMapping | undefined,
  targetId: string,
  value: string,
  defaultSrc: DocSource,
): DocMapping {
  const items = (mapping?.items ?? []).filter((it) => it.to !== targetId);
  if (value === NONE) {
    items.push({ to: targetId, src: defaultSrc, from: '' });
  } else if (value && value !== AUTO) {
    const [src, from] = value.split('|');
    if (from && isSource(src)) items.push({ to: targetId, src, from });
  }
  return { items };
}

function currentSource(mapping: DocMapping | undefined, targetId: string): string {
  const item = mapping?.items?.find((it) => it.to === targetId);
  if (!item) return AUTO;
  return item.from ? `${item.src}|${item.from}` : NONE;
}

/** 写入选项值映射：保留来源字段，同时写入 来源选项名 → 目标选项名 */
function withValueMap(
  mapping: DocMapping | undefined,
  targetId: string,
  src: DocSource,
  from: string,
  rows: Array<{ from: string; to: string }>,
): DocMapping {
  const items = (mapping?.items ?? []).filter((it) => it.to !== targetId);
  const clean = rows.filter((r) => r.from.trim() !== '' && r.to.trim() !== '');
  items.push({
    to: targetId,
    src,
    from,
    ...(clean.length ? { valueMap: clean.map((r) => ({ from: r.from.trim(), to: r.to.trim() })) } : {}),
  });
  return { items };
}

/** 默认内置产品线对照表：键=合同产品线，结果值=项目管理产品选项，变体=有无开发变体 */
const DEFAULT_INFER_ROWS: DocInferRow[] = [
  { key: 'A6', value: 'OA', variant: '有' },
  { key: 'A8', value: 'OA', variant: '有' },
  { key: 'NC', value: 'NC', variant: '有' },
  { key: 'NCC', value: 'NCC', variant: '有' },
  { key: 'T+', value: 'T+', variant: '有' },
  { key: 'T+C', value: 'T+', variant: '有' },
  { key: 'T+专属云', value: 'T+', variant: '有' },
  { key: 'U8', value: 'U8', variant: '有' },
  { key: 'U8-C', value: 'U8C', variant: '有' },
  { key: 'U9', value: 'U9', variant: '有' },
  { key: 'YonBIP旗舰版', value: 'BIP', variant: '有' },
  { key: 'YonBIP超级版', value: 'BIP', variant: '有' },
  { key: 'YonBIP高级版', value: 'BIP', variant: '有' },
  { key: 'Yonsuite', value: 'Yonsuite', variant: '有' },
];

/**
 * 批量粘贴解析：每行一条规则，列以制表符 / 逗号（含全角）分隔。
 * 列顺序对齐「产品线对照表」：结果值（项目管理产品选项）/ 键（合同产品线）/ 开发变体（有无开发变体）。
 * 首行若是表头（含「合同产品线」或「项目管理产品选项」）自动跳过；键或结果值为空的行忽略。
 */
function parseInferRows(text: string): DocInferRow[] {
  const rows: DocInferRow[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const raw = line.trim();
    if (!raw) return;
    if (i === 0 && (/合同产品线/.test(raw) || /项目管理产品选项/.test(raw))) return;
    const cols = raw.split(/[\t,，]/).map((c) => c.trim());
    const value = cols[0] ?? '';
    const key = cols[1] ?? '';
    if (!key || !value) return;
    const variant = (cols[2] ?? '').trim();
    rows.push(variant ? { key, value, variant } : { key, value });
  });
  return rows;
}

/** 将内置规则行序列化成可编辑文本（列顺序：结果值 / 键 / 变体） */
function inferRowsToText(rows: DocInferRow[] | undefined): string {
  return (rows ?? []).map((r) => [r.value, r.key, r.variant ?? ''].join('\t')).join('\n');
}

/** 可带出的来源字段：含查找引用 / 公式等只读字段与关联字段（取其展示文本），排除按钮 */
function sourceCandidates(list: FieldMetaLite[], excludeId?: string): FieldMetaLite[] {
  return list.filter(
    (f) =>
      f.id !== excludeId &&
      !f.unsupported &&
      !f.isButton &&
      (isEditableType(f.type) || isReadonlyType(f.type) || isLinkType(f.type)),
  );
}

/**
 * 可写入的带出目标字段：仅可编辑。
 * includeLink 为 true 时允许关联字段作为目标（如「合同·关联客户」→「主表·关联客户」，写入关联记录）。
 */
function targetCandidates(
  list: FieldMetaLite[],
  excludeId?: string,
  includeLink = false,
): FieldMetaLite[] {
  return list.filter(
    (f) =>
      f.id !== excludeId &&
      !f.unsupported &&
      isEditableType(f.type) &&
      (includeLink || !isLinkType(f.type)),
  );
}

/**
 * 主子表单据（如「项目立项单」）新增配置：
 * 指定合同关联字段、合同表上的客户关联字段，并可配置多张子表；
 * 每张子表可单独指定关联字段、必填字段，以及每个字段的带出来源（主表 / 合同 / 客户）。
 */
export function DocSection({ config, fields, tables, onChange }: Props) {
  const doc = config.doc ?? emptyDocConfig();
  const enabled = !!doc.enabled;
  const subs = doc.subs ?? [];

  const [contractFields, setContractFields] = useState<FieldMetaLite[]>([]);
  const [customerFields, setCustomerFields] = useState<FieldMetaLite[]>([]);
  const [subFieldMap, setSubFieldMap] = useState<Record<string, FieldMetaLite[]>>({});
  /** 子表关联字段指向的数据表字段（用于级联匹配字段、新建字段候选） */
  const [linkTableFields, setLinkTableFields] = useState<Record<string, FieldMetaLite[]>>({});
  /** 关联记录取值规则涉及的目标表字段：tableId → 字段元信息 */
  const [pickTableFields, setPickTableFields] = useState<Record<string, FieldMetaLite[]>>({});
  /** 人员字段来源表字段：tableId → 字段元信息 */
  const [userSourceFieldMap, setUserSourceFieldMap] = useState<Record<string, FieldMetaLite[]>>({});
  /** 值映射弹窗：来源选项 → 目标选项（仅单选/多选 → 单选/多选） */
  const [mapEdit, setMapEdit] = useState<{
    target: FieldMetaLite;
    targetOptions: SelectOptionLite[];
    sourceOptions: SelectOptionLite[];
    rows: Array<{ from: string; to: string }>;
    apply: (rows: Array<{ from: string; to: string }>) => void;
  } | null>(null);
  /** 组合推断内置规则批量粘贴弹窗 */
  const [inferPaste, setInferPaste] = useState<{
    text: string;
    apply: (rows: DocInferRow[]) => void;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  /** 子表字段拖拽排序状态 */
  const [subDrag, setSubDrag] = useState<SubDragState | null>(null);
  const [subDrop, setSubDrop] = useState<SubDropHint | null>(null);
  /** 正在配置条件规则的子表字段：index 为子表序号，fieldId 为该子表字段 id */
  const [subCond, setSubCond] = useState<{ index: number; fieldId: string } | null>(null);

  const resetSubDrag = () => {
    setSubDrag(null);
    setSubDrop(null);
  };

  const fieldMap = useMemo(() => new Map(fields.map((f) => [f.id, f])), [fields]);
  const linkFields = fields.filter((f) => isLinkType(f.type));
  const contractField = doc.contractFieldId ? fieldMap.get(doc.contractFieldId) : undefined;
  const contractTableId = contractField?.linkTableId ?? '';
  const customerField = contractFields.find((f) => f.id === doc.customerFieldId);
  const customerTableId = customerField?.linkTableId ?? '';

  // 合同表字段
  useEffect(() => {
    if (!contractTableId) {
      setContractFields([]);
      return;
    }
    let alive = true;
    setLoading(true);
    listFields(contractTableId)
      .then((list) => {
        if (alive) setContractFields(list.filter((f) => !f.unsupported));
      })
      .catch(() => {
        if (alive) setContractFields([]);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [contractTableId]);

  // 客户表字段
  useEffect(() => {
    if (!customerTableId) {
      setCustomerFields([]);
      return;
    }
    let alive = true;
    setLoading(true);
    listFields(customerTableId)
      .then((list) => {
        if (alive) setCustomerFields(list.filter((f) => !f.unsupported));
      })
      .catch(() => {
        if (alive) setCustomerFields([]);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [customerTableId]);

  // 各子表字段（按已配置的子表 id 批量读取）
  const subTableKey = subs.map((s) => s.tableId).filter(Boolean).join('|');
  useEffect(() => {
    const ids = Array.from(new Set(subTableKey.split('|').filter(Boolean)));
    if (!ids.length) {
      setSubFieldMap({});
      return;
    }
    let alive = true;
    setLoading(true);
    Promise.all(
      ids.map((id) =>
        listFields(id)
          .then((list) => [id, list.filter((f) => !f.unsupported)] as const)
          .catch(() => [id, [] as FieldMetaLite[]] as const),
      ),
    )
      .then((entries) => {
        if (alive) setSubFieldMap(Object.fromEntries(entries));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [subTableKey]);

  const patchSubs = (next: DocSubConfig[]) => onChange(updateDoc(config, { subs: next }));
  const updateSub = (index: number, patch: Partial<DocSubConfig>) =>
    patchSubs(subs.map((s, i) => (i === index ? { ...s, ...patch } : s)));
  const addSub = () => patchSubs([...subs, { tableId: '', linkFieldId: '' }]);
  const removeSub = (index: number) => {
    const tableId = subs[index]?.tableId;
    const next = updateDoc(config, { subs: subs.filter((_, i) => i !== index) });
    if (!tableId) {
      onChange(next);
      return;
    }
    // 子表被移除后，属于该表的级联规则、人员来源与关联记录取值规则一并清理
    const docNext = next.doc;
    onChange(
      updateDoc(next, {
        linkRules: (docNext?.linkRules ?? []).filter((r) => r.tableId !== tableId),
        userRules: (docNext?.userRules ?? []).filter((r) => r.tableId !== tableId),
        relatedPickRules: (docNext?.relatedPickRules ?? []).filter(
          (r) => r.tableId !== tableId,
        ),
      }),
    );
  };

  /** 更换子表：清空字段级配置，并移除旧表上的关联记录取值规则 */
  const changeSubTable = (index: number, tableId: string) => {
    const oldId = subs[index]?.tableId;
    const next = updateDoc(config, {
      subs: subs.map((s, i) =>
        i === index
          ? {
              ...s,
              tableId,
              linkFieldId: '',
              required: [],
              mapping: undefined,
              linkSearchFields: undefined,
              fieldOrder: undefined,
              hiddenFieldIds: undefined,
            }
          : s,
      ),
    });
    if (!oldId) {
      onChange(next);
      return;
    }
    onChange({
      ...next,
      doc: next.doc
        ? {
            ...next.doc,
            relatedPickRules: (next.doc.relatedPickRules ?? []).filter(
              (r) => r.tableId !== oldId,
            ),
          }
        : next.doc,
    });
  };

  // 子表关联字段指向的表：读取字段用于「级联关联」配置
  const subLinkTableKey = useMemo(() => {
    const ids = new Set<string>();
    Object.values(subFieldMap).forEach((list) =>
      list.forEach((f) => {
        if (isLinkType(f.type) && f.linkTableId) ids.add(f.linkTableId);
      }),
    );
    return Array.from(ids).sort().join('|');
  }, [subFieldMap]);

  useEffect(() => {
    const ids = subLinkTableKey.split('|').filter(Boolean);
    if (!ids.length) {
      setLinkTableFields({});
      return;
    }
    let alive = true;
    Promise.all(
      ids.map((id) =>
        listFields(id)
          .then((list) => [id, list.filter((f) => !f.unsupported)] as const)
          .catch(() => [id, [] as FieldMetaLite[]] as const),
      ),
    ).then((entries) => {
      if (alive) setLinkTableFields(Object.fromEntries(entries));
    });
    return () => {
      alive = false;
    };
  }, [subLinkTableKey]);

  /** 人员字段候选来源规则 */
  const userRules = doc.userRules ?? [];
  const userSourceKey = useMemo(
    () =>
      Array.from(new Set(userRules.map((r) => r.sourceTableId).filter(Boolean)))
        .sort()
        .join('|'),
    [userRules],
  );

  /** 关联记录取值规则与目标表字段 */
  const pickRules = doc.relatedPickRules ?? [];

  /**
   * 自动检测：主表 / 子表上指向「外部表」（客户联系人表、客户地址表等）的关联字段。
   * 排除结构性关联（指向主表、合同表、客户表、其它子表）与合同字段本身，预填为直连规则。
   */
  const detectedRules = useMemo<RelatedPickRule[]>(() => {
    const subIds = new Set(subs.map((s) => s.tableId).filter(Boolean));
    const isExternal = (id: string) =>
      !!id &&
      id !== config.tableId &&
      id !== contractTableId &&
      id !== customerTableId &&
      !subIds.has(id);
    const out: RelatedPickRule[] = [];
    const scan = (tableId: string, ownerFields: FieldMetaLite[], linkFieldId?: string) => {
      ownerFields.forEach((f) => {
        if (!isLinkType(f.type) || !f.linkTableId) return;
        if (f.id === doc.contractFieldId) return;
        if (f.id === linkFieldId) return;
        if (!isExternal(f.linkTableId)) return;
        out.push({ tableId, fieldId: f.id, sourceTableId: f.linkTableId, createFieldIds: [] });
      });
    };
    if (config.tableId) scan(config.tableId, fields);
    subs.forEach((s) => {
      if (s.tableId) scan(s.tableId, subFieldMap[s.tableId] ?? [], s.linkFieldId);
    });
    return out;
  }, [fields, subs, subFieldMap, config.tableId, doc.contractFieldId, contractTableId, customerTableId]);

  /** 配置面板展示的规则：已持久化规则 + 自动检测出的补集（未持久化行 index = -1） */
  const mergedRules = useMemo<PickRuleEntry[]>(() => {
    const persistedKeys = new Set(pickRules.map((r) => `${r.tableId}:${r.fieldId}`));
    const entries: PickRuleEntry[] = pickRules.map((rule, index) => ({
      rule,
      index,
      persisted: true,
    }));
    detectedRules.forEach((rule) => {
      if (persistedKeys.has(`${rule.tableId}:${rule.fieldId}`)) return;
      entries.push({ rule, index: -1, persisted: false });
    });
    return entries;
  }, [pickRules, detectedRules]);

  const pickSourceKey = useMemo(() => {
    const ids = new Set<string>();
    mergedRules.forEach(({ rule: r }) => {
      if (r.sourceTableId) ids.add(r.sourceTableId);
      // 直连模式来源表 = 触发关联字段指向的表，一并加载其字段
      const owner = r.tableId === config.tableId ? fields : subFieldMap[r.tableId] ?? [];
      const t = owner.find((f) => f.id === r.fieldId);
      if (t && isLinkType(t.type) && t.linkTableId) ids.add(t.linkTableId);
    });
    return Array.from(ids).sort().join('|');
  }, [mergedRules, fields, subFieldMap, config.tableId]);

  useEffect(() => {
    const ids = pickSourceKey.split('|').filter(Boolean);
    if (!ids.length) {
      setPickTableFields({});
      return;
    }
    let alive = true;
    Promise.all(
      ids.map((id) =>
        listFields(id)
          .then((list) => [id, list.filter((f) => !f.unsupported)] as const)
          .catch(() => [id, [] as FieldMetaLite[]] as const),
      ),
    ).then((entries) => {
      if (alive) setPickTableFields(Object.fromEntries(entries));
    });
    return () => {
      alive = false;
    };
  }, [pickSourceKey]);

  useEffect(() => {
    const ids = userSourceKey.split('|').filter(Boolean);
    if (!ids.length) {
      setUserSourceFieldMap({});
      return;
    }
    let alive = true;
    Promise.all(
      ids.map((id) =>
        listFields(id)
          .then((list) => [id, list.filter((f) => !f.unsupported)] as const)
          .catch(() => [id, [] as FieldMetaLite[]] as const),
      ),
    ).then((entries) => {
      if (alive) setUserSourceFieldMap(Object.fromEntries(entries));
    });
    return () => {
      alive = false;
    };
  }, [userSourceKey]);

  /** 更新/删除某张子表某个关联字段的级联规则；patch 为 null 表示删除 */
  const updateRule = (
    tableId: string,
    fieldId: string,
    patch: Partial<LinkRule> | null,
  ) => {
    const list = doc.linkRules ?? [];
    const rest = list.filter((r) => !(r.tableId === tableId && r.fieldId === fieldId));
    if (patch === null) {
      onChange(updateDoc(config, { linkRules: rest }));
      return;
    }
    const existing = list.find((r) => r.tableId === tableId && r.fieldId === fieldId);
    onChange(
      updateDoc(config, {
        linkRules: [
          ...rest,
          { ...(existing ?? { tableId, fieldId, dependsOn: '', filterFieldId: '' }), ...patch },
        ],
      }),
    );
  };

  /** 更新/删除某个人字段的候选来源规则；patch 为 null 表示恢复默认候选 */
  const updateUserRule = (
    tableId: string,
    fieldId: string,
    patch: Partial<UserFieldRule> | null,
  ) => {
    const rest = userRules.filter((r) => !(r.tableId === tableId && r.fieldId === fieldId));
    if (patch === null) {
      onChange(updateDoc(config, { userRules: rest }));
      return;
    }
    const existing = userRules.find((r) => r.tableId === tableId && r.fieldId === fieldId);
    onChange(
      updateDoc(config, {
        userRules: [
          ...rest,
          {
            ...(existing ?? { tableId, fieldId, sourceTableId: '', sourceFieldId: '' }),
            ...patch,
          },
        ],
      }),
    );
  };

  /** 子表字段排序：按已保存的顺序排列，未列出的追加在后 */
  const orderedSubTargets = (sub: DocSubConfig, list: FieldMetaLite[]): FieldMetaLite[] => {
    const rank = new Map((sub.fieldOrder ?? []).map((id, i) => [id, i]));
    return [...list].sort((a, b) => {
      const ra = rank.get(a.id);
      const rb = rank.get(b.id);
      if (ra === undefined && rb === undefined) return 0;
      if (ra === undefined) return 1;
      if (rb === undefined) return -1;
      return ra - rb;
    });
  };

  /** 拖拽过程中按鼠标纵向位置计算插入间隙 */
  const handleSubDragOver = (e: DragEvent<HTMLDivElement>, index: number) => {
    if (!subDrag || subDrag.index !== index) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-sub-field]'));
    let gap = rows.length;
    for (let i = 0; i < rows.length; i += 1) {
      const rect = rows[i].getBoundingClientRect();
      if (e.clientY < rect.top + rect.height / 2) {
        gap = i;
        break;
      }
    }
    setSubDrop((prev) =>
      prev && prev.index === index && prev.gap === gap ? prev : { index, gap },
    );
  };

  /** 放下时把拖拽字段移动到目标间隙，并落盘新的字段顺序 */
  const handleSubDrop = (
    e: DragEvent<HTMLDivElement>,
    index: number,
    list: FieldMetaLite[],
  ) => {
    e.preventDefault();
    const fromId = subDrag?.index === index ? subDrag.fieldId : '';
    const gap = subDrop?.index === index ? subDrop.gap : list.length;
    if (fromId) {
      const ids = list.map((f) => f.id);
      const from = ids.indexOf(fromId);
      if (from >= 0) {
        const [moved] = ids.splice(from, 1);
        ids.splice(gap > from ? gap - 1 : gap, 0, moved);
        updateSub(index, { fieldOrder: ids });
      }
    }
    resetSubDrag();
  };

  const toggleSubField = (index: number, sub: DocSubConfig, fieldId: string, visible: boolean) => {
    const hidden = new Set(sub.hiddenFieldIds ?? []);
    if (visible) hidden.delete(fieldId);
    else hidden.add(fieldId);
    // 隐藏的字段不再参与必填校验，同步移出必填配置
    const required = visible
      ? sub.required ?? []
      : (sub.required ?? []).filter((id) => id !== fieldId);
    updateSub(index, { hiddenFieldIds: Array.from(hidden), required });
  };

  /** 关联记录取值规则：增删改（自动检测行首次编辑时才落盘） */
  const patchPickRules = (list: RelatedPickRule[]) =>
    onChange(updateDoc(config, { relatedPickRules: list }));

  /** 编辑规则：已持久化行就地更新；自动检测行（未落盘）落盘后再更新（按表+字段定位，避免闭包过期） */
  const patchRule = (entry: PickRuleEntry, patch: Partial<RelatedPickRule>) => {
    const hit = pickRules.findIndex(
      (r) => r.tableId === entry.rule.tableId && r.fieldId === entry.rule.fieldId,
    );
    if (hit >= 0) patchPickRules(pickRules.map((r, i) => (i === hit ? { ...r, ...patch } : r)));
    else patchPickRules([...pickRules, { ...entry.rule, ...patch }]);
  };

  /** 删除规则：自动检测行未落盘，无需删除 */
  const removeRule = (entry: PickRuleEntry) => {
    if (entry.index < 0) return;
    patchPickRules(pickRules.filter((_, i) => i !== entry.index));
  };

  const addPickRule = () => {
    const tableId = config.tableId as string;
    const first = fields.find(
      (f) => !f.unsupported && !f.isButton && (isLinkType(f.type) || f.type === FT.Text),
    );
    if (!tableId || !first) {
      Toast.warning('当前主表没有可配置的文本或关联字段');
      return;
    }
    patchPickRules([
      ...pickRules,
      {
        tableId,
        fieldId: first.id,
        // 首个字段为关联字段时默认走直连模式，来源表即其指向的表
        sourceTableId: isLinkType(first.type) && first.linkTableId ? first.linkTableId : '',
        createFieldIds: [],
      },
    ]);
  };

  /**
   * 人员字段候选来源配置行：
   * 来源表 + 来源人员字段 +（可选）来源表关联字段 与 本表关联字段 组成的筛选条件。
   */
  const renderUserRuleRow = (
    tableId: string,
    field: FieldMetaLite,
    localFields: FieldMetaLite[],
  ) => {
    const rule = userRules.find((r) => r.tableId === tableId && r.fieldId === field.id);
    const sourceFields = rule?.sourceTableId ? userSourceFieldMap[rule.sourceTableId] ?? [] : [];
    const sourceUserFields = sourceFields.filter((f) => f.type === FT.User);
    const conditionFields = sourceFields.filter((f) => isLinkType(f.type));
    const valueFields = localFields.filter((f) => isLinkType(f.type) && f.id !== field.id);
    return (
      <div className="link-rule" key={`${tableId}:${field.id}`}>
        <div className="link-rule-head">
          <strong>{field.name}</strong>
          <span className="cfg-hint">人员选项来源（可引用其他数据表中的人员字段）</span>
          {rule?.sourceTableId ? (
            <Button
              theme="borderless"
              size="small"
              onClick={() => updateUserRule(tableId, field.id, null)}
            >
              恢复默认候选
            </Button>
          ) : null}
        </div>
        <div className="doc-cfg-row">
          <span className="doc-cfg-label">来源表</span>
          <Select
            size="small"
            filter
            className="doc-cfg-input"
            value={rule?.sourceTableId ?? ''}
            placeholder="默认：当前表该列已有人员 + 当前用户"
            optionList={allTables.map((t) => ({ label: t.name, value: t.id }))}
            onChange={(v) => {
              const sourceTableId = String(v ?? '');
              if (!sourceTableId) {
                updateUserRule(tableId, field.id, null);
                return;
              }
              updateUserRule(tableId, field.id, {
                sourceTableId,
                sourceFieldId: '',
                filterFieldId: '',
                filterValueFieldId: '',
                valueScope: 'row',
              });
            }}
          />
        </div>
        {rule?.sourceTableId ? (
          <>
            <div className="doc-cfg-row">
              <span className="doc-cfg-label">来源人员字段</span>
              <Select
                size="small"
                filter
                className="doc-cfg-input"
                value={rule.sourceFieldId || ''}
                placeholder={
                  sourceUserFields.length ? '选择来源表上的人员字段' : '来源表没有人员字段'
                }
                optionList={sourceUserFields.map((f) => ({ label: f.name, value: f.id }))}
                onChange={(v) =>
                  updateUserRule(tableId, field.id, { sourceFieldId: String(v ?? '') })
                }
              />
            </div>
            <div className="doc-cfg-row">
              <span className="doc-cfg-label">筛选字段</span>
              <Select
                size="small"
                filter
                showClear
                className="doc-cfg-input"
                value={rule.filterFieldId ?? ''}
                placeholder="不筛选（可选）"
                optionList={conditionFields.map((f) => ({ label: f.name, value: f.id }))}
                onChange={(v) =>
                  updateUserRule(tableId, field.id, {
                    filterFieldId: String(v ?? ''),
                    filterValueFieldId: '',
                  })
                }
              />
              <span className="cfg-hint">来源表上用于匹配的关联字段</span>
            </div>
            {rule.filterFieldId ? (
              <div className="doc-cfg-row">
                <span className="doc-cfg-label">条件值字段</span>
                <Select
                  size="small"
                  filter
                  className="doc-cfg-input"
                  value={rule.filterValueFieldId ?? ''}
                  placeholder="本表上提供条件值的关联字段"
                  optionList={valueFields.map((f) => ({ label: f.name, value: f.id }))}
                  onChange={(v) =>
                    updateUserRule(tableId, field.id, {
                      filterValueFieldId: String(v ?? ''),
                      valueScope: 'row',
                    })
                  }
                />
                <span className="cfg-hint">按该字段当前值筛选来源记录</span>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    );
  };

  /** 可被带出的主表目标字段：去掉合同关联字段本身；关联字段也可作为目标（带出合同上的关联记录） */
  const mainTargets = targetCandidates(fields, doc.contractFieldId, true);
  const mainSources = sourceCandidates(fields, doc.contractFieldId);
  const hop1Sources = sourceCandidates(contractFields);
  const hop2Sources = sourceCandidates(customerFields);

  const mainGroups: SourceGroup[] = [
    { src: 'hop1', label: '合同', fields: hop1Sources },
    { src: 'hop2', label: '客户', fields: hop2Sources },
  ];

  const inferRules = doc.inferRules ?? [];

  const patchInferRule = (idx: number, patch: Partial<DocInferRule>) => {
    const list = inferRules.map((r, i) => (i === idx ? { ...r, ...patch } : r));
    onChange(updateDoc(config, { inferRules: list }));
  };

  const addInferRule = () => {
    const list: DocInferRule[] = [
      ...inferRules,
      {
        tableId: config.tableId ?? '',
        fieldId: '',
        keySrc: 'hop1',
        keyFieldId: '',
        ruleRows: DEFAULT_INFER_ROWS.map((r) => ({ ...r })),
      },
    ];
    onChange(updateDoc(config, { inferRules: list }));
  };

  const removeInferRule = (idx: number) => {
    onChange(updateDoc(config, { inferRules: inferRules.filter((_, i) => i !== idx) }));
  };

  /** 更新某条推断规则的第 ri 行内置规则 */
  const patchInferRow = (idx: number, ri: number, patch: Partial<DocInferRow>) => {
    const rows = (inferRules[idx]?.ruleRows ?? []).map((r, i) =>
      i === ri ? { ...r, ...patch } : r,
    );
    patchInferRule(idx, { ruleRows: rows });
  };

  /** 删除某条推断规则的第 ri 行内置规则 */
  const removeInferRow = (idx: number, ri: number) => {
    const rows = (inferRules[idx]?.ruleRows ?? []).filter((_, i) => i !== ri);
    patchInferRule(idx, { ruleRows: rows });
  };

  /** 推断来源字段候选：主表 / 合同 / 客户三个层级 */
  const inferSourceFields = (src: DocSource): FieldMetaLite[] =>
    src === 'main' ? mainSources : src === 'hop1' ? hop1Sources : hop2Sources;

  const renderInferRules = () => (
    <div className="doc-map">
      <div className="doc-map-head">
        <h3>组合推断（如：产品系列 = 合同产品线 + 模组）</h3>
        <span className="cfg-hint">
          直接用下方内置规则行（键=合同产品线 → 结果值=项目管理产品选项）；
          后缀来源含触发值、且命中行的变体=「有」时追加后缀。查不到键时显示兜底文案并且不写入；表单中推断值可人工改选。
        </span>
      </div>
      {inferRules.length ? (
        inferRules.map((rule, idx) => {
          const rows = rule.ruleRows ?? [];
          const keyFields = inferSourceFields(rule.keySrc);
          const suffixSrc = rule.suffixSrc ?? rule.keySrc;
          const suffixFields = inferSourceFields(suffixSrc);
          const fieldOpts = [
            { label: '主表', value: 'main' },
            { label: '合同', value: 'hop1' },
            { label: '客户', value: 'hop2' },
          ];
          return (
            <div className="pick-rule-row" key={`${rule.fieldId}:${idx}`}>
              <div className="pick-rule-line">
                <span className="pick-rule-label">目标字段</span>
                <Select
                  size="small"
                  className="pick-rule-field"
                  value={rule.fieldId}
                  placeholder="选择要自动推断的单选字段"
                  optionList={fields
                    .filter((f) => f.type === FT.SingleSelect)
                    .map((f) => ({ label: f.name, value: f.id }))}
                  onChange={(v) => patchInferRule(idx, { fieldId: String(v ?? '') })}
                />
                <span className="pick-rule-label">主键来源</span>
                <Select
                  size="small"
                  style={{ width: 92 }}
                  value={rule.keySrc}
                  optionList={fieldOpts}
                  onChange={(v) => patchInferRule(idx, { keySrc: String(v) as DocSource, keyFieldId: '' })}
                />
                <Select
                  size="small"
                  className="pick-rule-source"
                  value={rule.keyFieldId}
                  placeholder="产品线字段"
                  optionList={keyFields.map((f) => ({ label: f.name, value: f.id }))}
                  onChange={(v) => patchInferRule(idx, { keyFieldId: String(v ?? '') })}
                />
              </div>
              <div className="pick-rule-line">
                <span className="pick-rule-label">后缀来源</span>
                <Select
                  size="small"
                  style={{ width: 92 }}
                  value={suffixSrc}
                  optionList={fieldOpts}
                  onChange={(v) =>
                    patchInferRule(idx, { suffixSrc: String(v) as DocSource, suffixFieldId: '' })
                  }
                />
                <Select
                  size="small"
                  className="pick-rule-source"
                  value={rule.suffixFieldId ?? ''}
                  placeholder="模组字段（多选）"
                  optionList={suffixFields.map((f) => ({ label: f.name, value: f.id }))}
                  onChange={(v) => patchInferRule(idx, { suffixFieldId: String(v ?? '') })}
                />
                <Input
                  size="small"
                  style={{ width: 110 }}
                  value={rule.suffixTrigger ?? ''}
                  placeholder="触发值：开发费"
                  onChange={(v) => patchInferRule(idx, { suffixTrigger: v })}
                />
                <Input
                  size="small"
                  style={{ width: 96 }}
                  value={rule.suffixText ?? ''}
                  placeholder="后缀：(开发)"
                  onChange={(v) => patchInferRule(idx, { suffixText: v })}
                />
              </div>
              <div className="pick-rule-line">
                <span className="pick-rule-label">内置规则</span>
                <span className="cfg-hint">
                  共 {rows.length} 行（键=合同产品线，结果值=项目管理产品选项）
                </span>
                <Button
                  size="small"
                  onClick={() =>
                    setInferPaste({
                      text: inferRowsToText(rows),
                      apply: (next) => patchInferRule(idx, { ruleRows: next }),
                    })
                  }
                >
                  批量粘贴导入
                </Button>
                <Button
                  size="small"
                  theme="outline"
                  onClick={() => patchInferRule(idx, { ruleRows: [...rows, { key: '', value: '' }] })}
                >
                  + 加一行
                </Button>
              </div>
              {rows.length ? (
                rows.map((row, ri) => (
                  <div className="pick-rule-line" key={ri}>
                    <span className="pick-rule-label">键</span>
                    <Input
                      size="small"
                      style={{ width: 150 }}
                      value={row.key}
                      placeholder="合同产品线：U8-C"
                      onChange={(v) => patchInferRow(idx, ri, { key: v })}
                    />
                    <span className="pick-rule-label">结果值</span>
                    <Input
                      size="small"
                      style={{ width: 140 }}
                      value={row.value}
                      placeholder="项目管理产品选项：U8C"
                      onChange={(v) => patchInferRow(idx, ri, { value: v })}
                    />
                    <span className="pick-rule-label">变体</span>
                    <Input
                      size="small"
                      style={{ width: 72 }}
                      value={row.variant ?? ''}
                      placeholder="有"
                      onChange={(v) => patchInferRow(idx, ri, { variant: v })}
                    />
                    <Button size="small" theme="borderless" onClick={() => removeInferRow(idx, ri)}>
                      删除本行
                    </Button>
                  </div>
                ))
              ) : (
                <div className="cfg-empty">暂未配置内置规则行</div>
              )}
              <div className="pick-rule-line">
                <span className="pick-rule-label">变体命中值</span>
                <Input
                  size="small"
                  style={{ width: 80 }}
                  value={rule.ruleVariantYes ?? ''}
                  placeholder="有"
                  onChange={(v) => patchInferRule(idx, { ruleVariantYes: v })}
                />
                <span className="pick-rule-label">兜底文案</span>
                <Input
                  size="small"
                  style={{ width: 96 }}
                  value={rule.missText ?? ''}
                  placeholder="待映射"
                  onChange={(v) => patchInferRule(idx, { missText: v })}
                />
                <Button size="small" theme="borderless" onClick={() => removeInferRule(idx)}>
                  删除规则
                </Button>
              </div>
            </div>
          );
        })
      ) : (
        <div className="cfg-empty">未配置组合推断规则</div>
      )}
      <Button size="small" onClick={addInferRule}>
        + 新增推断规则
      </Button>
    </div>
  );

  /**
   * 读取来源字段的候选值：选项类字段取原生选项；
   * 查找引用 / 只读等非选项类字段按来源表数据收集去重文本作为候选。
   */
  const loadSourceOptions = async (
    tableId: string,
    fieldId: string,
    field?: FieldMetaLite,
  ): Promise<SelectOptionLite[]> => {
    if (!field || field.type === FT.SingleSelect || field.type === FT.MultiSelect) {
      return await listSelectOptions(tableId, fieldId);
    }
    const texts = await collectFieldTexts(tableId, field);
    return texts.map((t) => ({ id: t, name: t }));
  };

  /** 打开值映射弹窗：按来源字段取值逐项指定目标选项 */
  const openValueMap = async (opt: {
    target: FieldMetaLite;
    targetTableId: string | undefined;
    sourceTableId: string | undefined;
    /** 来源字段 id：选项类读取原生选项，其它类型按数据取文本 */
    valueMapSourceFieldId: string;
    /** 来源字段元信息：用于判断是否选项类（查找引用等多值来源按文本收集） */
    sourceField?: FieldMetaLite;
    valueMap: Array<{ from: string; to: string }>;
    apply: (rows: Array<{ from: string; to: string }>) => void;
  }) => {
    if (!opt.targetTableId || !opt.sourceTableId) {
      Toast.warning('来源表读取不到，暂时无法配置值映射');
      return;
    }
    try {
      const [targetOptions, sourceOptions] = await Promise.all([
        listSelectOptions(opt.targetTableId, opt.target.id),
        loadSourceOptions(opt.sourceTableId, opt.valueMapSourceFieldId, opt.sourceField),
      ]);
      // 已配置但当前候选里没有的来源补进来，避免历史映射在弹窗中丢失
      const extra = opt.valueMap
        .filter((m) => m.from && !sourceOptions.some((o) => o.name === m.from))
        .map((m) => ({ id: m.from, name: m.from }));
      const merged = [...sourceOptions, ...extra];
      setMapEdit({
        target: opt.target,
        targetOptions,
        sourceOptions: merged,
        rows: merged.map((o) => ({
          from: o.name,
          to: opt.valueMap.find((m) => m.from === o.name)?.to ?? '',
        })),
        apply: opt.apply,
      });
    } catch (e) {
      Toast.error(`读取选项失败：${String((e as Error)?.message ?? e)}`);
    }
  };

  const renderMappingRows = (
    targets: FieldMetaLite[],
    groups: SourceGroup[],
    defaultSrc: DocSource,
    defaultLabel: string,
    mapping: DocMapping | undefined,
    onMapping: (next: DocMapping) => void,
    enableValueMap?: {
      targetTableId: string | undefined;
      sourceTableIdOf: (src: DocSource) => string | undefined;
    },
  ) =>
    targets.map((target) => {
      // 关联目标只能由关联来源写入（写入的是关联记录），且关联的数据表要一致，避免配了不生效
      const linkTarget = isLinkType(target.type);
      const pickSources = (list: FieldMetaLite[]) =>
        linkTarget
          ? list.filter(
              (f) =>
                isLinkType(f.type) &&
                (!target.linkTableId || !f.linkTableId || f.linkTableId === target.linkTableId),
            )
          : list;
      const defaultFields = pickSources(groups.find((g) => g.src === defaultSrc)?.fields ?? []);
      const sameName = defaultFields.find((f) => f.name === target.name);
      // 当前生效的来源字段（用于判断是否可配合值映射）与已有映射
      const cur = currentSource(mapping, target.id);
      const srcOf: DocSource = cur !== AUTO && cur !== NONE && isSource(cur.split('|')[0])
        ? (cur.split('|')[0] as DocSource)
        : defaultSrc;
      const srcField =
        cur === AUTO
          ? sameName
          : cur === NONE
            ? undefined
            : groups.find((g) => g.src === srcOf)?.fields.find((x) => x.id === cur.split('|')[1]);
      const valueMap = mapping?.items?.find((it) => it.to === target.id)?.valueMap ?? [];
      // 值映射：单选 / 多选目标恒可配置（来源为查找引用 / 只读等多值字段时按来源数据取值映射）
      const canValueMap =
        !!enableValueMap && (target.type === FT.SingleSelect || target.type === FT.MultiSelect);
      return (
        <div className="doc-map-row" key={target.id}>
          <span className="doc-map-target" title={linkTarget ? `${target.name}（关联字段）` : target.name}>
            {target.name}
            {linkTarget ? '（关联）' : ''}
          </span>
          <Select
            size="small"
            filter
            className="doc-map-select"
            value={currentSource(mapping, target.id)}
            optionList={[
              {
                label: `自动（${defaultLabel}同名）：${sameName ? sameName.name : '无同名字段'}`,
                value: AUTO,
              },
              { label: '不带出', value: NONE },
              ...groups.flatMap((g) =>
                pickSources(g.fields).map((f) => ({
                  label: `${g.label}：${f.name}${isReadonlyType(f.type) ? '（只读）' : ''}`,
                  value: `${g.src}|${f.id}`,
                })),
              ),
            ]}
            onChange={(v) => onMapping(setMapping(mapping, target.id, String(v ?? AUTO), defaultSrc))}
          />
          {canValueMap ? (
            <Button
              size="small"
              theme="borderless"
              onClick={() => {
                if (!srcField) {
                  Toast.warning('请先为该字段选择来源字段，再配置值映射');
                  return;
                }
                openValueMap({
                  target,
                  targetTableId: enableValueMap!.targetTableId,
                  sourceTableId: enableValueMap!.sourceTableIdOf(srcOf),
                  valueMapSourceFieldId: srcField.id,
                  sourceField: srcField,
                  valueMap,
                  apply: (rows) =>
                    onMapping(withValueMap(mapping, target.id, srcOf, srcField.id, rows)),
                });
              }}
            >
              值映射{valueMap.length ? `（${valueMap.length}）` : ''}
            </Button>
          ) : null}
        </div>
      );
    });

  const allTables = tables.filter((t) => t.id !== config.tableId);

  return (
    <section className="cfg-card">
      <div className="cfg-card-head">
        <h2>6. 主子表单据新增</h2>
        {loading ? <Spin size="small" /> : null}
        <Switch checked={enabled} onChange={(v) => onChange(updateDoc(config, { enabled: !!v }))} />
      </div>
      <p className="cfg-hint">
        启用后浏览页出现「新增{config.doc?.name?.trim() || '单据'}」入口：选择合同后，合同字段按映射自动带出到主表记录并置为只读；
        子表以「字段做列、记录做行」的表格录入，字段可按配置从主表 / 合同 / 客户带出（可选查找引用等只读字段）。
        子表可不配置，此时单据只按主表字段带出并新增一条主表记录。
        来源为多值（查找引用 / 多选）且目标为单选时，每个值生成一行（如合同产品线）。
        保存时先写主表再逐张写子表，任一步失败会回滚本次全部新增。
      </p>

      {!enabled ? (
        <div className="cfg-empty">未启用，浏览页不显示单据新增入口</div>
      ) : (
        <>
          <div className="doc-cfg-row">
            <span className="doc-cfg-label">单据名称</span>
            <Input
              size="small"
              className="doc-cfg-input"
              value={doc.name ?? ''}
              placeholder="项目立项单"
              onChange={(v) => onChange(updateDoc(config, { name: v }))}
            />
            <span className="cfg-hint">用于入口按钮与页面标题</span>
          </div>

          <div className="doc-cfg-row">
            <span className="doc-cfg-label">合同关联字段</span>
            {linkFields.length ? (
              <Select
                size="small"
                className="doc-cfg-input"
                value={doc.contractFieldId ?? ''}
                placeholder="主表上指向合同表的关联字段"
                optionList={linkFields.map((f) => ({ label: f.name, value: f.id }))}
                onChange={(v) =>
                  onChange(updateDoc(config, { contractFieldId: String(v ?? ''), customerFieldId: '' }))
                }
              />
            ) : (
              <span className="cfg-hint">主表没有关联字段，无法选合同</span>
            )}
            {contractField && !contractTableId ? (
              <Tag size="small" color="orange">
                读不到合同表
              </Tag>
            ) : null}
          </div>

          <div className="doc-cfg-row">
            <span className="doc-cfg-label">客户关联字段</span>
            <Select
              size="small"
              className="doc-cfg-input"
              disabled={!contractTableId}
              value={doc.customerFieldId ?? ''}
              placeholder={contractTableId ? '合同表上指向客户表的关联字段' : '请先选择合同关联字段'}
              optionList={contractFields
                .filter((f) => isLinkType(f.type))
                .map((f) => ({ label: f.name, value: f.id }))}
              onChange={(v) => onChange(updateDoc(config, { customerFieldId: String(v ?? '') }))}
            />
            <span className="cfg-hint">客户信息从该字段关联的记录带出</span>
          </div>

          <div className="doc-map">
            <div className="doc-map-head">
              <h3>合同 / 客户 → 主表 带出字段</h3>
              <span className="cfg-hint">
                默认按合同字段同名自动带出，可逐项改为指定来源或不带出；
                已指定来源但未加入展示分组的字段，也会出现在单据表单中按来源带出（只读）。
                单选 / 多选目标按来源文本匹配目标字段的选项名称（查找引用等多值来源取全部文本，单选取第一个命中项），
                目标字段没有同名选项时不写入，并在表单该字段上提示「选项未匹配」。
                来源与目标选项名称不一致时，点该行「值映射」逐项指定对应关系
                （如「合同·开发类型」的值映射到「主表·是否有开发」的选项），来源是查找引用等多值字段也可按数据取值配置。
                目标为关联字段时（如「主表·关联客户」），来源须同样为关联字段（如「合同·关联客户」），保存时写入其关联记录
              </span>
            </div>
            {!contractTableId ? (
              <div className="cfg-empty">请先选择可用的合同关联字段</div>
            ) : mainTargets.length === 0 ? (
              <div className="cfg-empty">主表暂无可带出的字段</div>
            ) : (
              <>
                {renderMappingRows(mainTargets, mainGroups, 'hop1', '合同', doc.main, (next) =>
                  onChange(updateDoc(config, { main: next })),
                  {
                    targetTableId: config.tableId,
                    sourceTableIdOf: (s: DocSource) =>
                      s === 'main' ? config.tableId : s === 'hop1' ? contractTableId : customerTableId,
                  },
                )}
                {(() => {
                  const mapped = (doc.main?.items ?? []).filter((it) => it.valueMap?.length);
                  if (!mapped.length) return null;
                  return (
                    <div className="cfg-hint" style={{ marginTop: 6 }}>
                      已配置值映射：
                      {mapped
                        .map((it) => {
                          const toName = mainTargets.find((t) => t.id === it.to)?.name ?? it.to;
                          return `${toName}（${it.valueMap!.length} 项）`;
                        })
                        .join('；')}
                    </div>
                  );
                })()}
              </>
            )}
          </div>

          {contractTableId ? renderInferRules() : null}

          {fields.filter((f) => f.type === FT.User).length ? (
            <div className="doc-map">
              <div className="doc-map-head">
                <h3>主表人员字段选项来源</h3>
                <span className="cfg-hint">
                  默认候选为当前表该列已有人员 + 当前用户；可改为引用其他数据表的人员字段，并按关联字段筛选（如只取当前客户下的负责人）
                </span>
              </div>
              {fields
                .filter((f) => f.type === FT.User)
                .map((f) => renderUserRuleRow(config.tableId as string, f, fields))}
            </div>
          ) : null}

          <div className="doc-sub-cfg-list">
            <div className="doc-map-head">
              <h3>子表（可多张）</h3>
              <span className="cfg-hint">每张子表在新增页按表格录入且至少保留 1 行，字段来源可逐项配置；
                子表上直接指向客户档案子表的双向关联字段（如合同客户的联系人、地址）无需配置来源，自动只展示当前客户的关联记录，可选可新建并回写客户档案</span>
            </div>
            {subCond
              ? (() => {
                  const sub = subs[subCond.index];
                  const subFields = subFieldMap[sub?.tableId ?? ''] ?? [];
                  const candidates = targetCandidates(subFields, sub?.linkFieldId ?? '', true);
                  const target = candidates.find((f) => f.id === subCond.fieldId);
                  if (!sub || !target) return null;
                  return (
                    <FieldConditionDialog
                      visible
                      fieldName={target.name}
                      value={sub.fieldConditions?.[target.id]}
                      sourceFields={candidates.filter((f) => f.id !== target.id)}
                      onCancel={() => setSubCond(null)}
                      onOk={(next) => {
                        const conditions = { ...(sub.fieldConditions ?? {}) };
                        if (next) conditions[target.id] = next;
                        else delete conditions[target.id];
                        updateSub(subCond.index, {
                          fieldConditions: Object.keys(conditions).length
                            ? conditions
                            : undefined,
                        });
                        setSubCond(null);
                      }}
                    />
                  );
                })()
              : null}
            {subs.map((sub, idx) => {
              const subFields = subFieldMap[sub.tableId] ?? [];
              const tableOpts = allTables
                .filter(
                  (t) =>
                    t.id === sub.tableId ||
                    !subs.some((s, i) => i !== idx && s.tableId === t.id),
                )
                .map((t) => ({ label: t.name, value: t.id }));
              const linkCandidates = subFields.filter(
                (f) => isLinkType(f.type) && (!f.linkTableId || f.linkTableId === config.tableId),
              );
              const targets = targetCandidates(subFields, sub.linkFieldId, true);
              /** 当前子表可配置的字段，按已保存的顺序排列 */
              const orderedFields = orderedSubTargets(
                sub,
                subFields.filter(
                  (f) => !f.unsupported && !f.isButton && f.id !== sub.linkFieldId,
                ),
              );
              // 子表上指向客户档案的关联字段：可一键从合同的客户关联字段带出
              const customerLinkTarget = customerTableId
                ? targets.find((f) => isLinkType(f.type) && f.linkTableId === customerTableId)
                : undefined;
              const customerMapped =
                !!customerLinkTarget &&
                (sub.mapping?.items ?? []).some(
                  (it) => it.to === customerLinkTarget.id && !!it.from,
                );
              const tableName = tables.find((t) => t.id === sub.tableId)?.name ?? '未选择';
              // 未能进入「带出字段」的字段及原因：便于确认关联字段为何配置不了
              const excludedFields = subFields
                .filter((f) => f.id !== sub.linkFieldId && !targets.some((t) => t.id === f.id))
                .map((f) => ({
                  name: f.name,
                  reason: !f.type
                    ? '字段类型读取失败'
                    : f.unsupported
                      ? '字段类型不支持写入'
                      : isReadonlyType(f.type)
                        ? '只读字段（查找引用/公式等），无法写入'
                        : '不支持写入的字段类型',
                }));
              return (
                <div className="doc-sub-cfg" key={sub.tableId || `sub-${idx}`}>
                  <div className="doc-sub-cfg-head">
                    <h3>
                      子表 {idx + 1}：{tableName}
                    </h3>
                    <Button
                      theme="borderless"
                      type="danger"
                      size="small"
                      onClick={() => removeSub(idx)}
                    >
                      删除
                    </Button>
                  </div>

                  <div className="doc-cfg-row">
                    <span className="doc-cfg-label">子表</span>
                    <Select
                      size="small"
                      filter
                      className="doc-cfg-input"
                      value={sub.tableId || ''}
                      placeholder="选择子表数据表（名称按数据表名称显示）"
                      optionList={tableOpts}
                      onChange={(v) => {
                        const tableId = String(v ?? '');
                        if (tableId === sub.tableId) return;
                        changeSubTable(idx, tableId);
                      }}
                    />
                  </div>

                  <div className="doc-cfg-row">
                    <span className="doc-cfg-label">子表关联字段</span>
                    <Select
                      size="small"
                      className="doc-cfg-input"
                      disabled={!sub.tableId}
                      value={sub.linkFieldId || ''}
                      placeholder={sub.tableId ? '子表上指回主表的关联字段' : '请先选择子表'}
                      optionList={linkCandidates.map((f) => ({ label: f.name, value: f.id }))}
                      onChange={(v) => updateSub(idx, { linkFieldId: String(v ?? '') })}
                    />
                    <span className="cfg-hint">保存时自动写入对应的主表记录</span>
                  </div>

                  <div className="doc-cfg-row">
                    <span className="doc-cfg-label">子表必填字段</span>
                    <Select
                      multiple
                      filter
                      size="small"
                      className="doc-cfg-input"
                      maxTagCount={4}
                      value={sub.required ?? []}
                      placeholder={sub.tableId ? '提交时校验这些字段非空' : '请先选择子表'}
                      disabled={!sub.tableId}
                      optionList={targets.map((f) => ({ label: f.name, value: f.id }))}
                      onChange={(v) =>
                        updateSub(idx, { required: Array.isArray(v) ? v.map(String) : [] })
                      }
                    />
                  </div>

                  {subFields.length ? (
                    <div className="doc-cfg-row doc-cfg-block">
                      <span className="doc-cfg-label">字段顺序与显示</span>
                      <div className="doc-cfg-input">
                        <div
                          className={`sub-field-list${
                            subDrop?.index === idx ? ' is-drop-target' : ''
                          }`}
                          onDragOver={(e) => handleSubDragOver(e, idx)}
                          onDrop={(e) => handleSubDrop(e, idx, orderedFields)}
                        >
                          {orderedFields.map((f, fi) => {
                            const hidden = (sub.hiddenFieldIds ?? []).includes(f.id);
                            return (
                              <Fragment key={f.id}>
                                {subDrop?.index === idx && subDrop.gap === fi ? (
                                  <span className="sub-field-drop-line" />
                                ) : null}
                                <div
                                  className={`sub-field-row draggable${
                                    subDrag?.index === idx && subDrag.fieldId === f.id
                                      ? ' dragging'
                                      : ''
                                  }`}
                                  draggable
                                  data-sub-field
                                  onDragStart={(e) => {
                                    e.dataTransfer.effectAllowed = 'move';
                                    e.dataTransfer.setData('text/plain', f.id);
                                    setSubDrag({ index: idx, fieldId: f.id });
                                  }}
                                  onDragEnd={resetSubDrag}
                                >
                                  <span className="field-chip-grip" aria-hidden>
                                    ⠿
                                  </span>
                                  <span className="sub-field-name">
                                    {f.name}
                                    {f.type === FT.Attachment ? '（附件，可上传）' : ''}
                                  </span>
                                  <Switch
                                    size="small"
                                    checked={!hidden}
                                    onChange={(v) => toggleSubField(idx, sub, f.id, !!v)}
                                  />
                                  <span className="cfg-hint">{hidden ? '隐藏' : '显示'}</span>
                                  <Button
                                    size="small"
                                    theme={
                                      (sub.fieldConditions ?? {})[f.id] ? 'light' : 'borderless'
                                    }
                                    type="primary"
                                    onClick={() => setSubCond({ index: idx, fieldId: f.id })}
                                  >
                                    {(sub.fieldConditions ?? {})[f.id] ? '已设条件' : '条件'}
                                  </Button>
                                </div>
                              </Fragment>
                            );
                          })}
                          {subDrop?.index === idx && subDrop.gap === orderedFields.length ? (
                            <span className="sub-field-drop-line" />
                          ) : null}
                        </div>
                        <p className="cfg-hint" style={{ marginTop: 6 }}>
                          按住字段行拖动即可自由调整顺序，开关控制该字段是否展示；「条件」可配置当本行某个字段满足条件时，该字段是否显示 / 隐藏、是否必填。
                        </p>
                      </div>
                    </div>
                  ) : null}

                  {excludedFields.length ? (
                    <div className="doc-cfg-row">
                      <span className="doc-cfg-label">不可带出字段</span>
                      <span className="cfg-hint">
                        {excludedFields
                          .map((f) => `${f.name}：${f.reason}`)
                          .join('；')}
                      </span>
                    </div>
                  ) : null}

                  {sub.tableId && targets.some((f) => isLinkType(f.type)) ? (
                    <div className="doc-cfg-row doc-cfg-block">
                      <span className="doc-cfg-label">级联关联</span>
                      <div className="doc-cfg-input">
                        {targets
                          .filter((f) => isLinkType(f.type) && !!f.linkTableId)
                          .map((lf) => {
                            const rule = (doc.linkRules ?? []).find(
                              (r) => r.tableId === sub.tableId && r.fieldId === lf.id,
                            );
                            // 同一字段若已被「关联记录取值」显式接管，级联关联在运行时不会生效
                            const takenOver = (doc.relatedPickRules ?? []).some(
                              (r) => r.tableId === sub.tableId && r.fieldId === lf.id,
                            );
                            const depOptions = subFields.filter(
                              (f) =>
                                isLinkType(f.type) &&
                                f.id !== lf.id &&
                                f.id !== sub.linkFieldId,
                            );
                            const depField = rule
                              ? subFields.find((f) => f.id === rule.dependsOn)
                              : undefined;
                            const targetFields = linkTableFields[lf.linkTableId ?? ''] ?? [];
                            const filterOptions = targetFields.filter(
                              (f) =>
                                isLinkType(f.type) &&
                                (!depField?.linkTableId ||
                                  f.linkTableId === depField.linkTableId),
                            );
                            const createOptions = targetFields.filter(
                              (f) =>
                                isEditableType(f.type) &&
                                !f.unsupported &&
                                f.id !== rule?.filterFieldId,
                            );
                            return (
                              <div className="link-rule" key={lf.id}>
                                <div className="link-rule-head">
                                  <strong>{lf.name}</strong>
                                  <span className="cfg-hint">候选项按本行客户过滤</span>
                                </div>
                                {takenOver ? (
                                  <div
                                    className="cfg-hint"
                                    style={{
                                      color: 'var(--semi-color-warning)',
                                      padding: '0 0 4px',
                                    }}
                                  >
                                    该字段已由下方「关联记录取值」接管，级联关联对其不再生效。
                                  </div>
                                ) : null}
                                <div className="doc-cfg-row">
                                  <span className="doc-cfg-label">依赖字段</span>
                                  <Select
                                    size="small"
                                    filter
                                    className="doc-cfg-input"
                                    value={rule?.dependsOn ?? ''}
                                    placeholder="选择本行的客户名称字段"
                                    optionList={depOptions.map((f) => ({
                                      label: f.name,
                                      value: f.id,
                                    }))}
                                    onChange={(v) => {
                                      const dependsOn = String(v ?? '');
                                      if (!dependsOn) {
                                        updateRule(sub.tableId, lf.id, null);
                                        return;
                                      }
                                      updateRule(sub.tableId, lf.id, {
                                        dependsOn,
                                        filterFieldId: '',
                                        create: undefined,
                                      });
                                    }}
                                  />
                                </div>
                                {rule?.dependsOn ? (
                                  <div className="doc-cfg-row">
                                    <span className="doc-cfg-label">候选匹配字段</span>
                                    <Select
                                      size="small"
                                      filter
                                      className="doc-cfg-input"
                                      value={rule.filterFieldId || ''}
                                      placeholder="候选表上指向客户的关联字段"
                                      optionList={filterOptions.map((f) => ({
                                        label: f.name,
                                        value: f.id,
                                      }))}
                                      onChange={(v) =>
                                        updateRule(sub.tableId, lf.id, {
                                          filterFieldId: String(v ?? ''),
                                        })
                                      }
                                    />
                                  </div>
                                ) : null}
                                {rule?.dependsOn && rule.filterFieldId ? (
                                  <>
                                    <div className="doc-cfg-row">
                                      <span className="doc-cfg-label">允许新建</span>
                                      <Switch
                                        size="small"
                                        checked={!!rule.create?.enabled}
                                        onChange={(checked) =>
                                          updateRule(sub.tableId, lf.id, {
                                            create: checked
                                              ? {
                                                  enabled: true,
                                                  fieldIds: [],
                                                  preset: [
                                                    {
                                                      to: rule.filterFieldId,
                                                      fromDependency: true,
                                                    },
                                                  ],
                                                }
                                              : undefined,
                                          })
                                        }
                                      />
                                      <span className="cfg-hint">
                                        无可选项时在表单内新建，提交时落库
                                      </span>
                                    </div>
                                    {rule.create?.enabled ? (
                                      <div className="doc-cfg-row">
                                        <span className="doc-cfg-label">新建字段</span>
                                        <Select
                                          multiple
                                          filter
                                          size="small"
                                          className="doc-cfg-input"
                                          maxTagCount={4}
                                          value={rule.create.fieldIds}
                                          placeholder="新建弹窗中填写的关键字段"
                                          optionList={createOptions.map((f) => ({
                                            label: f.name,
                                            value: f.id,
                                          }))}
                                          onChange={(v) =>
                                            updateRule(sub.tableId, lf.id, {
                                              create: {
                                                ...rule.create!,
                                                fieldIds: Array.isArray(v)
                                                  ? v.map(String)
                                                  : [],
                                              },
                                            })
                                          }
                                        />
                                      </div>
                                    ) : null}
                                    {rule.create?.enabled ? (
                                      <div className="doc-cfg-row">
                                        <span className="doc-cfg-label">必填字段</span>
                                        <Select
                                          multiple
                                          filter
                                          size="small"
                                          className="doc-cfg-input"
                                          maxTagCount={4}
                                          value={rule.create.requiredFieldIds ?? []}
                                          placeholder="新建弹窗必填校验字段"
                                          optionList={createOptions.map((f) => ({
                                            label: f.name,
                                            value: f.id,
                                          }))}
                                          onChange={(v) =>
                                            updateRule(sub.tableId, lf.id, {
                                              create: {
                                                ...rule.create!,
                                                requiredFieldIds: Array.isArray(v)
                                                  ? v.map(String)
                                                  : [],
                                              },
                                            })
                                          }
                                        />
                                      </div>
                                    ) : null}
                                  </>
                                ) : null}
                              </div>
                            );
                          })}
                      </div>
                    </div>
                  ) : null}

                  {customerLinkTarget ? (
                    <div className="doc-cfg-row">
                      <span className="doc-cfg-label">客户搜索字段</span>
                      <Select
                        multiple
                        filter
                        size="small"
                        className="doc-cfg-input"
                        maxTagCount={4}
                        disabled={!customerFields.length}
                        value={sub.linkSearchFields?.[customerLinkTarget.id] ?? []}
                        placeholder="默认按客户名称搜索"
                        optionList={customerFields
                          .filter((f) => isSearchableType(f.type))
                          .map((f) => ({ label: f.name, value: f.id }))}
                        onChange={(v) =>
                          updateSub(idx, {
                            linkSearchFields: {
                              ...(sub.linkSearchFields ?? {}),
                              [customerLinkTarget.id]: Array.isArray(v) ? v.map(String) : [],
                            },
                          })
                        }
                      />
                      <span className="cfg-hint">重名时可按客户编号等字段检索并区分展示</span>
                    </div>
                  ) : null}

                  <div className="doc-map">
                    <div className="doc-map-head">
                      <h3>带出字段</h3>
                      <span className="cfg-hint">
                        默认按主表字段同名自动带出，可逐项改为主表 / 合同 / 客户字段（含查找引用等只读字段、关联字段取其展示文本）或不带出；
                        多值来源配到单选目标时，每个值生成一行。子表上指向客户档案的关联字段（如「合同客户名称」）
                        可指定来源为「合同：客户关联字段」，选中合同后自动带出客户，并允许在子表内手动改选。
                        子表上指向「客户联系人表 / 客户地址表」的关联字段（如「对接人 / 客户地址」）不要在此配置，
                        请在下方「关联记录取值」区内选择其来源字段与需带出的字段映射。
                      </span>
                      {customerLinkTarget && doc.customerFieldId && !customerMapped ? (
                        <Button
                          size="small"
                          theme="outline"
                          onClick={() =>
                            updateSub(idx, {
                              mapping: setMapping(
                                sub.mapping,
                                customerLinkTarget.id,
                                `hop1|${doc.customerFieldId}`,
                                'main',
                              ),
                            })
                          }
                        >
                          一键带出合同客户
                        </Button>
                      ) : null}
                    </div>
                    {!sub.tableId ? (
                      <div className="cfg-empty">请先选择子表</div>
                    ) : targets.length === 0 ? (
                      <div className="cfg-empty">该子表暂无可带出的字段</div>
                    ) : (
                      renderMappingRows(
                        targets,
                        [
                          { src: 'main', label: '主表', fields: mainSources },
                          { src: 'hop1', label: '合同', fields: hop1Sources },
                          { src: 'hop2', label: '客户', fields: hop2Sources },
                        ],
                        'main',
                        '主表',
                        sub.mapping,
                        (next) => updateSub(idx, { mapping: next }),
                      )
                    )}
                  </div>

                  {sub.tableId &&
                  subFields.some((f) => f.type === FT.User && f.id !== sub.linkFieldId) ? (
                    <div className="doc-map">
                      <div className="doc-map-head">
                        <h3>人员字段选项来源</h3>
                        <span className="cfg-hint">
                          可引用其他数据表的人员字段作为候选项，并按本行关联字段筛选（如只取当前客户下的负责人）
                        </span>
                      </div>
                      {subFields
                        .filter((f) => f.type === FT.User && f.id !== sub.linkFieldId)
                        .map((f) => renderUserRuleRow(sub.tableId, f, targets))}
                    </div>
                  ) : null}
                </div>
              );
            })}
            <Button
              theme="outline"
              size="small"
              disabled={!allTables.length}
              onClick={addSub}
              style={{ marginTop: 8 }}
            >
              + 新增子表
            </Button>
          </div>

          <div className="doc-map">
            <div className="doc-map-head">
              <h3>关联记录取值（关联记录带出）</h3>
              <span className="cfg-hint">
                触发字段为关联字段时（如子表「对接人」→ 客户联系人表）：选中记录即按「同名字段」自动带出到单据，可在此指定带出的来源字段。
                触发字段为文本字段时：从客户档案的关联字段取候选，支持无值时新建。
              </span>
            </div>
            <>
                {mergedRules.length === 0 ? (
                  <div className="cfg-hint">
                    未检测到指向外部表（客户联系人表 / 客户地址表等）的关联字段，可手动「添加关联记录取值规则」。
                  </div>
                ) : null}
                {mergedRules.map((entry) => {
                  const { rule } = entry;
                  const isMain = rule.tableId === config.tableId;
                  const subCfg = subs.find((s) => s.tableId === rule.tableId);
                  const ownerFields = isMain ? fields : subFieldMap[rule.tableId] ?? [];
                  const localFields = ownerFields.filter(
                    (f) =>
                      !f.unsupported &&
                      !f.isButton &&
                      (isLinkType(f.type) || f.type === FT.Text) &&
                      (!subCfg || f.id !== subCfg.linkFieldId),
                  );
                  // 触发字段为关联字段时走直连模式：来源表 = 该关联字段指向的表
                  const triggerMeta = localFields.find((f) => f.id === rule.fieldId);
                  const directTrigger =
                    !!triggerMeta && isLinkType(triggerMeta.type) && !!triggerMeta.linkTableId;
                  const targetId = directTrigger
                    ? (triggerMeta?.linkTableId ?? '')
                    : rule.sourceTableId;
                  const targetFields = pickTableFields[targetId] ?? [];
                  const backLinkOptions = targetFields.filter(
                    (f) => isLinkType(f.type) && f.linkTableId === customerTableId,
                  );
                  const createOptions = targetFields
                    .filter(
                      (f) =>
                        isEditableType(f.type) &&
                        !isReadonlyType(f.type) &&
                        f.id !== rule.backLinkFieldId,
                    )
                    .map((f) => ({ label: f.name, value: f.id }));
                  return (
                    <div className="pick-rule-row" key={`pick-${rule.tableId}-${rule.fieldId}`}>
                      <div className="pick-rule-line">
                        <Select
                          size="small"
                          className="pick-rule-table"
                          value={rule.tableId}
                          optionList={[
                            { label: '主表', value: config.tableId ?? '' },
                            ...subs
                              .filter((s) => !!s.tableId)
                              .map((s, i) => ({
                                label: `子表${i + 1}：${
                                  tables.find((t) => t.id === s.tableId)?.name ?? '未命名'
                                }`,
                                value: s.tableId,
                              })),
                          ]}
                          onChange={(v) =>
                            patchRule(entry, {
                              tableId: String(v ?? ''),
                              fieldId: '',
                              sourceFieldId: '',
                              sourceTableId: '',
                              backLinkFieldId: undefined,
                              createFieldIds: [],
                              requiredFieldIds: [],
                              inheritFields: [],
                            })
                          }
                        />
                        <Select
                          size="small"
                          className="pick-rule-field"
                          value={rule.fieldId}
                          placeholder="选择字段"
                          optionList={localFields.map((f) => ({
                            label: `${f.name}${isLinkType(f.type) ? '（关联）' : ''}`,
                            value: f.id,
                          }))}
                          onChange={(v) => {
                            const fid = String(v ?? '');
                            const f = localFields.find((x) => x.id === fid);
                            const direct = !!f && isLinkType(f.type) && !!f.linkTableId;
                            patchRule(entry, {
                              fieldId: fid,
                              sourceFieldId: '',
                              sourceTableId: direct ? (f.linkTableId as string) : '',
                              backLinkFieldId: undefined,
                              createFieldIds: [],
                              requiredFieldIds: [],
                              inheritFields: [],
                            });
                          }}
                        />
                        {directTrigger ? (
                          <>
                            <span className="cfg-hint pick-rule-source">
                              来源表：{tables.find((t) => t.id === targetId)?.name ?? '—'}
                            </span>
                            {/* 归属客户字段：候选表上指向「客户档案」的关联字段，运行时据此按当前客户收窄候选 */}
                            <Select
                              size="small"
                              className="pick-rule-backlink"
                              value={rule.matchFieldId ?? ''}
                              placeholder="归属客户字段（默认自动识别）"
                              optionList={backLinkOptions.map((f) => ({
                                label: f.name,
                                value: f.id,
                              }))}
                              onChange={(v) =>
                                patchRule(entry, { matchFieldId: String(v ?? '') })
                              }
                            />
                          </>
                        ) : (
                          <Select
                            size="small"
                            className="pick-rule-source"
                            value={rule.sourceFieldId}
                            placeholder="客户档案关联字段"
                            optionList={customerFields
                              .filter((f) => isLinkType(f.type))
                              .map((f) => ({ label: f.name, value: f.id }))}
                            onChange={(v) => {
                              const sourceId = String(v ?? '');
                              const sourceField = customerFields.find((f) => f.id === sourceId);
                              patchRule(entry, {
                                sourceFieldId: sourceId,
                                sourceTableId: sourceField?.linkTableId ?? '',
                                backLinkFieldId: undefined,
                                createFieldIds: [],
                                requiredFieldIds: [],
                                inheritFields: [],
                              });
                            }}
                          />
                        )}
                        {entry.persisted ? (
                          <Button
                            size="small"
                            theme="borderless"
                            type="danger"
                            onClick={() => removeRule(entry)}
                          >
                            删除
                          </Button>
                        ) : (
                          <Tag size="small" color="blue">
                            自动识别
                          </Tag>
                        )}
                      </div>
                      {directTrigger || rule.sourceFieldId ? (
                        <div className="pick-rule-line pick-rule-create">
                          <span className="cfg-hint">允许新建</span>
                          <Switch
                            size="small"
                            checked={!!rule.allowCreate}
                            onChange={(v) =>
                              patchRule(entry, {
                                allowCreate: !!v,
                                ...(v ? {} : { createFieldIds: [], requiredFieldIds: [] }),
                              })
                            }
                          />
                          {rule.allowCreate ? (
                            <>
                              <Select
                                size="small"
                                className="pick-rule-backlink"
                                value={rule.backLinkFieldId ?? ''}
                                placeholder="新建时回写客户的关联字段"
                                optionList={backLinkOptions.map((f) => ({
                                  label: f.name,
                                  value: f.id,
                                }))}
                                onChange={(v) =>
                                  patchRule(entry, { backLinkFieldId: String(v ?? '') })
                                }
                              />
                              <Select
                                size="small"
                                multiple
                                className="pick-rule-create-fields"
                                value={rule.createFieldIds ?? []}
                                placeholder="新建弹窗可填字段"
                                optionList={createOptions}
                                onChange={(v) =>
                                  patchRule(entry, {
                                    createFieldIds: (Array.isArray(v) ? v : []).map(String),
                                  })
                                }
                              />
                              <Select
                                size="small"
                                multiple
                                className="pick-rule-create-fields"
                                value={rule.requiredFieldIds ?? []}
                                placeholder="新建弹窗必填字段"
                                optionList={createOptions}
                                onChange={(v) =>
                                  patchRule(entry, {
                                    requiredFieldIds: (Array.isArray(v) ? v : []).map(String),
                                  })
                                }
                              />
                            </>
                          ) : null}
                        </div>
                      ) : null}
                      {directTrigger || rule.sourceFieldId
                        ? (() => {
                            const inherit = rule.inheritFields ?? [];
                            // 带出目标字段取规则所在表的字段：主表用主表字段，子表用该子表字段
                            const inheritTargets = ownerFields;
                            const fromOptions = targetFields
                              .filter((f) => !f.unsupported && !f.isButton)
                              .map((f) => ({ label: f.name, value: f.id }));
                            const toOptions = inheritTargets
                              .filter(
                                (f) =>
                                  !f.unsupported &&
                                  !f.isButton &&
                                  isEditableType(f.type) &&
                                  !isLinkType(f.type),
                              )
                              .map((f) => ({ label: f.name, value: f.id }));
                            const setInherit = (list: Array<{ to: string; from: string }>) =>
                              patchRule(entry, { inheritFields: list });
                            return (
                              <>
                                <div className="pick-rule-line pick-rule-create">
                                  <span className="cfg-hint">选中后带出</span>
                                  <Button
                                    size="small"
                                    theme="borderless"
                                    onClick={() => setInherit([...inherit, { to: '', from: '' }])}
                                  >
                                    + 添加带出字段
                                  </Button>
                                </div>
                                {inherit.map((item, i) => (
                                  <div className="pick-rule-line" key={`inherit-${rule.tableId}-${rule.fieldId}-${i}`}>
                                    <Select
                                      size="small"
                                      className="pick-rule-backlink"
                                      value={item.from || undefined}
                                      placeholder="联系人表字段"
                                      optionList={fromOptions}
                                      onChange={(v) =>
                                        setInherit(
                                          inherit.map((m, j) =>
                                            j === i ? { ...m, from: String(v ?? '') } : m,
                                          ),
                                        )
                                      }
                                    />
                                    <span className="cfg-hint">→</span>
                                    <Select
                                      size="small"
                                      className="pick-rule-backlink"
                                      value={item.to || undefined}
                                      placeholder="单据字段"
                                      optionList={toOptions}
                                      onChange={(v) =>
                                        setInherit(
                                          inherit.map((m, j) =>
                                            j === i ? { ...m, to: String(v ?? '') } : m,
                                          ),
                                        )
                                      }
                                    />
                                    <Button
                                      size="small"
                                      theme="borderless"
                                      type="danger"
                                      onClick={() =>
                                        setInherit(inherit.filter((_, j) => j !== i))
                                      }
                                    >
                                      删除
                                    </Button>
                                  </div>
                                ))}
                                {inherit.length ? (
                                  <div className="cfg-hint">
                                    选中联系人后自动带出；带出后可在单据上修改，改动将覆盖写回联系人记录
                                  </div>
                                ) : directTrigger ? (
                                  <div className="cfg-hint">
                                    未配置时按「同名字段」自动带出；如需指定，请添加带出字段
                                  </div>
                                ) : null}
                              </>
                            );
                          })()
                        : null}
                      {!targetId ? (
                        <div className="cfg-hint">请选择一个指向地址 / 联系人表的来源字段</div>
                      ) : null}
                      {(() => {
                        const fieldMeta = localFields.find((f) => f.id === rule.fieldId);
                        if (
                          fieldMeta &&
                          isLinkType(fieldMeta.type) &&
                          fieldMeta.linkTableId &&
                          fieldMeta.linkTableId !== targetId
                        ) {
                          return (
                            <div className="cfg-hint">
                              来源字段指向的数据表与目标关联字段不一致，请检查选择
                            </div>
                          );
                        }
                        return null;
                      })()}
                    </div>
                  );
                })}
                <Button size="small" theme="outline" onClick={addPickRule}>
                  + 添加关联记录取值规则
                </Button>
              </>
          </div>
        </>
      )}

      <Modal
        title="批量粘贴内置规则"
        visible={!!inferPaste}
        width={560}
        okText="导入"
        cancelText="取消"
        onCancel={() => setInferPaste(null)}
        onOk={() => {
          if (!inferPaste) return;
          const rows = parseInferRows(inferPaste.text);
          if (!rows.length) {
            Toast.warning('未解析到有效规则行（每行至少需要结果值与键）');
            return;
          }
          inferPaste.apply(rows);
          setInferPaste(null);
        }}
      >
        {inferPaste ? (
          <div>
            <p className="cfg-hint">
              每行一条规则，列用制表符或逗号分隔，列顺序：项目管理产品选项（结果值）/ 合同产品线（键）/
              有无开发变体（可选）。可直接从数据表复制粘贴；首行表头会自动忽略。导入会覆盖当前规则行。
            </p>
            <TextArea
              rows={12}
              value={inferPaste.text}
              placeholder={'U8C\tU8-C\t有\nU9\tU9\t有'}
              onChange={(v) => setInferPaste((prev) => (prev ? { ...prev, text: v } : prev))}
            />
          </div>
        ) : null}
      </Modal>

      <Modal
        title={`值映射：${mapEdit?.target.name ?? ''}`}
        visible={!!mapEdit}
        width={520}
        okText="保存映射"
        cancelText="取消"
        onCancel={() => setMapEdit(null)}
        onOk={() => {
          if (!mapEdit) return;
          mapEdit.apply(mapEdit.rows);
          setMapEdit(null);
        }}
      >
        {mapEdit ? (
          <div className="value-map">
            <p className="cfg-hint">
              左侧是来源字段的选项，右侧选择要写入的目标选项；留空表示不映射（仍按同名匹配）。
              未在列表中的来源值不会被改写。
            </p>
            {mapEdit.sourceOptions.length ? (
              mapEdit.sourceOptions.map((o, i) => (
                <div className="value-map-row" key={o.id}>
                  <span className="value-map-from" title={o.name}>
                    {o.name}
                  </span>
                  <span className="value-map-arrow">→</span>
                  <Select
                    size="small"
                    className="value-map-to"
                    value={mapEdit.rows[i]?.to ?? ''}
                    placeholder="不映射"
                    optionList={mapEdit.targetOptions.map((t) => ({ label: t.name, value: t.name }))}
                    onChange={(v) =>
                      setMapEdit((prev) => {
                        if (!prev) return prev;
                        const rows = prev.rows.map((r, idx) =>
                          idx === i ? { ...r, to: String(v ?? '') } : r,
                        );
                        return { ...prev, rows };
                      })
                    }
                  />
                </div>
              ))
            ) : (
              <div className="cfg-empty">来源字段读不到单选 / 多选选项，暂时无法配置值映射</div>
            )}
          </div>
        ) : null}
      </Modal>
    </section>
  );
}
