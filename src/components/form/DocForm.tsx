import { useEffect, useMemo, useRef, useState } from 'react';
import { Banner, Button, Empty, Modal, Select, Spin, Tag, Toast } from '@douyinfe/semi-ui';
import { FieldType } from '@lark-base-open/js-sdk';
import type {
  FieldMetaLite,
  PluginData,
  DocInferRule,
  DocSource,
  FilterItem,
  LinkRule,
  RecordRow,
  RelatedPickRule,
  UserFieldRule,
} from '../../types';
import { uid, visibleFieldIds } from '../../utils/configOps';
import { toneOf } from '../../utils/palette';
import { fieldLabel } from '../../utils/validator';
import { fieldState, makeCondCtx, type CondCtx, type FieldState } from '../../utils/condition';
import {
  buildFieldValue,
  cellTexts,
  formatCellValue,
  formatDateTime,
  isEmptyValue,
  toFormValue,
  type FormValue,
} from '../../utils/valueConverter';
import {
  clearMetaCache,
  isEditableType,
  isLinkType,
  isReadonlyType,
  isRefType,
  isTextType,
  listFieldsCached,
  listSelectOptions,
  type SelectOptionLite,
} from '../../services/baseService';
import {
  addRecord,
  deleteRecord,
  extractLinkIds,
  getRecordsByIds,
  listLinkCandidates,
  listRecordIdsByLink,
  listRecords,
  listUserCandidates,
  updateRecord,
  userFieldIdsOf,
  type LinkCandidate,
  type UserCandidate,
} from '../../services/recordService';
import {
  CUSTOMER_NOT_READY,
  collectAuto,
  docReady,
  fetchDocFillData,
  loadDocMeta,
  resolveMappingDetailed,
  splitCellValues,
  subTargets,
  type DocMeta,
  type DocSourceData,
  type DocSubMeta,
  type MappingIssue,
  type ResolvedMap,
  type SourceFields,
} from '../../services/docService';
import { FieldEditor } from './FieldEditor';
import { LinkFieldSelect } from './LinkFieldSelect';
import {
  buildInferTable,
  lookupInfer,
  similarKeys,
  type InferTableData,
} from '../../services/inferService';

const FT = FieldType as any;
const COLS = 2;
/** 草稿记录临时 id 前缀：只存在于前端状态，提交前必须替换成真实记录 id */
const TEMP_PREFIX = 'tmp:';

interface SubRowState {
  key: string;
  /** 已存在于数据表的子记录 id；空表示本次新增、保存时才落库 */
  recordId?: string;
  /** 用户填写的值 */
  values: Record<string, FormValue>;
  /** 多值来源拆分后按行带入的只读值（如合同产品线：一个值一行） */
  preset?: Record<string, FormValue>;
  /** 用户手动改写的值，优先级高于映射带出（如子表关联字段改选客户） */
  overrides?: Record<string, FormValue>;
  /** 关联记录取值字段（子表字段 id）→ 选中记录引用（带出 / 回写用） */
  pickRefs?: Record<string, PickRef>;
}

/** 「关联记录取值」字段选中记录后的行内引用：用于自动带出与改动回写 */
interface PickRef {
  /** 候选记录所在数据表 id（联系人表） */
  tableId: string;
  /** 已存在的记录 id（选中已有记录时） */
  recordId?: string;
  /** 表单内新建记录的临时 id（提交时才落库） */
  tempId?: string;
  /** 选中后带出的字段映射（来源记录字段 from → 单据字段 to） */
  inherit: Array<{ to: string; from: string }>;
  /** 带出时的快照值：提交时与之比较，不同即视为改动并回写 */
  base: Record<string, FormValue>;
}

interface MainRowState {
  key: string;
  /** 合同关联字段值（单选一条合同） */
  contractId: string;
  /** 用户填写的值 */
  values: Record<string, FormValue>;
  /** 合同/客户带出的原始单元格值（只读，提交时以系统带出值为准） */
  auto: Record<string, unknown>;
  /** 用户手动改选的值（优先于自动带出，如客户地址 / 联系人） */
  overrides?: Record<string, FormValue>;
  /** 关联记录取值字段（主表字段 id）→ 选中记录引用（带出 / 回写用） */
  pickRefs?: Record<string, PickRef>;
  /** 两级来源记录原始值（供子表按来源取数） */
  sourceData: DocSourceData | null;
  /** 是否按映射实时重算子表值：编辑态载入的历史值保持原样，改合同后才重新带出 */
  derive: boolean;
  loading: boolean;
  fillError: string;
  /** 子表 tableId → 行列表 */
  subs: Record<string, SubRowState[]>;
}

/** 一条关联记录带出引用及其所在表（主表 / 子表行）的取值与字段元信息 */
interface PickRefEntry {
  /** 规则所在表 id：主表为 config.tableId，子表为该子表 id */
  ownerTableId: string;
  /** 该表上关联记录取值字段 id */
  fieldId: string;
  ref: PickRef;
  /** 取该表上某目标字段的当前表单值 */
  valueOf: (to: string) => FormValue | undefined;
  /** 该表上某目标字段的字段元信息 */
  fieldOf: (to: string) => FieldMetaLite | undefined;
}

/** 表单内新建的关联记录草稿：提交单据时才真正落库 */
interface DraftRecord {
  tempId: string;
  /** 目标表 id（联系人表 / 地址表） */
  tableId: string;
  /** 已按目标字段类型构建好的写入值（含依赖预置关联） */
  payload: Record<string, unknown>;
  /** 下拉展示文本 */
  label: string;
  /** 创建时的依赖记录 id（用于按客户隔离草稿） */
  dependencyIds: string[];
  /** 目标表没有回写字段时：新建后回写客户档案的反向关联字段 */
  linkBack?: {
    tableId: string;
    recordId: string;
    fieldId: string;
    targetTableId: string;
    appendRecordIds: string[];
  };
}

/** 新建草稿弹窗的上下文 */
interface DraftFormState {
  rowKey: string;
  /** 子表 id；主表字段为空 */
  subTableId?: string;
  /** 子表行 key；主表字段为空 */
  subKey?: string;
  /** 当前关联字段（联系人 / 地址） */
  field: FieldMetaLite;
  /** 级联关联规则（子表） */
  rule?: LinkRule;
  /** 关联记录取值规则（客户档案反向关联字段） */
  pick?: { rule: RelatedPickRule; valueKind: 'link' | 'text' };
  /** 候选记录所在数据表 id */
  targetTableId: string;
  /** 新建回写客户的关联字段 id */
  backLinkFieldId?: string;
  /** 客户记录 id（预置关联） */
  customerRecordId: string;
  dependencyIds: string[];
  /** 目标表缺少回写字段时的兜底：更新客户档案反向关联字段 */
  linkBack?: {
    tableId: string;
    recordId: string;
    fieldId: string;
    targetTableId: string;
    appendRecordIds: string[];
  };
}

interface Props {
  open: boolean;
  /** create = 单据新增；edit = 编辑已有记录（与新增页同一套排版，含子表行编辑） */
  mode?: 'create' | 'edit';
  /** 编辑态要修改的主表记录 */
  record?: RecordRow | null;
  config: PluginData;
  fields: FieldMetaLite[];
  onCancel: () => void;
  onSaved: (message: string) => void;
}

function isBlank(v: FormValue | undefined): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (typeof v === 'number') return Number.isNaN(v);
  if (Array.isArray(v)) return v.length === 0;
  return false;
}

function errMsg(e: unknown): string {
  return String((e as Error)?.message ?? e);
}

/** 选项值映射：按来源选项名替换为目标选项名；未命中的保持原文本 */
function mapValueTexts(
  texts: string[],
  valueMap?: Array<{ from: string; to: string }>,
): string[] {
  if (!valueMap?.length) return texts;
  return texts.map((t) => valueMap.find((m) => m.from === t)?.to ?? t);
}

/** 带出字段的展示文本：选项类字段先按来源值归一成名称（含值映射），其它按原始单元格值渲染 */
function autoText(
  raw: unknown,
  field: FieldMetaLite,
  options: SelectOptionLite[],
  valueMap?: Array<{ from: string; to: string }>,
  dateMode?: 'date' | 'datetime',
): string {
  if (field.type === FT.SingleSelect || field.type === FT.MultiSelect) {
    // 查找引用 / 多选来源可能是数组或对象，先取文本（并按值映射换算），再翻译成选项名
    const names = mapValueTexts(cellTexts(raw), valueMap).map(
      (t) => options.find((o) => o.id === t)?.name ?? t,
    );
    if (names.length) return names.join('、');
  }
  return formatCellValue(raw, field, dateMode);
}

/** 表单值（可能来自主表/来源表）按目标字段渲染成展示文本 */
function displayText(
  value: FormValue | undefined,
  field: FieldMetaLite,
  options: SelectOptionLite[],
  users: UserCandidate[],
  dateMode?: 'date' | 'datetime',
): string {
  if (value === undefined || value === null || value === '') return '';
  const pick = (id: string) =>
    options.find((o) => o.id === id || o.name === id)?.name ??
    users.find((u) => u.id === id)?.name ??
    id;
  if (field.type === FT.SingleSelect) return pick(String(value));
  if (field.type === FT.MultiSelect || field.type === FT.User) {
    return (Array.isArray(value) ? value : [value])
      .map((x) => pick(String(x)))
      .filter(Boolean)
      .join('、');
  }
  if (field.type === FT.DateTime) return formatDateTime(Number(value), dateMode);
  if (field.type === FT.Checkbox) return value === true ? '是' : '';
  return formatCellValue(value, field, dateMode) || String(value);
}

/** 单选 / 多选目标值归一：把「名称」按目标选项映射成选项 id（关联来源带出的是展示文本） */
function optionIdValue(value: unknown, field: FieldMetaLite, options: SelectOptionLite[]): unknown {
  if (field.type !== FT.SingleSelect && field.type !== FT.MultiSelect) return value;
  if (!options.length || value === undefined || value === null || value === '') return value;
  const toId = (x: unknown): string => {
    const s = String(
      x && typeof x === 'object' ? ((x as any).id ?? (x as any).text ?? '') : (x ?? ''),
    );
    if (!s) return '';
    const hit = options.find((o) => o.id === s || o.name === s);
    return hit ? hit.id : s;
  };
  if (field.type === FT.SingleSelect) return toId(Array.isArray(value) ? value[0] : value);
  return (Array.isArray(value) ? value : [value]).map(toId).filter(Boolean);
}

/**
 * 单选 / 多选目标值归一：来源值（查找引用数组 / 对象 / 名称 / id）先归一成文本，
 * 再按目标选项名称匹配选项 id（其次按 id 匹配）。
 * unmatched 为目标选项里找不到的名称：调用方不应把这些值当作选项 id 写入。
 */
function selectTargetValue(
  raw: unknown,
  field: FieldMetaLite,
  options: SelectOptionLite[],
  valueMap?: Array<{ from: string; to: string }>,
): { value: FormValue; unmatched: string[] } {
  const ids: string[] = [];
  const unmatched: string[] = [];
  mapValueTexts(cellTexts(raw), valueMap).forEach((text) => {
    const hit = options.find((o) => o.name === text) ?? options.find((o) => o.id === text);
    if (hit) ids.push(hit.id);
    else unmatched.push(text);
  });
  if (field.type === FT.MultiSelect) return { value: Array.from(new Set(ids)), unmatched };
  return { value: ids[0] ?? '', unmatched };
}

/** 多值来源中的单个值 → 目标单选字段可用值（优先按名称匹配目标选项） */
function cellItem(raw: unknown): { id: string; name: string } {
  if (raw === null || raw === undefined) return { id: '', name: '' };
  let id = '';
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.id !== undefined) id = String(obj.id);
  } else if (typeof raw === 'string' || typeof raw === 'number') {
    id = String(raw);
  }
  const name = formatCellValue(raw) || id;
  return { id: id || name, name };
}

function sourceTag(src: DocSource): string {
  if (src === 'main') return '主表带出';
  if (src === 'hop1') return '合同带出';
  return '客户带出';
}

/** 主表记录里指向子表的关联字段（反向关联）保存的子记录 id */
function reverseChildIds(
  mainFields: FieldMetaLite[],
  record: RecordRow,
  subTableId: string,
): { hasReverse: boolean; ids: string[] } {
  const links = mainFields.filter((f) => isLinkType(f.type) && f.linkTableId === subTableId);
  const ids: string[] = [];
  links.forEach((f) =>
    extractLinkIds(record.fields[f.id]).forEach((id) => {
      if (!ids.includes(id)) ids.push(id);
    }),
  );
  return { hasReverse: links.length > 0, ids };
}

/** 分页扫描子表，按关联单元格值本地匹配（宿主不支持关联字段筛选时的兜底） */
async function scanSubRecords(
  sub: { tableId: string; linkFieldId: string; fields: FieldMetaLite[] },
  recordId: string,
): Promise<RecordRow[]> {
  const rows: RecordRow[] = [];
  let pageToken: number | undefined;
  for (let i = 0; i < 10; i += 1) {
    const page = await listRecords(sub.tableId, {
      pageSize: 200,
      ...(typeof pageToken === 'number' ? { pageToken } : {}),
      fields: sub.fields,
      withDisplay: true,
    });
    rows.push(
      ...page.records.filter((r) => extractLinkIds(r.fields[sub.linkFieldId]).includes(recordId)),
    );
    if (!page.hasMore || typeof page.pageToken !== 'number') break;
    pageToken = page.pageToken;
  }
  return rows;
}

/** 读取某张子表里归属当前主表记录的记录：反向关联优先，其次按关联字段筛选，最后分页扫描 */
async function fetchSubRecords(
  sm: DocSubMeta,
  record: RecordRow,
  mainFields: FieldMetaLite[],
): Promise<RecordRow[]> {
  const reverse = reverseChildIds(mainFields, record, sm.tableId);
  if (reverse.hasReverse) {
    return reverse.ids.length
      ? getRecordsByIds(sm.tableId, reverse.ids, userFieldIdsOf(sm.fields))
      : [];
  }
  try {
    const res = await listRecords(sm.tableId, {
      pageSize: 200,
      filterItems: [{ fieldId: sm.linkFieldId, operator: 'contains', value: record.recordId }],
      fields: sm.fields,
      withDisplay: true,
    });
    return res.records;
  } catch (e) {
    console.warn('[DocForm] 子表关联筛选失败，改为分页本地匹配:', e);
    return scanSubRecords(sm, record.recordId);
  }
}

/** 收集子表行里仍被引用的草稿临时 id（用户新建后又清除的不落库） */
function referencedDraftIds(
  rows: MainRowState[],
  drafts: Record<string, DraftRecord>,
  extraRefs: string[] = [],
): Set<string> {
  const refs = new Set<string>();
  rows.forEach((row) => {
    Object.values(row.overrides ?? {}).forEach((v) => {
      (Array.isArray(v) ? v : [v]).forEach((x) => {
        if (typeof x === 'string' && drafts[x]) refs.add(x);
      });
    });
    Object.values(row.subs).forEach((list) =>
      list.forEach((sub) => {
        [sub.values, sub.overrides, sub.preset].forEach((obj) => {
          Object.values(obj ?? {}).forEach((v) => {
            (Array.isArray(v) ? v : [v]).forEach((x) => {
              if (typeof x === 'string' && drafts[x]) refs.add(x);
            });
          });
        });
      }),
    );
  });
  // 文本字段选择「新建」时，值保存的是姓名而不是临时 id，需按引用关系补入
  extraRefs.forEach((id) => {
    if (drafts[id]) refs.add(id);
  });
  return refs;
}

/** 草稿临时 id → 真实记录 id；替换不到的直接丢弃，绝不把 tmp: 写入宿主 */
function resolveTempIds(
  value: FormValue | undefined,
  tempMap: Map<string, string>,
): FormValue | undefined {
  if (!Array.isArray(value)) return value;
  const out = value.map((v) => {
    const id = String(v);
    if (!id.startsWith(TEMP_PREFIX)) return v;
    return tempMap.get(id) ?? '';
  });
  return out.filter((v) => v !== '') as FormValue;
}

/**
 * 主子表单据新增页（如「项目立项单」）：
 * 选择合同 → 合同/客户字段带出到主表并置只读；每张子表自动新增 1 行，
 * 子表字段可按配置从主表值 / 合同记录 / 客户记录带出，其余字段由用户录入。
 * 支持逐条累加多条主表记录，保存时先主后子，任一步失败则补偿回滚。
 */
export function DocForm({
  open,
  mode = 'create',
  record = null,
  config,
  fields,
  onCancel,
  onSaved,
}: Props) {
  const doc = config.doc;
  const ready = docReady(doc);
  const editing = mode === 'edit' && !!record;

  const [meta, setMeta] = useState<DocMeta | null>(null);
  const [metaLoading, setMetaLoading] = useState(false);
  const [metaError, setMetaError] = useState('');
  const [rows, setRows] = useState<MainRowState[]>([]);
  const [saving, setSaving] = useState(false);
  /** 编辑态正在读取已关联的子表记录 */
  const [subsLoading, setSubsLoading] = useState(false);
  /** 编辑态被删除的已有子表记录：保存时统一删除 */
  const [removedSubs, setRemovedSubs] = useState<Array<{ tableId: string; recordId: string }>>([]);
  const [missing, setMissing] = useState<Record<string, string>>({});
  /** 表单内新建的关联记录草稿（tempId → 草稿），提交时统一落库 */
  const [drafts, setDrafts] = useState<Record<string, DraftRecord>>({});
  const [draftForm, setDraftForm] = useState<DraftFormState | null>(null);
  const [draftFields, setDraftFields] = useState<FieldMetaLite[]>([]);
  const [draftValues, setDraftValues] = useState<Record<string, FormValue>>({});
  /** 从当前子表行同名字段自动带出的弹窗字段 id（用于提示文案） */
  const [draftInherited, setDraftInherited] = useState<string[]>([]);
  const [draftOptions, setDraftOptions] = useState<Record<string, SelectOptionLite[]>>({});
  const [draftUsers, setDraftUsers] = useState<Record<string, UserCandidate[]>>({});
  const [draftLoading, setDraftLoading] = useState(false);
  /** 客户档案反向关联字段中的候选记录（按 表 + 记录 id 集合 缓存） */
  const [pickCandidates, setPickCandidates] = useState<Record<string, LinkCandidate[]>>({});
  const pickRequested = useRef<Set<string>>(new Set());
  /** 直连模式：候选表上「指向客户档案」的归属关联字段缓存（tableId → 字段 id，'' 表示未找到） */
  const matchFieldCache = useRef<Map<string, string>>(new Map());
  /** 已初始化的表单签名（mode:recordId）：元信息变化时据此跳过重置，避免把用户已选合同重置成空行 */
  const initedRef = useRef<string>('');
  /** 文本字段选择「新建联系人」后引用的草稿：提交时确保落库 */
  const textDraftRefs = useRef<Record<string, string>>({});
  /** 带出 / 回写涉及的来源记录表字段与选项缓存：tableId → { fields, options } */
  const pickTargetMetaRef = useRef<
    Record<string, { fields: FieldMetaLite[]; options: Record<string, SelectOptionLite[]> }>
  >({});
  /** 「自动带出后补跑选中后带出」的已处理签名，避免重复带出 */
  const autoInheritDone = useRef<Set<string>>(new Set());
  /** 自动带出执行器：定义在组件后段（依赖后置的辅助函数），运行期经此引用调用 */
  const runAutoInheritRef = useRef<(() => void) | null>(null);
  /** 当前新建弹窗的必填字段：按规则配置，优先关联记录取值规则，其次级联关联规则新建策略 */
  const draftRequiredIds = draftForm
    ? draftForm.pick?.rule.requiredFieldIds ?? draftForm.rule?.create?.requiredFieldIds ?? []
    : [];

  const fieldMap = useMemo(() => new Map(fields.map((f) => [f.id, f])), [fields]);
  const cfgMap = useMemo(() => new Map(config.fields.map((c) => [c.fieldId, c])), [config.fields]);
  /** 主表上的合同关联字段（合同选择器 + 保存时写关联值） */
  const contractField = doc?.contractFieldId ? fieldMap.get(doc.contractFieldId) : undefined;

  /** 级联关联规则（子表关联字段按本行依赖过滤候选，支持内联新建） */
  const linkRules = useMemo<LinkRule[]>(() => doc?.linkRules ?? [], [doc?.linkRules]);
  /** 人员字段候选来源规则（引用其他表人员字段，可按条件筛选） */
  const userRules = useMemo<UserFieldRule[]>(() => doc?.userRules ?? [], [doc?.userRules]);
  const userRuleOf = (tableId: string | undefined, fieldId: string): UserFieldRule | undefined =>
    tableId ? userRules.find((r) => r.tableId === tableId && r.fieldId === fieldId) : undefined;
  /** 关联记录取值规则（客户档案反向关联的地址 / 联系人）：显式配置，优先于自动识别 */
  const explicitPickRules = useMemo<RelatedPickRule[]>(
    () => doc?.relatedPickRules ?? [],
    [doc?.relatedPickRules],
  );

  /** 展示分组内的字段 id（用于区分「仅带出」的额外字段） */
  const groupFieldIds = useMemo(() => {
    const s = new Set<string>();
    config.groups.forEach((g) => visibleFieldIds(config, g).forEach((id) => s.add(id)));
    return s;
  }, [config]);

  /**
   * 主表可填字段：展示分组内可见字段 + 显式配置了来源映射的额外字段。
   * 后者即使没有加入展示分组，也要出现在单据表单里按来源带出（只读）。
   * 关联字段同样参与：可由合同/客户的关联字段带出关联记录并写入主表。
   */
  const mainDisplay = useMemo(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    config.groups.forEach((g) =>
      visibleFieldIds(config, g).forEach((id) => {
        if (!seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }),
    );
    (doc?.main?.items ?? []).forEach((it) => {
      if (!it?.to || !it.from || seen.has(it.to)) return;
      // 配置中关闭「显示」的字段不参与单据录入：即使配了来源映射也不再出现在表单里
      if (cfgMap.get(it.to)?.visible === false) return;
      seen.add(it.to);
      ids.push(it.to);
    });
    // 配置了「关联记录取值」的主表字段即使未加入分组，也要出现在表单中
    explicitPickRules.forEach((r) => {
      if (r.tableId !== config.tableId || seen.has(r.fieldId)) return;
      if (cfgMap.get(r.fieldId)?.visible === false) return;
      seen.add(r.fieldId);
      ids.push(r.fieldId);
    });
    return ids
      .filter((id) => id !== doc?.contractFieldId)
      .map((id) => fieldMap.get(id))
      .filter((f): f is FieldMetaLite => !!f && !f.unsupported && isEditableType(f.type));
  }, [config, cfgMap, fieldMap, doc?.contractFieldId, doc?.main, explicitPickRules]);

  /**
   * 主表字段按后台「分组与布局」排版：分组名称 / 颜色 / 列数 / 分组顺序 / 组内顺序与配置一致，
   * 新增态与编辑态共用这一套区块。
   * 未加入分组、但被带出映射或关联记录取值追加进来的字段，在末尾单独成一个区块，保证仍然可见。
   */
  const mainBlocks = useMemo(() => {
    const shown = new Set(mainDisplay.map((f) => f.id));
    const blocks = config.groups
      .map((g) => ({
        key: g.id,
        name: g.name,
        color: g.color,
        columns: g.columns,
        fields: visibleFieldIds(config, g)
          .filter((id) => shown.has(id))
          .map((id) => fieldMap.get(id))
          .filter((f): f is FieldMetaLite => !!f),
      }))
      .filter((b) => b.fields.length > 0);
    const grouped = new Set(blocks.flatMap((b) => b.fields.map((f) => f.id)));
    const extra = mainDisplay.filter((f) => !grouped.has(f.id));
    if (extra.length) {
      blocks.push({
        key: '__extra__',
        name: '其他信息',
        color: '#646a73',
        columns: COLS,
        fields: extra,
      });
    }
    return blocks;
  }, [config, fieldMap, mainDisplay]);

  /** 每张子表的可填字段 */
  const subTargetMap = useMemo(() => {
    const m = new Map<string, FieldMetaLite[]>();
    meta?.subMetas.forEach((sm) => m.set(sm.tableId, subTargets(sm, sm.fields)));
    return m;
  }, [meta]);

  /** 可作为「主表来源」的字段：含查找引用等只读字段与关联字段（取其展示文本），口径与配置面板一致 */
  const mainSourceFields = useMemo(
    () =>
      fields.filter(
        (f) =>
          f.id !== doc?.contractFieldId &&
          !f.unsupported &&
          !f.isButton &&
          (isEditableType(f.type) || isReadonlyType(f.type) || isLinkType(f.type)),
      ),
    [fields, doc?.contractFieldId],
  );

  /** 三类来源可用字段 */
  const sourceFields = useMemo<SourceFields>(
    () => ({
      main: mainSourceFields,
      hop1: meta?.contractFields ?? [],
      hop2: meta?.customerFields ?? [],
    }),
    [mainSourceFields, meta],
  );

  const mainResolution = useMemo(
    () =>
      meta
        ? resolveMappingDetailed(mainDisplay, sourceFields, doc?.main, 'hop1')
        : { pairs: [] as ResolvedMap[], issues: [] as MappingIssue[] },
    [meta, mainDisplay, sourceFields, doc?.main],
  );
  const mainPairs = mainResolution.pairs;

  /** 子表 tableId → (目标字段 id → 来源解析)，同时保留解析失败的目标字段 */
  const subResolution = useMemo(() => {
    const m = new Map<
      string,
      { pairMap: Map<string, ResolvedMap>; issues: MappingIssue[] }
    >();
    meta?.subMetas.forEach((sm) => {
      const targets = subTargetMap.get(sm.tableId) ?? [];
      const { pairs, issues } = resolveMappingDetailed(targets, sourceFields, sm.mapping, 'main');
      m.set(sm.tableId, { pairMap: new Map(pairs.map((p) => [p.to.id, p])), issues });
    });
    return m;
  }, [meta, subTargetMap, sourceFields]);

  const subResolved = useMemo(() => {
    const m = new Map<string, Map<string, ResolvedMap>>();
    subResolution.forEach((v, k) => m.set(k, v.pairMap));
    return m;
  }, [subResolution]);

  /**
   * 自动识别「客户档案关联记录」字段：
   * 1. 来源为客户档案关联字段，目标为文本（联系人）或同表关联字段（地址）；
   * 2. 子表上直接指向客户档案子表的双向关联字段（如交接单子表·联系人 → 客户联系人表），
   *    未配置映射时也按客户档案上的反向关联字段自动取候选。
   * 自动生成的规则默认允许新建，新建字段和回写字段在打开弹窗时自动推导。
   */
  const autoPickRules = useMemo<RelatedPickRule[]>(() => {
    const out: RelatedPickRule[] = [];
    const add = (tableId: string | undefined, p: ResolvedMap) => {
      if (!tableId || p.src !== 'hop2' || !p.from?.linkTableId || !isLinkType(p.from.type)) {
        return;
      }
      const to = p.to;
      const isText = to.type === FT.Text;
      const isLink = isLinkType(to.type);
      if (!isText && !isLink) return;
      if (isLink) {
        // 目标关联字段：直连模式 —— 选中该关联记录即从记录本身带出字段，
        // 来源表取触发字段指向的数据表，不再绕经客户档案的反向关联字段。
        if (!to.linkTableId) return;
        out.push({
          tableId,
          fieldId: to.id,
          sourceTableId: to.linkTableId,
          allowCreate: true,
        });
        return;
      }
      // 目标文本字段：沿用旧链路，候选取自客户档案上的反向关联字段
      out.push({
        tableId,
        fieldId: to.id,
        sourceFieldId: p.from.id,
        sourceTableId: p.from.linkTableId,
        allowCreate: true,
      });
    };
    mainPairs.forEach((p) => add(config.tableId, p));
    subResolution.forEach((v, tableId) => v.pairMap.forEach((p) => add(tableId, p)));

    // 子表上直接指向外部表的关联字段（如对接人 → 客户联系人表 / 客户地址表）：
    // 直连模式，选中记录即按同名字段带出；候选运行时会按「候选表指向客户档案的归属字段」收窄到当前客户。
    // 不再要求客户档案上有反向关联字段（联系人表/地址表本身已带指向客户档案的关联字段即可）。
    meta?.subMetas.forEach((sm) => {
      sm.fields.forEach((f) => {
        if (!isLinkType(f.type) || !f.linkTableId || f.id === sm.linkFieldId) return;
        // 已解析出映射的字段按映射处理，避免覆盖管理员意图
        if (subResolution.get(sm.tableId)?.pairMap.has(f.id)) return;
        out.push({
          tableId: sm.tableId,
          fieldId: f.id,
          sourceTableId: f.linkTableId,
          allowCreate: true,
        });
      });
    });

    // 主表上直接指向外部表的关联字段（如主表·对接人 → 客户联系人表 / 客户地址表）：
    // 直连模式，选中记录即按同名字段带出；排除指向主表 / 合同表 / 客户表 / 子表的结构性关联。
    const subIds = new Set((meta?.subMetas ?? []).map((sm) => sm.tableId));
    const isExternal = (id: string) =>
      !!id &&
      id !== config.tableId &&
      id !== meta?.contractTableId &&
      id !== meta?.customerTableId &&
      !subIds.has(id);
    const mainTableId = config.tableId;
    if (mainTableId) {
      fields.forEach((f) => {
        if (!isLinkType(f.type) || !f.linkTableId || f.id === doc?.contractFieldId) return;
        if (!isExternal(f.linkTableId)) return;
        // 已解析出映射的字段按映射处理，避免覆盖管理员意图
        if (mainPairs.some((p) => p.to.id === f.id)) return;
        out.push({
          tableId: mainTableId,
          fieldId: f.id,
          sourceTableId: f.linkTableId,
          allowCreate: true,
        });
      });
    }
    return out;
  }, [mainPairs, subResolution, config.tableId, meta, fields, doc?.contractFieldId]);

  /** 显式规则覆盖自动识别结果；触发字段为关联字段时强制走直连模式 */
  const allPickRules = useMemo<RelatedPickRule[]>(() => {
    const lookup = (tableId: string, fieldId: string): FieldMetaLite | undefined =>
      tableId === config.tableId
        ? fieldMap.get(fieldId)
        : meta?.subMetas.find((m) => m.tableId === tableId)?.fields.find((f) => f.id === fieldId);
    const m = new Map<string, RelatedPickRule>();
    autoPickRules.forEach((r) => m.set(`${r.tableId}:${r.fieldId}`, r));
    explicitPickRules.forEach((r) => {
      const t = r.tableId ? lookup(r.tableId, r.fieldId) : undefined;
      const direct = !!t && isLinkType(t.type) && !!t.linkTableId;
      m.set(
        `${r.tableId}:${r.fieldId}`,
        direct ? { ...r, sourceFieldId: '', sourceTableId: t.linkTableId as string } : r,
      );
    });
    return Array.from(m.values());
  }, [autoPickRules, explicitPickRules, fieldMap, meta, config.tableId]);

  const pickRuleOf = (tableId: string | undefined, fieldId: string): RelatedPickRule | undefined =>
    tableId ? allPickRules.find((r) => r.tableId === tableId && r.fieldId === fieldId) : undefined;

  /** 显式配置了来源但解析失败的目标字段：表单顶部统一提示，不再静默不带出 */
  const mappingIssues = useMemo(() => {
    const all: MappingIssue[] = [...mainResolution.issues];
    subResolution.forEach((v) => all.push(...v.issues));
    const seen = new Set<string>();
    return all.filter((it) => {
      if (seen.has(it.targetId)) return false;
      seen.add(it.targetId);
      return true;
    });
  }, [mainResolution, subResolution]);

  /** 是否有任何字段依赖合同的客户信息（含子表关联字段指向客户的情况） */
  const needCustomer = useMemo(() => {
    const pairs: ResolvedMap[] = [...mainResolution.pairs];
    subResolved.forEach((m) => m.forEach((p) => pairs.push(p)));
    return pairs.some(
      (p) =>
        p.src === 'hop2' ||
        (p.src === 'hop1' && !!meta?.customerFieldId && p.from.id === meta.customerFieldId),
    );
  }, [mainResolution, subResolved, meta?.customerFieldId]);

  /** 全部子表可填字段，用于加载选项/人员候选 */
  const allSubFields = useMemo(() => {
    const list: Array<[string, FieldMetaLite]> = [];
    meta?.subMetas.forEach((sm) =>
      (subTargetMap.get(sm.tableId) ?? []).forEach((f) => list.push([sm.tableId, f])),
    );
    return list;
  }, [meta, subTargetMap]);

  // 选项/人员候选：单选多选走原生选项，人员字段取列内已有人员
  const [options, setOptions] = useState<Record<string, SelectOptionLite[]>>({});
  const [users, setUsers] = useState<Record<string, UserCandidate[]>>({});

  useEffect(() => {
    if (!open || !meta) return;
    let alive = true;
    const targets: Array<[string, FieldMetaLite]> = [];
    if (config.tableId) mainDisplay.forEach((f) => targets.push([config.tableId as string, f]));
    allSubFields.forEach(([t, f]) => targets.push([t, f]));
    targets.forEach(([tableId, f]) => {
      const key = `${tableId}:${f.id}`;
      if (f.type === FT.SingleSelect || f.type === FT.MultiSelect) {
        if (options[key]) return;
        listSelectOptions(tableId, f.id)
          .then((list) => {
            if (alive) setOptions((prev) => ({ ...prev, [key]: list }));
          })
          .catch(() => undefined);
      } else if (f.type === FT.User) {
        if (users[key]) return;
        listUserCandidates(tableId, f.id)
          .then((list) => {
            if (alive) setUsers((prev) => ({ ...prev, [key]: list }));
          })
          .catch(() => undefined);
      }
    });
    return () => {
      alive = false;
    };
  }, [open, meta, config.tableId, mainDisplay, allSubFields, options, users]);

  // 元信息：合同表 / 客户表 / 各子表字段
  useEffect(() => {
    if (!open || !ready) return;
    let alive = true;
    setMetaLoading(true);
    setMetaError('');
    loadDocMeta(doc, fields)
      .then((m) => {
        if (alive) setMeta(m);
      })
      .catch((e) => {
        if (alive) setMetaError(`读取单据配置失败：${errMsg(e)}`);
      })
      .finally(() => {
        if (alive) setMetaLoading(false);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, ready, doc, fields]);

  const newSubRow = (): SubRowState => ({ key: uid('s'), values: {} });

  /** 每张配置的子表各生成 1 行（E1/A7、E2/A3） */
  const emptySubs = (): Record<string, SubRowState[]> => {
    const out: Record<string, SubRowState[]> = {};
    meta?.subMetas.forEach((sm) => {
      out[sm.tableId] = [newSubRow()];
    });
    return out;
  };

  const newMainRow = (): MainRowState => ({
    key: uid('m'),
    contractId: '',
    values: {},
    auto: {},
    sourceData: null,
    derive: true,
    loading: false,
    fillError: '',
    subs: emptySubs(),
  });

  /**
   * 「关联记录取值」字段是指向外部表的关联字段时按单选处理，写入时只取第一条。
   * 只能在「提交写入」环节调用，不能用于取值/展示环节：
   * LinkFieldSelect 单选模式虽然只渲染 value[0]，但下拉候选项来自 value 的全部记录，
   * 取值层提前收敛会让用户只剩一条可选（客户档案关联多条联系人时表现为"只能读到一条"）。
   * 字段 id 在数据表内全局唯一，因此只按 field.id 命中规则即可。
   */
  const singlePickValue = (
    field: FieldMetaLite,
    v: FormValue | undefined,
  ): FormValue | undefined =>
    Array.isArray(v) && v.length > 1 && isLinkType(field.type) && allPickRules.some((r) => r.fieldId === field.id)
      ? v.slice(0, 1)
      : v;

  /** 编辑态：用已有记录初始化主表行（历史值按普通值载入，不再强行重算映射） */
  const editMainRow = (row: RecordRow): MainRowState => {
    const values: Record<string, FormValue> = {};
    // 除展示字段外，也载入关联/可编辑字段：人员来源规则可能用未展示的关联字段做筛选条件
    fields.forEach((f) => {
      if (isEditableType(f.type) || isLinkType(f.type)) {
        values[f.id] = toFormValue(row.fields?.[f.id], f);
      }
    });
    const contractIds = contractField ? extractLinkIds(row.fields?.[contractField.id]) : [];
    return {
      key: uid('m'),
      contractId: contractIds[0] ?? '',
      values,
      auto: {},
      sourceData: null,
      derive: false,
      loading: false,
      fillError: '',
      subs: {},
    };
  };

  // 打开时初始化：新增态给一行空白主表记录；编辑态载入已有记录与子表记录。
  // 用 initedRef 记录已初始化的签名：meta/字段等后续变化不重置 rows，
  // 避免「选了合同后因元信息刷新被重置成空行 → patchRow 失配」的首次空白问题。
  useEffect(() => {
    if (!open || !meta) return;
    const sig = `${mode}:${record?.recordId ?? ''}`;
    if (initedRef.current === sig) return;
    initedRef.current = sig;
    setMissing({});
    setDrafts({});
    textDraftRefs.current = {};
    pickRequested.current.clear();
    autoInheritDone.current.clear();
    setPickCandidates({});
    setDraftForm(null);
    setRemovedSubs([]);

    if (mode === 'edit' && record) {
      const base = editMainRow(record);
      setRows([base]);
      let alive = true;
      setSubsLoading(true);
      (async () => {
        const out: Record<string, SubRowState[]> = {};
        for (const sm of meta.subMetas) {
          const targets = subTargetMap.get(sm.tableId) ?? [];
          const list = await fetchSubRecords(sm, record, fields);
          out[sm.tableId] = list.map((rec) => {
            const values: Record<string, FormValue> = {};
            targets.forEach((f) => {
              values[f.id] = toFormValue(rec.fields?.[f.id], f);
            });
            return { key: uid('s'), recordId: rec.recordId, values };
          });
        }
        if (!alive) return;
        setRows((prev) =>
          prev.map((r) => (r.key === base.key ? { ...r, subs: out } : r)),
        );
      })()
        .catch((e) => {
          if (alive) Toast.error(`读取子表记录失败：${errMsg(e)}`);
        })
        .finally(() => {
          if (alive) setSubsLoading(false);
        });
      // 编辑态同样按记录里的合同载入来源上下文：关联记录取值的候选与带出依赖它
      // （仅作为候选/带出上下文，不重算历史值，故不改 auto / derive）
      if (base.contractId) {
        fetchDocFillData(meta, base.contractId)
          .then((data) => {
            if (!alive) return;
            setRows((prev) =>
              prev.map((r) => (r.key === base.key ? { ...r, sourceData: data } : r)),
            );
          })
          .catch(() => {});
      }
      return () => {
        alive = false;
      };
    }

    setRows([newMainRow()]);
    setSubsLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, meta, mode, record?.recordId]);

  // 关闭时清空初始化标记，保证下次打开同一表单能重新初始化
  useEffect(() => {
    if (!open) initedRef.current = '';
  }, [open]);

  /** 旧链路候选缓存键：按「候选表 + 候选记录 id 集合」 */
  const pickKeyOf = (tableId: string, ids: string[]): string =>
    `${tableId}:${Array.from(new Set(ids)).sort().join(',')}`;
  /** 直连模式候选缓存键：按「候选表 + 归属字段 + 当前客户」 */
  const pickDirectKey = (tableId: string, matchFieldId: string, customerId: string): string =>
    `cust|${tableId}|${matchFieldId}|${customerId}`;

  /** 旧链路：客户档案反向关联字段里保存的候选记录 id；直连模式走正向反查，这里返回 [] */
  const pickIdsOf = (row: MainRowState, rule: RelatedPickRule): string[] => {
    if (!rule.sourceFieldId) return [];
    return extractLinkIds(row.sourceData?.hop2?.[rule.sourceFieldId]).filter(
      (id) => !!id && !id.startsWith(TEMP_PREFIX),
    );
  };

  const pickCandidatesOf = (row: MainRowState, rule: RelatedPickRule): LinkCandidate[] => {
    if (!rule.sourceFieldId) {
      // 直连模式：候选 = 候选表上「归属字段 contains 当前客户」正向反查出的记录
      const customerId = row.sourceData?.hop2RecordId ?? '';
      const matchFieldId =
        rule.matchFieldId || matchFieldCache.current.get(rule.sourceTableId) || '';
      if (!customerId || !matchFieldId) return [];
      return pickCandidates[pickDirectKey(rule.sourceTableId, matchFieldId, customerId)] ?? [];
    }
    const ids = pickIdsOf(row, rule);
    if (!ids.length) return [];
    return pickCandidates[pickKeyOf(rule.sourceTableId, ids)] ?? [];
  };

  /**
   * 预取「关联记录取值」候选（同一候选集合只请求一次）：
   * - 旧链路：客户档案反向关联字段里保存的记录 id → 回读候选；
   * - 直连模式：候选表上「归属字段 contains 当前客户 id」正向反查 → 回读候选，
   *   把可选范围收窄到当前客户关联的记录（不再整表可搜）。
   */
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const customerTableId = meta?.customerTableId ?? '';

    const resolveMatchField = async (tableId: string): Promise<string> => {
      const cached = matchFieldCache.current.get(tableId);
      if (cached !== undefined) return cached;
      let fieldId = '';
      try {
        const list = await listFieldsCached(tableId);
        const hit = list.find((f) => isLinkType(f.type) && f.linkTableId === customerTableId);
        fieldId = hit?.id ?? '';
      } catch {
        fieldId = '';
      }
      matchFieldCache.current.set(tableId, fieldId);
      return fieldId;
    };

    const run = async () => {
      for (const row of rows) {
        const customerId = row.sourceData?.hop2RecordId ?? '';
        for (const rule of allPickRules) {
          if (rule.sourceFieldId) {
            const ids = extractLinkIds(row.sourceData?.hop2?.[rule.sourceFieldId]).filter(
              (id) => !!id && !id.startsWith(TEMP_PREFIX),
            );
            if (!ids.length) continue;
            const key = pickKeyOf(rule.sourceTableId, ids);
            if (pickCandidates[key] || pickRequested.current.has(key)) continue;
            pickRequested.current.add(key);
            try {
              const list = await listLinkCandidates(rule.sourceTableId, { recordIds: ids });
              if (!alive) return;
              setPickCandidates((prev) => ({ ...prev, [key]: list }));
            } catch {
              pickRequested.current.delete(key);
            }
            continue;
          }
          // 直连模式：需当前客户 + 可推导的归属字段才能收窄
          if (!customerId) continue;
          const matchFieldId = rule.matchFieldId || (await resolveMatchField(rule.sourceTableId));
          if (!alive) return;
          if (!matchFieldId) continue;
          const key = pickDirectKey(rule.sourceTableId, matchFieldId, customerId);
          if (pickCandidates[key] || pickRequested.current.has(key)) continue;
          pickRequested.current.add(key);
          try {
            const ids = await listRecordIdsByLink(rule.sourceTableId, matchFieldId, customerId);
            const list = await listLinkCandidates(rule.sourceTableId, { recordIds: ids });
            if (!alive) return;
            setPickCandidates((prev) => ({ ...prev, [key]: list }));
          } catch {
            pickRequested.current.delete(key);
          }
        }
      }
    };
    void run();
    return () => {
      alive = false;
    };
  }, [open, rows, allPickRules, pickCandidates, meta?.customerTableId]);

  /** 组合推断：目标字段 id → 由内置规则行直接构建的查找表（无需读取数据表） */
  const inferRules: DocInferRule[] = config.doc?.inferRules ?? [];
  const inferTables = useMemo(() => {
    const next: Record<string, InferTableData> = {};
    inferRules.forEach((r) => {
      if (r.fieldId) next[r.fieldId] = buildInferTable(r.ruleRows);
    });
    return next;
  }, [inferRules]);
  /** 已打印过未命中诊断的「目标字段|来源键」签名，避免重复渲染刷屏 */
  const inferMissLogRef = useRef<Set<string>>(new Set());

  // 关联字段由来源「自动带出」后，补跑其 pick 规则配置的「选中后带出」字段（与手动点选一致）。
  // 执行器 runAutoInheritRef 定义在组件后段（依赖后置辅助函数），此处仅负责触发。
  useEffect(() => {
    if (!open) return;
    runAutoInheritRef.current?.();
  }, [open, rows, meta, allPickRules, subResolved]);

  if (!open) return null;

  const patchRow = (key: string, patch: Partial<MainRowState>) =>
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const patchSubValues = (
    rowKey: string,
    tableId: string,
    subKey: string,
    values: Record<string, FormValue>,
  ) =>
    setRows((prev) =>
      prev.map((r) =>
        r.key === rowKey
          ? {
              ...r,
              subs: {
                ...r.subs,
                [tableId]: (r.subs[tableId] ?? []).map((s) =>
                  s.key === subKey ? { ...s, values } : s,
                ),
              },
            }
          : r,
      ),
    );

  /** 写入/清除子表字段的手动改写值：undefined 表示恢复自动带出 */
  const setSubOverride = (
    rowKey: string,
    tableId: string,
    subKey: string,
    fieldId: string,
    value: FormValue | undefined,
  ) =>
    setRows((prev) =>
      prev.map((r) => {
        if (r.key !== rowKey) return r;
        return {
          ...r,
          subs: {
            ...r.subs,
            [tableId]: (r.subs[tableId] ?? []).map((s) => {
              if (s.key !== subKey) return s;
              const overrides = { ...(s.overrides ?? {}) };
              if (value === undefined) delete overrides[fieldId];
              else overrides[fieldId] = value;
              return { ...s, overrides };
            }),
          },
        };
      }),
    );

  /** 写入 / 清除子表行关联记录取值字段的行内引用（带出与回写用） */
  const setSubPickRef = (
    rowKey: string,
    tableId: string,
    subKey: string,
    fieldId: string,
    ref: PickRef | undefined,
  ) =>
    setRows((prev) =>
      prev.map((r) => {
        if (r.key !== rowKey) return r;
        return {
          ...r,
          subs: {
            ...r.subs,
            [tableId]: (r.subs[tableId] ?? []).map((s) => {
              if (s.key !== subKey) return s;
              const pickRefs = { ...(s.pickRefs ?? {}) };
              if (ref === undefined) delete pickRefs[fieldId];
              else pickRefs[fieldId] = ref;
              return { ...s, pickRefs };
            }),
          },
        };
      }),
    );

  const inferRuleOf = (tableId: string | undefined, fieldId: string): DocInferRule | undefined =>
    inferRules.find((r) => r.tableId === tableId && r.fieldId === fieldId);

  /** 推断来源字段的文本：主表取当前生效值（改选 > 带出 > 手填），合同/客户取来源记录原值 */
  const inferSourceTexts = (row: MainRowState, src: DocSource, fieldId: string): string[] => {
    if (src === 'main') {
      const override = row.overrides?.[fieldId];
      if (override !== undefined) return cellTexts(override);
      const optList = options[`${config.tableId}:${fieldId}`] ?? [];
      const raw = row.auto[fieldId];
      if (raw !== undefined) {
        return cellTexts(raw).map((t) => optList.find((o) => o.id === t)?.name ?? t);
      }
      return cellTexts(row.values[fieldId]);
    }
    const values = src === 'hop1' ? row.sourceData?.hop1 : row.sourceData?.hop2;
    return cellTexts(values?.[fieldId]);
  };

  /**
   * 组合推断查表：主键逐值（多值来源如查找引用/多选）尝试，先精确匹配再归一化回退。
   * 返回 undefined = 无规则 / 编辑态（不重算）；返回 keys 与 table 供诊断复用。
   */
  const inferLookupOf = (
    row: MainRowState,
    fieldId: string,
  ): {
    rule: DocInferRule;
    keys: string[];
    table?: InferTableData;
    hit?: ReturnType<typeof lookupInfer>;
  } | undefined => {
    if (editing) return undefined;
    const rule = inferRuleOf(config.tableId, fieldId);
    if (!rule) return undefined;
    const keys = inferSourceTexts(row, rule.keySrc, rule.keyFieldId)
      .map((t) => t.trim())
      .filter(Boolean);
    const table = inferTables[rule.fieldId];
    return { rule, keys, table, hit: lookupInfer(table, keys) };
  };

  /**
   * 组合推断值：主键（产品线）查规则表得到基础系列；
   * 后缀来源（模组）含触发值、且该系列标记为「有开发变体」时追加后缀。
   * 返回 undefined = 无规则；返回空串 = 主键为空（不写入）。
   */
  const inferOf = (row: MainRowState, fieldId: string): string | undefined => {
    const info = inferLookupOf(row, fieldId);
    if (!info) return undefined;
    if (!info.keys.length) return '';
    if (!info.hit) {
      const sig = `${fieldId}|${info.keys.join('|')}`;
      if (!inferMissLogRef.current.has(sig)) {
        inferMissLogRef.current.add(sig);
        console.info('[DocForm] 组合推断未命中规则表', {
          目标字段: fieldId,
          来源键: info.keys,
          内置规则键总数: info.table?.keys.length ?? 0,
          内置规则键示例: (info.table?.keys ?? []).slice(0, 20),
          相近键: similarKeys(info.table, info.keys),
        });
      }
      return info.rule.missText?.trim() || '待映射';
    }
    const { row: hitRow, normalized, key } = info.hit;
    if (normalized) {
      console.info('[DocForm] 组合推断归一化匹配成功', {
        目标字段: fieldId,
        来源键: key,
        命中值: hitRow.value,
      });
    }
    let out = hitRow.value;
    if (info.rule.suffixFieldId && info.rule.suffixTrigger && info.rule.suffixText) {
      const hasTrigger = inferSourceTexts(
        row,
        info.rule.suffixSrc ?? info.rule.keySrc,
        info.rule.suffixFieldId,
      ).some((t) => t.includes(info.rule.suffixTrigger as string));
      const variantYes = info.rule.ruleVariantYes?.trim() || '有';
      // 命中行未标注变体时沿用原行为允许追加；标注为「无」等其它值时不追加
      if (hasTrigger && (!hitRow.variant || hitRow.variant === variantYes)) {
        out = `${out}${info.rule.suffixText}`;
      }
    }
    return out;
  };

  const mainValueOf = (row: MainRowState, field: FieldMetaLite): FormValue => {
    const override = row.overrides?.[field.id];
    if (override !== undefined) return override;
    const inferred = inferOf(row, field.id);
    if (inferred) return inferred;
    return row.auto[field.id] !== undefined
      ? toFormValue(row.auto[field.id], field)
      : row.values[field.id];
  };

  /**
   * 主表字段条件规则引用的来源字段 id：只对这些字段取值，避免逐字段无谓计算。
   * 主表字段配置与浏览页共用同一份 config.fields，因此条件规则只需配一次。
   * 注意：这里刻意不用 useMemo —— 该定义位于 `if (!open) return null` 之后，
   * 若用 Hook 会破坏 Hooks 调用顺序（React #310）。
   */
  const mainCondSrcIds = (() => {
    const ids = new Set<string>();
    config.fields.forEach((c) => {
      if (c.condition?.fieldId) ids.add(c.condition.fieldId);
    });
    return ids;
  })();

  /** 主表字段元信息：优先表单展示字段，兜底主表全部字段 */
  const mainFieldOf = (fieldId: string): FieldMetaLite | undefined =>
    mainDisplay.find((f) => f.id === fieldId) ?? fieldMap.get(fieldId);

  /** 主表条件求值上下文：来源字段取该行当前表单值（与界面显示同一取值链） */
  const mainCondCtx = (row: MainRowState): CondCtx => {
    const condValues: Record<string, FormValue> = {};
    mainCondSrcIds.forEach((id) => {
      const f = mainFieldOf(id);
      if (f) condValues[id] = mainValueOf(row, f);
    });
    return makeCondCtx(condValues, mainFieldOf, (id) => {
      const f = mainFieldOf(id);
      return f ? optionsOf(config.tableId, f) : [];
    });
  };

  /** 主表字段当前显隐 / 必填：静态配置叠加字段级条件规则（界面显隐与提交校验共用） */
  const mainStateOf = (ctx: CondCtx, fieldId: string): FieldState => {
    const cfg = cfgMap.get(fieldId);
    if (!cfg) return { hidden: false, required: false };
    return fieldState(cfg.condition, ctx, { visible: cfg.visible, required: cfg.required });
  };

  /** 子表行的条件求值上下文：来源字段取该行当前值（逐行独立求值） */
  const subCondCtx = (row: MainRowState, sub: SubRowState, sm: DocSubMeta): CondCtx => {
    const map = subResolved.get(sm.tableId);
    const condValues: Record<string, FormValue | undefined> = {};
    Object.values(sm.fieldConditions ?? {}).forEach((c) => {
      if (!c?.fieldId || condValues[c.fieldId] !== undefined) return;
      const f = sm.fields.find((x) => x.id === c.fieldId);
      if (f) condValues[f.id] = subFieldValue(row, sub, f, map?.get(f.id)).value;
    });
    return makeCondCtx(
      condValues,
      (id) => sm.fields.find((f) => f.id === id),
      (id) => {
        const f = sm.fields.find((x) => x.id === id);
        return f ? optionsOf(sm.tableId, f) : [];
      },
    );
  };

  /** 子表字段当前显隐 / 必填：静态必填列表 / 隐藏列表叠加该行字段级条件规则 */
  const subStateOf = (ctx: CondCtx, sm: DocSubMeta, fieldId: string): FieldState => {
    return fieldState(sm.fieldConditions?.[fieldId], ctx, {
      visible: !(sm.hiddenFieldIds ?? []).includes(fieldId),
      required: (sm.required ?? []).includes(fieldId),
    });
  };

  /** 写入/清除主表字段的手动改选值：undefined 表示恢复自动带出 */
  const setMainOverride = (rowKey: string, fieldId: string, value: FormValue | undefined) => {
    setRows((prev) =>
      prev.map((r) => {
        if (r.key !== rowKey) return r;
        const overrides = { ...(r.overrides ?? {}) };
        if (value === undefined) delete overrides[fieldId];
        else overrides[fieldId] = value;
        return { ...r, overrides };
      }),
    );
  };

  /** 引用类来源（关联、人员）、目标非引用类时取展示文本（关联值是 { text, recordIds }，人员值是人员对象数组） */
  const sourceValueFor = (
    raw: unknown,
    display: unknown,
    from: FieldMetaLite,
    to: FieldMetaLite,
  ): unknown => {
    if (!(isRefType(from.type) && !isRefType(to.type))) return raw;
    // 优先用宿主返回的展示文本（人员姓名等），取不到再按原始值渲染
    if (display !== undefined && display !== null && display !== '') return String(display);
    return formatCellValue(raw, from);
  };

  /** 主表人员字段值（id / id 数组 / 人员对象）→ 姓名文本；取不到姓名时回落 id */
  const userTextOf = (raw: unknown, field: FieldMetaLite): string =>
    splitCellValues(raw)
      .map((x) => {
        const id = String(
          x && typeof x === 'object'
            ? ((x as any).id ?? (x as any).name ?? '')
            : (x ?? ''),
        );
        if (!id) return '';
        const hit = userOptionsOf(config.tableId, field).find((u) => u.id === id);
        return hit?.name ?? (x as any)?.name ?? id;
      })
      .filter(Boolean)
      .join('、');

  /** 子表字段有效值：有映射且来源有值 → 自动带出（只读）；否则取用户输入 */
  const subValueOf = (
    row: MainRowState,
    sub: SubRowState,
    field: FieldMetaLite,
    resolved: ResolvedMap | undefined,
  ): { value: FormValue | undefined; auto: boolean } => {
    if (!resolved) return { value: sub.values[field.id], auto: false };
    // 编辑态载入的历史子表值保持原样，只有用户改了合同才按新来源重新带出
    if (!row.derive) return { value: sub.values[field.id], auto: false };
    if (resolved.src === 'hop1' || resolved.src === 'hop2') {
      const rawRow = resolved.src === 'hop1' ? row.sourceData?.hop1 : row.sourceData?.hop2;
      const dispRow =
        resolved.src === 'hop1' ? row.sourceData?.hop1Display : row.sourceData?.hop2Display;
      const raw = sourceValueFor(
        rawRow?.[resolved.from.id],
        dispRow?.[resolved.from.id],
        resolved.from,
        field,
      );
      if (!isEmptyValue(raw)) {
        const v = toFormValue(raw, field);
        // 关联字段的空关联（recordIds 为空数组）不算带出值，避免显示“已带出”但实际为空
        const empty = Array.isArray(v) ? v.length === 0 : v === '';
        if (!empty) return { value: v, auto: true };
      }
      return { value: sub.values[field.id], auto: false };
    }
    // main：来源为引用类字段（关联、人员）时取展示文本
    if (isRefType(resolved.from.type) && !isRefType(field.type)) {
      const rawMain =
        row.auto[resolved.from.id] !== undefined
          ? row.auto[resolved.from.id]
          : row.values[resolved.from.id];
      const text =
        resolved.from.type === FT.User
          ? userTextOf(rawMain, resolved.from)
          : formatCellValue(rawMain, resolved.from);
      if (text) return { value: toFormValue(text, field), auto: true };
      return { value: sub.values[field.id], auto: false };
    }
    // main：取主表当前记录的生效值（含主表带出值）
    const mv = mainValueOf(row, resolved.from);
    if (!isBlank(mv)) return { value: mv, auto: true };
    return { value: sub.values[field.id], auto: false };
  };

  const optionsOf = (tableId: string | undefined, field: FieldMetaLite): SelectOptionLite[] =>
    tableId ? options[`${tableId}:${field.id}`] ?? [] : [];

  const userOptionsOf = (tableId: string | undefined, field: FieldMetaLite): UserCandidate[] =>
    tableId ? users[`${tableId}:${field.id}`] ?? [] : [];

  /** 表单值等价比较（数组按元素比较；undefined / '' / 空数组视为同） */
  const sameFormValue = (a: FormValue | undefined, b: FormValue | undefined): boolean => {
    const norm = (v: FormValue | undefined): string[] =>
      Array.isArray(v) ? v.map(String) : v === undefined || v === null || v === '' ? [] : [String(v)];
    const aa = norm(a);
    const bb = norm(b);
    return aa.length === bb.length && aa.every((x, i) => x === bb[i]);
  };

  /** 来源记录字段原始值 → 单据目标字段的表单值（单选 / 多选按名称匹配目标选项） */
  const pickDocValueOf = (
    raw: unknown,
    target: FieldMetaLite,
    ownerTableId: string | undefined = config.tableId,
  ): FormValue | undefined => {
    if (isEmptyValue(raw)) return undefined;
    if (target.type === FT.SingleSelect || target.type === FT.MultiSelect) {
      const { value } = selectTargetValue(raw, target, optionsOf(ownerTableId, target));
      const empty = Array.isArray(value) ? value.length === 0 : value === '';
      return empty ? undefined : value;
    }
    return toFormValue(raw, target);
  };

  /** 单据字段当前值 → 来源记录字段的写入值（文本优先；单选 / 多选按名称匹配联系人表选项） */
  const inheritedWriteValue = (
    toField: FieldMetaLite,
    value: FormValue | undefined,
    fromField: FieldMetaLite,
    fromOptions: SelectOptionLite[],
    ownerTableId: string | undefined = config.tableId,
  ): unknown | undefined => {
    if (value === undefined) return undefined;
    const text = displayText(
      value,
      toField,
      optionsOf(ownerTableId, toField),
      userOptionsOf(ownerTableId, toField),
    );
    if (isTextType(fromField.type)) return buildFieldValue(fromField.type, text, undefined);
    if (fromField.type === FT.Number || fromField.type === FT.Currency) {
      return buildFieldValue(fromField.type, text, undefined);
    }
    if (fromField.type === FT.SingleSelect) {
      const hit = fromOptions.find((o) => o.name === text || o.id === text);
      return hit ? buildFieldValue(FT.SingleSelect, hit.id, undefined) : undefined;
    }
    if (fromField.type === FT.MultiSelect) {
      const ids = text
        .split('、')
        .map((t) => t.trim())
        .filter(Boolean)
        .map((t) => fromOptions.find((o) => o.name === t)?.id)
        .filter((x): x is string => !!x);
      return ids.length ? buildFieldValue(FT.MultiSelect, ids, undefined) : undefined;
    }
    return undefined;
  };

  /** 来源记录表字段与选项（按需加载并缓存） */
  const ensurePickTargetMeta = async (
    tableId: string,
  ): Promise<{ fields: FieldMetaLite[]; options: Record<string, SelectOptionLite[]> }> => {
    const cache = pickTargetMetaRef.current;
    if (cache[tableId]) return cache[tableId];
    let fields: FieldMetaLite[] = [];
    try {
      fields = (await listFieldsCached(tableId)).filter((f) => !f.unsupported);
    } catch {
      fields = [];
    }
    const options: Record<string, SelectOptionLite[]> = {};
    await Promise.all(
      fields
        .filter((f) => f.type === FT.SingleSelect || f.type === FT.MultiSelect)
        .map(async (f) => {
          options[f.id] = await listSelectOptions(tableId, f.id).catch(() => []);
        }),
    );
    const entry = { fields, options };
    cache[tableId] = entry;
    return entry;
  };

  /** 写入 / 清除关联记录取值字段的行内引用（带出与回写用） */
  const setPickRef = (rowKey: string, fieldId: string, ref: PickRef | undefined) => {
    setRows((prev) =>
      prev.map((r) => {
        if (r.key !== rowKey) return r;
        const pickRefs = { ...(r.pickRefs ?? {}) };
        if (ref === undefined) delete pickRefs[fieldId];
        else pickRefs[fieldId] = ref;
        return { ...r, pickRefs };
      }),
    );
  };

  /** 该表（主表 / 子表行）的带出引用里是否有映射到该目标字段 */
  const refsInheritTo = (refs: Record<string, PickRef> | undefined, fieldId: string): boolean =>
    Object.values(refs ?? {}).some((r) => r.inherit.some((m) => m.to === fieldId));

  /** 关联记录取值字段的行内引用：主表取 row.pickRefs，子表取对应子表行的 pickRefs */
  const pickRefOf = (
    row: MainRowState,
    fieldId: string,
    subTableId?: string,
    subKey?: string,
  ): PickRef | undefined =>
    subTableId && subKey
      ? (row.subs[subTableId] ?? []).find((s) => s.key === subKey)?.pickRefs?.[fieldId]
      : row.pickRefs?.[fieldId];

  /** 汇总一行内（主表 + 各子表行）的全部带出引用，供落库带出与回写复用 */
  const collectPickRefEntries = (row: MainRowState): PickRefEntry[] => {
    const out: PickRefEntry[] = [];
    Object.entries(row.pickRefs ?? {}).forEach(([fieldId, ref]) => {
      out.push({
        ownerTableId: config.tableId as string,
        fieldId,
        ref,
        valueOf: (to) => row.values[to],
        fieldOf: (to) => fieldMap.get(to),
      });
    });
    Object.entries(row.subs).forEach(([tableId, list]) => {
      const sm = meta?.subMetas.find((m) => m.tableId === tableId);
      list.forEach((sub) => {
        Object.entries(sub.pickRefs ?? {}).forEach(([fieldId, ref]) => {
          out.push({
            ownerTableId: tableId,
            fieldId,
            ref,
            valueOf: (to) => sub.values[to],
            fieldOf: (to) => sm?.fields.find((f) => f.id === to),
          });
        });
      });
    });
    return out;
  };

  /** 该行（主表 + 各子表行）是否引用了指定草稿临时 id */
  const rowHasDraftRef = (row: MainRowState, tempId: string): boolean =>
    collectPickRefEntries(row).some((e) => e.ref.tempId === tempId);

  /** 该单据字段是否由关联记录带出（主表字段标记用） */
  const inheritedTargetOf = (row: MainRowState, fieldId: string): boolean =>
    refsInheritTo(row.pickRefs, fieldId);

  /** 规则所在表上目标字段的元信息：主表取 fieldMap，子表取该子表字段 */
  const inheritTargetMeta = (
    subTableId: string | undefined,
    fieldId: string,
  ): FieldMetaLite | undefined =>
    subTableId
      ? meta?.subMetas.find((m) => m.tableId === subTableId)?.fields.find((f) => f.id === fieldId)
      : fieldMap.get(fieldId);

  /** 选中已有联系人：按规则带出字段并记录快照，供提交时比较是否改动以回写 */
  const applyInherit = async (
    row: MainRowState,
    field: FieldMetaLite,
    rule: RelatedPickRule,
    recordId: string,
    subTableId?: string,
    subKey?: string,
  ) => {
    const isSub = !!(subTableId && subKey);
    let mapping = (rule.inheritFields ?? []).filter((m) => m.to && m.from);
    // 直连模式且未显式配置带出字段：默认按「同名字段」自动带出（可被显式配置覆盖）
    if (!mapping.length && !rule.sourceFieldId) {
      const ownerFields = isSub
        ? meta?.subMetas.find((m) => m.tableId === subTableId)?.fields ?? []
        : fields;
      const srcMeta = await ensurePickTargetMeta(rule.sourceTableId);
      mapping = ownerFields
        .filter(
          (f) =>
            f.id !== field.id &&
            !f.unsupported &&
            !f.isButton &&
            isEditableType(f.type) &&
            !isLinkType(f.type),
        )
        .map((f) => {
          const src = srcMeta.fields.find(
            (x) => !x.unsupported && !x.isButton && x.name.trim() === f.name.trim(),
          );
          return src ? { to: f.id, from: src.id } : null;
        })
        .filter((m): m is { to: string; from: string } => !!m);
    }
    if (!mapping.length) {
      if (isSub) setSubPickRef(row.key, subTableId as string, subKey as string, field.id, undefined);
      else setPickRef(row.key, field.id, undefined);
      return;
    }
    const ownerTableId = subTableId ?? (config.tableId as string);
    let recFields: Record<string, unknown> = {};
    try {
      const [rec] = await getRecordsByIds(rule.sourceTableId, [recordId]);
      recFields = rec?.fields ?? {};
    } catch {
      recFields = {};
    }
    const base: Record<string, FormValue> = {};
    const nextValues: Record<string, FormValue> = {};
    mapping.forEach(({ to, from }) => {
      const target = inheritTargetMeta(subTableId, to);
      if (!target) return;
      const v = pickDocValueOf(recFields[from], target, ownerTableId);
      base[to] = v ?? '';
      nextValues[to] = v ?? '';
    });
    const ref: PickRef = { tableId: rule.sourceTableId, recordId, inherit: mapping, base };
    setRows((prev) =>
      prev.map((r) => {
        if (r.key !== row.key) return r;
        if (isSub) {
          const tid = subTableId as string;
          return {
            ...r,
            subs: {
              ...r.subs,
              [tid]: (r.subs[tid] ?? []).map((s) =>
                s.key === subKey
                  ? {
                      ...s,
                      values: { ...s.values, ...nextValues },
                      pickRefs: { ...(s.pickRefs ?? {}), [field.id]: ref },
                    }
                  : s,
              ),
            },
          };
        }
        return {
          ...r,
          values: { ...r.values, ...nextValues },
          pickRefs: { ...(r.pickRefs ?? {}), [field.id]: ref },
        };
      }),
    );
  };

  /** 选中关联记录后：带出字段并记录回写引用（主表与子表行通用） */
  const handlePickSelect = (
    row: MainRowState,
    field: FieldMetaLite,
    rule: RelatedPickRule,
    recordId: string,
    subTableId?: string,
    subKey?: string,
  ) => {
    if (!recordId) {
      if (subTableId && subKey) setSubPickRef(row.key, subTableId, subKey, field.id, undefined);
      else setPickRef(row.key, field.id, undefined);
      return;
    }
    void applyInherit(row, field, rule, recordId, subTableId, subKey);
  };

  /** 新建草稿落库前：把单据上已填的带出目标值写入新记录对应字段 */
  const draftInheritPayload = async (
    owner: MainRowState | undefined,
    tempId: string,
  ): Promise<Record<string, unknown>> => {
    if (!owner) return {};
    const entry = collectPickRefEntries(owner).find((e) => e.ref.tempId === tempId);
    if (!entry || !entry.ref.inherit.length) return {};
    const targetMeta = await ensurePickTargetMeta(entry.ref.tableId);
    const out: Record<string, unknown> = {};
    entry.ref.inherit.forEach(({ to, from }) => {
      const target = entry.fieldOf(to);
      if (!target) return;
      const cur = entry.valueOf(to);
      if (cur === undefined || isBlank(cur)) return;
      const fromField = targetMeta.fields.find((f) => f.id === from);
      if (!fromField) return;
      const built = inheritedWriteValue(
        target,
        cur,
        fromField,
        targetMeta.options[from] ?? [],
        entry.ownerTableId,
      );
      if (built !== undefined) out[from] = built;
    });
    return out;
  };

  /** 提交成功后：把单据上改动过的带出字段覆盖写回来源记录，返回写入的记录条数 */
  const writeBackPickRefs = async (
    rowsToSync: MainRowState[],
    onError: (msg: string) => void,
  ): Promise<number> => {
    const groups = new Map<
      string,
      { tableId: string; recordId: string; fields: Record<string, unknown> }
    >();
    for (const row of rowsToSync) {
      for (const entry of collectPickRefEntries(row)) {
        const ref = entry.ref;
        // 表单内新建的记录在创建时已写入带出值，提交阶段跳过
        if (ref.tempId || !ref.recordId || !ref.inherit.length) continue;
        const recordId = ref.recordId;
        const targetMeta = await ensurePickTargetMeta(ref.tableId);
        ref.inherit.forEach(({ to, from }) => {
          const target = entry.fieldOf(to);
          if (!target) return;
          const cur = entry.valueOf(to);
          if (sameFormValue(cur, ref.base[to])) return;
          const fromField = targetMeta.fields.find((f) => f.id === from);
          if (!fromField) return;
          const built = inheritedWriteValue(
            target,
            cur,
            fromField,
            targetMeta.options[from] ?? [],
            entry.ownerTableId,
          );
          if (built === undefined) return;
          const key = `${ref.tableId}:${recordId}`;
          const g = groups.get(key) ?? { tableId: ref.tableId, recordId, fields: {} };
          g.fields[from] = built;
          groups.set(key, g);
        });
      }
    }
    let done = 0;
    const failed: string[] = [];
    for (const g of groups.values()) {
      try {
        await updateRecord(g.tableId, g.recordId, g.fields);
        done += 1;
      } catch (e) {
        failed.push(errMsg(e));
      }
    }
    if (failed.length) onError(`单据已保存，但回写联系人记录失败：${failed[0]}`);
    return done;
  };


  /**
   * 主表字段写入值：
   * - 单选 / 多选目标按「来源文本 → 目标选项 id」归一（查找引用来源是数组/对象，不能直接当 id 写）；
   * - 来源值全部匹配不到目标选项时返回 undefined，表示本次不写该字段（避免写入非法选项 id 或清空原值）。
   */
  const mainWriteValue = (
    row: MainRowState,
    field: FieldMetaLite,
  ): { value: FormValue | undefined; unmatched: string[] } => {
    const override = row.overrides?.[field.id];
    if (override !== undefined) return { value: override, unmatched: [] };
    // 组合推断值：单选/多选按目标选项名称匹配后写入，其它字段直接写文本
    const inferred = inferOf(row, field.id);
    if (inferred) {
      if (field.type !== FT.SingleSelect && field.type !== FT.MultiSelect) {
        return { value: inferred, unmatched: [] };
      }
      const r = selectTargetValue(inferred, field, optionsOf(config.tableId, field));
      const empty = Array.isArray(r.value) ? r.value.length === 0 : r.value === '';
      return { value: empty ? undefined : r.value, unmatched: r.unmatched };
    }
    const raw = row.auto[field.id];
    if (raw === undefined) return { value: singlePickValue(field, row.values[field.id]), unmatched: [] };
    if (field.type !== FT.SingleSelect && field.type !== FT.MultiSelect) {
      return { value: singlePickValue(field, toFormValue(raw, field)), unmatched: [] };
    }
    const { value, unmatched } = selectTargetValue(
      raw,
      field,
      optionsOf(config.tableId, field),
      mainPairs.find((p) => p.to.id === field.id)?.valueMap,
    );
    const empty = Array.isArray(value) ? value.length === 0 : value === '';
    return { value: empty ? undefined : value, unmatched };
  };

  /** 子表字段有效值：用户手动改写优先，其次多值拆分带入，最后映射带出 / 用户输入 */
  const subFieldValue = (
    row: MainRowState,
    sub: SubRowState,
    field: FieldMetaLite,
    resolved: ResolvedMap | undefined,
  ): { value: FormValue | undefined; auto: boolean } => {
    const override = sub.overrides?.[field.id];
    if (override !== undefined) return { value: override, auto: false };
    const preset = sub.preset?.[field.id];
    if (preset !== undefined) return { value: preset, auto: true };
    return subValueOf(row, sub, field, resolved);
  };

  /**
   * 关联字段由来源「自动带出」后，补跑其 pick 规则里的「选中后带出」字段：
   * 与手动点选一致（写值 + 建 PickRef 参与回写），但只填空槽，不覆盖用户已填值。
   */
  const applyInheritAuto = async (
    row: MainRowState,
    field: FieldMetaLite,
    rule: RelatedPickRule,
    recordIds: string[],
    subTableId?: string,
    subKey?: string,
  ) => {
    const isSub = !!(subTableId && subKey);
    const recordId = recordIds[0];
    if (!recordId) return;
    const mapping = (rule.inheritFields ?? []).filter((m) => m.to && m.from);
    if (!mapping.length) return;
    const sub = isSub
      ? (row.subs[subTableId as string] ?? []).find((s) => s.key === subKey)
      : undefined;
    if (isSub && !sub) return;
    const ownerTableId = subTableId ?? (config.tableId as string);
    let recFields: Record<string, unknown> = {};
    try {
      const [rec] = await getRecordsByIds(rule.sourceTableId, [recordId]);
      recFields = rec?.fields ?? {};
    } catch {
      recFields = {};
    }
    const filled: Array<{ to: string; from: string }> = [];
    const nextValues: Record<string, FormValue> = {};
    const base: Record<string, FormValue> = {};
    mapping.forEach(({ to, from }) => {
      const target = inheritTargetMeta(subTableId, to);
      if (!target) return;
      // 当前有效值（含 override / preset / 自动带出）：已有值则保留，只填空槽
      const cur = sub
        ? subFieldValue(row, sub, target, subResolved.get(subTableId as string)?.get(to)).value
        : mainValueOf(row, target);
      if (!isBlank(cur)) return;
      const v = pickDocValueOf(recFields[from], target, ownerTableId);
      if (isBlank(v)) return;
      filled.push({ to, from });
      nextValues[to] = v as FormValue;
      base[to] = v as FormValue;
    });
    if (!filled.length) return;
    const ref: PickRef = { tableId: rule.sourceTableId, recordId, inherit: filled, base };
    setRows((prev) =>
      prev.map((r) => {
        if (r.key !== row.key) return r;
        if (isSub) {
          const tid = subTableId as string;
          return {
            ...r,
            subs: {
              ...r.subs,
              [tid]: (r.subs[tid] ?? []).map((s) =>
                s.key === subKey
                  ? {
                      ...s,
                      values: { ...s.values, ...nextValues },
                      pickRefs: { ...(s.pickRefs ?? {}), [field.id]: ref },
                    }
                  : s,
              ),
            },
          };
        }
        return {
          ...r,
          values: { ...r.values, ...nextValues },
          pickRefs: { ...(r.pickRefs ?? {}), [field.id]: ref },
        };
      }),
    );
  };

  /** 「选中后带出」规则签名：用于自动带出去重 */
  const inheritSigOf = (rule: RelatedPickRule): string =>
    (rule.inheritFields ?? []).map((m) => `${m.to}:${m.from}`).join(',');

  /**
   * 扫描本行（主表 + 各子表行）中「由来源自动带出的关联字段」，
   * 对其 pick 规则配置了「选中后带出」的，补跑一次带出（见 applyInheritAuto）。
   * 每次表单变更后运行；用已处理签名去重，避免重复带出。仅新增态（derive）执行。
   */
  const runAutoInherit = () => {
    if (!meta) return;
    const done = autoInheritDone.current;
    rows.forEach((row) => {
      // 编辑态载入的历史值保持原样，不补跑
      if (!row.derive) return;
      allPickRules.forEach((rule) => {
        if (!rule.inheritFields?.length) return;
        if (rule.tableId === config.tableId) {
          const field = fieldMap.get(rule.fieldId);
          if (!field || !isLinkType(field.type)) return;
          if (row.overrides?.[rule.fieldId] !== undefined) return;
          const raw = row.auto[rule.fieldId];
          if (raw === undefined) return;
          const ids = toFormValue(raw, field);
          const recordIds = (Array.isArray(ids) ? ids : [])
            .map(String)
            .filter((id) => !!id && !id.startsWith(TEMP_PREFIX));
          if (!recordIds.length) return;
          const sig = `${row.key}|${config.tableId}|main|${rule.fieldId}|${recordIds.join(',')}|${inheritSigOf(rule)}`;
          if (done.has(sig)) return;
          done.add(sig);
          void applyInheritAuto(row, field, rule, recordIds);
          return;
        }
        const sm = meta?.subMetas.find((m) => m.tableId === rule.tableId);
        const field = sm?.fields.find((f) => f.id === rule.fieldId);
        if (!field || !isLinkType(field.type)) return;
        (row.subs[rule.tableId] ?? []).forEach((sub) => {
          if (sub.overrides?.[rule.fieldId] !== undefined) return;
          const resolved = subResolved.get(rule.tableId)?.get(rule.fieldId);
          const { value, auto } = subFieldValue(row, sub, field, resolved);
          if (!auto) return;
          const recordIds = (Array.isArray(value) ? value : [])
            .map(String)
            .filter((id) => !!id && !id.startsWith(TEMP_PREFIX));
          if (!recordIds.length) return;
          const sig = `${row.key}|${rule.tableId}|${sub.key}|${rule.fieldId}|${recordIds.join(',')}|${inheritSigOf(rule)}`;
          if (done.has(sig)) return;
          done.add(sig);
          void applyInheritAuto(row, field, rule, recordIds, rule.tableId, sub.key);
        });
      });
    });
  };
  runAutoInheritRef.current = runAutoInherit;

  /** 必填字段强制并入新建弹窗展示清单（保持勾选顺序、去重；排除回写/预置字段） */
  const withRequiredFields = (
    list: FieldMetaLite[],
    all: FieldMetaLite[],
    requiredIds: string[] | undefined,
    exclude: Set<string>,
  ): FieldMetaLite[] => {
    if (!requiredIds?.length) return list;
    const seen = new Set(list.map((f) => f.id));
    const extra = requiredIds
      .map((id) => all.find((f) => f.id === id))
      .filter(
        (f): f is FieldMetaLite =>
          !!f && !seen.has(f.id) && !f.unsupported && isEditableType(f.type) && !exclude.has(f.id),
      );
    return extra.length ? [...list, ...extra] : list;
  };

  /**
   * 同名字段带出：新建弹窗字段与当前子表行字段同名且同为文本类时，
   * 用当前行有效值（含映射带出 / 手动改写）预填，用户可在弹窗内继续修改。
   */
  const inheritedPrefill = (
    row: MainRowState,
    subTableId: string | undefined,
    subKey: string | undefined,
    tableFields: FieldMetaLite[],
  ): Record<string, FormValue> => {
    if (!subTableId || !subKey) return {};
    const sub = (row.subs[subTableId] ?? []).find((s) => s.key === subKey);
    const sm = meta?.subMetas.find((m) => m.tableId === subTableId);
    if (!sub || !sm) return {};
    const out: Record<string, FormValue> = {};
    tableFields.forEach((df) => {
      if (!isTextType(df.type)) return;
      const sf = sm.fields.find((f) => f.name.trim() === df.name.trim() && isTextType(f.type));
      if (!sf) return;
      const v = subFieldValue(row, sub, sf, subResolved.get(subTableId)?.get(sf.id)).value;
      if (v === undefined || v === null || String(v).trim() === '') return;
      out[df.id] = v;
    });
    return out;
  };

  /** 人员来源规则的筛选值：主表行条件字段的关联记录 id（取第一个） */
  const mainRuleValueOf = (row: MainRowState, rule?: UserFieldRule): string => {
    if (!rule?.filterFieldId || !rule.filterValueFieldId) return '';
    const f = fieldMap.get(rule.filterValueFieldId);
    if (!f) return '';
    const v = mainValueOf(row, f);
    return Array.isArray(v) ? String(v[0] ?? '') : '';
  };

  /** 子表人员来源规则的筛选值：本行（或主表行）条件字段的关联记录 id */
  const subRuleValueOf = (
    row: MainRowState,
    sub: SubRowState,
    rule?: UserFieldRule,
  ): string => {
    if (!rule?.filterFieldId || !rule.filterValueFieldId) return '';
    if (rule.valueScope === 'main') return mainRuleValueOf(row, rule);
    const sm = meta?.subMetas.find((m) => m.tableId === rule.tableId);
    const f = sm?.fields.find((x) => x.id === rule.filterValueFieldId);
    if (!f) return '';
    const resolved = subResolved.get(rule.tableId)?.get(f.id);
    const v = subFieldValue(row, sub, f, resolved).value;
    return Array.isArray(v) ? String(v[0] ?? '') : '';
  };

  const ruleOf = (tableId: string, fieldId: string): LinkRule | undefined =>
    linkRules.find((r) => r.tableId === tableId && r.fieldId === fieldId);

  /** 本行依赖字段（如客户名称）的关联记录 id；草稿 id 不参与过滤 */
  const dependencyIdsOf = (row: MainRowState, sub: SubRowState, rule: LinkRule): string[] => {
    const sm = meta?.subMetas.find((m) => m.tableId === rule.tableId);
    const depField = sm?.fields.find((f) => f.id === rule.dependsOn);
    if (!depField) return [];
    const resolved = subResolved.get(rule.tableId)?.get(depField.id);
    const { value } = subFieldValue(row, sub, depField, resolved);
    return (Array.isArray(value) ? value.map(String) : [])
      .filter((id) => !!id && !id.startsWith(TEMP_PREFIX));
  };

  /** 级联筛选条件：候选表的匹配字段包含依赖记录（取第一个客户，与带出口径一致） */
  const filterItemsOf = (rule: LinkRule, ids: string[]): FilterItem[] =>
    ids.length
      ? [{ fieldId: rule.filterFieldId, operator: 'contains', value: ids[0] }]
      : [];

  /** 当前行可用的草稿选项：按目标表 + 依赖记录隔离 */
  const draftOptionsOf = (targetTableId: string, dependencyIds: string[]) =>
    Object.values(drafts)
      .filter(
        (d) =>
          d.tableId === targetTableId &&
          (dependencyIds.length
            ? d.dependencyIds.some((id) => dependencyIds.includes(id))
            : d.dependencyIds.length === 0),
      )
      .map((d) => ({ value: d.tempId, label: `新建：${d.label}（待保存）` }));

  /** 依赖字段变更后清空受影响的关联字段，避免留下别的客户的联系人/地址 */
  const clearDependents = (
    rowKey: string,
    tableId: string,
    subKey: string,
    changedFieldId: string,
  ) => {
    const affected = linkRules.filter(
      (r) => r.tableId === tableId && r.dependsOn === changedFieldId,
    );
    if (!affected.length) return;
    setRows((prev) =>
      prev.map((r) => {
        if (r.key !== rowKey) return r;
        return {
          ...r,
          subs: {
            ...r.subs,
            [tableId]: (r.subs[tableId] ?? []).map((s) => {
              if (s.key !== subKey) return s;
              const overrides = { ...(s.overrides ?? {}) };
              affected.forEach((rule) => delete overrides[rule.fieldId]);
              return { ...s, overrides };
            }),
          },
        };
      }),
    );
  };

  /** 打开新建草稿弹窗：读取目标表字段与选项 */
  const openDraftForm = async (
    row: MainRowState,
    sub: SubRowState,
    sm: DocSubMeta,
    field: FieldMetaLite,
    rule: LinkRule,
  ) => {
    const create = rule.create;
    if (!create?.enabled || !field.linkTableId) return;
    const dependencyIds = dependencyIdsOf(row, sub, rule);
    if (!dependencyIds.length) {
      Toast.warning('请先选择客户名称，再新建关联记录');
      return;
    }
    setDraftForm({
      rowKey: row.key,
      subTableId: sm.tableId,
      subKey: sub.key,
      field,
      rule,
      targetTableId: field.linkTableId,
      customerRecordId: dependencyIds[0],
      dependencyIds,
    });
    setDraftFields([]);
    setDraftValues({});
    setDraftInherited([]);
    setDraftOptions({});
    setDraftUsers({});
    setDraftLoading(true);
    try {
      const all = await listFieldsCached(field.linkTableId);
      const presetTo = new Set((create.preset ?? []).map((p) => p.to));
      const picked = create.fieldIds
        .map((id) => all.find((f) => f.id === id))
        .filter(
          (f): f is FieldMetaLite =>
            !!f && !f.unsupported && isEditableType(f.type) && !presetTo.has(f.id),
        );
      // 必填字段即使没勾选「新建字段」也要展示，否则无法满足校验
      const fields = withRequiredFields(picked, all, create.requiredFieldIds, presetTo);
      // 同名字段自动带出：当前行已有的职务 / 联系电话 / 邮箱等直接预填
      const inherited = inheritedPrefill(row, sm.tableId, sub.key, fields);
      setDraftFields(fields);
      setDraftValues(inherited);
      setDraftInherited(Object.keys(inherited));
      const opts: Record<string, SelectOptionLite[]> = {};
      const usrs: Record<string, UserCandidate[]> = {};
      await Promise.all(
        fields.map(async (f) => {
          if (f.type === FT.SingleSelect || f.type === FT.MultiSelect) {
            opts[f.id] = await listSelectOptions(field.linkTableId as string, f.id).catch(() => []);
          } else if (f.type === FT.User) {
            usrs[f.id] = await listUserCandidates(field.linkTableId as string, f.id).catch(() => []);
          }
        }),
      );
      setDraftOptions(opts);
      setDraftUsers(usrs);
    } catch (e) {
      Toast.error(`读取新建字段失败：${errMsg(e)}`);
      setDraftForm(null);
    } finally {
      setDraftLoading(false);
    }
  };

  /** 打开「关联记录取值」的新建弹窗：地址写入客户地址表、联系人写入客户联系人表 */
  const openPickDraftForm = async (
    row: MainRowState,
    subTableId: string | undefined,
    subKey: string | undefined,
    field: FieldMetaLite,
    rule: RelatedPickRule,
    valueKind: 'link' | 'text',
  ) => {
    const customerRecordId = row.sourceData?.hop2RecordId ?? '';
    const customerTableId = meta?.customerTableId ?? '';
    if (!customerRecordId || !customerTableId) {
      Toast.warning('请先选择合同并带出客户，再新建记录');
      return;
    }

    setDraftForm({
      rowKey: row.key,
      subTableId,
      subKey,
      field,
      pick: { rule, valueKind },
      targetTableId: rule.sourceTableId,
      backLinkFieldId: rule.backLinkFieldId,
      customerRecordId,
      dependencyIds: [customerRecordId],
    });
    setDraftFields([]);
    setDraftValues({});
    setDraftInherited([]);
    setDraftOptions({});
    setDraftUsers({});
    setDraftLoading(true);
    try {
      const all = (await listFieldsCached(rule.sourceTableId)).filter((f) => !f.unsupported);
      // 回写字段：优先用显式配置；否则自动找目标表上指向客户档案的关联字段
      const backLink =
        (rule.backLinkFieldId ? all.find((f) => f.id === rule.backLinkFieldId) : undefined) ??
        all.find((f) => isLinkType(f.type) && f.linkTableId === customerTableId);
      const backLinkFieldId = backLink?.id;
      // 新建字段：显式勾选优先；未配置时默认展示目标表所有可编辑字段
      const createIds = (rule.createFieldIds ?? []).length
        ? rule.createFieldIds ?? []
        : all
            .filter(
              (f) => isEditableType(f.type) && !f.isButton && f.id !== backLinkFieldId,
            )
            .map((f) => f.id);
      const fields = withRequiredFields(
        createIds
          .map((id) => all.find((f) => f.id === id))
          .filter(
            (f): f is FieldMetaLite =>
              !!f && isEditableType(f.type) && f.id !== backLinkFieldId,
          ),
        all,
        rule.requiredFieldIds,
        new Set(backLinkFieldId ? [backLinkFieldId] : []),
      );
      // 同名字段自动带出：当前行已有的职务 / 联系电话 / 邮箱等直接预填
      const inherited = inheritedPrefill(row, subTableId, subKey, fields);
      // 目标表没有回写字段时，改为新建后更新客户档案的反向关联字段
      const existing = extractLinkIds(row.sourceData?.hop2?.[rule.sourceFieldId ?? '']).filter(
        (id) => !!id && !id.startsWith(TEMP_PREFIX),
      );
      setDraftForm((prev) =>
        prev
          ? {
              ...prev,
              backLinkFieldId,
              // 目标表没有回写字段时，改为新建后更新客户档案的反向关联字段；
              // 直连模式没有客户档案反向关联字段可用，只能放弃回写（新建记录仅落目标表）
              linkBack:
                backLinkFieldId || !rule.sourceFieldId
                  ? undefined
                  : {
                      tableId: customerTableId,
                      recordId: customerRecordId,
                      fieldId: rule.sourceFieldId,
                      targetTableId: rule.sourceTableId,
                      appendRecordIds: existing,
                    },
            }
          : prev,
      );
      setDraftFields(fields);
      setDraftValues(inherited);
      setDraftInherited(Object.keys(inherited));
      const opts: Record<string, SelectOptionLite[]> = {};
      const usrs: Record<string, UserCandidate[]> = {};
      await Promise.all(
        fields.map(async (f) => {
          if (f.type === FT.SingleSelect || f.type === FT.MultiSelect) {
            opts[f.id] = await listSelectOptions(rule.sourceTableId, f.id).catch(() => []);
          } else if (f.type === FT.User) {
            usrs[f.id] = await listUserCandidates(rule.sourceTableId, f.id).catch(() => []);
          }
        }),
      );
      setDraftOptions(opts);
      setDraftUsers(usrs);
    } catch (e) {
      Toast.error(`读取新建字段失败：${errMsg(e)}`);
      setDraftForm(null);
    } finally {
      setDraftLoading(false);
    }
  };

  /** 确认新建：只生成草稿，提交单据时再写入目标表 */
  const confirmDraft = () => {
    if (!draftForm) return;
    const {
      pick,
      rule,
      field,
      dependencyIds,
      rowKey,
      subTableId,
      subKey,
      targetTableId,
      backLinkFieldId,
      customerRecordId,
      linkBack,
    } = draftForm;

    // 先校验规则里配置的必填字段；回写客户的关联字段不在弹窗内，找不到即跳过
    const requiredIds = (pick?.rule.requiredFieldIds ?? rule?.create?.requiredFieldIds ?? []).filter(
      Boolean,
    );
    const missingRequired = requiredIds
      .map((id) => draftFields.find((f) => f.id === id))
      .find((f): f is FieldMetaLite => !!f && isBlank(draftValues[f.id]));
    if (missingRequired) {
      Toast.error(`请填写「${missingRequired.name}」`);
      return;
    }

    const labelField =
      draftFields.find((f) => f.isPrimary) ??
      draftFields.find((f) => isTextType(f.type)) ??
      draftFields.find((f) => !isLinkType(f.type)) ??
      draftFields[0];
    if (labelField && isBlank(draftValues[labelField.id])) {
      Toast.error(`请填写「${labelField.name}」`);
      return;
    }

    const payload: Record<string, unknown> = {};
    if (pick) {
      // 关联记录取值：新建记录直接回写当前客户
      if (backLinkFieldId && customerRecordId) {
        const built = buildFieldValue(FT.DuplexLink, [customerRecordId], meta?.customerTableId);
        if (built !== undefined) payload[backLinkFieldId] = built;
      }
    } else {
      const create = rule?.create;
      if (!create || !field.linkTableId) return;
      const sm = meta?.subMetas.find((m) => m.tableId === subTableId);
      const depField = sm?.fields.find((f) => f.id === rule?.dependsOn);
      if (!depField?.linkTableId) {
        Toast.error('无法确定客户表，请检查客户名称字段配置');
        return;
      }
      // 依赖记录写入候选表的关联字段，保证关系保留
      (create.preset ?? []).forEach((p) => {
        const built = buildFieldValue(FT.DuplexLink, dependencyIds, depField.linkTableId);
        if (built !== undefined) payload[p.to] = built;
      });
    }

    draftFields.forEach((f) => {
      const built = buildFieldValue(
        f.type,
        optionIdValue(draftValues[f.id], f, draftOptions[f.id] ?? []),
        f.linkTableId,
      );
      if (built !== undefined) payload[f.id] = built;
    });

    const tempId = `${TEMP_PREFIX}${uid('d')}`;
    const label = labelField
      ? displayText(
          draftValues[labelField.id],
          labelField,
          draftOptions[labelField.id] ?? [],
          draftUsers[labelField.id] ?? [],
        )
      : '';
    const draftLabel = label || '未命名记录';
    setDrafts((prev) => ({
      ...prev,
      [tempId]: {
        tempId,
        tableId: targetTableId,
        payload,
        label: draftLabel,
        dependencyIds,
        linkBack,
      },
    }));

    const refKey = `${rowKey}:${subTableId ?? 'main'}:${subKey ?? ''}:${field.id}`;
    if (pick?.valueKind === 'text') {
      // 文本字段保存姓名；草稿 id 单独记录，提交时确保新建记录落库
      textDraftRefs.current[refKey] = tempId;
      if (subTableId && subKey) {
        setSubOverride(rowKey, subTableId, subKey, field.id, draftLabel);
      } else {
        setMainOverride(rowKey, field.id, draftLabel);
      }
    } else if (subTableId && subKey) {
      delete textDraftRefs.current[refKey];
      setSubOverride(rowKey, subTableId, subKey, field.id, [tempId]);
    } else {
      delete textDraftRefs.current[refKey];
      setMainOverride(rowKey, field.id, [tempId]);
    }
    // 新建联系人：记录行内引用（主表 / 子表行），单据上已填的带出目标值在落库时写入新记录
    if (pick) {
      const mapping = (pick.rule.inheritFields ?? []).filter((m) => m.to && m.from);
      if (mapping.length) {
        const ref: PickRef = { tableId: targetTableId, tempId, inherit: mapping, base: {} };
        if (subTableId && subKey) setSubPickRef(rowKey, subTableId, subKey, field.id, ref);
        else setPickRef(rowKey, field.id, ref);
      }
    }
    setDraftForm(null);
  };

  /** 写入关联记录取值：文本字段存姓名、关联字段存记录 id；手动改选后清除新建草稿引用 */
  const setPickValue = (
    rowKey: string,
    subTableId: string | undefined,
    subKey: string | undefined,
    field: FieldMetaLite,
    value: FormValue | undefined,
  ) => {
    const refKey = `${rowKey}:${subTableId ?? 'main'}:${subKey ?? ''}:${field.id}`;
    delete textDraftRefs.current[refKey];
    if (subTableId && subKey) {
      setSubOverride(rowKey, subTableId, subKey, field.id, value);
    } else {
      setMainOverride(rowKey, field.id, value);
    }
  };

  /** 多值来源中的单个值 → 子表单选目标字段可用值 */
  const selectValueOf = (raw: unknown, tableId: string, field: FieldMetaLite): string => {
    const { id, name } = cellItem(raw);
    const list = optionsOf(tableId, field);
    const hit = list.find((o) => o.name === name) ?? list.find((o) => o.id === id);
    return hit?.id ?? name;
  };

  /**
   * 合同选中后的子表初始行：
   * 映射来源是多值（查找引用 / 多选）且目标为单选时，每个值生成一行（如合同产品线）。
   */
  const buildSubRows = (data: DocSourceData | null): Record<string, SubRowState[]> => {
    const out: Record<string, SubRowState[]> = {};
    meta?.subMetas.forEach((sm) => {
      const pairs = Array.from(subResolved.get(sm.tableId)?.values() ?? []);
      const split = data
        ? pairs.find((p) => {
            if (p.to.type !== FT.SingleSelect || p.src === 'main') return false;
            const raw = (p.src === 'hop1' ? data.hop1 : data.hop2)?.[p.from.id];
            return splitCellValues(raw).length > 1;
          })
        : undefined;
      if (!split || !data) {
        out[sm.tableId] = [newSubRow()];
        return;
      }
      const raw = (split.src === 'hop1' ? data.hop1 : data.hop2)?.[split.from.id];
      out[sm.tableId] = splitCellValues(raw).map((item) => ({
        key: uid('s'),
        values: {},
        preset: { [split.to.id]: selectValueOf(item, sm.tableId, split.to) },
      }));
    });
    return out;
  };

  /** 合同 / 客户变化：清理该行所有「关联记录取值」的手动选择与新建草稿引用 */
  const clearPickOverrides = (rowKey: string) => {
    // 来源变化后允许按新来源重新补跑「自动带出」的「选中后带出」
    autoInheritDone.current.clear();
    Object.keys(textDraftRefs.current).forEach((k) => {
      if (k.startsWith(`${rowKey}:`)) delete textDraftRefs.current[k];
    });
    setRows((prev) =>
      prev.map((r) => {
        if (r.key !== rowKey) return r;
        const overrides = { ...(r.overrides ?? {}) };
        const values = { ...r.values };
        const pickRefs = { ...(r.pickRefs ?? {}) };
        allPickRules
          .filter((x) => x.tableId === config.tableId)
          .forEach((x) => {
            delete overrides[x.fieldId];
            delete values[x.fieldId];
            delete pickRefs[x.fieldId];
            // 「选中后带出」写入的目标字段随来源变化一并清空，回到按新来源重新带出
            (x.inheritFields ?? []).forEach((m) => {
              if (!m.to) return;
              delete overrides[m.to];
              delete values[m.to];
            });
          });
        // 组合推断字段的手动值随合同/客户切换一起清空，回到按新合同重新推断
        inferRules
          .filter((x) => x.tableId === config.tableId)
          .forEach((x) => {
            delete overrides[x.fieldId];
            delete values[x.fieldId];
          });
        const subs = Object.fromEntries(
          Object.entries(r.subs).map(([tableId, list]) => [
            tableId,
            list.map((s) => {
              const subOverrides = { ...(s.overrides ?? {}) };
              const subValues = { ...s.values };
              const subPickRefs = { ...(s.pickRefs ?? {}) };
              allPickRules
                .filter((x) => x.tableId === tableId)
                .forEach((x) => {
                  delete subOverrides[x.fieldId];
                  delete subValues[x.fieldId];
                  delete subPickRefs[x.fieldId];
                  // 「选中后带出」写入的目标字段随来源变化一并清空
                  (x.inheritFields ?? []).forEach((m) => {
                    if (!m.to) return;
                    delete subOverrides[m.to];
                    delete subValues[m.to];
                  });
                });
              return { ...s, overrides: subOverrides, values: subValues, pickRefs: subPickRefs };
            }),
          ]),
        );
        return { ...r, overrides, values, pickRefs, subs };
      }),
    );
  };

  /** E1：选择合同后按配置带出主表字段，并按多值拆分生成子表行 */
  const handleContractChange = async (rowKey: string, contractId: string) => {
    // 换合同后客户随之变化：先清掉上一客户地址 / 联系人的手动选择
    clearPickOverrides(rowKey);
    patchRow(rowKey, { contractId, loading: !!contractId, fillError: '' });
    if (!contractId || !meta) {
      patchRow(rowKey, {
        auto: {},
        sourceData: null,
        derive: false,
        ...(editing ? {} : { subs: buildSubRows(null) }),
        loading: false,
      });
      return;
    }
    try {
      let data = await fetchDocFillData(meta, contractId);
      // 首次读取时客户关联可能因元信息/记录冷读而取空（并非真的未关联客户）：
      // 「未就绪」含两类——客户关联单元格为空、或客户表 id 尚未派生（hop2Error=CUSTOMER_NOT_READY）。
      // 二者都先强制刷新元信息缓存后重读一次，避免把「未就绪」误报成「合同未关联客户」。仅重试一次。
      const notReady =
        !data.hop2Error || data.hop2Error === CUSTOMER_NOT_READY;
      if (needCustomer && !data.hasHop2 && notReady) {
        clearMetaCache();
        const fresh = await loadDocMeta(doc, fields);
        if (fresh.customerTableId) {
          setMeta(fresh);
          data = await fetchDocFillData(fresh, contractId);
        }
      }
      const hints: string[] = [];
      if (needCustomer) {
        if (data.hop2Error) hints.push(`客户信息读取失败：${data.hop2Error}，请手动选择客户`);
        else if (!data.hasHop2) hints.push('合同未关联客户，请手动选择客户');
        else if (data.hop2Count > 1) hints.push('合同关联了多个客户，已取第一个');
      }
      patchRow(rowKey, {
        auto: collectAuto(mainPairs, data),
        sourceData: data,
        // 编辑态换合同后按新合同重新带出，但保留用户已录入/已存在的子表行
        ...(editing ? {} : { subs: buildSubRows(data) }),
        derive: true,
        loading: false,
        fillError: hints.join('；'),
      });
    } catch (e) {
      // EX1/EX3：带出失败不阻断，保留待手动填写的行
      patchRow(rowKey, {
        auto: {},
        sourceData: null,
        ...(editing ? {} : { subs: buildSubRows(null) }),
        derive: editing,
        loading: false,
        fillError: `合同信息带出失败：${errMsg(e)}，请手动填写`,
      });
    }
  };

  /** 草稿落库：必要时回写客户档案的反向关联字段，失败则清理新建记录 */
  const createDraftRecord = async (draft: DraftRecord, owner?: MainRowState): Promise<string> => {
    // 关联记录取值新建：把单据上已填的带出目标值一并写入新记录
    const inherit = await draftInheritPayload(owner, draft.tempId);
    const payload = Object.keys(inherit).length ? { ...draft.payload, ...inherit } : draft.payload;
    const realId = await addRecord(draft.tableId, payload);
    if (!draft.linkBack) return realId;
    try {
      // 以客户记录当前值为准合并：同一客户连续新建多条时不会互相覆盖
      const [customer] = await getRecordsByIds(draft.linkBack.tableId, [
        draft.linkBack.recordId,
      ]).catch(() => []);
      const current = extractLinkIds(customer?.fields?.[draft.linkBack.fieldId]).filter(
        (id) => !!id && !id.startsWith(TEMP_PREFIX),
      );
      const ids = Array.from(
        new Set([...current, ...draft.linkBack.appendRecordIds, realId]),
      );
      const built = buildFieldValue(FT.DuplexLink, ids, draft.linkBack.targetTableId);
      if (built === undefined) throw new Error('回写客户关联失败');
      await updateRecord(draft.linkBack.tableId, draft.linkBack.recordId, {
        [draft.linkBack.fieldId]: built,
      });
      return realId;
    } catch (e) {
      await deleteRecord(draft.tableId, realId).catch(() => undefined);
      throw e;
    }
  };

  /** 编辑态保存：更新主表，子表已有行更新、新增行创建、被删除的行落库删除 */
  const saveEdit = async (target: RecordRow) => {
    if (!meta) return;
    const row = rows[0];
    if (!row) return;
    const tableId = config.tableId as string;
    setSaving(true);
    try {
      // 表单内新建的关联记录（草稿）在保存时统一落库，并把临时 id 换成真实 id
      const tempMap = new Map<string, string>();
      for (const tempId of referencedDraftIds(rows, drafts, Object.values(textDraftRefs.current))) {
        const draft = drafts[tempId];
        const owner = rows.find((r) => rowHasDraftRef(r, tempId));
        const realId = await createDraftRecord(draft, owner);
        tempMap.set(tempId, realId);
      }

      const mainPayload: Record<string, unknown> = {};
      const condCtx = mainCondCtx(row);
      mainDisplay.forEach((f) => {
        // 条件隐藏的字段不写入：编辑态库中原值保留，不被空值覆盖
        if (mainStateOf(condCtx, f.id).hidden) return;
        // 配置关闭「可编辑」的字段不写回：保持数据表里的原值
        if (cfgMap.get(f.id)?.readonly === true && row.auto[f.id] === undefined) return;
        const write = mainWriteValue(row, f);
        if (write.value === undefined) return;
        const built = buildFieldValue(
          f.type,
          optionIdValue(
            resolveTempIds(write.value, tempMap),
            f,
            optionsOf(config.tableId, f),
          ),
          f.linkTableId,
        );
        if (built !== undefined) mainPayload[f.id] = built;
      });
      if (contractField && row.contractId) {
        const link = buildFieldValue(contractField.type, [row.contractId], contractField.linkTableId);
        if (link !== undefined) mainPayload[contractField.id] = link;
      }
      if (Object.keys(mainPayload).length) {
        await updateRecord(tableId, target.recordId, mainPayload);
      }

      let added = 0;
      let updated = 0;
      for (const sm of meta.subMetas) {
        const targets = subTargetMap.get(sm.tableId) ?? [];
        const linkType = sm.fields.find((f) => f.id === sm.linkFieldId)?.type ?? FT.DuplexLink;
        for (const sub of row.subs[sm.tableId] ?? []) {
          const payload: Record<string, unknown> = {};
          const subCtx = subCondCtx(row, sub, sm);
          targets.forEach((f) => {
            // 条件隐藏的子表字段不写入：编辑态该子记录原值保留
            if (subStateOf(subCtx, sm, f.id).hidden) return;
            const resolved = subResolved.get(sm.tableId)?.get(f.id);
            const built = buildFieldValue(
              f.type,
              optionIdValue(
                resolveTempIds(
                  singlePickValue(f, subFieldValue(row, sub, f, resolved).value),
                  tempMap,
                ),
                f,
                optionsOf(sm.tableId, f),
              ),
              f.linkTableId,
            );
            if (built !== undefined) payload[f.id] = built;
          });
          if (sub.recordId) {
            await updateRecord(sm.tableId, sub.recordId, payload);
            updated += 1;
          } else {
            payload[sm.linkFieldId] = buildFieldValue(linkType, [target.recordId], tableId);
            await addRecord(sm.tableId, payload);
            added += 1;
          }
        }
        for (const item of removedSubs.filter((x) => x.tableId === sm.tableId)) {
          await deleteRecord(item.tableId, item.recordId);
        }
      }

      // 单据保存成功后：把改动过的带出字段覆盖写回联系人记录
      const writtenBack = await writeBackPickRefs(rows, (msg) => Toast.warning(msg));
      const parts = [`子表更新 ${updated} 行`];
      if (added) parts.push(`新增 ${added} 行`);
      if (removedSubs.length) parts.push(`删除 ${removedSubs.length} 行`);
      if (tempMap.size) parts.push(`新建关联记录 ${tempMap.size} 条`);
      if (writtenBack) parts.push(`回写联系人 ${writtenBack} 条`);
      onSaved(`已保存修改，${parts.join('、')}`);
    } catch (e) {
      Toast.error(`保存失败：${errMsg(e)}`);
    } finally {
      setSaving(false);
    }
  };

  /** E3 + V6：校验 → 先主后子逐条写入 → 失败补偿回滚 */
  const handleSubmit = async () => {
    const miss: Record<string, string> = {};
    const tips: string[] = [];

    rows.forEach((row, i) => {
      const label = `第 ${i + 1} 条主表记录`;
      if (!row.contractId) miss[`${row.key}:contract`] = '合同';
      // 主表必填按该行「静态 required + 字段级条件规则」判定；条件隐藏的字段既不校验也不提交
      const mainCtx = mainCondCtx(row);
      mainDisplay.forEach((f) => {
        const state = mainStateOf(mainCtx, f.id);
        if (state.hidden || !state.required) return;
        if (isBlank(mainValueOf(row, f))) miss[`${row.key}:${f.id}`] = f.name;
      });
      meta?.subMetas.forEach((sm) => {
        const targets = subTargetMap.get(sm.tableId) ?? [];
        const tableLabel = sm.tableName || '子表';
        const subs = row.subs[sm.tableId] ?? [];
        // 新增单据要求每张子表至少 1 行；编辑态允许把子表行全部删除
        if (!subs.length && !editing) tips.push(`${label}缺少「${tableLabel}」记录`);
        // 校验范围 = 静态必填 ∪ 配了条件规则的字段（条件命中可把字段改为必填）
        const checkIds = Array.from(
          new Set([...(sm.required ?? []), ...Object.keys(sm.fieldConditions ?? {})]),
        );
        const requiredFields = checkIds
          .map((id) => targets.find((f) => f.id === id))
          .filter((f): f is FieldMetaLite => !!f);
        subs.forEach((sub) => {
          const subCtx = subCondCtx(row, sub, sm);
          requiredFields.forEach((f) => {
            const state = subStateOf(subCtx, sm, f.id);
            if (state.hidden || !state.required) return;
            const resolved = subResolved.get(sm.tableId)?.get(f.id);
            if (isBlank(subFieldValue(row, sub, f, resolved).value)) {
              miss[`${row.key}:${sm.tableId}:${sub.key}:${f.id}`] = `${tableLabel}·${f.name}`;
            }
          });
        });
      });
    });

    if (Object.keys(miss).length || tips.length) {
      setMissing(miss);
      const detail = [...Object.values(miss).map((n) => `「${n}」未填写`), ...tips].slice(0, 5);
      Toast.error(`提交前请先补全：${detail.join('、')}`);
      return;
    }

    if (!meta) return;
    if (editing && record) {
      await saveEdit(record);
      return;
    }
    setSaving(true);
    const createdMain: string[] = [];
    const createdSub: Array<{ tableId: string; id: string }> = [];
    const createdDrafts: Array<{ tableId: string; id: string }> = [];
    const tableId = config.tableId as string;
    /** tempId → 真实记录 id：草稿记录提交时才落库 */
    const tempMap = new Map<string, string>();

    /** 收集仍被子表行引用的草稿（用户新建后又清除的不落库） */
    const referencedDrafts = referencedDraftIds(
      rows,
      drafts,
      Object.values(textDraftRefs.current),
    );

    try {
      // 先建草稿关联记录：关系预置（所属客户）随创建一起写入
      for (const tempId of referencedDrafts) {
        const draft = drafts[tempId];
        const owner = rows.find((r) => rowHasDraftRef(r, tempId));
        const realId = await createDraftRecord(draft, owner);
        tempMap.set(tempId, realId);
        createdDrafts.push({ tableId: draft.tableId, id: realId });
      }

      for (const row of rows) {
        // 主表：带出字段以系统值为准，其余取用户输入
        const mainPayload: Record<string, unknown> = {};
        const condCtx = mainCondCtx(row);
        mainDisplay.forEach((f) => {
          // 条件隐藏的字段不写入：不产生空值覆盖
          if (mainStateOf(condCtx, f.id).hidden) return;
          // 配置关闭「可编辑」的字段不写回：带出值仍以系统值提交，纯只读字段跳过
          if (cfgMap.get(f.id)?.readonly === true && row.auto[f.id] === undefined) return;
          const write = mainWriteValue(row, f);
          if (write.value === undefined) return;
          const built = buildFieldValue(
            f.type,
            optionIdValue(
              resolveTempIds(write.value, tempMap),
              f,
              optionsOf(config.tableId, f),
            ),
            f.linkTableId,
          );
          if (built !== undefined) mainPayload[f.id] = built;
        });
        if (contractField && row.contractId) {
          const link = buildFieldValue(contractField.type, [row.contractId], contractField.linkTableId);
          if (link !== undefined) mainPayload[contractField.id] = link;
        }
        const mainRecordId = await addRecord(tableId, mainPayload);
        createdMain.push(mainRecordId);

        // 子表：逐张写入，关联字段固定指向刚建好的主表记录（V4）
        for (const sm of meta.subMetas) {
          const targets = subTargetMap.get(sm.tableId) ?? [];
          const linkType = sm.fields.find((f) => f.id === sm.linkFieldId)?.type ?? FT.DuplexLink;
          for (const sub of row.subs[sm.tableId] ?? []) {
            const payload: Record<string, unknown> = {};
            const subCtx = subCondCtx(row, sub, sm);
            targets.forEach((f) => {
              // 条件隐藏的子表字段不写入
              if (subStateOf(subCtx, sm, f.id).hidden) return;
              const resolved = subResolved.get(sm.tableId)?.get(f.id);
              const built = buildFieldValue(
                f.type,
                optionIdValue(
                  resolveTempIds(
                    singlePickValue(f, subFieldValue(row, sub, f, resolved).value),
                    tempMap,
                  ),
                  f,
                  optionsOf(sm.tableId, f),
                ),
                f.linkTableId,
              );
              if (built !== undefined) payload[f.id] = built;
            });
            payload[sm.linkFieldId] = buildFieldValue(linkType, [mainRecordId], tableId);
            const subRecordId = await addRecord(sm.tableId, payload);
            createdSub.push({ tableId: sm.tableId, id: subRecordId });
          }
        }
      }
      // 单据保存成功后：把改动过的带出字段覆盖写回联系人记录
      const writtenBack = await writeBackPickRefs(rows, (msg) => Toast.warning(msg));
      const draftText = createdDrafts.length ? `、${createdDrafts.length} 条新建关联记录` : '';
      const backText = writtenBack ? `、回写联系人 ${writtenBack} 条` : '';
      onSaved(`已新增 ${createdMain.length} 条记录、${createdSub.length} 条子表记录${draftText}${backText}`);
    } catch (e) {
      // EX5：先删子表再删主表，逆序补偿，避免留下半成品
      for (const s of [...createdSub].reverse()) {
        try {
          await deleteRecord(s.tableId, s.id);
        } catch {
          /* 回滚失败只在提示里体现，不覆盖原始错误 */
        }
      }
      for (const id of [...createdMain].reverse()) {
        try {
          await deleteRecord(tableId, id);
        } catch {
          /* 同上 */
        }
      }
      // 本次草稿落库的记录同样回收，避免取消/失败后留下孤立联系人、地址
      for (const d of [...createdDrafts].reverse()) {
        try {
          await deleteRecord(d.tableId, d.id);
        } catch {
          /* 同上 */
        }
      }
      Toast.error(`保存失败，已回滚本次新增：${errMsg(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const title = doc?.name?.trim() || '业务单据';

  const addSubRow = (rowKey: string, tableId: string) =>
    setRows((prev) =>
      prev.map((r) =>
        r.key === rowKey
          ? { ...r, subs: { ...r.subs, [tableId]: [...(r.subs[tableId] ?? []), newSubRow()] } }
          : r,
      ),
    );

  const removeSubRow = (rowKey: string, tableId: string, subKey: string) => {
    const list = rows.find((r) => r.key === rowKey)?.subs[tableId] ?? [];
    // 新增单据要求每张子表至少保留一条；编辑态允许清空该子表的所有行
    if (!editing && list.length <= 1) return;
    // 该行若引用「新建联系人」草稿，删行后不再需要落库
    const prefix = `${rowKey}:${tableId}:${subKey}:`;
    Object.keys(textDraftRefs.current).forEach((k) => {
      if (k.startsWith(prefix)) delete textDraftRefs.current[k];
    });
    const target = list.find((s) => s.key === subKey);
    // 已存在于数据表的行：记下来，保存时统一删除
    if (target?.recordId) {
      setRemovedSubs((prev) => [...prev, { tableId, recordId: target.recordId as string }]);
    }
    setRows((prev) =>
      prev.map((r) =>
        r.key === rowKey
          ? { ...r, subs: { ...r.subs, [tableId]: list.filter((s) => s.key !== subKey) } }
          : r,
      ),
    );
  };

  /** 「关联记录取值」编辑器：关联字段存记录 id，文本字段存选中记录名称 */
  const renderPickControl = (
    row: MainRowState,
    subTableId: string | undefined,
    subKey: string | undefined,
    field: FieldMetaLite,
    value: FormValue | undefined,
    auto: boolean,
    manual: boolean,
    src: DocSource | undefined,
  ) => {
    const tableId = subTableId ?? (config.tableId as string);
    const rule = pickRuleOf(tableId, field.id);
    if (!rule) return null;
    // 直连模式：触发字段本身是关联字段，候选按「归属字段 contains 当前客户」正向反查收窄
    const direct = !rule.sourceFieldId;
    const candidates = pickCandidatesOf(row, rule);
    const narrowed = candidates.length > 0;
    const customerId = row.sourceData?.hop2RecordId ?? '';
    const isLinkField = isLinkType(field.type) && !!field.linkTableId;
    const canCreate = !!rule.allowCreate;
    const onCreate = canCreate
      ? () => void openPickDraftForm(row, subTableId, subKey, field, rule, isLinkField ? 'link' : 'text')
      : undefined;
    const setValue = (v: FormValue | undefined) =>
      setPickValue(row.key, subTableId, subKey, field, v);

    const text = typeof value === 'string' ? value : '';
    const matched = candidates.find((c) => c.name === text);
    const textValue = matched?.id ?? (text ? `__text__:${text}` : undefined);
    const refKey = `${row.key}:${subTableId ?? 'main'}:${subKey ?? ''}:${field.id}`;
    const pending = !!textDraftRefs.current[refKey];
    const textOptions = [
      ...candidates.map((c) => ({
        label: `${c.name || '未命名记录'}${c.hint ? ` · ${c.hint}` : ''}`,
        value: c.id,
      })),
      ...(text && !matched
        ? [{ label: `${text}${pending ? '（新建，待保存）' : ''}`, value: `__text__:${text}` }]
        : []),
    ];

    return (
      <div className="sub-link-cell">
        {isLinkField ? (
          <LinkFieldSelect
            single
            tableId={field.linkTableId as string}
            recordIds={candidates.map((c) => c.id)}
            value={Array.isArray(value) ? value.map(String) : []}
            disabled={saving || !customerId || (!canCreate && !narrowed)}
            placeholder={
              !customerId
                ? '请先选择合同'
                : !narrowed
                  ? canCreate
                    ? `该客户暂无可选${field.name}，可新建`
                    : `该客户暂无可选${field.name}`
                  : undefined
            }
            onChange={(ids) => {
              setValue(ids);
              const id = Array.isArray(ids) ? String(ids[0] ?? '') : '';
              handlePickSelect(row, field, rule, id, subTableId, subKey);
            }}
            drafts={draftOptionsOf(field.linkTableId as string, customerId ? [customerId] : [])}
            onCreate={onCreate}
            createText={`新建${field.name}`}
            createDisabled={!customerId || saving}
          />
        ) : (
          <>
            <Select
              showClear
              filter
              style={{ width: '100%' }}
              disabled={!customerId}
              placeholder={customerId ? `请选择${field.name}` : '请先选择合同'}
              value={textValue}
              optionList={textOptions}
              onChange={(v) => {
                const next = typeof v === 'string' ? v : '';
                if (!next) {
                  setValue(undefined);
                  handlePickSelect(row, field, rule, '', subTableId, subKey);
                  return;
                }
                if (next.startsWith('__text__:')) {
                  setValue(next.slice('__text__:'.length));
                  handlePickSelect(row, field, rule, '', subTableId, subKey);
                  return;
                }
                const hit = candidates.find((c) => c.id === next);
                setValue(hit?.name ?? '');
                handlePickSelect(row, field, rule, hit?.id ?? '', subTableId, subKey);
              }}
            />
            {onCreate ? (
              <div className="link-create-row">
                <Button
                  theme="borderless"
                  size="small"
                  disabled={!customerId || saving}
                  onClick={onCreate}
                >
                  + 新建{field.name}
                </Button>
              </div>
            ) : null}
          </>
        )}

        {manual ? (
          <div className="sub-link-status">
            <Tag size="small" color="orange">
              已手动指定
            </Tag>
            <Button
              theme="borderless"
              size="small"
              disabled={saving}
              onClick={() => setValue(undefined)}
            >
              恢复自动带出
            </Button>
          </div>
        ) : auto ? (
          <div className="sub-link-status">
            <Tag size="small" color="green">
              {sourceTag(src ?? 'main')}
            </Tag>
          </div>
        ) : direct ? null : !customerId ? (
          <span className="cfg-hint">请先选择合同并带出客户</span>
        ) : !candidates.length ? (
          <span className="cfg-hint">该客户暂无可选{field.name}，可新建</span>
        ) : null}
        {(() => {
          const ref = pickRefOf(row, field.id, subTableId, subKey);
          if (!ref?.inherit.length) return null;
          return (
            <div className="sub-link-status">
              <Tag size="small" color="cyan">
                {`已从联系人带出：${ref.inherit
                  .map((m) => inheritTargetMeta(subTableId, m.to)?.name ?? '')
                  .filter(Boolean)
                  .join('、')}，可修改`}
              </Tag>
            </div>
          );
        })()}
      </div>
    );
  };

  /** 子表：字段做列、记录做行的横向表格，与浏览页保持同一形态 */
  const renderSubTable = (row: MainRowState, sm: DocSubMeta, targets: FieldMetaLite[]) => {
    const tableLabel = sm.tableName || '子表';
    const resolvedMap = subResolved.get(sm.tableId);
    const subs = row.subs[sm.tableId] ?? [];
    return (
      <div className="doc-sub" key={sm.tableId}>
        <div className="doc-sub-head-bar">
          <h4>{tableLabel}</h4>
          <span className="cfg-hint">
            {subs.length} 行 · 字段按列排列，超出可横向滚动
          </span>
          <Button
            size="small"
            disabled={saving || subsLoading}
            onClick={() => addSubRow(row.key, sm.tableId)}
          >
            + 新增行
          </Button>
        </div>
        <div className="sub-table-wrap">
          <table className="sub-table doc-sub-table">
            <thead>
              <tr>
                <th className="sub-col-index">#</th>
                {targets.map((field) => (
                  <th key={field.id}>
                    {fieldLabel(field, cfgMap.get(field.id))}
                    {sm.required.includes(field.id) ||
                    (sm.fieldConditions ?? {})[field.id]?.require === true ? (
                      <i className="field-required">*</i>
                    ) : null}
                  </th>
                ))}
                <th className="sub-col-op">操作</th>
              </tr>
            </thead>
            <tbody>
              {subs.length ? (
                subs.map((sub, j) => (
                  <tr key={sub.key}>
                    <td className="sub-col-index">{j + 1}</td>
                    {targets.map((field) => {
                      // 条件隐藏的字段不渲染输入控件：保留空单元格维持列对齐
                      if (subStateOf(subCondCtx(row, sub, sm), sm, field.id).hidden) {
                        return <td key={field.id} />;
                      }
                      const resolved = resolvedMap?.get(field.id);
                      const { value, auto } = subFieldValue(row, sub, field, resolved);
                      const isMissing = !!missing[
                        `${row.key}:${sm.tableId}:${sub.key}:${field.id}`
                      ];
                      const isLinkField = isLinkType(field.type) && !!field.linkTableId;
                      const manual = sub.overrides?.[field.id] !== undefined;
                      const rule = ruleOf(sm.tableId, field.id);
                      const depIds = rule ? dependencyIdsOf(row, sub, rule) : [];
                      const pickRule = pickRuleOf(sm.tableId, field.id);
                      if (pickRule) {
                        return (
                          <td key={field.id} className={isMissing ? 'missing' : undefined}>
                            {renderPickControl(
                              row,
                              sm.tableId,
                              sub.key,
                              field,
                              value,
                              auto,
                              manual,
                              resolved?.src,
                            )}
                          </td>
                        );
                      }
                      // 关联字段即使自动带出也要可编辑：改选后写入手动值，可一键恢复自动带出
                      if (isLinkField) {
                        return (
                          <td key={field.id} className={isMissing ? 'missing' : undefined}>
                            <div className="sub-link-cell">
                              <LinkFieldSelect
                                single
                                tableId={field.linkTableId as string}
                                value={Array.isArray(value) ? value.map(String) : []}
                                disabled={rule ? depIds.length === 0 && !saving : undefined}
                                onChange={(ids) => {
                                  setSubOverride(row.key, sm.tableId, sub.key, field.id, ids);
                                  // 依赖字段（客户名称）变化时，清空不再匹配的联系人/地址
                                  clearDependents(row.key, sm.tableId, sub.key, field.id);
                                }}
                                searchFieldIds={sm.linkSearchFields?.[field.id]}
                                filterItems={rule ? filterItemsOf(rule, depIds) : undefined}
                                drafts={
                                  rule
                                    ? draftOptionsOf(field.linkTableId as string, depIds)
                                    : undefined
                                }
                                onCreate={
                                  rule?.create?.enabled
                                    ? () => openDraftForm(row, sub, sm, field, rule)
                                    : undefined
                                }
                                createText={`新建${field.name}`}
                                createDisabled={!depIds.length || saving}
                              />
                              {manual ? (
                                <div className="sub-link-status">
                                  <Tag size="small" color="orange">
                                    已手动指定
                                  </Tag>
                                  <Button
                                    theme="borderless"
                                    size="small"
                                    disabled={saving}
                                    onClick={() =>
                                      setSubOverride(row.key, sm.tableId, sub.key, field.id, undefined)
                                    }
                                  >
                                    恢复自动带出
                                  </Button>
                                </div>
                              ) : auto ? (
                                <div className="sub-link-status">
                                  <Tag size="small" color="green">
                                    {sourceTag(resolved?.src ?? 'main')}
                                  </Tag>
                                </div>
                              ) : null}
                            </div>
                          </td>
                        );
                      }
                      return (
                        <td key={field.id} className={isMissing ? 'missing' : undefined}>
                          {auto ? (
                            <div className="form-readonly sub-readonly">
                              {displayText(
                                value,
                                field,
                                optionsOf(sm.tableId, field),
                                userOptionsOf(sm.tableId, field),
                              ) || '—'}
                              <Tag size="small" color="green">
                                {sourceTag(resolved?.src ?? 'main')}
                              </Tag>
                            </div>
                          ) : (
                            <FieldEditor
                              field={field}
                              value={sub.values[field.id]}
                              onChange={(v) =>
                                patchSubValues(row.key, sm.tableId, sub.key, {
                                  ...sub.values,
                                  [field.id]: v,
                                })
                              }
                              options={optionsOf(sm.tableId, field)}
                              userOptions={userOptionsOf(sm.tableId, field)}
                              userRule={userRuleOf(sm.tableId, field.id)}
                              ruleValue={subRuleValueOf(row, sub, userRuleOf(sm.tableId, field.id))}
                              linkTableId={field.linkTableId}
                              recordId={sub.recordId}
                              dateDisplay={cfgMap.get(field.id)?.dateDisplay}
                              label={fieldLabel(field, cfgMap.get(field.id))}
                              fallbackText={displayText(
                                value,
                                field,
                                optionsOf(sm.tableId, field),
                                userOptionsOf(sm.tableId, field),
                              )}
                            />
                          )}
                          {refsInheritTo(sub.pickRefs, field.id) ? (
                            <div className="sub-link-status">
                              <Tag size="small" color="cyan">
                                已从联系人带出
                              </Tag>
                            </div>
                          ) : null}
                        </td>
                      );
                    })}
                    <td className="sub-col-op">
                      <Button
                        theme="borderless"
                        type="danger"
                        size="small"
                        disabled={saving || (!editing && subs.length <= 1)}
                        onClick={() => removeSubRow(row.key, sm.tableId, sub.key)}
                      >
                        删除
                      </Button>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td className="sub-table-empty" colSpan={targets.length + 2}>
                    {editing ? '暂无子表记录，可点击「+ 新增行」添加' : '每张子表至少需要 1 行记录'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  return (
    <div
      className="form-mask"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="form-panel doc-panel">
        <header className="form-head">
          <div>
            <h2>
              {title}
              {editing ? '编辑' : '新增'}
            </h2>
            <span className="cfg-hint">
              {editing
                ? '与新增单据同一套排版：修改主表字段与子表记录，保存后立即写回数据表。'
                : '选择合同后自动带出合同与关联信息（只读）；子表按行横向录入，多值字段（如产品线）会按值拆成多行。'}
            </span>
          </div>
          <Button theme="borderless" onClick={onCancel}>
            关闭
          </Button>
        </header>

        <div className="form-body">
          {!ready ? (
            <div className="cfg-empty">
              单据功能尚未配置完成：请在配置面板「主子表单据」中选择合同关联字段后保存（子表可不配置）。
            </div>
          ) : metaLoading ? (
            <div className="doc-loading">
              <Spin />
            </div>
          ) : metaError ? (
            <Banner type="danger" description={metaError} closeIcon={null} />
          ) : !meta ? (
            <Empty title="暂无单据配置" />
          ) : (
            <>
              {meta.warnings.length ? (
                <Banner
                  type="warning"
                  description={meta.warnings.join('；')}
                  closeIcon={null}
                  style={{ marginBottom: 12 }}
                />
              ) : null}

              {mappingIssues.length ? (
                <Banner
                  type="warning"
                  description={`以下字段未能按配置带出：${mappingIssues
                    .map((it) => `${it.targetName}（${it.reason}）`)
                    .join('；')}`}
                  closeIcon={null}
                  style={{ marginBottom: 12 }}
                />
              ) : null}

              {rows.map((row, i) => (
                <section className="doc-row" key={row.key}>
                  <div className="doc-row-head">
                    <h3>主表记录 #{i + 1}</h3>
                    {rows.length > 1 ? (
                      <Button
                        theme="borderless"
                        type="danger"
                        size="small"
                        disabled={saving}
                        onClick={() => setRows((prev) => prev.filter((r) => r.key !== row.key))}
                      >
                        删除本行
                      </Button>
                    ) : null}
                  </div>

                  <div
                    className={`form-item doc-contract${missing[`${row.key}:contract`] ? ' missing' : ''}`}
                  >
                    <label className="form-label">
                      合同
                      <i className="field-required">*</i>
                    </label>
                    {meta.contractTableId ? (
                      <LinkFieldSelect
                        single
                        tableId={meta.contractTableId}
                        value={row.contractId ? [row.contractId] : []}
                        onChange={(ids) => handleContractChange(row.key, ids[0] ?? '')}
                        searchFieldIds={
                          config.links.find((l) => l.fieldId === doc?.contractFieldId)?.searchFieldIds
                        }
                      />
                    ) : (
                      <div className="form-readonly">合同关联字段不可用，请检查配置</div>
                    )}
                  </div>

                  {row.loading ? (
                    <div className="doc-loading">
                      <Spin size="small" /> 正在带出合同信息…
                    </div>
                  ) : null}
                  {row.fillError ? (
                    <Banner type="warning" description={row.fillError} closeIcon={null} />
                  ) : null}

                  {mainBlocks.map((block) => {
                    const tone = toneOf(block.color);
                    // 字段级条件规则：按该行当前值判定显隐，整组全隐藏时该分组不出现
                    const condCtx = mainCondCtx(row);
                    const shownFields = block.fields.filter(
                      (f) => !mainStateOf(condCtx, f.id).hidden,
                    );
                    if (!shownFields.length) return null;
                    return (
                      <section
                        className="form-group"
                        key={block.key}
                        style={{ background: tone.bg, borderColor: tone.border }}
                      >
                        <div className="form-group-head">
                          <i className="group-block-bar" style={{ background: tone.color }} />
                          <h3 style={{ color: tone.color }}>{block.name}</h3>
                        </div>
                        <div className={`form-grid cols-${block.columns}`}>
                          {shownFields.map((field) => {
                            const cfg = cfgMap.get(field.id);
                            const auto = row.auto[field.id] !== undefined;
                            // 配置中关闭「可编辑」的字段：与「自动带出」一样按只读渲染，不给录入控件
                            const readonly = cfg?.readonly === true;
                            // 「仅带出」字段在编辑态同样只展示历史值，不允许改动
                            const onlyFill = !groupFieldIds.has(field.id);
                            const pickRule = pickRuleOf(config.tableId, field.id);
                            const inferRule = inferRuleOf(config.tableId, field.id);
                            const manual = row.overrides?.[field.id] !== undefined;
                            // 配置了关联记录取值 / 组合推断的字段，自动带出后仍可改选
                            const locked =
                              readonly || (!pickRule && !inferRule && (auto || (editing && onlyFill)));
                            // 组合推断值（产品线 + 模组 → 产品系列）
                            const inferred = inferRule ? inferOf(row, field.id) : undefined;
                            const isMissing = !!missing[`${row.key}:${field.id}`];
                            const required = mainStateOf(condCtx, field.id).required;
                            const userRule = userRuleOf(config.tableId, field.id);
                            const mainResolved = mainPairs.find((p) => p.to.id === field.id);
                            // 日期字段显示精度由字段配置决定
                            const dateMode = cfg?.dateDisplay;
                            // 单选 / 多选目标：来源值有但目标选项里没有同名选项时不写入，这里给出可见提示（选项未加载完不提示）
                            const selectUnmatched =
                              auto &&
                              (field.type === FT.SingleSelect || field.type === FT.MultiSelect) &&
                              optionsOf(config.tableId, field).length
                                ? selectTargetValue(
                                    row.auto[field.id],
                                    field,
                                    optionsOf(config.tableId, field),
                                    mainResolved?.valueMap,
                                  ).unmatched
                                : [];
                            return (
                              <div className={`form-item${isMissing ? ' missing' : ''}`} key={field.id}>
                                <label className="form-label">
                                  {fieldLabel(field, cfg)}
                                  {required ? <i className="field-required">*</i> : null}
                                  {onlyFill && !pickRule && !inferRule ? (
                                    <Tag size="small" color="blue">
                                      仅带出
                                    </Tag>
                                  ) : null}
                                  {inferRule && !manual && inferred ? (
                                    <Tag size="small" color="green">
                                      推断
                                    </Tag>
                                  ) : null}
                                  {inheritedTargetOf(row, field.id) ? (
                                    <Tag size="small" color="cyan">
                                      已从联系人带出
                                    </Tag>
                                  ) : null}
                                </label>
                                {locked ? (
                                  <div className="form-readonly">
                                    {auto
                                      ? autoText(
                                          row.auto[field.id],
                                          field,
                                          optionsOf(config.tableId, field),
                                          mainResolved?.valueMap,
                                          dateMode,
                                        ) || '—'
                                      : onlyFill
                                        ? displayText(
                                            row.values[field.id],
                                            field,
                                            optionsOf(config.tableId, field),
                                            userOptionsOf(config.tableId, field),
                                            dateMode,
                                          ) || '—'
                                        : '—'}
                                    <Tag size="small" color={auto ? 'green' : 'grey'}>
                                      {auto ? '自动带出' : '只读'}
                                    </Tag>
                                    {selectUnmatched.length ? (
                                      <span
                                        title={`目标选项中不存在：${selectUnmatched.join('、')}，提交时不会写入该字段`}
                                      >
                                        <Tag size="small" color="orange">
                                          选项未匹配
                                        </Tag>
                                      </span>
                                    ) : null}
                                  </div>
                                ) : pickRule ? (
                                  renderPickControl(
                                    row,
                                    undefined,
                                    undefined,
                                    field,
                                    mainValueOf(row, field),
                                    auto,
                                    manual,
                                    mainResolved?.src,
                                  )
                                ) : inferRule ? (
                                  <>
                                    <FieldEditor
                                      field={field}
                                      value={
                                        manual
                                          ? row.overrides?.[field.id] ?? ''
                                          : editing
                                            ? row.values[field.id]
                                            : selectTargetValue(
                                                inferred ?? '',
                                                field,
                                                optionsOf(config.tableId, field),
                                              ).value
                                      }
                                      onChange={(v) => setMainOverride(row.key, field.id, v)}
                                      options={optionsOf(config.tableId, field)}
                                      linkTableId={field.linkTableId}
                                      label={fieldLabel(field, cfgMap.get(field.id))}
                                      dateDisplay={cfg?.dateDisplay}
                                    />
                                    {!manual
                                      ? (() => {
                                          const info = inferLookupOf(row, field.id);
                                          if (!info || !info.keys.length) return null;
                                          if (!info.hit) {
                                            const cnt = info.table?.keys.length ?? 0;
                                            const sim = similarKeys(info.table, info.keys);
                                            return (
                                              <div className="cfg-hint">
                                                组合推断未在内置规则命中：来源键「
                                                {info.keys.join('、')}」（
                                                {cnt ? `内置规则共 ${cnt} 个键` : '内置规则行未配置'}
                                                {sim.length ? `，相近键：${sim.join('、')}` : ''}
                                                ）。请检查内置规则键或来源字段取值
                                              </div>
                                            );
                                          }
                                          const matched = selectTargetValue(
                                            info.hit.row.value,
                                            field,
                                            optionsOf(config.tableId, field),
                                          ).value;
                                          const empty = Array.isArray(matched)
                                            ? matched.length === 0
                                            : matched === '';
                                          return empty ? (
                                            <div className="cfg-hint">
                                              推断值「{info.hit.row.value}
                                              」不在该字段的选项中，提交时不会写入，请补充选项或在内置规则中修正
                                            </div>
                                          ) : null;
                                        })()
                                      : null}
                                  </>
                                ) : (
                                  <FieldEditor
                                    field={field}
                                    value={row.values[field.id]}
                                    onChange={(v) =>
                                      patchRow(row.key, { values: { ...row.values, [field.id]: v } })
                                    }
                                    options={optionsOf(config.tableId, field)}
                                    userOptions={userOptionsOf(config.tableId, field)}
                                    userRule={userRule}
                                    ruleValue={mainRuleValueOf(row, userRule)}
                                    linkTableId={field.linkTableId}
                                    recordId={editing ? record?.recordId : undefined}
                                    label={fieldLabel(field, cfgMap.get(field.id))}
                                    dateDisplay={cfg?.dateDisplay}
                                  />
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </section>
                    );
                  })}

                  {subsLoading ? (
                    <div className="doc-loading">
                      <Spin size="small" /> 正在读取子表记录…
                    </div>
                  ) : null}

                  {meta.subMetas.map((sm) =>
                    renderSubTable(row, sm, subTargetMap.get(sm.tableId) ?? []),
                  )}
                </section>
              ))}

              {editing ? null : (
                <Button
                  theme="outline"
                  disabled={saving || !meta.contractTableId}
                  onClick={() => setRows((prev) => [...prev, newMainRow()])}
                >
                  + 新增一条主表记录
                </Button>
              )}
            </>
          )}
        </div>

        <footer className="form-foot">
          <span className="cfg-hint" style={{ marginRight: 'auto' }}>
            {editing
              ? '保存时更新主表字段与子表行：已有行直接更新、新行创建、删除的行会被移除。'
              : '保存时先落库新建的关联记录，再写主表、最后写子表；任一步失败会回滚本次全部新增。'}
          </span>
          <Button onClick={onCancel} disabled={saving}>
            取消
          </Button>
          <Button
            theme="solid"
            type="primary"
            loading={saving}
            disabled={!ready || metaLoading || subsLoading || !!metaError || !rows.length}
            onClick={handleSubmit}
          >
            {editing ? '保存修改' : '提交新增'}
          </Button>
        </footer>

        <Modal
          title={draftForm ? `新建${draftForm.field.name}` : '新建关联记录'}
          visible={!!draftForm}
          onCancel={() => setDraftForm(null)}
          onOk={confirmDraft}
          okText="加入表单（提交时保存）"
          cancelText="取消"
          width={520}
          maskClosable={false}
        >
          {draftForm ? (
            <div>
              <div className="cfg-hint" style={{ marginBottom: 12 }}>
                新建记录不会立即写入数据表，提交单据时统一创建，并自动关联当前客户（无需填写客户字段）。
                {draftRequiredIds.length ? ' 带 * 的为必填项。' : ''}
              </div>
              {draftLoading ? (
                <div className="doc-loading">
                  <Spin size="small" /> 正在读取字段…
                </div>
              ) : (
                <>
                  {draftFields.map((f) => (
                    <div className="form-item" key={f.id}>
                      <label className="form-label">
                        {f.name}
                        {draftRequiredIds.includes(f.id) ? (
                          <i className="field-required">*</i>
                        ) : null}
                      </label>
                      <FieldEditor
                        field={f}
                        value={draftValues[f.id]}
                        onChange={(v) =>
                          setDraftValues((prev) => ({ ...prev, [f.id]: v }))
                        }
                        options={draftOptions[f.id] ?? []}
                        userOptions={draftUsers[f.id] ?? []}
                        linkTableId={f.linkTableId}
                        label={f.name}
                        dateDisplay={cfgMap.get(f.id)?.dateDisplay}
                      />
                      {draftInherited.includes(f.id) ? (
                        <div className="cfg-hint">已从当前行带出，可修改</div>
                      ) : null}
                    </div>
                  ))}
                  {!draftFields.length ? (
                    <div className="cfg-hint">
                      未配置可填写的字段，请在配置面板的「联动设置」中勾选新建字段。
                    </div>
                  ) : null}
                </>
              )}
            </div>
          ) : null}
        </Modal>
      </div>
    </div>
  );
}
