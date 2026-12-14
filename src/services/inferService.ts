/**
 * 组合推断：读取规则表（如「产品线对照表」），构建「键文本 → 结果值与开发变体」的查找表。
 * 只负责读表与文本取值，具体判定（是否追加后缀、兜底文案）由调用方按配置执行。
 */
import type { FieldMetaLite, RecordRow } from '../types';
import { getTableName, listFieldsCached } from './baseService';
import { listRecords } from './recordService';
import { displayCell, formatCellValue } from '../utils/valueConverter';

export interface InferRuleRow {
  /** 规则结果（目标字段的选项名称） */
  value: string;
  /** 开发变体标记（如「有 / 无」） */
  variant: string;
}

export interface InferTableData {
  /** 精确匹配：原始键文本 → 行 */
  exact: Map<string, InferRuleRow>;
  /** 归一化匹配：归一化键 → 行（去空白 / 全角半角 / 括号内容 / 大小写） */
  normalized: Map<string, InferRuleRow>;
  /** 规则表全部键（原始文本，用于诊断与近似提示） */
  keys: string[];
  /** 规则表名称（诊断用） */
  tableName?: string;
}

/** 查表结果：命中行 + 命中的来源键 + 是否走了归一化匹配 */
export interface InferLookup {
  row: InferRuleRow;
  /** 命中的来源键文本 */
  key: string;
  /** 是否通过归一化（忽略空白 / 全半角 / 括号 / 大小写）才命中 */
  normalized: boolean;
}

export const EMPTY_INFER_TABLE: InferTableData = {
  exact: new Map(),
  normalized: new Map(),
  keys: [],
};

/**
 * 键归一化：全角 → 半角、去成对括号及其内容、去所有空白（含全角空格）、统一小写。
 * 用于在精确匹配失败时做容错匹配（如来源为「产品线A（开发）」而规则表为「产品线A」）。
 */
export function normalizeKey(input: string): string {
  if (!input) return '';
  return input
    // 全角 ASCII（！-～）→ 半角
    .replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    // 去成对括号及其内容（中英文括号）
    .replace(/[(（][^)）]*[)）]/g, '')
    // 去所有空白（含全角空格）
    .replace(/[\s\u3000]+/g, '')
    .toLowerCase();
}

/** 分页读取规则表：同时建精确映射与归一化映射；键为空的记录忽略，同键以先出现的为准 */
export async function loadInferTable(
  tableId: string,
  keyFieldId: string,
  valueFieldId: string,
  variantFieldId?: string,
): Promise<InferTableData> {
  const exact = new Map<string, InferRuleRow>();
  const normalized = new Map<string, InferRuleRow>();
  const keys: string[] = [];
  if (!tableId || !keyFieldId || !valueFieldId) {
    return { exact, normalized, keys };
  }
  const fields: FieldMetaLite[] = await listFieldsCached(tableId);
  const byId = new Map(fields.map((f) => [f.id, f]));
  const textOf = (row: RecordRow, fieldId: string): string =>
    formatCellValue(displayCell(row, fieldId), byId.get(fieldId)).trim();

  let pageToken: number | undefined;
  for (let i = 0; i < 20; i += 1) {
    const page = await listRecords(tableId, {
      pageSize: 200,
      ...(typeof pageToken === 'number' ? { pageToken } : {}),
      fields,
      withDisplay: true,
    });
    page.records.forEach((row) => {
      const key = textOf(row, keyFieldId);
      if (!key) return;
      const data: InferRuleRow = {
        value: textOf(row, valueFieldId),
        variant: variantFieldId ? textOf(row, variantFieldId) : '',
      };
      if (!exact.has(key)) {
        exact.set(key, data);
        keys.push(key);
      }
      const nk = normalizeKey(key);
      if (nk && !normalized.has(nk)) normalized.set(nk, data);
    });
    if (!page.hasMore || typeof page.pageToken !== 'number') break;
    pageToken = page.pageToken;
  }
  const tableName = await getTableName(tableId).catch(() => '');
  return { exact, normalized, keys, ...(tableName ? { tableName } : {}) };
}

/**
 * 按来源文本逐值查规则表：先精确匹配，再归一化匹配。
 * 多值来源（查找引用 / 多选）逐个尝试，任一命中即返回。
 */
export function lookupInfer(
  table: InferTableData | undefined,
  keyTexts: string[],
): InferLookup | undefined {
  if (!table) return undefined;
  for (const raw of keyTexts) {
    const key = (raw ?? '').trim();
    if (!key) continue;
    const hit = table.exact.get(key);
    if (hit) return { row: hit, key, normalized: false };
    const nk = normalizeKey(key);
    const nHit = nk ? table.normalized.get(nk) : undefined;
    if (nHit) return { row: nHit, key, normalized: true };
  }
  return undefined;
}

/** 诊断：返回与来源键相近的规则表键（归一化后互为包含），最多 limit 个 */
export function similarKeys(
  table: InferTableData | undefined,
  keyTexts: string[],
  limit = 5,
): string[] {
  if (!table?.keys.length) return [];
  const wanted = keyTexts.map((t) => normalizeKey(t)).filter(Boolean);
  if (!wanted.length) return [];
  const out: string[] = [];
  for (const key of table.keys) {
    const nk = normalizeKey(key);
    if (!nk) continue;
    if (wanted.some((w) => nk.includes(w) || w.includes(nk))) {
      out.push(key);
      if (out.length >= limit) break;
    }
  }
  return out;
}
