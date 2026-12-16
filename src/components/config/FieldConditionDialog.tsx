import { useEffect, useState } from 'react';
import { Button, Input, Modal, Select, Toast } from '@douyinfe/semi-ui';
import { FieldType } from '@lark-base-open/js-sdk';
import type { CondOp, FieldCondition, FieldMetaLite } from '../../types';

/**
 * 字段级条件配置弹窗（单条件）：
 * 「当某字段满足某条件时，本字段是否显示 / 是否必填」。
 * 命中按规则、未命中沿用静态配置；显隐与提交校验共用同一套求值。
 */

const FT = FieldType as any;

const OPERATORS: Array<{ label: string; value: CondOp }> = [
  { label: '等于', value: 'is' },
  { label: '不等于', value: 'isNot' },
  { label: '包含', value: 'contains' },
  { label: '不包含', value: 'notContains' },
  { label: '为空', value: 'isEmpty' },
  { label: '不为空', value: 'isNotEmpty' },
];

/** 命中时的显隐选择：default = 保持静态配置 */
type HideMode = 'default' | 'hide' | 'show';
/** 命中时的必填选择：default = 保持静态配置 */
type RequireMode = 'default' | 'require' | 'optional';

const HIDE_OPTIONS: Array<{ label: string; value: HideMode }> = [
  { label: '保持默认（不改动）', value: 'default' },
  { label: '命中时隐藏该字段', value: 'hide' },
  { label: '命中时显示该字段', value: 'show' },
];

const REQUIRE_OPTIONS: Array<{ label: string; value: RequireMode }> = [
  { label: '保持默认（不改动）', value: 'default' },
  { label: '命中时必填', value: 'require' },
  { label: '命中时非必填', value: 'optional' },
];

function hideModeOf(cond?: FieldCondition): HideMode {
  if (!cond || cond.hide === undefined) return 'default';
  return cond.hide ? 'hide' : 'show';
}

function requireModeOf(cond?: FieldCondition): RequireMode {
  if (!cond || cond.require === undefined) return 'default';
  return cond.require ? 'require' : 'optional';
}

/** 选项类字段（单选 / 多选）：比较值从选项里选，存选项名称 */
function isOptionType(field?: FieldMetaLite): boolean {
  return field?.type === FT.SingleSelect || field?.type === FT.MultiSelect;
}

interface Props {
  visible: boolean;
  /** 目标字段名（弹窗标题展示） */
  fieldName: string;
  /** 已有规则，undefined 表示尚未配置 */
  value?: FieldCondition;
  /** 可作为来源的字段（同表字段，已排除本字段） */
  sourceFields: FieldMetaLite[];
  onCancel: () => void;
  /** undefined 表示清除该字段的条件规则 */
  onOk: (next: FieldCondition | undefined) => void;
}

export function FieldConditionDialog({
  visible,
  fieldName,
  value,
  sourceFields,
  onCancel,
  onOk,
}: Props) {
  const [fieldId, setFieldId] = useState('');
  const [op, setOp] = useState<CondOp>('is');
  const [text, setText] = useState('');
  const [hideMode, setHideMode] = useState<HideMode>('default');
  const [requireMode, setRequireMode] = useState<RequireMode>('default');

  // 每次打开都以最新已保存配置为准，避免上次取消留下的草稿
  useEffect(() => {
    if (!visible) return;
    setFieldId(value?.fieldId ?? '');
    setOp(value?.op ?? 'is');
    setText(value?.value ?? '');
    setHideMode(hideModeOf(value));
    setRequireMode(requireModeOf(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const sourceField = sourceFields.find((f) => f.id === fieldId);
  const valueDisabled = op === 'isEmpty' || op === 'isNotEmpty';

  const submit = () => {
    if (!fieldId) {
      Toast.error('请选择条件来源字段');
      return;
    }
    if (!valueDisabled && !text.trim()) {
      Toast.error('请填写比较值');
      return;
    }
    if (hideMode === 'default' && requireMode === 'default') {
      Toast.error('请至少设置一项「命中时的表现」（显隐或必填）');
      return;
    }
    const next: FieldCondition = { fieldId, op };
    if (!valueDisabled) next.value = text.trim();
    if (hideMode !== 'default') next.hide = hideMode === 'hide';
    if (requireMode !== 'default') next.require = requireMode === 'require';
    onOk(next);
  };

  return (
    <Modal
      title={`字段条件配置 · ${fieldName}`}
      visible={visible}
      width={560}
      onCancel={onCancel}
      onOk={submit}
      bodyStyle={{ maxHeight: '70vh', overflowY: 'auto' }}
      footer={
        <div className="btn-action-footer">
          <Button theme="borderless" type="danger" onClick={() => onOk(undefined)}>
            清除条件
          </Button>
          <div className="btn-action-footer-right">
            <Button onClick={onCancel}>取消</Button>
            <Button theme="solid" type="primary" onClick={submit}>
              确定
            </Button>
          </div>
        </div>
      }
    >
      <div className="btn-action">
        <div className="btn-action-block">
          <div className="btn-action-label">触发条件</div>
          <div className="disable-rule-row">
            <Select
              size="small"
              value={fieldId || undefined}
              placeholder="来源字段"
              optionList={sourceFields.map((f) => ({ label: f.name, value: f.id }))}
              onChange={(v) => {
                setFieldId(String(v ?? ''));
                setText('');
              }}
            />
            <Select
              size="small"
              value={op}
              optionList={OPERATORS}
              onChange={(v) => {
                const next = v as CondOp;
                setOp(next);
                if (next === 'isEmpty' || next === 'isNotEmpty') setText('');
              }}
            />
            {isOptionType(sourceField) ? (
              <Select
                size="small"
                filter
                disabled={valueDisabled}
                value={text || undefined}
                placeholder="选项值"
                optionList={(sourceField?.options ?? []).map((o) => ({
                  label: o.name,
                  value: o.name,
                }))}
                onChange={(v) => setText(String(v ?? ''))}
              />
            ) : (
              <Input
                size="small"
                disabled={valueDisabled}
                value={text}
                placeholder="比较值"
                onChange={(v) => setText(v)}
              />
            )}
          </div>
          <div className="btn-action-tip">
            来源字段取同一表单（子表取同一行）的当前值；单选 / 多选按选项名称比较。
          </div>
        </div>

        <div className="btn-action-block">
          <div className="btn-action-label">命中时显示 / 隐藏</div>
          <Select
            value={hideMode}
            optionList={HIDE_OPTIONS}
            onChange={(v) => setHideMode(v as HideMode)}
          />
          <div className="btn-action-tip">
            选择「命中时隐藏」：条件满足时不展示该字段，提交时也不写入（编辑态保留库中原值）。
          </div>
        </div>

        <div className="btn-action-block">
          <div className="btn-action-label">命中时必填</div>
          <Select
            value={requireMode}
            optionList={REQUIRE_OPTIONS}
            onChange={(v) => setRequireMode(v as RequireMode)}
          />
          <div className="btn-action-tip">
            未命中时仍按「字段配置」里的静态必填设置生效。
          </div>
        </div>
      </div>
    </Modal>
  );
}
