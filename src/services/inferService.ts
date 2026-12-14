/**
 * 组合推断：读取规则表（如「产品线对照表」），构建「键文本 → 结果值与开发变体」的查找表。
 * 只负责读表与文本取值，具体判定（是否追加后缀、兜底文案）由调用方按配置执行。
 */
import type { FieldMetaLite, RecordRow } from '../types';
import { listFieldsCached } from './baseService';
import { listRecords } from './recordService';
import { displayCell, formatCellValue } from '../utils/valueConverter';

export interface InferRuleRow {
  /** 规则结果（目标字段的选项名称） */
  value: string;
  /** 开发变体标记（如「有 / 无」） */
  variant: string;
}

/** 分页读取规则表：键为空的记录忽略，同键以先出现的为准 */
export async function loadInferTable(
  tableId: string,
  keyFieldId: string,
  valueFieldId: string,
  variantFieldId?: string,
): Promise<Map<string, InferRuleRow>> {
  const out = new Map<string, InferRuleRow>();
  if (!tableId || !keyFieldId || !valueFieldId) return out;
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
      if (!key || out.has(key)) return;
      out.set(key, {
        value: textOf(row, valueFieldId),
        variant: variantFieldId ? textOf(row, variantFieldId) : '',
      });
    });
    if (!page.hasMore || typeof page.pageToken !== 'number') break;
    pageToken = page.pageToken;
  }
  return out;
}
