import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { Empty, Spin } from '@douyinfe/semi-ui';
import { FieldType } from '@lark-base-open/js-sdk';
import type { DocSubConfig, FieldMetaLite, PluginData, RecordRow } from '../../types';
import { isButtonField, visibleFieldIds } from '../../utils/configOps';
import {
  displayCell,
  formatCellValue,
  toFormValue,
  type AttachmentValue,
} from '../../utils/valueConverter';
import { hexToRgba, toneOf } from '../../utils/palette';
import { fieldLabel } from '../../utils/validator';
import { isLinkType, loadViewMeta } from '../../services/baseService';
import {
  extractLinkIds,
  getRecordsByIds,
  listLinkCandidates,
  listRecords,
  userFieldIdsOf,
} from '../../services/recordService';
import { AttachmentPreview } from '../AttachmentPreview';
import { RecordButton } from './RecordButton';

interface Props {
  config: PluginData;
  fields: FieldMetaLite[];
  record: RecordRow | null;
  /** 按钮已触发、正在等待审批流回写：展示等待提示，避免用户以为状态没变 */
  pending?: boolean;
  /** 按钮请求投递成功：由上层启动该记录的回读 */
  onButtonTriggered?: (recordId: string) => void;
}

/** 子表单页条数与兜底扫描的最大页数（避免万级子表整表拉取） */
const SUB_PAGE_SIZE = 100;
const SUB_SCAN_PAGES = 10;

/**
 * 主表记录里「指向子表」的关联字段所保存的子记录 id。
 * 主表没有这类字段（例如只在子表侧建了单向关联）时返回 undefined。
 */
function childIdsFromMain(
  record: RecordRow,
  fields: FieldMetaLite[],
  subTableId: string,
): string[] | undefined {
  const mainLinks = fields.filter((f) => isLinkType(f.type) && f.linkTableId === subTableId);
  if (!mainLinks.length) return undefined;
  const ids: string[] = [];
  mainLinks.forEach((f) => {
    extractLinkIds(record.fields[f.id]).forEach((id) => {
      if (!ids.includes(id)) ids.push(id);
    });
  });
  return ids;
}

/** 服务端「关联字段筛选」被宿主拒绝时的兜底：分页读取子表，按关联单元格值本地匹配 */
async function scanSubRecords(
  sub: DocSubConfig,
  allFields: FieldMetaLite[],
  recordId: string,
): Promise<RecordRow[]> {
  const rows: RecordRow[] = [];
  let pageToken: number | undefined;
  for (let i = 0; i < SUB_SCAN_PAGES; i += 1) {
    const page = await listRecords(sub.tableId, {
      pageSize: SUB_PAGE_SIZE,
      ...(typeof pageToken === 'number' ? { pageToken } : {}),
      fields: allFields,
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

/** 单据子表：以只读横向表格展示当前记录关联的子表记录 */
function SubTableBlock({
  sub,
  recordId,
  childIds,
  dateModeOf,
}: {
  sub: DocSubConfig;
  recordId: string;
  /** 主表记录反向关联字段里的子记录 id；undefined 表示主表没有指向子表的关联字段 */
  childIds?: string[];
  /** 日期字段显示精度（按字段配置） */
  dateModeOf?: (fieldId: string) => 'date' | 'datetime' | undefined;
}) {
  const [cols, setCols] = useState<FieldMetaLite[]>([]);
  const [rows, setRows] = useState<RecordRow[]>([]);
  /** 关联字段 id → (关联记录 id → 展示名称)：子表关联列按名称展示，不暴露记录 id */
  const [linkLabels, setLinkLabels] = useState<Record<string, Record<string, string>>>({});
  const [tableName, setTableName] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // 数组按内容做依赖，避免每次渲染都重新请求
  const childKey = childIds ? `ids:${childIds.join(',')}` : 'none';
  /** 字段顺序/显隐配置变化时重新读取列 */
  const colCfgKey = `${(sub.fieldOrder ?? []).join(',')}|${(sub.hiddenFieldIds ?? []).join(',')}`;

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    (async () => {
      const meta = await loadViewMeta(sub.tableId);
      if (!alive) return;
      setTableName(meta.tableName);

      const linkField = meta.fields.find((f) => f.id === sub.linkFieldId);
      if (!linkField || !isLinkType(linkField.type)) {
        throw new Error('子表关联字段已不存在或类型已变更，请在配置页重新选择子表');
      }
      const hidden = new Set(sub.hiddenFieldIds ?? []);
      const usable = meta.fields.filter(
        (f) => !f.unsupported && !f.isButton && f.id !== sub.linkFieldId && !hidden.has(f.id),
      );
      // 按配置的字段顺序展示，未列出的字段保持原有顺序追加在后
      if (sub.fieldOrder?.length) {
        const rank = new Map(sub.fieldOrder.map((id, i) => [id, i]));
        usable.sort((a, b) => {
          const ra = rank.get(a.id);
          const rb = rank.get(b.id);
          if (ra === undefined && rb === undefined) return 0;
          if (ra === undefined) return 1;
          if (rb === undefined) return -1;
          return ra - rb;
        });
      }
      if (alive) setCols(usable);

      let records: RecordRow[];
      if (childIds) {
        // 主表一侧的反向关联字段本身就是子记录清单：按记录 id 回读，绕开「关联字段筛选」
        records = childIds.length
          ? await getRecordsByIds(sub.tableId, childIds, userFieldIdsOf(usable))
          : [];
      } else {
        try {
          records = (
            await listRecords(sub.tableId, {
              pageSize: SUB_PAGE_SIZE,
              filterItems: [{ fieldId: sub.linkFieldId, operator: 'contains', value: recordId }],
              fields: meta.fields,
              withDisplay: true,
            })
          ).records;
        } catch (e) {
          console.warn('[RecordDetail] 子表关联筛选失败，改为分页本地匹配:', e);
          records = await scanSubRecords(sub, meta.fields, recordId);
        }
      }
      if (!alive) return;
      setRows(records);

      // 关联列：批量把 recordId 换成名称，避免展示成空白或记录 id
      const linkCols = usable.filter((f) => isLinkType(f.type) && !!f.linkTableId);
      if (!linkCols.length) {
        if (alive) setLinkLabels({});
        return;
      }
      const labels: Record<string, Record<string, string>> = {};
      await Promise.all(
        linkCols.map(async (f) => {
          const ids = Array.from(
            new Set(records.flatMap((r) => extractLinkIds(r.fields[f.id]))),
          );
          if (!ids.length) return;
          const list = await listLinkCandidates(f.linkTableId as string, {
            recordIds: ids,
          }).catch(() => []);
          labels[f.id] = Object.fromEntries(
            list.map((c) => [c.id, c.hint ? `${c.name}（${c.hint}）` : c.name]),
          );
        }),
      );
      if (alive) setLinkLabels(labels);
    })()
      .catch((e) => {
        if (alive) setError(String((e as Error)?.message ?? e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
    // childKey 已覆盖 childIds 的内容变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sub.tableId, sub.linkFieldId, recordId, childKey, colCfgKey]);

  return (
    <section className="doc-sub">
      <div className="doc-sub-head-bar">
        <h4>{tableName || '子表记录'}</h4>
        <span className="cfg-hint">{rows.length} 条</span>
      </div>

      {loading ? (
        <div className="link-block-loading">
          <Spin size="small" />
        </div>
      ) : error ? (
        <div className="link-block-empty">子表读取失败：{error}</div>
      ) : rows.length === 0 ? (
        <div className="link-block-empty">暂无子表记录</div>
      ) : (
        <div className="sub-table-wrap">
          <table className="sub-table doc-sub-table">
            <thead>
              <tr>
                <th className="sub-col-index">#</th>
                {cols.map((c) => (
                  <th key={c.id}>{c.name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={row.recordId}>
                  <td className="sub-col-index">{i + 1}</td>
                  {cols.map((c) => {
                    const isAttach = c.type === FieldType.Attachment;
                    const attachItems = isAttach
                      ? (toFormValue(row.fields[c.id], c) as AttachmentValue[])
                      : [];
                    const raw = displayCell(row, c.id);
                    const text = isLinkType(c.type)
                      ? extractLinkIds(raw)
                          .map((id) => linkLabels[c.id]?.[id])
                          .filter(Boolean)
                          .join('、')
                      : formatCellValue(raw, c, dateModeOf?.(c.id));
                    return (
                      <td key={c.id} title={text}>
                        {isAttach ? (
                          attachItems.length ? (
                            <AttachmentPreview
                              items={attachItems}
                              fieldId={c.id}
                              recordId={row.recordId}
                              className="detail-attach"
                            />
                          ) : (
                            '—'
                          )
                        ) : (
                          text || '—'
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function valueStyle(emphasis: { bold?: boolean; color?: string } | undefined): CSSProperties {
  const style: CSSProperties = {};
  if (emphasis?.bold) style.fontWeight = 600;
  if (emphasis?.color) style.color = emphasis.color;
  return style;
}

/** 单条记录的详情：主表字段按配置分组只读展示，子表以横向表格展示一次 */
export function RecordDetail({ config, fields, record, pending, onButtonTriggered }: Props) {
  if (!record) {
    return (
      <div className="detail-empty">
        <Empty title="选择左侧记录查看详情" description="或者点击「新增记录」录入一条新数据" />
      </div>
    );
  }

  const fieldMap = new Map(fields.map((f) => [f.id, f]));
  const cfgMap = new Map(config.fields.map((c) => [c.fieldId, c]));
  const linkMap = new Map(config.links.map((l) => [l.fieldId, l]));
  const labelMap: Record<string, string> = {};
  config.fields.forEach((c) => {
    if (c.label) labelMap[c.fieldId] = c.label;
  });

  // 单据配置的子表：浏览态统一以横向表格展示（与新增单据页一致）
  const subs = config.doc?.enabled
    ? (config.doc.subs ?? []).filter((s) => s.tableId && s.linkFieldId)
    : [];
  const subTableIds = new Set(subs.map((s) => s.tableId));

  const blocks = config.groups
    .map((group) => {
      const ids = visibleFieldIds(config, group)
        .filter((id) => fieldMap.has(id))
        // 已由下方 doc-sub 表格展示的子表，其关联字段不在字段网格里重复出现
        .filter((id) => {
          const link = linkMap.get(id);
          return !link || !subTableIds.has(link.tableId);
        });
      return { group, ids, count: ids.length };
    })
    .filter((b) => b.count > 0);

  if (!blocks.length && !subs.length) {
    return (
      <div className="detail-empty">
        <Empty title="还没有配置展示字段" description="请在配置面板中把字段加入分组并保存" />
      </div>
    );
  }

  return (
    <div className="detail">
      {pending ? <div className="detail-pending">请等待审批状态更新</div> : null}
      {blocks.map(({ group, ids }) => {
        const tone = toneOf(group.color);
        return (
          <section
            className="group-block"
            key={group.id}
            style={{ background: tone.bg, borderColor: tone.border }}
          >
            <header className="group-block-head">
              <i className="group-block-bar" style={{ background: tone.color }} />
              <h3 style={{ color: tone.color }}>{group.name}</h3>
              <span className="group-block-count">{ids.length} 个字段</span>
            </header>

            <div className={`field-grid cols-${group.columns}`}>
              {ids.map((id) => {
                const field = fieldMap.get(id);
                if (!field) return null;
                const cfg = cfgMap.get(id);
                const text = formatCellValue(displayCell(record, id), field, cfg?.dateDisplay);
                const isAttach = field.type === FieldType.Attachment;
                const attachItems = isAttach
                  ? (toFormValue(record.fields[id], field) as AttachmentValue[])
                  : [];
                const highlight = cfg?.emphasis?.highlight;
                const hlColor = cfg?.emphasis?.color ?? group.color;
                const hasValue = isAttach ? attachItems.length > 0 : !!text;
                return (
                  <div className="field-item" key={id}>
                    <div className="field-label">
                      {fieldLabel(field, cfg)}
                      {cfg?.required ? <i className="field-required">*</i> : null}
                    </div>
                    {isButtonField(field, cfg) ? (
                      <RecordButton
                        tableId={config.tableId}
                        recordId={record.recordId}
                        field={field}
                        title={cfg?.label || field.buttonTitle || field.name}
                        http={cfg?.http}
                        fieldLabels={labelMap}
                        record={record}
                        fields={fields}
                        onTriggered={onButtonTriggered}
                      />
                    ) : (
                      <div
                        className={`field-value${hasValue ? '' : ' empty'}`}
                        style={{
                          ...valueStyle(cfg?.emphasis),
                          ...(highlight ? { background: hexToRgba(hlColor, 0.14) } : null),
                        }}
                      >
                        {isAttach ? (
                          attachItems.length ? (
                            <AttachmentPreview
                              items={attachItems}
                              fieldId={id}
                              recordId={record.recordId}
                              className="detail-attach"
                            />
                          ) : (
                            '—'
                          )
                        ) : (
                          text || '—'
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}

      {subs.map((sub) => (
        <SubTableBlock
          key={`${sub.tableId}:${sub.linkFieldId}`}
          sub={sub}
          recordId={record.recordId}
          childIds={childIdsFromMain(record, fields, sub.tableId)}
          dateModeOf={(fid) => cfgMap.get(fid)?.dateDisplay}
        />
      ))}
    </div>
  );
}