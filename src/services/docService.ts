/**
 * 主子表单据（如「项目立项单」）的数据编排：
 * - 主表字段按映射从合同记录 / 客户记录带出
 * - 每张子表的字段按映射从主表值 / 合同记录 / 客户记录带出
 * 只做「读合同 → 读客户」两级取值与映射解析，写库由调用方按「先主后子」顺序执行。
 */
import type {
  DocConfig,
  DocMapping,
  DocSource,
  DocSubConfig,
  FieldCondition,
  FieldMetaLite,
} from '../types';
import { FieldType } from '@lark-base-open/js-sdk';
import { getTableName, isEditableType, isLinkType, isRefType, listFieldsCached } from './baseService';
import { extractLinkIds, getRecordById, getRecordsByIds, userFieldIdsOf } from './recordService';
import { formatCellValue, isEmptyValue } from '../utils/valueConverter';

const FT = FieldType as any;

function errMsg(e: unknown): string {
  return String((e as Error)?.message ?? e);
}

/**
 * 单据配置是否足以启用新增页。
 * 只要求「已启用 + 选好合同关联字段」：子表可以不配置（此时仅按主表字段新增记录），
 * 与配置面板允许零子表保存保持一致。
 */
export function docReady(doc?: DocConfig): boolean {
  return !!(doc?.enabled && doc.contractFieldId);
}

export interface DocSubMeta {
  tableId: string;
  /** 数据表名称，用作子表区块标题 */
  tableName: string;
  linkFieldId: string;
  fields: FieldMetaLite[];
  mapping?: DocMapping;
  required: string[];
  /** 子表关联字段的搜索字段：字段 id → 搜索字段 id */
  linkSearchFields?: Record<string, string[]>;
  /** 字段展示顺序与隐藏字段（配置面板可调） */
  fieldOrder?: string[];
  hiddenFieldIds?: string[];
  /** 子表字段级条件规则：目标字段 id → 规则（来源字段取同一子表行的值） */
  fieldConditions?: Record<string, FieldCondition>;
}

export interface DocMeta {
  /** 主表上的合同关联字段 id */
  contractFieldId: string;
  /** 合同表上的客户关联字段 id */
  customerFieldId: string;
  contractTableId: string;
  customerTableId: string;
  contractFields: FieldMetaLite[];
  customerFields: FieldMetaLite[];
  subMetas: DocSubMeta[];
  /** 元信息/映射异常提示（EX1）：只提示，不阻断子表新增行 */
  warnings: string[];
}

/**
 * 读取单据涉及的所有表字段元信息。
 * 合同表/客户表能读到才谈得上带出；读不到时进 warnings，新增页仍可手动填写。
 */
export async function loadDocMeta(
  doc: DocConfig | undefined,
  mainFields: FieldMetaLite[],
): Promise<DocMeta> {
  const warnings: string[] = [];
  const contractFieldId = doc?.contractFieldId ?? '';
  const customerFieldId = doc?.customerFieldId ?? '';
  const contractField = mainFields.find((f) => f.id === contractFieldId);
  const contractTableId = contractField?.linkTableId ?? '';
  if (contractFieldId && !contractTableId) {
    warnings.push('主表的合同关联字段读不到目标表，合同字段无法自动带出');
  }

  let contractFields: FieldMetaLite[] = [];
  if (contractTableId) {
    try {
      contractFields = await listFieldsCached(contractTableId);
    } catch (e) {
      warnings.push(`合同表字段读取失败：${errMsg(e)}`);
    }
  }

  const customerField = contractFields.find((f) => f.id === customerFieldId);
  const customerTableId = customerField?.linkTableId ?? '';
  if (customerFieldId && !customerTableId) {
    warnings.push('合同表上的客户关联字段读不到目标表，客户信息无法自动带出');
  }

  let customerFields: FieldMetaLite[] = [];
  if (customerTableId) {
    try {
      customerFields = await listFieldsCached(customerTableId);
    } catch (e) {
      warnings.push(`客户表字段读取失败：${errMsg(e)}`);
    }
  }

  const subMetas: DocSubMeta[] = [];
  for (const sub of doc?.subs ?? []) {
    if (!sub.tableId || !sub.linkFieldId) continue;
    let fields: FieldMetaLite[] = [];
    try {
      fields = await listFieldsCached(sub.tableId);
    } catch (e) {
      warnings.push(`子表字段读取失败：${errMsg(e)}`);
    }
    const tableName = (await getTableName(sub.tableId)) || '';
    subMetas.push({
      tableId: sub.tableId,
      tableName,
      linkFieldId: sub.linkFieldId,
      fields,
      mapping: sub.mapping,
      required: sub.required ?? [],
      linkSearchFields: sub.linkSearchFields,
      fieldOrder: sub.fieldOrder,
      hiddenFieldIds: sub.hiddenFieldIds,
      fieldConditions: sub.fieldConditions,
    });
  }
  // 不配置子表是允许的（纯主表单据，仅按主表字段新增）；只有「配了子表却都没配全」才提示补全
  if (!subMetas.length && (doc?.subs ?? []).length) {
    warnings.push('子表配置不完整：请为每张子表选择数据表与关联字段，否则无法生成子表记录');
  }

  return {
    contractFieldId,
    customerFieldId,
    contractTableId,
    customerTableId,
    contractFields,
    customerFields,
    subMetas,
    warnings,
  };
}

/** 三类来源可用的字段集合 */
export interface SourceFields {
  main: FieldMetaLite[];
  hop1: FieldMetaLite[];
  hop2: FieldMetaLite[];
}

export interface ResolvedMap {
  to: FieldMetaLite;
  src: DocSource;
  from: FieldMetaLite;
  /** 选项值映射（来源选项名 → 目标选项名），仅单选/多选目标有效 */
  valueMap?: Array<{ from: string; to: string }>;
}

/** 显式配置了来源但解析失败的目标字段（用于在表单/配置里明确提示，而不是静默不带出） */
export interface MappingIssue {
  targetId: string;
  targetName: string;
  reason: string;
}

/** 目标字段是否可以写入带出值 */
function writableTarget(f: FieldMetaLite): boolean {
  return !f.unsupported && (isEditableType(f.type) || isLinkType(f.type));
}

function byName(fields: FieldMetaLite[]): Map<string, FieldMetaLite> {
  const m = new Map<string, FieldMetaLite>();
  fields.forEach((f) => {
    if (!m.has(f.name)) m.set(f.name, f);
  });
  return m;
}

/**
 * 解析带出映射：人工配置 → 默认来源的同名匹配。
 * 目标字段可显式指定来源（main/hop1/hop2）；未配置时按 defaultSrc 同名匹配。
 * 关联类来源只能落到关联类目标，且关联的数据表必须一致，避免把关联值写错表。
 * 显式配置的来源解析失败时进 issues，不再静默跳过。
 */
export function resolveMappingDetailed(
  targets: FieldMetaLite[],
  sources: SourceFields,
  mapping: DocMapping | undefined,
  defaultSrc: DocSource,
  skipTargetIds: string[] = [],
): { pairs: ResolvedMap[]; issues: MappingIssue[] } {
  const skip = new Set(skipTargetIds);
  const items = new Map(
    (mapping?.items ?? []).filter((it) => it && it.to).map((it) => [it.to, it]),
  );
  const named: Record<DocSource, Map<string, FieldMetaLite>> = {
    main: byName(sources.main),
    hop1: byName(sources.hop1),
    hop2: byName(sources.hop2),
  };

  const pairs: ResolvedMap[] = [];
  const issues: MappingIssue[] = [];
  targets.forEach((to) => {
    if (skip.has(to.id) || !writableTarget(to)) return;
    const item = items.get(to.id);
    let src: DocSource;
    let from: FieldMetaLite | undefined;
    if (item) {
      if (!item.from) return; // 显式不带出
      src = item.src;
      from = (sources[src] ?? []).find((f) => f.id === item.from);
      if (!from) {
        issues.push({
          targetId: to.id,
          targetName: to.name,
          reason: '配置的来源字段不存在，可能已被删除或改名',
        });
        return;
      }
    } else {
      src = defaultSrc;
      from = named[defaultSrc].get(to.name);
    }
    if (!from) return;
    // 目标为关联字段时来源必须是关联字段（不能把文本值写进关联字段）；
    // 反向允许：关联来源的展示文本可带出到文本 / 单选等目标。
    if (isLinkType(to.type)) {
      if (!isLinkType(from.type)) {
        if (item) {
          issues.push({
            targetId: to.id,
            targetName: to.name,
            reason: '目标为关联字段，来源必须是关联字段',
          });
        }
        return;
      }
      // 关联表不一致会把客户记录写进别的关联字段，直接判为不可用
      if (to.linkTableId && from.linkTableId && to.linkTableId !== from.linkTableId) {
        if (item) {
          issues.push({
            targetId: to.id,
            targetName: to.name,
            reason: '来源与目标关联的数据表不一致',
          });
        }
        return;
      }
    }
    pairs.push({ to, src, from, ...(item?.valueMap?.length ? { valueMap: item.valueMap } : {}) });
  });
  return { pairs, issues };
}

/** 合同/客户两级记录原始字段值 */
export interface DocSourceData {
  hop1?: Record<string, unknown>;
  hop2?: Record<string, unknown>;
  /** 人员类字段的展示文本（姓名），用于带出到普通字段时写入姓名而非用户 id */
  hop1Display?: Record<string, unknown>;
  hop2Display?: Record<string, unknown>;
  /** 合同上关联的客户数量（>1 时表单提示只取第一个） */
  hop2Count: number;
  /** 客户记录读取失败的原因（用于提示“读取失败”而不是“未关联”） */
  hop2Error?: string;
  /** 是否取到合同关联的客户记录 */
  hasHop2: boolean;
  /** 客户记录 id：客户档案反向关联地址 / 联系人、以及新建记录回写关联时使用 */
  hop2RecordId?: string;
}

/**
 * 「客户关联尚未就绪」的标记：配置了客户关联字段但客户表 id 还没从字段元信息派生出来
 * （合同表字段冷读）。据此与「合同确实未关联客户」区分，交由调用方刷新元信息后重试一次。
 */
export const CUSTOMER_NOT_READY = '客户关联字段尚未就绪';

/**
 * 读取合同记录及其关联的客户记录字段原始值。
 * 合同记录读不到会抛出（合同无效/无权限）；客户信息取不到只置 hasHop2=false（EX2/EX3）。
 */
export async function fetchDocFillData(
  meta: DocMeta,
  contractRecordId: string,
): Promise<DocSourceData> {
  const contract = await getRecordById(
    meta.contractTableId,
    contractRecordId,
    userFieldIdsOf(meta.contractFields),
  );
  const hop1 = contract.fields;
  const hop1Display = contract.display;

  // 配置了客户关联字段、却没能从合同表字段元信息里派生出客户表 id：这是元信息尚未就绪
  // （合同表字段冷读），不能当成「合同未关联客户」，否则首次选择合同会误报。交由调用方刷新重试。
  if (meta.customerFieldId && !meta.customerTableId) {
    return {
      hop1,
      hop1Display,
      hop2Count: 0,
      hasHop2: false,
      hop2Error: CUSTOMER_NOT_READY,
    };
  }

  const customerIds =
    meta.customerFieldId && meta.customerTableId
      ? extractLinkIds(contract.fields[meta.customerFieldId])
      : [];
  if (!customerIds.length) {
    // 诊断：首次读到的客户关联单元格可能为空（冷读），据此区分「未就绪」与「确实无客户」
    console.info('[docService] 合同客户关联为空', {
      contractRecordId,
      customerFieldId: meta.customerFieldId,
      customerTableId: meta.customerTableId,
      raw: contract.fields[meta.customerFieldId],
    });
    return { hop1, hop1Display, hop2Count: 0, hasHop2: false };
  }

  try {
    const rows = await getRecordsByIds(meta.customerTableId, [customerIds[0]], userFieldIdsOf(meta.customerFields));
    const customer = rows[0];
    if (!customer) {
      return {
        hop1,
        hop1Display,
        hop2Count: customerIds.length,
        hasHop2: false,
        hop2Error: '未读取到客户记录',
      };
    }
    return {
      hop1,
      hop1Display,
      hop2: customer.fields,
      hop2Display: customer.display,
      hop2Count: customerIds.length,
      hop2RecordId: customerIds[0],
      hasHop2: true,
    };
  } catch (e) {
    return {
      hop1,
      hop1Display,
      hop2Count: customerIds.length,
      hasHop2: false,
      hop2Error: errMsg(e),
    };
  }
}

/**
 * 选项字段原始值（选项 id / 选项对象 / 数组）→ 选项名称（数组保持多值，供下游逐值匹配）。
 * 单指带出时来源选项 id 与目标选项 id 通常不同，必须归一成名称才能按「来源选项名 → 目标选项名」命中。
 */
function selectSourceNames(raw: unknown, field: FieldMetaLite): unknown {
  const opts = field.options ?? [];
  const nameOf = (v: unknown): string => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (o.name !== undefined && o.name !== '') return String(o.name);
      if (o.text !== undefined && o.text !== '') return String(o.text);
      const id = o.id !== undefined ? String(o.id) : '';
      return id ? opts.find((x) => x.id === id)?.name ?? id : '';
    }
    const s = String(v ?? '');
    if (!s) return '';
    return opts.find((x) => x.id === s)?.name ?? s;
  };
  if (Array.isArray(raw)) return raw.map(nameOf).filter(Boolean);
  return nameOf(raw);
}

/** 按解析结果从来源记录取值（用于主表带出；子表在表单内按来源实时计算） */
export function collectAuto(
  pairs: ResolvedMap[],
  data: DocSourceData,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  pairs.forEach((p) => {
    const row = p.src === 'hop1' ? data.hop1 : p.src === 'hop2' ? data.hop2 : undefined;
    if (!row) return;
    const raw = row[p.from.id];
    if (isEmptyValue(raw)) return;
    // 单选 / 多选来源：原始值是选项 id，先归一成选项名称，否则值映射与同名匹配都无法命中 → 目标字段为空
    if (p.from.type === FT.SingleSelect || p.from.type === FT.MultiSelect) {
      out[p.to.id] = selectSourceNames(raw, p.from);
      return;
    }
    // 引用类来源（关联、人员）带出到普通目标时取其展示文本，否则会写入记录 id / 用户 id
    if (isRefType(p.from.type) && !isRefType(p.to.type)) {
      const dispMap = p.src === 'hop1' ? data.hop1Display : p.src === 'hop2' ? data.hop2Display : undefined;
      const disp = dispMap?.[p.from.id];
      out[p.to.id] =
        disp !== undefined && disp !== null && disp !== '' ? String(disp) : formatCellValue(raw, p.from);
      return;
    }
    out[p.to.id] = raw;
  });
  return out;
}

/**
 * 多值单元格拆成单值列表：查找引用 / 多选返回数组，可能嵌套。
 * 空值返回空数组；单值返回单元素数组。
 */
export function splitCellValues(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw.flatMap((v) => splitCellValues(v));
  if (isEmptyValue(raw)) return [];
  return [raw];
}

/**
 * 子表可填字段：去掉指向主表的关联字段。
 * 其余关联字段（如「合同客户名称」指向客户表）保留：既可作为带出目标，也可手动改选。
 * 按配置中的字段顺序排列，并过滤被隐藏的字段。
 */
export function subTargets(sub: DocSubConfig | DocSubMeta, fields: FieldMetaLite[]): FieldMetaLite[] {
  const hidden = new Set(sub.hiddenFieldIds ?? []);
  const base = fields.filter(
    (f) =>
      f.id !== sub.linkFieldId &&
      !f.unsupported &&
      !hidden.has(f.id) &&
      (isEditableType(f.type) || isLinkType(f.type)),
  );
  const order = sub.fieldOrder ?? [];
  if (!order.length) return base;
  const rank = new Map(order.map((id, i) => [id, i]));
  return [...base].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra === undefined && rb === undefined) return 0;
    if (ra === undefined) return 1;
    if (rb === undefined) return -1;
    return ra - rb;
  });
}
