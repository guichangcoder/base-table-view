import { useEffect, useMemo, useState } from 'react';
import { Button, Tag, Toast } from '@douyinfe/semi-ui';
import { FieldType } from '@lark-base-open/js-sdk';
import type { FieldMetaLite, PluginData, RecordRow } from '../../types';
import { isButtonField, visibleFieldIds } from '../../utils/configOps';
import {
  isEditableType,
  listSelectOptions,
  type SelectOptionLite,
} from '../../services/baseService';
import { listUserCandidates, type UserCandidate } from '../../services/recordService';
import {
  buildFieldValue,
  displayCell,
  formatCellValue,
  toFormValue,
  type FormValue,
} from '../../utils/valueConverter';
import { fieldLabel, validateRequired } from '../../utils/validator';
import { fieldState, makeCondCtx, type FieldState } from '../../utils/condition';
import { toneOf } from '../../utils/palette';
import {
  clearDraft,
  loadDraft,
  saveDraft,
} from '../../services/draftService';
import { RecordButton } from '../view/RecordButton';
import { FieldEditor } from './FieldEditor';

const FT = FieldType as any;

/** 表单值是否与记录原值一致：编辑态据此只提交真正改动的字段 */
function sameFormValue(a: FormValue, b: FormValue): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** 关联字段排在本组最前，其余字段保持原有顺序 */
function linkFirst(ids: string[], fieldMap: Map<string, FieldMetaLite>): string[] {
  const isLink = (id: string) => {
    const t = fieldMap.get(id)?.type;
    return t === FT.SingleLink || t === FT.DuplexLink;
  };
  return [...ids.filter(isLink), ...ids.filter((id) => !isLink(id))];
}

interface Props {
  open: boolean;
  mode: 'create' | 'edit';
  config: PluginData;
  fields: FieldMetaLite[];
  record?: RecordRow | null;
  saving: boolean;
  onCancel: () => void;
  onSubmit: (payload: Record<string, unknown>) => void;
}

/** 新增 / 编辑记录表单：按分组渲染，必填校验通过后写回数据表 */
export function RecordForm({ open, mode, config, fields, record, saving, onCancel, onSubmit }: Props) {
  const [values, setValues] = useState<Record<string, FormValue>>({});
  const [missing, setMissing] = useState<Record<string, string>>({});
  const [users, setUsers] = useState<Record<string, UserCandidate[]>>({});
  const [hasDraft, setHasDraft] = useState(false);
  /** 字段元信息里缺失的选项（如「引用其他数据表」的选项），打开表单时按字段补读 */
  const [selectOptions, setSelectOptions] = useState<Record<string, SelectOptionLite[]>>({});

  const cfgMap = useMemo(() => new Map(config.fields.map((c) => [c.fieldId, c])), [config.fields]);
  const fieldMap = useMemo(() => new Map(fields.map((f) => [f.id, f])), [fields]);
  const labelMap = useMemo(() => {
    const map: Record<string, string> = {};
    config.fields.forEach((c) => {
      if (c.label) map[c.fieldId] = c.label;
    });
    return map;
  }, [config.fields]);

  // 字段是否允许前端编辑：类型可编辑 且 配置未关闭「可编辑」
  const canEdit = (f: FieldMetaLite): boolean => isEditableType(f.type) && cfgMap.get(f.id)?.readonly !== true;

  /** 关联字段的目标表 id：字段元信息优先，兜底取关联展示配置 */
  const linkTableIdOf = (f: FieldMetaLite): string | undefined =>
    f.linkTableId || config.links.find((l) => l.fieldId === f.id)?.tableId;

  /** 关联字段配置的搜索字段（如合同编号），未配置时由关联表第一列兜底 */
  const linkSearchFieldIdsOf = (f: FieldMetaLite): string[] | undefined =>
    config.links.find((l) => l.fieldId === f.id)?.searchFieldIds;

  const blocks = useMemo(
    () =>
      config.groups
        .map((group) => ({
          group,
          ids: linkFirst(visibleFieldIds(config, group).filter((id) => fieldMap.has(id)), fieldMap),
        }))
        .filter((b) => b.ids.length > 0),
    [config, fieldMap],
  );

  const formFields = useMemo(
    () => blocks.flatMap((b) => b.ids).map((id) => fieldMap.get(id)).filter((f): f is FieldMetaLite => !!f),
    [blocks, fieldMap],
  );

  /** 条件求值用选项：优先补读的原生选项，回落字段元信息 */
  const optionsByField = (fieldId: string): SelectOptionLite[] => {
    const native = selectOptions[fieldId];
    return native?.length ? native : fieldMap.get(fieldId)?.options ?? [];
  };

  // 字段级条件求值上下文：来源字段取同一表单内的当前值
  const condCtx = makeCondCtx(values, (id) => fieldMap.get(id), optionsByField);

  /** 目标字段当前显隐 / 必填：静态配置叠加字段级条件规则（界面显隐与提交校验共用同一判定） */
  const stateOf = (fieldId: string): FieldState => {
    const cfg = cfgMap.get(fieldId);
    if (!cfg) return { hidden: false, required: false };
    return fieldState(cfg.condition, condCtx, { visible: cfg.visible, required: cfg.required });
  };

  // 打开表单时按记录值初始化；若本机存有对应草稿，则用草稿覆盖（刷新后回到刚才填写的位置）
  useEffect(() => {
    if (!open) return;
    const next: Record<string, FormValue> = {};
    formFields.forEach((f) => {
      if (!canEdit(f)) return;
      next[f.id] = toFormValue(record?.fields?.[f.id], f);
    });
    const draft = loadDraft(config.tableId ?? '');
    const matched =
      !!draft &&
      draft.mode === mode &&
      (mode === 'create' || (!!record && draft.recordId === record.recordId));
    if (matched && draft) {
      Object.entries(draft.values).forEach(([fieldId, v]) => {
        // 只回填当前仍可编辑的字段，配置改动后的废弃字段直接忽略
        if (fieldId in next) next[fieldId] = v;
      });
    }
    setValues(next);
    setMissing({});
    setHasDraft(matched);
  }, [open, mode, record?.recordId, formFields]);

  // 切换数据表时清掉上一张表的选项缓存
  useEffect(() => {
    setSelectOptions({});
  }, [config.tableId]);

  // 单选/多选的选项统一取字段原生配置：元信息里的 options 可能不全（如「引用其他数据表」），按字段补读
  useEffect(() => {
    if (!open || !config.tableId) return;
    let alive = true;
    formFields.forEach((f) => {
      if (f.type !== FT.SingleSelect && f.type !== FT.MultiSelect) return;
      if (selectOptions[f.id]) return;
      listSelectOptions(config.tableId as string, f.id)
        .then((list) => {
          // 读空也记一笔，避免每次选项表变化都重复请求宿主
          if (alive) setSelectOptions((prev) => ({ ...prev, [f.id]: list }));
        })
        .catch(() => undefined);
    });
    return () => {
      alive = false;
    };
  }, [open, config.tableId, formFields, selectOptions]);

  // 选项在不同接口里可能以名称形态返回，统一按名称换成选项 id，保证下拉能正常选中
  useEffect(() => {
    if (!open) return;
    setValues((prev) => {
      let changed = false;
      const next = { ...prev };
      formFields.forEach((f) => {
        const list = selectOptions[f.id]?.length ? selectOptions[f.id] : f.options ?? [];
        if (!list.length) return;
        const has = (v: string) => list.some((o) => o.id === v);
        const idOf = (v: string) => list.find((o) => o.name === v)?.id;
        const v = next[f.id];
        if (f.type === FT.SingleSelect && typeof v === 'string' && v && !has(v)) {
          const hit = idOf(v);
          if (hit) {
            next[f.id] = hit;
            changed = true;
          }
        } else if (f.type === FT.MultiSelect && Array.isArray(v)) {
          // 附件等其它数组值不参与选项 id 归一
          const arr = v.filter((x): x is string => typeof x === 'string');
          if (arr.length !== v.length) return;
          const mapped = arr.map((x) => (has(x) ? x : idOf(x) ?? x));
          if (mapped.some((x, i) => x !== arr[i])) {
            next[f.id] = mapped;
            changed = true;
          }
        }
      });
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, formFields, selectOptions]);

  // 人员字段候选值（取列内已有人员 + 当前用户）
  useEffect(() => {
    if (!open || !config.tableId) return;
    let alive = true;
    const target = formFields.filter((f) => f.type === FT.User && !users[f.id]);
    target.forEach((f) => {
      listUserCandidates(config.tableId as string, f.id)
        .then((list) => {
          if (alive) setUsers((prev) => ({ ...prev, [f.id]: list }));
        })
        .catch(() => undefined);
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, config.tableId, formFields]);

  if (!open) return null;

  const setValue = (fieldId: string, v: FormValue) => {
    setValues((prev) => ({ ...prev, [fieldId]: v }));
    setMissing((prev) => {
      if (!prev[fieldId]) return prev;
      const next = { ...prev };
      delete next[fieldId];
      return next;
    });
  };

  const handleSaveDraft = () => {
    if (!config.tableId) return;
    const ok = saveDraft(config.tableId, {
      mode,
      recordId: mode === 'edit' ? record?.recordId : undefined,
      values,
      savedAt: Date.now(),
    });
    if (ok) {
      setHasDraft(true);
      Toast.success('草稿已保存，刷新页面后可继续填写');
    } else {
      Toast.warning('草稿保存失败：当前浏览器不允许使用本地存储');
    }
  };

  const handleDiscardDraft = () => {
    clearDraft(config.tableId ?? '');
    setHasDraft(false);
    Toast.info('草稿已删除');
  };

  const handleSubmit = () => {
    const editable = formFields.filter(canEdit);
    const miss = validateRequired(editable, config.fields, values, stateOf);
    if (miss.length) {
      setMissing(Object.fromEntries(miss.map((m) => [m.fieldId, m.label])));
      Toast.error(`请填写必填项：${miss.map((m) => m.label).join('、')}`);
      return;
    }

    const payload: Record<string, unknown> = {};
    editable.forEach((f) => {
      // 条件隐藏的字段不提交：编辑态库中原值保留，不被空值覆盖
      if (stateOf(f.id).hidden) return;
      // 编辑态只提交改动过的字段：多人同时编辑同一条记录时，不会把别人刚改的字段覆盖回旧值
      if (mode === 'edit' && record && sameFormValue(values[f.id], toFormValue(record.fields?.[f.id], f))) {
        return;
      }
      const built = buildFieldValue(f.type, values[f.id], linkTableIdOf(f));
      if (built !== undefined) payload[f.id] = built;
    });
    if (mode === 'edit' && Object.keys(payload).length === 0) {
      Toast.info('没有任何字段被修改');
      return;
    }
    onSubmit(payload);
  };

  /** 选项列表：优先字段原生选项（getOptions），读不到时回落元信息 */
  const optionsOf = (field: FieldMetaLite): SelectOptionLite[] => {
    const native = selectOptions[field.id];
    return native?.length ? native : field.options ?? [];
  };

  const renderInput = (field: FieldMetaLite) => {
    const cfg = cfgMap.get(field.id);
    const v = values[field.id];

    // 按钮字段不是可录入的值：直接渲染按钮，编辑态可执行，新增态提示先保存
    if (isButtonField(field, cfg)) {
      return (
        <RecordButton
          tableId={config.tableId}
          recordId={mode === 'edit' ? record?.recordId : undefined}
          field={field}
          title={cfg?.label || undefined}
          http={cfg?.http}
          fieldLabels={labelMap}
          record={record}
          fields={fields}
        />
      );
    }

    if (!canEdit(field)) {
      const text = formatCellValue(record ? displayCell(record, field.id) : undefined, field);
      return (
        <div className="form-readonly">
          {text || '—'}
          <Tag size="small" color="grey">
            只读
          </Tag>
        </div>
      );
    }

    return (
      <FieldEditor
        field={field}
        value={v}
        onChange={(val) => setValue(field.id, val)}
        options={optionsOf(field)}
        userOptions={users[field.id]}
        linkTableId={linkTableIdOf(field)}
        linkSearchFieldIds={linkSearchFieldIdsOf(field)}
        recordId={mode === 'edit' ? record?.recordId : undefined}
        label={fieldLabel(field, cfg)}
        dateDisplay={cfg?.dateDisplay}
        fallbackText={formatCellValue(record ? displayCell(record, field.id) : undefined, field, cfg?.dateDisplay)}
      />
    );
  };

  return (
    <div
      className="form-mask"
      onMouseDown={(e) => {
        // 仅点击遮罩空白处才关闭：面板内不拦截事件，保证下拉「点击别处即收起」
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="form-panel">
        <header className="form-head">
          <div>
            <h2>{mode === 'create' ? '新增记录' : '编辑记录'}</h2>
            <span className="cfg-hint">
              带 <i className="field-required">*</i> 的为必填项，提交时会校验。
            </span>
          </div>
          <Button theme="borderless" onClick={onCancel}>
            关闭
          </Button>
        </header>

        <div className="form-body">
          {blocks.length === 0 ? (
            <div className="cfg-empty">当前配置没有可填写的字段，请先在配置面板中添加分组与字段</div>
          ) : (
            blocks.map(({ group, ids }) => {
              const tone = toneOf(group.color);
              // 条件隐藏的字段不渲染；整组字段全被隐藏时该分组也不出现
              const shown = ids.filter((id) => !stateOf(id).hidden);
              if (!shown.length) return null;
              return (
                <section
                  className="form-group"
                  key={group.id}
                  style={{ background: tone.bg, borderColor: tone.border }}
                >
                  <div className="form-group-head">
                    <i className="group-block-bar" style={{ background: tone.color }} />
                    <h3 style={{ color: tone.color }}>{group.name}</h3>
                  </div>
                  <div className={`form-grid cols-${group.columns}`}>
                    {shown.map((id) => {
                      const field = fieldMap.get(id);
                      if (!field) return null;
                      const cfg = cfgMap.get(id);
                      const isMissing = !!missing[id];
                      return (
                        <div className={`form-item${isMissing ? ' missing' : ''}`} key={id}>
                          <label className="form-label">
                            {fieldLabel(field, cfg)}
                            {stateOf(id).required && canEdit(field) ? (
                              <i className="field-required">*</i>
                            ) : null}
                          </label>
                          {renderInput(field)}
                          {isMissing ? <div className="form-error">请填写「{missing[id]}」</div> : null}
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })
          )}
        </div>

        <footer className="form-foot">
          {hasDraft ? (
            <span className="cfg-hint" style={{ marginRight: 'auto' }}>
              本机草稿 · 仅自己可见，未写入数据表
            </span>
          ) : null}
          {hasDraft ? (
            <Button theme="borderless" onClick={handleDiscardDraft} disabled={saving}>
              删除草稿
            </Button>
          ) : null}
          <Button onClick={onCancel} disabled={saving}>
            取消
          </Button>
          <Button onClick={handleSaveDraft} disabled={saving}>
            保存草稿
          </Button>
          <Button theme="solid" type="primary" loading={saving} onClick={handleSubmit}>
            {mode === 'create' ? '提交新增' : '保存修改'}
          </Button>
        </footer>
      </div>
    </div>
  );
}