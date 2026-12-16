import {
  CONFIG_VERSION,
  emptyConfig,
  type ButtonDisableRule,
  type ButtonHttpConfig,
  type CondOp,
  type DocConfig,
  type DocInferRow,
  type DocInferRule,
  type DocMapItem,
  type DocMapping,
  type DocSource,
  type DocSubConfig,
  type FieldCondition,
  type HttpBodyFormat,
  type HttpPair,
  type LinkRule,
  type PluginData,
  type FieldConfig,
  type GroupConfig,
  type LinkDisplayConfig,
  type RelatedPickRule,
  type UserFieldRule,
} from '../types';

/**
 * 契约 6：customConfig 有 10240 字节上限。
 * 本工程的配置结构天然只保存 fieldId + 用户决策（不存字段名/类型/选项），
 * 这里再做一次剥空处理，并给出字节估算用于保存前诊断。
 */

export function estimateConfigBytes(data: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(data)).length;
  } catch {
    return 0;
  }
}

/** 体积分块诊断结果中的一项：某模块落盘占用 */
export interface ConfigSizePart {
  /** 模块标识；单据子模块以 `doc.xxx` 出现 */
  key: string;
  label: string;
  bytes: number;
}

export interface ConfigSizeBreakdown {
  /** 整体落盘体节（与 estimateConfigBytes 同口径） */
  total: number;
  /** 各模块占用，按体积从大到小排序 */
  parts: ConfigSizePart[];
}

/** 单个模块的落盘字节数（含键名，和整体统计口径一致） */
function partBytes(key: string, value: unknown): number {
  if (value === undefined || value === null) return 0;
  return estimateConfigBytes({ [key]: value });
}

/**
 * 配置体积分块诊断：对已瘦身序列化的配置按模块统计落盘字节数，
 * 用于定位「哪一块吃掉了 10240 字节预算」。
 */
export function breakdownConfigBytes(data: PluginData): ConfigSizeBreakdown {
  const parts: ConfigSizePart[] = [];
  const push = (key: string, label: string, bytes: number) => {
    if (bytes > 0) parts.push({ key, label, bytes });
  };

  push(
    'base',
    '基础信息（版本 / 多维表格 / 数据表）',
    estimateConfigBytes({
      version: data.version,
      baseToken: data.baseToken,
      baseId: data.baseId,
      tableId: data.tableId,
    }),
  );
  push('groups', `分组（${data.groups.length} 组）`, partBytes('groups', data.groups));
  push('fields', `字段规则（${data.fields.length} 项）`, partBytes('fields', data.fields));
  push(
    'filters',
    `筛选 / 搜索字段（${data.filterFieldIds.length + data.searchFieldIds.length} 项）`,
    estimateConfigBytes({
      filterFieldIds: data.filterFieldIds,
      searchFieldIds: data.searchFieldIds,
    }),
  );
  push('links', `关联展示（${data.links.length} 项）`, partBytes('links', data.links));

  const doc = data.doc;
  if (doc) {
    push('doc', '单据配置（合计）', partBytes('doc', doc));
    push('doc.main', '　主表带出映射', partBytes('main', doc.main));
    push('doc.subs', `　子表配置（${(doc.subs ?? []).length} 张，含子表带出映射）`, partBytes('subs', doc.subs));
    push(
      'doc.linkRules',
      `　子表级联规则（${(doc.linkRules ?? []).length} 条）`,
      partBytes('linkRules', doc.linkRules),
    );
    push(
      'doc.userRules',
      `　人员字段来源（${(doc.userRules ?? []).length} 条）`,
      partBytes('userRules', doc.userRules),
    );
    push(
      'doc.relatedPickRules',
      `　关联记录取值（${(doc.relatedPickRules ?? []).length} 条）`,
      partBytes('relatedPickRules', doc.relatedPickRules),
    );
    push(
      'doc.inferRules',
      `　组合推断规则（${(doc.inferRules ?? []).length} 条，含内置对照行）`,
      partBytes('inferRules', doc.inferRules),
    );
  }

  parts.sort((a, b) => b.bytes - a.bytes);
  return { total: estimateConfigBytes(data), parts };
}

const HTTP_BODY_FORMATS: HttpBodyFormat[] = ['json', 'urlencoded', 'text'];

/** 禁用条件支持的运算符（复用筛选条件集合） */
const DISABLE_OPERATORS: ButtonDisableRule['operator'][] = [
  'contains',
  'is',
  'isNotEmpty',
  'isGreater',
  'isLess',
];

function isDisableOperator(v: unknown): v is ButtonDisableRule['operator'] {
  return DISABLE_OPERATORS.includes(v as ButtonDisableRule['operator']);
}

/** 禁用条件瘦身：丢弃字段为空的项，非法运算符回退 is，值统一成字符串 */
function compactDisableRules(rules?: ButtonDisableRule[]): ButtonDisableRule[] {
  return (rules ?? [])
    .filter((r) => !!r && String(r.fieldId ?? '').trim())
    .map((r) => {
      const operator = isDisableOperator(r.operator) ? r.operator : 'is';
      return {
        fieldId: String(r.fieldId).trim(),
        operator,
        value: operator === 'isNotEmpty' ? '' : String(r.value ?? ''),
      };
    });
}

function compactPairs(pairs?: HttpPair[]): HttpPair[] {
  return (pairs ?? [])
    .filter((p) => !!p && String(p.k ?? '').trim())
    .map((p) => ({ k: String(p.k).trim(), v: String(p.v ?? '') }));
}

/** 按钮 HTTP 配置瘦身：地址为空视为未配置，整块丢弃 */
function compactHttp(h?: ButtonHttpConfig): ButtonHttpConfig | undefined {
  const url = (h?.url ?? '').trim();
  if (!url) return undefined;
  const template = h?.bodyMode === 'template';
  const out: ButtonHttpConfig = {
    method: (h?.method || 'POST').toUpperCase(),
    url,
    bodyMode: template ? 'template' : 'auto',
  };
  const params = compactPairs(h?.params);
  if (params.length) out.params = params;
  const headers = compactPairs(h?.headers);
  if (headers.length) out.headers = headers;
  if (template) {
    out.bodyFormat = HTTP_BODY_FORMATS.includes(h?.bodyFormat as HttpBodyFormat)
      ? (h?.bodyFormat as HttpBodyFormat)
      : 'json';
    out.body = String(h?.body ?? '');
  }
  const rules = compactDisableRules(h?.disableRules);
  if (rules.length) out.disableRules = rules;
  const hint = (h?.disableHint ?? '').trim();
  if (hint) out.disableHint = hint;
  if (h?.confirmBeforeSend) out.confirmBeforeSend = true;
  const confirmText = (h?.confirmText ?? '').trim();
  if (confirmText) out.confirmText = confirmText;
  return out;
}

/**
 * 字段规则瘦身。
 *
 * `visible: true` 是缺省语义（读取侧按「不在 fields 里即可见」处理），因此：
 * - 只有 `visible: false` 才落 `visible`；
 * - 完全默认（可见且无其它规则）的字段整项不落盘，避免「每字段 40+ 字节」的白占。
 * 返回 undefined 表示该项无需落盘。
 */
/** 条件规则支持的运算符白名单（读取侧据此丢弃非法运算符） */
const COND_OPS: CondOp[] = ['is', 'isNot', 'contains', 'notContains', 'isEmpty', 'isNotEmpty'];

/** 条件规则瘦身：来源字段与运算符齐备才落盘；isEmpty / isNotEmpty 不落比较值 */
function compactCondition(c: FieldCondition | undefined): FieldCondition | undefined {
  if (!c || !c.fieldId || !COND_OPS.includes(c.op)) return undefined;
  const value = (c.value ?? '').trim();
  if (c.op !== 'isEmpty' && c.op !== 'isNotEmpty' && !value) return undefined;
  const out: FieldCondition = { fieldId: c.fieldId, op: c.op };
  if (value) out.value = value;
  if (c.hide !== undefined) out.hide = !!c.hide;
  if (c.require !== undefined) out.require = !!c.require;
  return out;
}

/** 读取条件规则：来源字段缺失、运算符不认识、比较值为空时丢整条（未命中即沿用静态配置） */
function hydrateCondition(raw: unknown): FieldCondition | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const c = raw as Partial<FieldCondition>;
  if (typeof c.fieldId !== 'string' || !c.fieldId) return undefined;
  if (!COND_OPS.includes(c.op as CondOp)) return undefined;
  return compactCondition({
    fieldId: c.fieldId,
    op: c.op as CondOp,
    value: typeof c.value === 'string' ? c.value : '',
    hide: typeof c.hide === 'boolean' ? c.hide : undefined,
    require: typeof c.require === 'boolean' ? c.require : undefined,
  });
}

/** 子表字段级条件规则瘦身：目标字段 id → 规则，非法项直接丢弃 */
function compactFieldConditions(
  raw: Record<string, FieldCondition> | undefined,
): Record<string, FieldCondition> | undefined {
  if (!raw) return undefined;
  const out: Record<string, FieldCondition> = {};
  Object.entries(raw).forEach(([fieldId, cond]) => {
    const c = compactCondition(cond);
    if (fieldId && c) out[fieldId] = c;
  });
  return Object.keys(out).length ? out : undefined;
}

function compactField(f: FieldConfig): FieldConfig | undefined {
  const out = { fieldId: f.fieldId } as FieldConfig;
  if (f.visible === false) out.visible = false;
  if (f.required) out.required = true;
  if (f.readonly) out.readonly = true;
  if (f.label && f.label.trim()) out.label = f.label.trim();
  if (f.asButton !== undefined) out.asButton = !!f.asButton;
  if (f.dateDisplay === 'date' || f.dateDisplay === 'datetime') out.dateDisplay = f.dateDisplay;
  const http = compactHttp(f.http);
  if (http) out.http = http;
  if (f.emphasis) {
    const e: FieldConfig['emphasis'] = {};
    if (f.emphasis.bold) e.bold = true;
    if (f.emphasis.color) e.color = f.emphasis.color;
    if (f.emphasis.highlight) e.highlight = f.emphasis.highlight;
    if (Object.keys(e).length) out.emphasis = e;
  }
  const condition = compactCondition(f.condition);
  if (condition) out.condition = condition;
  return Object.keys(out).length > 1 ? out : undefined;
}

/** 分组瘦身：`columns: 2`、`collapsed: false` 是缺省值，不落盘 */
function compactGroup(g: GroupConfig): GroupConfig {
  const out = {
    id: g.id,
    name: g.name.trim() || '未命名分组',
    color: g.color,
    fieldIds: g.fieldIds.filter(Boolean),
  } as GroupConfig;
  if (g.columns !== 2) out.columns = g.columns;
  if (g.collapsed) out.collapsed = true;
  return out;
}

/** 关联展示瘦身：空的目标字段列表与 `maxRows: 20` 是缺省值，不落盘 */
function compactLink(l: LinkDisplayConfig): LinkDisplayConfig {
  const out = { fieldId: l.fieldId, tableId: l.tableId } as LinkDisplayConfig;
  const display = l.displayFieldIds.filter(Boolean).slice(0, 8);
  const search = (l.searchFieldIds ?? []).filter(Boolean).slice(0, 2);
  if (display.length) out.displayFieldIds = display;
  if (search.length) out.searchFieldIds = search;
  const maxRows = Math.min(Math.max(l.maxRows || 20, 1), 100);
  if (maxRows !== 20) out.maxRows = maxRows;
  return out;
}

function isSource(v: unknown): v is DocSource {
  return v === 'main' || v === 'hop1' || v === 'hop2';
}

/**
 * 带出映射瘦身。
 *
 * defaultSrc 是该位置的缺省来源（子表 = main，主表带出 = hop1），与读取侧保持一致；
 * 来源等于缺省值时不再落 `src`，读取侧会补回同一个值，语义不变。
 */
function compactMapping(m: DocMapping | undefined, defaultSrc: DocSource): DocMapping | undefined {
  if (!m) return undefined;
  const items: DocMapItem[] = [];
  (m.items ?? []).forEach((it) => {
    if (!it || !it.to) return;
    const src: DocSource = isSource(it.src) ? it.src : defaultSrc;
    // 选项值映射只保留双向都填了的项（按选项名称存储）
    const valueMap = (it.valueMap ?? [])
      .filter(
        (m) =>
          !!m &&
          typeof m.from === 'string' &&
          typeof m.to === 'string' &&
          m.from.trim() !== '' &&
          m.to.trim() !== '',
      )
      .map((m) => ({ from: m.from.trim(), to: m.to.trim() }));
    const base = {
      to: it.to,
      ...(src === defaultSrc ? {} : { src }),
      ...(it.from ? { from: it.from } : {}),
    } as DocMapItem;
    items.push(valueMap.length ? { ...base, valueMap } : base);
  });
  return items.length ? { items } : undefined;
}

function compactSub(s: DocSubConfig): DocSubConfig | undefined {
  if (!s || !s.tableId) return undefined;
  const out = { tableId: s.tableId } as DocSubConfig;
  // 未选关联字段时留空是缺省语义，不落盘
  if (s.linkFieldId) out.linkFieldId = s.linkFieldId;
  const required = Array.from(new Set((s.required ?? []).filter(Boolean)));
  if (required.length) out.required = required;
  const mapping = compactMapping(s.mapping, 'main');
  if (mapping) out.mapping = mapping;
  const search = Object.entries(s.linkSearchFields ?? {})
    .filter(([fieldId, ids]) => !!fieldId && Array.isArray(ids) && ids.length > 0)
    .map(([fieldId, ids]) => [fieldId, ids.filter(Boolean)] as const);
  if (search.length) out.linkSearchFields = Object.fromEntries(search);
  // 字段顺序与显隐是管理员的显式配置，必须原样落盘
  const fieldOrder = Array.from(new Set((s.fieldOrder ?? []).filter(Boolean)));
  if (fieldOrder.length) out.fieldOrder = fieldOrder;
  const hidden = Array.from(new Set((s.hiddenFieldIds ?? []).filter(Boolean)));
  if (hidden.length) out.hiddenFieldIds = hidden;
  const fieldConditions = compactFieldConditions(s.fieldConditions);
  if (fieldConditions) out.fieldConditions = fieldConditions;
  return out;
}

function compactLinkRule(r: LinkRule): LinkRule | undefined {
  if (!r || !r.tableId || !r.fieldId || !r.dependsOn || !r.filterFieldId) return undefined;
  const out: LinkRule = {
    tableId: r.tableId,
    fieldId: r.fieldId,
    dependsOn: r.dependsOn,
    filterFieldId: r.filterFieldId,
  };
  if (r.create?.enabled) {
    const fieldIds = Array.from(new Set((r.create.fieldIds ?? []).filter(Boolean)));
    const requiredFieldIds = Array.from(new Set((r.create.requiredFieldIds ?? []).filter(Boolean)));
    const preset = (r.create.preset ?? []).filter((p) => !!p && !!p.to);
    // 新建可填字段为空是缺省语义，不落盘（读取侧补空数组）
    const create = { enabled: true } as NonNullable<LinkRule['create']>;
    if (fieldIds.length) create.fieldIds = fieldIds;
    if (requiredFieldIds.length) create.requiredFieldIds = requiredFieldIds;
    if (preset.length) create.preset = preset.map((p) => ({ to: p.to, fromDependency: true }));
    out.create = create;
  }
  return out;
}

/** 人员字段来源规则瘦身：至少要有来源表，未选来源人员字段时也保留，便于下次继续配置 */
function compactUserRule(r: UserFieldRule): UserFieldRule | undefined {
  if (!r || !r.tableId || !r.fieldId || !r.sourceTableId) return undefined;
  const out = { tableId: r.tableId, fieldId: r.fieldId, sourceTableId: r.sourceTableId } as UserFieldRule;
  // 未选来源人员字段是缺省语义，不落盘
  if (r.sourceFieldId) out.sourceFieldId = r.sourceFieldId;
  if (r.filterFieldId) out.filterFieldId = r.filterFieldId;
  if (r.filterFieldId && r.filterValueFieldId) {
    out.filterValueFieldId = r.filterValueFieldId;
    if (r.valueScope === 'main') out.valueScope = 'main';
  }
  return out;
}

/** 关联记录取值规则瘦身：缺少表/字段/来源表时整条丢弃（sourceFieldId 可空 = 直连模式） */
function compactRelatedPickRule(r: RelatedPickRule): RelatedPickRule | undefined {
  if (!r || !r.tableId || !r.fieldId || !r.sourceTableId) return undefined;
  const out: RelatedPickRule = {
    tableId: r.tableId,
    fieldId: r.fieldId,
    sourceTableId: r.sourceTableId,
  };
  if (r.sourceFieldId) out.sourceFieldId = r.sourceFieldId;
  if (r.matchFieldId) out.matchFieldId = r.matchFieldId;
  if (r.backLinkFieldId) out.backLinkFieldId = r.backLinkFieldId;
  const fields = Array.from(new Set((r.createFieldIds ?? []).filter(Boolean)));
  if (fields.length) out.createFieldIds = fields;
  const required = Array.from(new Set((r.requiredFieldIds ?? []).filter(Boolean)));
  if (required.length) out.requiredFieldIds = required;
  if (r.allowCreate) out.allowCreate = true;
  const inherit = (r.inheritFields ?? []).filter((m) => !!m && !!m.to && !!m.from);
  if (inherit.length) out.inheritFields = inherit.map((m) => ({ to: m.to, from: m.from }));
  return out;
}

/** 组合推断内置规则行瘦身：键与结果值为必填，变体可空 */
function compactInferRow(row: DocInferRow): DocInferRow | undefined {
  const key = row?.key?.trim();
  const value = row?.value?.trim();
  if (!key || !value) return undefined;
  const out: DocInferRow = { key, value };
  const variant = row.variant?.trim();
  if (variant) out.variant = variant;
  return out;
}

/** 组合推断规则瘦身：目标、主键来源、内置规则行为必填 */
function compactInferRule(r: DocInferRule): DocInferRule | undefined {
  if (!r || !r.tableId || !r.fieldId || !r.keyFieldId) return undefined;
  const ruleRows = (r.ruleRows ?? [])
    .map(compactInferRow)
    .filter((x): x is DocInferRow => !!x);
  if (!ruleRows.length) return undefined;
  const out: DocInferRule = {
    tableId: r.tableId,
    fieldId: r.fieldId,
    keySrc: isSource(r.keySrc) ? r.keySrc : 'hop1',
    keyFieldId: r.keyFieldId,
    ruleRows,
  };
  if (r.suffixFieldId) {
    out.suffixSrc = isSource(r.suffixSrc) ? r.suffixSrc : out.keySrc;
    out.suffixFieldId = r.suffixFieldId;
    if (r.suffixTrigger?.trim()) out.suffixTrigger = r.suffixTrigger.trim();
    if (r.suffixText?.trim()) out.suffixText = r.suffixText.trim();
  }
  if (r.ruleVariantYes?.trim()) out.ruleVariantYes = r.ruleVariantYes.trim();
  if (r.missText?.trim()) out.missText = r.missText.trim();
  return out;
}

/** 单据配置瘦身：未启用且没做过任何选择时整个丢弃 */
function compactDoc(d?: DocConfig): DocConfig | undefined {
  if (!d) return undefined;
  const subs = (d.subs ?? []).map(compactSub).filter((s): s is DocSubConfig => !!s);
  const hasBody = !!(
    d.contractFieldId ||
    subs.length ||
    (d.userRules ?? []).length ||
    (d.relatedPickRules ?? []).length ||
    (d.inferRules ?? []).length
  );
  if (!d.enabled && !hasBody) return undefined;
  // enabled: false 是缺省语义（未启用单据），不落盘
  const out = { subs } as DocConfig;
  if (d.enabled) out.enabled = true;
  if (d.name && d.name.trim()) out.name = d.name.trim();
  if (d.contractFieldId) out.contractFieldId = d.contractFieldId;
  if (d.customerFieldId) out.customerFieldId = d.customerFieldId;
  const main = compactMapping(d.main, 'hop1');
  if (main) out.main = main;
  const rules = (d.linkRules ?? [])
    .map(compactLinkRule)
    .filter((r): r is LinkRule => !!r && subs.some((s) => s.tableId === r.tableId));
  if (rules.length) out.linkRules = rules;
  // 主表与子表的人员字段来源规则都要落盘，下一轮配置才能回显并继续调整
  const userRules = (d.userRules ?? [])
    .map(compactUserRule)
    .filter((r): r is UserFieldRule => !!r);
  if (userRules.length) out.userRules = userRules;
  const pickRules = (d.relatedPickRules ?? [])
    .map(compactRelatedPickRule)
    .filter((r): r is RelatedPickRule => !!r);
  if (pickRules.length) out.relatedPickRules = pickRules;
  const inferRules = (d.inferRules ?? [])
    .map(compactInferRule)
    .filter((r): r is DocInferRule => !!r);
  if (inferRules.length) out.inferRules = inferRules;
  return out;
}

function hydratePairs(raw: unknown): HttpPair[] {
  if (!Array.isArray(raw)) return [];
  const out: HttpPair[] = [];
  raw.forEach((it) => {
    if (!it || typeof it !== 'object') return;
    const p = it as Partial<HttpPair>;
    const k = typeof p.k === 'string' ? p.k.trim() : '';
    if (!k) return;
    out.push({ k, v: typeof p.v === 'string' ? p.v : String(p.v ?? '') });
  });
  return out;
}

/** 读取禁用条件；字段为空或结构非法时丢弃，旧配置没有该字段时返回 undefined */
function hydrateDisableRules(raw: unknown): ButtonDisableRule[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ButtonDisableRule[] = [];
  raw.forEach((it) => {
    if (!it || typeof it !== 'object') return;
    const r = it as Partial<ButtonDisableRule>;
    const fieldId = typeof r.fieldId === 'string' ? r.fieldId.trim() : '';
    if (!fieldId) return;
    const operator = isDisableOperator(r.operator) ? r.operator : 'is';
    out.push({
      fieldId,
      operator,
      value: operator === 'isNotEmpty' ? '' : String(r.value ?? ''),
    });
  });
  return out.length ? out : undefined;
}

/** 读取按钮 HTTP 配置；旧版 webhookUrl 自动升级成 POST + 自动全集 */
function hydrateHttp(raw: unknown, legacyUrl?: unknown): ButtonHttpConfig | undefined {
  if (raw && typeof raw === 'object') {
    const h = raw as Partial<ButtonHttpConfig>;
    const url = typeof h.url === 'string' ? h.url.trim() : '';
    if (!url) return undefined;
    const template = h.bodyMode === 'template';
    return {
      method: typeof h.method === 'string' && h.method.trim() ? h.method.trim().toUpperCase() : 'POST',
      url,
      params: hydratePairs(h.params),
      headers: hydratePairs(h.headers),
      bodyMode: template ? 'template' : 'auto',
      bodyFormat: HTTP_BODY_FORMATS.includes(h.bodyFormat as HttpBodyFormat)
        ? (h.bodyFormat as HttpBodyFormat)
        : 'json',
      body: template ? String(h.body ?? '') : undefined,
      disableRules: hydrateDisableRules(h.disableRules),
      disableHint: typeof h.disableHint === 'string' && h.disableHint.trim() ? h.disableHint.trim() : undefined,
      confirmBeforeSend: h.confirmBeforeSend === true,
      confirmText: typeof h.confirmText === 'string' && h.confirmText.trim() ? h.confirmText.trim() : undefined,
    };
  }
  if (typeof legacyUrl === 'string' && legacyUrl.trim()) {
    return { method: 'POST', url: legacyUrl.trim(), bodyMode: 'auto' };
  }
  return undefined;
}

/** 旧版（overrides/excludes）映射结构，读取时迁移成 items */
function hydrateLegacyMapping(raw: unknown, src: DocSource): DocMapping | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as { overrides?: unknown; excludes?: unknown };
  const items: DocMapItem[] = [];
  if (Array.isArray(r.overrides)) {
    r.overrides.forEach((o) => {
      const it = o as { from?: unknown; to?: unknown };
      if (it && typeof it === 'object' && it.to && it.from) {
        items.push({ to: String(it.to), src, from: String(it.from) });
      }
    });
  }
  if (Array.isArray(r.excludes)) {
    r.excludes.forEach((id) => {
      if (id) items.push({ to: String(id), src, from: '' });
    });
  }
  return items.length ? { items } : undefined;
}

function hydrateMapping(raw: unknown, legacySrc: DocSource): DocMapping | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as { items?: unknown };
  if (!Array.isArray(r.items)) return hydrateLegacyMapping(raw, legacySrc);
  const items: DocMapItem[] = [];
  r.items.forEach((it) => {
    const v = it as { to?: unknown; src?: unknown; from?: unknown; valueMap?: unknown };
    if (!v || typeof v !== 'object' || !v.to) return;
    const valueMap = Array.isArray(v.valueMap)
      ? v.valueMap
          .filter(
            (m): m is { from: string; to: string } =>
              !!m &&
              typeof (m as any).from === 'string' &&
              typeof (m as any).to === 'string' &&
              (m as any).from.trim() !== '' &&
              (m as any).to.trim() !== '',
          )
          .map((m) => ({ from: m.from.trim(), to: m.to.trim() }))
      : [];
    items.push({
      to: String(v.to),
      src: isSource(v.src) ? v.src : legacySrc,
      from: typeof v.from === 'string' ? v.from : '',
      ...(valueMap.length ? { valueMap } : {}),
    });
  });
  return { items };
}

function hydrateSub(raw: unknown): DocSubConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const s = raw as Partial<DocSubConfig>;
  if (!s.tableId) return undefined;
  const search: Record<string, string[]> = {};
  if (s.linkSearchFields && typeof s.linkSearchFields === 'object') {
    Object.entries(s.linkSearchFields).forEach(([fieldId, ids]) => {
      if (fieldId && Array.isArray(ids)) search[fieldId] = ids.map(String).filter(Boolean);
    });
  }
  const conditions: Record<string, FieldCondition> = {};
  if (s.fieldConditions && typeof s.fieldConditions === 'object') {
    Object.entries(s.fieldConditions).forEach(([fieldId, cond]) => {
      const c = hydrateCondition(cond);
      if (fieldId && c) conditions[fieldId] = c;
    });
  }
  return {
    tableId: String(s.tableId),
    linkFieldId: typeof s.linkFieldId === 'string' ? s.linkFieldId : '',
    required: Array.isArray(s.required) ? s.required.map(String).filter(Boolean) : [],
    mapping: hydrateMapping(s.mapping, 'main'),
    ...(Object.keys(search).length ? { linkSearchFields: search } : {}),
    ...(Array.isArray(s.fieldOrder) && s.fieldOrder.length
      ? { fieldOrder: s.fieldOrder.map(String).filter(Boolean) }
      : {}),
    ...(Array.isArray(s.hiddenFieldIds) && s.hiddenFieldIds.length
      ? { hiddenFieldIds: s.hiddenFieldIds.map(String).filter(Boolean) }
      : {}),
    ...(Object.keys(conditions).length ? { fieldConditions: conditions } : {}),
  };
}

/** 读取人员字段来源规则；来源表缺失时丢弃，其余未完成的选择保留以便继续配置 */
function hydrateUserRule(raw: unknown): UserFieldRule | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Partial<UserFieldRule>;
  const tableId = typeof r.tableId === 'string' ? r.tableId : '';
  const fieldId = typeof r.fieldId === 'string' ? r.fieldId : '';
  const sourceTableId = typeof r.sourceTableId === 'string' ? r.sourceTableId : '';
  if (!tableId || !fieldId || !sourceTableId) return undefined;
  const out: UserFieldRule = {
    tableId,
    fieldId,
    sourceTableId,
    sourceFieldId: typeof r.sourceFieldId === 'string' ? r.sourceFieldId : '',
  };
  const filterFieldId = typeof r.filterFieldId === 'string' ? r.filterFieldId : '';
  const filterValueFieldId = typeof r.filterValueFieldId === 'string' ? r.filterValueFieldId : '';
  if (filterFieldId) out.filterFieldId = filterFieldId;
  if (filterFieldId && filterValueFieldId) {
    out.filterValueFieldId = filterValueFieldId;
    if (r.valueScope === 'main') out.valueScope = 'main';
  }
  return out;
}

function hydrateLinkRule(raw: unknown): LinkRule | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Partial<LinkRule>;
  const tableId = typeof r.tableId === 'string' ? r.tableId : '';
  const fieldId = typeof r.fieldId === 'string' ? r.fieldId : '';
  const dependsOn = typeof r.dependsOn === 'string' ? r.dependsOn : '';
  const filterFieldId = typeof r.filterFieldId === 'string' ? r.filterFieldId : '';
  if (!tableId || !fieldId || !dependsOn || !filterFieldId) return undefined;
  const out: LinkRule = { tableId, fieldId, dependsOn, filterFieldId };
  if (r.create?.enabled) {
    out.create = {
      enabled: true,
      fieldIds: Array.isArray(r.create.fieldIds) ? r.create.fieldIds.map(String).filter(Boolean) : [],
      ...(Array.isArray(r.create.requiredFieldIds) && r.create.requiredFieldIds.length
        ? { requiredFieldIds: r.create.requiredFieldIds.map(String).filter(Boolean) }
        : {}),
      ...(Array.isArray(r.create.preset) && r.create.preset.length
        ? { preset: r.create.preset.filter((p) => !!p?.to).map((p) => ({ to: String(p.to), fromDependency: true as const })) }
        : {}),
    };
  }
  return out;
}

/** 读取关联记录取值规则；缺少来源信息时丢弃 */
function hydrateRelatedPickRule(raw: unknown): RelatedPickRule | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Partial<RelatedPickRule>;
  const tableId = typeof r.tableId === 'string' ? r.tableId : '';
  const fieldId = typeof r.fieldId === 'string' ? r.fieldId : '';
  const sourceFieldId = typeof r.sourceFieldId === 'string' ? r.sourceFieldId : '';
  const sourceTableId = typeof r.sourceTableId === 'string' ? r.sourceTableId : '';
  // 直连模式下 sourceFieldId 为空，只要求来源表存在
  if (!tableId || !fieldId || !sourceTableId) return undefined;
  const out: RelatedPickRule = { tableId, fieldId, sourceTableId };
  if (sourceFieldId) out.sourceFieldId = sourceFieldId;
  if (typeof r.matchFieldId === 'string' && r.matchFieldId) out.matchFieldId = r.matchFieldId;
  if (typeof r.backLinkFieldId === 'string' && r.backLinkFieldId) {
    out.backLinkFieldId = r.backLinkFieldId;
  }
  const fields = Array.isArray(r.createFieldIds)
    ? r.createFieldIds.map(String).filter(Boolean)
    : [];
  if (fields.length) out.createFieldIds = fields;
  const required = Array.isArray(r.requiredFieldIds)
    ? r.requiredFieldIds.map(String).filter(Boolean)
    : [];
  if (required.length) out.requiredFieldIds = required;
  if (r.allowCreate) out.allowCreate = true;
  const inherit = Array.isArray(r.inheritFields)
    ? r.inheritFields
        .map((m) => (m && typeof m === 'object' ? (m as { to?: unknown; from?: unknown }) : null))
        .map((m) => (m ? { to: String(m.to ?? ''), from: String(m.from ?? '') } : null))
        .filter((m): m is { to: string; from: string } => !!m && !!m.to && !!m.from)
    : [];
  if (inherit.length) out.inheritFields = inherit;
  return out;
}

function hydrateInferRow(raw: unknown): DocInferRow | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const key = str(o.key).trim();
  const value = str(o.value).trim();
  if (!key || !value) return undefined;
  const variant = str(o.variant).trim();
  return { key, value, ...(variant ? { variant } : {}) };
}

function hydrateInferRule(raw: unknown): DocInferRule | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (!r.tableId || !r.fieldId || !r.keyFieldId) return undefined;
  const ruleRows = Array.isArray(r.ruleRows)
    ? r.ruleRows.map(hydrateInferRow).filter((x): x is DocInferRow => !!x)
    : [];
  if (!ruleRows.length) return undefined;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const out: DocInferRule = {
    tableId: String(r.tableId),
    fieldId: String(r.fieldId),
    keySrc: isSource(r.keySrc) ? r.keySrc : 'hop1',
    keyFieldId: String(r.keyFieldId),
    ruleRows,
  };
  if (typeof r.suffixFieldId === 'string' && r.suffixFieldId) {
    out.suffixSrc = isSource(r.suffixSrc) ? r.suffixSrc : out.keySrc;
    out.suffixFieldId = r.suffixFieldId;
    if (str(r.suffixTrigger)) out.suffixTrigger = str(r.suffixTrigger);
    if (str(r.suffixText)) out.suffixText = str(r.suffixText);
  }
  if (str(r.ruleVariantYes)) out.ruleVariantYes = str(r.ruleVariantYes);
  if (str(r.missText)) out.missText = str(r.missText);
  return out;
}

function hydrateDoc(raw: unknown): DocConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const d = raw as Partial<DocConfig> & {
    subTableId?: string;
    subLinkFieldId?: string;
    subRequired?: string[];
    sub?: unknown;
  };
  // 旧版单子表配置迁移成 subs[0]
  let subs: DocSubConfig[] = Array.isArray(d.subs)
    ? d.subs.map(hydrateSub).filter((s): s is DocSubConfig => !!s)
    : [];
  if (!subs.length && d.subTableId) {
    subs = [
      {
        tableId: String(d.subTableId),
        linkFieldId: typeof d.subLinkFieldId === 'string' ? d.subLinkFieldId : '',
        required: Array.isArray(d.subRequired) ? d.subRequired.map(String).filter(Boolean) : [],
        mapping: hydrateMapping(d.sub, 'hop2'),
      },
    ];
  }
  return {
    enabled: !!d.enabled,
    name: typeof d.name === 'string' ? d.name : undefined,
    contractFieldId: typeof d.contractFieldId === 'string' ? d.contractFieldId : undefined,
    customerFieldId: typeof d.customerFieldId === 'string' ? d.customerFieldId : undefined,
    main: hydrateMapping(d.main, 'hop1'),
    subs,
    ...(Array.isArray(d.linkRules) && d.linkRules.length
      ? {
          linkRules: d.linkRules
            .map(hydrateLinkRule)
            .filter((r): r is LinkRule => !!r && subs.some((s) => s.tableId === r.tableId)),
        }
      : {}),
    ...(Array.isArray(d.userRules) && d.userRules.length
      ? {
          userRules: d.userRules
            .map(hydrateUserRule)
            .filter((r): r is UserFieldRule => !!r),
        }
      : {}),
    ...(Array.isArray(d.relatedPickRules) && d.relatedPickRules.length
      ? {
          relatedPickRules: d.relatedPickRules
            .map(hydrateRelatedPickRule)
            .filter((r): r is RelatedPickRule => !!r),
        }
      : {}),
    ...(Array.isArray(d.inferRules) && d.inferRules.length
      ? {
          inferRules: d.inferRules
            .map(hydrateInferRule)
            .filter((r): r is DocInferRule => !!r),
        }
      : {}),
  };
}

/** 落盘前的瘦身序列化：只留用户决策字段 */
export function serializeConfig(data: PluginData): PluginData {
  const out: PluginData = {
    version: CONFIG_VERSION,
    groups: data.groups.map(compactGroup).filter((g) => g.fieldIds.length > 0),
    // 完全默认（可见且无其它规则）的字段不落盘，读取侧按「缺省即可见」还原
    fields: data.fields
      .map(compactField)
      .filter((f): f is FieldConfig => !!f),
    filterFieldIds: Array.from(new Set(data.filterFieldIds.filter(Boolean))),
    searchFieldIds: Array.from(new Set(data.searchFieldIds.filter(Boolean))),
    links: data.links.map(compactLink).filter((l) => l.fieldId && l.tableId),
  };
  if (data.baseToken) out.baseToken = data.baseToken;
  // baseId 与 baseToken 等价时不再重复落盘（归属校验用 token 即可）
  if (data.baseId && data.baseId !== data.baseToken) out.baseId = data.baseId;
  if (data.tableId) out.tableId = data.tableId;
  const doc = compactDoc(data.doc);
  if (doc) out.doc = doc;
  return out;
}

/** 读取时的结构还原与容错（字段名等元信息运行时由 Base 元信息补回，不落盘） */
export function hydrateConfig(raw: unknown): PluginData {
  if (!raw || typeof raw !== 'object') return emptyConfig();
  const r = raw as Partial<PluginData>;
  const base = emptyConfig();
  return {
    ...base,
    baseToken: typeof r.baseToken === 'string' ? r.baseToken : undefined,
    baseId: typeof r.baseId === 'string' ? r.baseId : undefined,
    tableId: typeof r.tableId === 'string' ? r.tableId : undefined,
    groups: Array.isArray(r.groups)
      ? r.groups
          .filter((g): g is GroupConfig => !!g && typeof g === 'object')
          .map((g) => ({
            id: String(g.id ?? `g_${Math.random().toString(36).slice(2, 8)}`),
            name: String(g.name ?? '未命名分组'),
            color: String(g.color ?? '#3370ff'),
            columns: g.columns === 1 || g.columns === 3 ? g.columns : 2,
            collapsed: !!g.collapsed,
            fieldIds: Array.isArray(g.fieldIds) ? g.fieldIds.map(String) : [],
          }))
      : [],
    fields: Array.isArray(r.fields)
      ? r.fields
          .filter((f): f is FieldConfig => !!f && typeof f === 'object' && !!f.fieldId)
          .map((f) => {
            const legacy = (f as FieldConfig & { webhookUrl?: unknown }).webhookUrl;
            return {
              fieldId: String(f.fieldId),
              visible: f.visible !== false,
              required: !!f.required,
              readonly: !!f.readonly,
              label: f.label ? String(f.label) : undefined,
              asButton: typeof f.asButton === 'boolean' ? f.asButton : undefined,
              dateDisplay:
                f.dateDisplay === 'date' || f.dateDisplay === 'datetime'
                  ? f.dateDisplay
                  : undefined,
              http: hydrateHttp(f.http, legacy),
              emphasis: f.emphasis && typeof f.emphasis === 'object' ? { ...f.emphasis } : undefined,
              condition: hydrateCondition(f.condition),
            };
          })
      : [],
    filterFieldIds: Array.isArray(r.filterFieldIds) ? r.filterFieldIds.map(String) : [],
    searchFieldIds: Array.isArray(r.searchFieldIds) ? r.searchFieldIds.map(String) : [],
    links: Array.isArray(r.links)
      ? r.links
          .filter((l): l is LinkDisplayConfig => !!l && typeof l === 'object' && !!l.fieldId)
          .map((l) => ({
            fieldId: String(l.fieldId),
            tableId: String(l.tableId ?? ''),
            displayFieldIds: Array.isArray(l.displayFieldIds) ? l.displayFieldIds.map(String) : [],
            searchFieldIds: Array.isArray(l.searchFieldIds) ? l.searchFieldIds.map(String) : [],
            maxRows: typeof l.maxRows === 'number' ? l.maxRows : 20,
          }))
      : [],
    doc: hydrateDoc(r.doc),
  };
}