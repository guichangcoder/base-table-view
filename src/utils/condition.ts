/**
 * 字段级条件规则求值（单条件）：
 * 来源字段满足条件时，目标字段按规则的 hide / require 生效；未命中的维度沿用静态配置。
 * 显隐与必填共用这里的同一套求值，保证「界面显示」与「提交校验」永远一致。
 */
import { FieldType } from '@lark-base-open/js-sdk';
import type { FieldCondition, FieldMetaLite } from '../types';
import type { SelectOptionLite } from '../services/baseService';
import { cellTexts, isEmptyValue, type FormValue } from './valueConverter';

const FT = FieldType as any;

/** 条件求值上下文：按字段 id 取值、取字段元信息、取选项（选项类字段比较选项名称） */
export interface CondCtx {
  valueOf: (fieldId: string) => FormValue | undefined;
  fieldOf: (fieldId: string) => FieldMetaLite | undefined;
  optionsOf: (fieldId: string) => SelectOptionLite[];
}

/** 用表单值构建条件求值上下文 */
export function makeCondCtx(
  values: Record<string, FormValue | undefined>,
  fieldOf: (id: string) => FieldMetaLite | undefined,
  optionsOf: (fieldId: string) => SelectOptionLite[] = () => [],
): CondCtx {
  return {
    valueOf: (id: string) => values[id],
    fieldOf,
    optionsOf,
  };
}

/**
 * 来源字段的当前值 → 比较用文本集合。
 * 单选 / 多选把选项 id 归一成选项名称（与配置面板里填的比较值口径一致），其余按单元格文本取。
 */
function condTexts(raw: unknown, field: FieldMetaLite, options: SelectOptionLite[]): string[] {
  if (raw === undefined || raw === null) return [];
  if (field.type === FT.SingleSelect || field.type === FT.MultiSelect) {
    return cellTexts(raw).map((t) => options.find((o) => o.id === t)?.name ?? t);
  }
  if (field.type === FT.Checkbox) return raw === true ? [String(true)] : [];
  return cellTexts(raw);
}

/** 条件是否命中：来源字段值满足运算符与比较值 */
export function condMet(cond: FieldCondition | undefined, ctx: CondCtx): boolean {
  if (!cond || !cond.fieldId || !cond.op) return false;
  const raw = ctx.valueOf(cond.fieldId);
  const empty = isEmptyValue(raw);
  if (cond.op === 'isEmpty') return empty;
  if (cond.op === 'isNotEmpty') return !empty;
  const field = ctx.fieldOf(cond.fieldId);
  if (!field) return false;
  const want = (cond.value ?? '').trim();
  if (!want) return false;
  const texts = condTexts(raw, field, ctx.optionsOf(cond.fieldId));
  if (cond.op === 'is') return texts.some((t) => t.trim() === want);
  if (cond.op === 'isNot') return !texts.some((t) => t.trim() === want);
  if (cond.op === 'contains') return texts.some((t) => t.includes(want));
  if (cond.op === 'notContains') return !texts.some((t) => t.includes(want));
  return false;
}

/** 规则对目标字段的作用结果 */
export interface FieldState {
  /** 是否不展示（静态 visible=false 或条件命中隐藏） */
  hidden: boolean;
  /** 是否必填（静态 required 或条件命中改判） */
  required: boolean;
}

/**
 * 目标字段的显隐与必填：
 * 命中条件时按规则改判；未命中时沿用传入的静态配置（静态 visible=false / required）。
 */
export function fieldState(
  cond: FieldCondition | undefined,
  ctx: CondCtx,
  base: { visible?: boolean; required?: boolean } = {},
): FieldState {
  const baseHidden = base.visible === false;
  const baseRequired = !!base.required;
  if (!cond) return { hidden: baseHidden, required: baseRequired };
  const met = condMet(cond, ctx);
  return {
    hidden: cond.hide === undefined ? baseHidden : met ? !!cond.hide : baseHidden,
    required: cond.require === undefined ? baseRequired : met ? !!cond.require : baseRequired,
  };
}

/** 条件规则是否可落盘 / 可求值（来源字段、运算符齐备） */
export function condValid(cond: FieldCondition | undefined): boolean {
  if (!cond || !cond.fieldId || !cond.op) return false;
  if (cond.op === 'isEmpty' || cond.op === 'isNotEmpty') return true;
  return (cond.value ?? '').trim() !== '';
}
