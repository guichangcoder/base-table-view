/**
 * 记录读写与筛选（全部走 getRecordsByPage / getRecordsByIds 等分页接口，
 * 不用已废弃、最多 200 条的 getRecordList）。
 */
import { FieldType } from '@lark-base-open/js-sdk';
import { getBridge } from './appContext';
import {
  getTableCached,
  isLinkType,
  isSearchableType,
  isTextType,
  isUserType,
  listFieldsCached,
} from './baseService';
import { cellTexts, displayCell, formatCellValue } from '../utils/valueConverter';
import type { FieldMetaLite, FilterItem, LoadedRecordPage, RecordRow } from '../types';

const FT = FieldType as any;
const MAX_PAGE_SIZE = 200;

/** 取表对象：workspace/全局实例兜底 + 复用缓存，减少高并发下的宿主 IPC */
async function getTable(tableId: string): Promise<any> {
  return await getTableCached(tableId);
}

function toNumber(v: string): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toTimestamp(v: string): number | null {
  if (!v) return null;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? null : t;
}

function optionIdOf(field: FieldMetaLite | undefined, value: string): string {
  if (!field?.options) return value;
  const hit = field.options.find((o) => o.name === value || o.id === value);
  return hit ? hit.id : value;
}

/** 单条前端筛选 → SDK 筛选条件 */
function buildCondition(item: FilterItem, field?: FieldMetaLite): any | null {
  if (!field) return null;
  const type = field.type;
  const op = item.operator;
  const base = { fieldId: item.fieldId, fieldType: type };

  if (op === 'isNotEmpty' || (op as string) === 'isEmpty') {
    // 单选字段的 isEmpty/isNotEmpty 变体要求 value 为 string[]（不能为 null），其余类型用 null
    const emptyValue = type === FT.SingleSelect ? [] : null;
    return { ...base, operator: op, value: emptyValue };
  }

  // 复选框：只支持 is + boolean，其它写法会被宿主判定为非法条件
  if (type === FT.Checkbox) {
    if (op !== 'is') return null;
    return { ...base, operator: 'is', value: item.value === 'true' };
  }

  if (type === FT.Number || type === FT.Currency || type === FT.Progress || type === FT.Rating) {
    const n = toNumber(item.value);
    if (n === null) return null;
    const operator =
      op === 'isGreater' ? 'isGreater' : op === 'isLess' ? 'isLess' : op === 'contains' ? 'is' : 'is';
    return { ...base, operator, value: n };
  }

  if (type === FT.DateTime || type === FT.CreatedTime || type === FT.ModifiedTime) {
    const ts = toTimestamp(item.value);
    if (ts === null) return null;
    const operator = op === 'isGreater' ? 'isGreater' : op === 'isLess' ? 'isLess' : 'is';
    return { ...base, operator, value: ts };
  }

  // 关联字段（单向/双向）：value 必须是记录 id 的字符串数组
  if (isLinkType(type)) {
    const v = String(item.value ?? '').trim();
    if (!v) return null;
    return { ...base, operator: 'contains', value: [v] };
  }

  if (type === FT.SingleSelect) {
    const id = optionIdOf(field, item.value);
    if (op === 'contains') return { ...base, operator: 'contains', value: id };
    return { ...base, operator: 'is', value: id };
  }

  if (type === FT.MultiSelect) {
    const id = optionIdOf(field, item.value);
    return { ...base, operator: 'contains', value: [id] };
  }

  if (type === FT.User) {
    return { ...base, operator: 'contains', value: [item.value] };
  }

  // 文本类
  if (op === 'is') return { ...base, operator: 'is', value: item.value };
  if (op === 'isGreater' || op === 'isLess') {
    return { ...base, operator: 'is', value: item.value };
  }
  return { ...base, operator: 'contains', value: item.value };
}

/**
 * 关键词搜索条件：文本类走文本 contains；
 * 单选/多选把「选项名包含关键词」的选项 id 交给宿主做 contains。
 * 该字段没有选项命中时返回 null（本次检索跳过此字段，避免把非法值传给宿主）。
 */
function buildSearchCondition(field: FieldMetaLite, keyword: string): any | null {
  if (isTextType(field.type)) {
    return buildCondition({ fieldId: field.id, operator: 'contains', value: keyword }, field);
  }
  if (field.type === FT.SingleSelect || field.type === FT.MultiSelect) {
    const kw = keyword.toLowerCase();
    const ids = (field.options ?? [])
      .filter((o) => String(o.name ?? '').toLowerCase().includes(kw))
      .map((o) => o.id);
    if (!ids.length) return null;
    return {
      fieldId: field.id,
      fieldType: field.type,
      operator: 'contains',
      value: field.type === FT.MultiSelect ? ids : ids.length === 1 ? ids[0] : ids,
    };
  }
  return null;
}

/** 组合筛选：显式条件 AND，关键词在指定字段间 OR */
export function buildServerFilter(
  items: FilterItem[],
  fields: FieldMetaLite[],
  keyword?: string,
  searchFieldIds?: string[],
): any | undefined {
  const byId = new Map(fields.map((f) => [f.id, f]));

  const conds = items
    .filter((it) => it.fieldId && (it.value !== '' || it.operator === 'isNotEmpty'))
    .map((it) => buildCondition(it, byId.get(it.fieldId)))
    .filter(Boolean);

  const kw = (keyword ?? '').trim();
  const searchConds = kw
    ? (searchFieldIds ?? [])
        .map((id) => byId.get(id))
        .filter((f): f is FieldMetaLite => !!f)
        .map((f) => buildSearchCondition(f, kw))
        .filter(Boolean)
    : [];

  if (!conds.length && !searchConds.length) return undefined;
  if (!searchConds.length) return { conjunction: 'and', conditions: conds };
  if (!conds.length) return { conjunction: 'or', conditions: searchConds };
  return {
    conjunction: 'and',
    conditions: [
      { conjunction: 'and', conditions: conds },
      { conjunction: 'or', conditions: searchConds },
    ],
  };
}

export interface ListRecordsOptions {
  pageSize?: number;
  pageToken?: number;
  filterItems?: FilterItem[];
  keyword?: string;
  searchFieldIds?: string[];
  fields?: FieldMetaLite[];
  /** 服务端排序（按字段升/降序），空数组表示用视图默认顺序 */
  sort?: Array<{ fieldId: string; desc: boolean }>;
  /**
   * 是否附带「展示文本」侧信道。人员类字段（人员/创建人/修改人）原始值可能只有用户 id，
   * 打开后会用一次 stringValue 查询把姓名挂到 RecordRow.display（不覆盖原始 fields）。
   */
  withDisplay?: boolean;
}

/** 字段列表里的人员类字段 id（用于按展示文本补姓名） */
export function userFieldIdsOf(fields?: Array<{ id: string; type: number }>): string[] {
  return (fields ?? []).filter((f) => isUserType(f.type)).map((f) => f.id);
}

/** 用 getCellString 给记录补人员字段的展示文本（姓名），单字段失败忽略；返回原数组 */
async function attachDisplay(
  table: any,
  rows: RecordRow[],
  userFieldIds: string[],
): Promise<RecordRow[]> {
  if (!userFieldIds.length || typeof table.getCellString !== 'function') return rows;
  await Promise.all(
    rows.map(async (row) => {
      const display: Record<string, unknown> = {};
      await Promise.all(
        userFieldIds.map(async (id) => {
          try {
            const text = await table.getCellString(id, row.recordId);
            if (text) display[id] = text;
          } catch {
            /* 单字段取文本失败时忽略，回落原始值 */
          }
        }),
      );
      if (Object.keys(display).length) row.display = display;
    }),
  );
  return rows;
}

/** 分页读取记录（万级数据只取当前页） */
export async function listRecords(
  tableId: string,
  options: ListRecordsOptions = {},
): Promise<LoadedRecordPage> {
  const table = await getTable(tableId);
  const params: any = {
    pageSize: Math.min(Math.max(options.pageSize ?? 100, 1), MAX_PAGE_SIZE),
  };
  if (typeof options.pageToken === 'number') params.pageToken = options.pageToken;

  const filter = buildServerFilter(
    options.filterItems ?? [],
    options.fields ?? [],
    options.keyword,
    options.searchFieldIds,
  );
  if (filter) params.filter = filter;
  if (options.sort?.length) params.sort = options.sort;

  const res: any = await table.getRecordsByPage(params);
  const records: RecordRow[] = (res?.records ?? []).map((r: any) => ({
    recordId: String(r.recordId),
    fields: r.fields ?? {},
  }));

  // 人员类字段补展示文本（姓名）：并发一次 stringValue 查询，只挂到 display，原始 fields 不变
  const userFieldIds = options.withDisplay ? userFieldIdsOf(options.fields) : [];
  if (userFieldIds.length) {
    try {
      const dispRes: any = await table.getRecordsByPage({ ...params, stringValue: true });
      const dispMap = new Map<string, Record<string, unknown>>();
      (dispRes?.records ?? []).forEach((r: any) => {
        const display: Record<string, unknown> = {};
        userFieldIds.forEach((id) => {
          const v = r?.fields?.[id];
          if (v !== undefined && v !== null && v !== '') display[id] = v;
        });
        if (Object.keys(display).length) dispMap.set(String(r.recordId), display);
      });
      records.forEach((row) => {
        const display = dispMap.get(row.recordId);
        if (display) row.display = display;
      });
    } catch (e) {
      console.warn('[recordService] 人员展示文本读取失败，回落为原始值:', e);
    }
  }

  return {
    records,
    pageToken: typeof res?.pageToken === 'number' ? res.pageToken : undefined,
    hasMore: !!res?.hasMore,
    total: typeof res?.total === 'number' ? res.total : undefined,
  };
}

/**
 * 收集某字段在数据表中的去重展示文本（用于非选项类来源字段，如查找引用的值映射候选）。
 * 最多扫 10 页、取满 limit 个不重复文本即止，避免大表全量扫描。
 */
export async function collectFieldTexts(
  tableId: string,
  field: FieldMetaLite,
  limit = 300,
): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  let pageToken: number | undefined;
  for (let i = 0; i < 10 && out.length < limit; i += 1) {
    const page = await listRecords(tableId, {
      pageSize: MAX_PAGE_SIZE,
      ...(typeof pageToken === 'number' ? { pageToken } : {}),
      fields: [field],
      withDisplay: true,
    });
    page.records.forEach((row) => {
      cellTexts(displayCell(row, field.id)).forEach((t) => {
        const v = t.trim();
        if (v && !seen.has(v)) {
          seen.add(v);
          out.push(v);
        }
      });
    });
    if (!page.hasMore || typeof page.pageToken !== 'number') break;
    pageToken = page.pageToken;
  }
  return out.slice(0, limit);
}

/** 单条记录：可附带人员类字段的展示文本（姓名），避免详情/回读时显示成用户 id */
export async function getRecordById(
  tableId: string,
  recordId: string,
  userFieldIds: string[] = [],
): Promise<RecordRow> {
  const table = await getTable(tableId);
  const res: any = await table.getRecordById(recordId);
  const row: RecordRow = { recordId, fields: res?.fields ?? {} };
  const [withDisplay] = await attachDisplay(table, [row], userFieldIds);
  return withDisplay;
}

/** 批量读取（≤1000）。返回顺序与入参对齐；长度不一致时退化为逐条读取 */
export async function getRecordsByIds(
  tableId: string,
  recordIds: string[],
  userFieldIds: string[] = [],
): Promise<RecordRow[]> {
  if (!recordIds.length) return [];
  const table = await getTable(tableId);
  const ids = recordIds.slice(0, 1000);
  try {
    const list: any[] = await table.getRecordsByIds(ids, true);
    if (Array.isArray(list) && list.length === ids.length) {
      const rows: RecordRow[] = list.map((r, i) => ({ recordId: ids[i], fields: r?.fields ?? {} }));
      return attachDisplay(table, rows, userFieldIds);
    }
  } catch (e) {
    console.warn('[recordService] getRecordsByIds 失败，退化为逐条读取:', e);
  }

  const out: RecordRow[] = [];
  const CONCURRENCY = 6;
  for (let i = 0; i < ids.length; i += CONCURRENCY) {
    const batch = ids.slice(i, i + CONCURRENCY);
    const rows = await Promise.all(
      batch.map((id) =>
        getRecordById(tableId, id, userFieldIds).catch(
          () => ({ recordId: id, fields: {} }) as RecordRow,
        ),
      ),
    );
    out.push(...rows);
  }
  return out;
}

export async function addRecord(
  tableId: string,
  fields: Record<string, unknown>,
): Promise<string> {
  const table = await getTable(tableId);
  const res = await table.addRecord({ fields });
  return String(res);
}

export async function updateRecord(
  tableId: string,
  recordId: string,
  fields: Record<string, unknown>,
): Promise<void> {
  const table = await getTable(tableId);
  await table.setRecord(recordId, { fields });
}

export async function deleteRecord(tableId: string, recordId: string): Promise<boolean> {
  const table = await getTable(tableId);
  return !!(await table.deleteRecord(recordId));
}

/** 关联字段取关联记录 id（兼容 recordIds / record_ids / 字符串等形态） */
export function extractLinkIds(value: unknown): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.flatMap((v) => extractLinkIds(v));
  if (typeof value === 'string') return value ? [value] : [];
  if (typeof value === 'object') {
    const v = value as Record<string, unknown>;
    const ids = v.recordIds ?? v.record_ids ?? v.recordId ?? v.id;
    if (Array.isArray(ids)) return ids.map(String);
    if (typeof ids === 'string' && ids) return [ids];
  }
  return [];
}

export function extractLinkTableId(value: unknown): string {
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>;
    const tid = v.tableId ?? v.table_id;
    if (typeof tid === 'string') return tid;
  }
  return '';
}

export interface UserCandidate {
  id: string;
  name: string;
}

/** 人员候选值最多扫描的行数与去重结果数：万级大表不能整列拉取 */
const USER_SCAN_PAGES = 5;
const USER_SCAN_PAGE_SIZE = 200;
const USER_MAX = 200;

/** 人员字段候选值：分页扫描前若干行去重，并补上当前用户 */
export async function listUserCandidates(
  tableId: string,
  fieldId: string,
): Promise<UserCandidate[]> {
  const map = new Map<string, string>();
  try {
    const table = await getTable(tableId);
    const field = await table.getFieldById(fieldId);
    const collect = (val: any) => {
      const arr = Array.isArray(val) ? val : [val];
      arr.forEach((u: any) => {
        if (u && typeof u === 'object' && u.id) {
          map.set(String(u.id), String(u.name ?? u.enName ?? u.en_name ?? u.id));
        }
      });
    };

    if (typeof field?.getFieldValueListByPage === 'function') {
      let pageToken: number | undefined;
      for (let i = 0; i < USER_SCAN_PAGES && map.size < USER_MAX; i += 1) {
        const res: any = await field.getFieldValueListByPage({
          pageSize: USER_SCAN_PAGE_SIZE,
          ...(typeof pageToken === 'number' ? { pageToken } : null),
        });
        (res?.fieldValues ?? []).forEach((it: any) => collect(it?.value));
        if (!res?.hasMore || typeof res.pageToken !== 'number') break;
        pageToken = res.pageToken;
      }
    } else {
      const list: any[] = await field.getFieldValueList();
      (list || []).forEach((item) => collect(item?.value));
    }
  } catch (e) {
    console.warn('[recordService] 人员候选值读取失败:', e);
  }

  try {
    const uid = await getBridge().getUserId();
    if (uid && !map.has(uid)) map.set(uid, '我');
  } catch {
    /* 取不到当前用户时忽略 */
  }

  return Array.from(map, ([id, name]) => ({ id, name }));
}

/** 人员来源候选项缓存：同一「来源表+人员字段+筛选值」短时间内复用，避免逐行重复请求 */
const userSourceCache = new Map<string, { at: number; list: UserCandidate[] }>();
const USER_SOURCE_TTL = 60 * 1000;

/**
 * 人员字段候选来源：读取「来源表」的某个人员字段取值作为选项。
 * 传 filterFieldId + filterValue 时按关联字段筛选（如只取当前客户下的负责人）。
 */
export async function listUserCandidatesBySource(
  sourceTableId: string,
  sourceFieldId: string,
  filterFieldId?: string,
  filterValue?: string,
): Promise<UserCandidate[]> {
  if (!sourceTableId || !sourceFieldId) return [];
  const value = (filterValue ?? '').trim();
  const key = `${sourceTableId}|${sourceFieldId}|${filterFieldId ?? ''}|${value}`;
  const hit = userSourceCache.get(key);
  if (hit && Date.now() - hit.at < USER_SOURCE_TTL) return hit.list;

  const fields = await listFieldsCached(sourceTableId);
  const res = await listRecords(sourceTableId, {
    pageSize: 200,
    filterItems:
      filterFieldId && value
        ? [{ fieldId: filterFieldId, operator: 'contains', value }]
        : [],
    fields,
  });
  const map = new Map<string, string>();
  res.records.forEach((row) => {
    const raw = row.fields[sourceFieldId];
    const arr = Array.isArray(raw) ? raw : [raw];
    arr.forEach((u: any) => {
      if (u && typeof u === 'object' && u.id) {
        map.set(String(u.id), String(u.name ?? u.enName ?? u.en_name ?? u.id));
      }
    });
  });
  const list = Array.from(map, ([id, name]) => ({ id, name }));
  userSourceCache.set(key, { at: Date.now(), list });
  return list;
}

export interface LinkCandidate {
  id: string;
  name: string;
  /** 附加区分文本（配置的搜索字段值，如合同编号）：名称重名时用于区分 */
  hint?: string;
}

/**
 * 反查「某关联字段指向指定记录」的所有记录 id（正向收窄候选）。
 * 例：客户联系人表「所属客户」contains 当前客户 id → 返回该客户下的联系人记录 id。
 * 宿主不支持关联字段筛选时，退化为分页扫描本地按关联单元格值匹配（不返回全表）。
 */
export async function listRecordIdsByLink(
  tableId: string,
  fieldId: string,
  recordId: string,
  maxPages = 20,
): Promise<string[]> {
  const target = String(recordId ?? '').trim();
  if (!tableId || !fieldId || !target) return [];
  const fields = await listFieldsCached(tableId);
  const field = fields.find((f) => f.id === fieldId);
  if (!field) return [];

  try {
    const ids: string[] = [];
    let pageToken: number | undefined;
    for (let i = 0; i < maxPages; i += 1) {
      const page = await listRecords(tableId, {
        pageSize: MAX_PAGE_SIZE,
        ...(typeof pageToken === 'number' ? { pageToken } : {}),
        filterItems: [{ fieldId, operator: 'contains', value: target }],
        fields,
      });
      page.records.forEach((r) => {
        if (!ids.includes(r.recordId)) ids.push(r.recordId);
      });
      if (!page.hasMore || typeof page.pageToken !== 'number') break;
      pageToken = page.pageToken;
    }
    return ids;
  } catch (e) {
    console.warn('[recordService] 关联字段筛选反查失败，回退本地扫描:', e);
  }

  const ids: string[] = [];
  let pageToken: number | undefined;
  for (let i = 0; i < maxPages; i += 1) {
    const page = await listRecords(tableId, {
      pageSize: MAX_PAGE_SIZE,
      ...(typeof pageToken === 'number' ? { pageToken } : {}),
      fields,
    });
    page.records.forEach((r) => {
      if (extractLinkIds(r.fields[fieldId]).includes(target) && !ids.includes(r.recordId)) {
        ids.push(r.recordId);
      }
    });
    if (!page.hasMore || typeof page.pageToken !== 'number') break;
    pageToken = page.pageToken;
  }
  return ids;
}

/** 关联表展示字段缓存：远程搜索每次都要取标题字段，避免重复请求元信息 */
const displayFieldCache = new Map<string, FieldMetaLite>();

/**
 * 关联记录的展示字段：优先首列；首列本身是关联等取不到文本的类型时，退而用首个文本类字段。
 */
async function displayFieldOf(tableId: string): Promise<FieldMetaLite | undefined> {
  const cached = displayFieldCache.get(tableId);
  if (cached) return cached;
  const fields = await listFieldsCached(tableId);
  const primary = fields.find((f) => f.isPrimary) ?? fields[0];
  const usable = primary && !isLinkType(primary.type) ? primary : fields.find((f) => isTextType(f.type));
  const chosen = usable ?? primary;
  if (chosen) displayFieldCache.set(tableId, chosen);
  return chosen;
}

const LINK_CANDIDATE_LIMIT = 50;
/** 参与搜索/区分展示的附加字段上限，避免下拉项文本过长 */
const LINK_SEARCH_EXTRA_MAX = 2;

/** 配置的搜索字段：排除展示字段，只保留宿主可检索的类型（文本/单选/多选） */
async function linkSearchFieldsOf(
  tableId: string,
  ids: string[] | undefined,
  displayId: string,
): Promise<FieldMetaLite[]> {
  const wanted = (ids ?? []).filter((id) => !!id && id !== displayId);
  if (!wanted.length) return [];
  const fields = await listFieldsCached(tableId);
  const byId = new Map(fields.map((f) => [f.id, f]));
  return wanted
    .map((id) => byId.get(id))
    .filter((f): f is FieldMetaLite => !!f && isSearchableType(f.type))
    .slice(0, LINK_SEARCH_EXTRA_MAX);
}

/**
 * 关联字段候选记录：用关联表首列作为展示文本。
 * - 传 recordIds：按 id 回读（编辑态回显已关联记录）
 * - 传 keyword：服务端模糊搜索
 * - 都不传：返回前 N 条候选
 * searchFieldIds 为配置的搜索字段（如合同编号），既参与关键词匹配，也作为 hint 区分重名。
 * 取不到文本时不回退记录 id，交由调用方显示占位（不向用户暴露记录 id）。
 */
export async function listLinkCandidates(
  tableId: string,
  options: {
    keyword?: string;
    recordIds?: string[];
    limit?: number;
    searchFieldIds?: string[];
    /** 附加筛选条件（级联关联：按依赖字段过滤候选） */
    filterItems?: FilterItem[];
  } = {},
): Promise<LinkCandidate[]> {
  if (!tableId) return [];
  const display = await displayFieldOf(tableId);
  if (!display) return [];
  const extras = await linkSearchFieldsOf(tableId, options.searchFieldIds, display.id);
  const filterItems = options.filterItems ?? [];
  // 筛选条件按字段类型构建，需要拿到条件字段的元信息
  let filterFields: FieldMetaLite[] = [];
  if (filterItems.length) {
    const all = await listFieldsCached(tableId);
    const need = new Set(filterItems.map((it) => it.fieldId));
    filterFields = all.filter((f) => need.has(f.id));
    // 级联条件字段已失效时返回空候选：宁可没得选，也不能退化成“显示全部”
    if (filterFields.length < need.size) return [];
  }

  const toCandidates = (rows: RecordRow[]): LinkCandidate[] =>
    rows
      .map((r) => {
        const hint = extras
          .map((f) => formatCellValue(r.fields[f.id], f))
          .filter((text) => !!text)
          .join(' · ');
        return { id: r.recordId, name: formatCellValue(r.fields[display.id], display), hint };
      })
      .filter((c) => !!c.id);

  const ids = (options.recordIds ?? []).filter(Boolean);
  // 显式传入固定候选（即使为空）时只按这些记录取标题，不能退化成“列出全部”
  if (options.recordIds !== undefined) return toCandidates(await getRecordsByIds(tableId, ids));

  const res = await listRecords(tableId, {
    pageSize: Math.min(options.limit ?? LINK_CANDIDATE_LIMIT, MAX_PAGE_SIZE),
    keyword: options.keyword,
    searchFieldIds: [display.id, ...extras.map((f) => f.id)],
    fields: [display, ...extras, ...filterFields],
    filterItems,
  });
  return toCandidates(res.records);
}
