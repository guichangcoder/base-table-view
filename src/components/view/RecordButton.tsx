import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Modal, Toast, Tooltip } from '@douyinfe/semi-ui';
import { FieldType } from '@lark-base-open/js-sdk';
import type { ButtonDisableRule, ButtonHttpConfig, FieldMetaLite, HttpBodyFormat, RecordRow } from '../../types';
import { getBaseToken } from '../../services/appContext';
import { BUTTON_TYPE, getTableCached, listFieldsCached } from '../../services/baseService';
import { getRecordById } from '../../services/recordService';
import { formatCellValue } from '../../utils/valueConverter';
import { METADATA_TIMEOUT, withTimeout } from '../../utils/timeout';

/**
 * 数据表「按钮」字段在前端的呈现。
 *
 * JSSDK 没有触发按钮动作的接口，按钮绑定的自动化/工作流只能由数据表执行。
 * 因此点击按钮时按配置的 HTTP 请求发出触发（配置见「字段配置」的按钮动作弹窗）：
 *   1. 配置了按钮动作：读取本记录字段并按配置的方法/地址/参数/请求头/请求体发送；
 *   2. 未配置：给出明确提示，引导到配置页；
 * 不调用宿主的字段编辑器/记录详情弹窗——在应用模式插件里这类接口会让宿主容器渲染失败（整页白屏）。
 */

const FT = FieldType as any;

/** 文本化会丢信息的字段类型：除文本外再透传一份原始结构 */
const RAW_KEEP_TYPES = new Set<number>([FT.User, FT.CreatedUser, FT.ModifiedUser, FT.Attachment]);

/** 按钮配色索引（与数据表按钮调色板一致：1 红 2 橙 3 黄 4 绿 5 蓝 6 紫） */
const BUTTON_COLORS: Record<number, string> = {
  1: '#d83931',
  2: '#f59a23',
  3: '#d9990c',
  4: '#2ea121',
  5: '#3370ff',
  6: '#7f3bf5',
};

const DEFAULT_BUTTON_COLOR = '#3370ff';

function buttonColor(color?: number): string {
  if (!color) return DEFAULT_BUTTON_COLOR;
  return BUTTON_COLORS[color] ?? DEFAULT_BUTTON_COLOR;
}

/** 每个数据表的首个视图 id 缓存：宿主 UI 与生成数据表链接都需要 viewId */
const viewIdCache = new Map<string, string>();

async function firstViewId(tableId: string): Promise<string> {
  const cached = viewIdCache.get(tableId);
  if (cached !== undefined) return cached;
  let id = '';
  try {
    const table = await getTableCached(tableId);
    const views = await withTimeout(
      Promise.resolve(table.getViewMetaList()),
      METADATA_TIMEOUT,
      'getViewMetaList',
    );
    id = String((views as any[])?.[0]?.id ?? '');
  } catch {
    id = '';
  }
  viewIdCache.set(tableId, id);
  return id;
}

/** 请求结果：ok=宿主返回成功；sent=已发出但读不到响应；failed=发不出去 */
type TriggerResult = 'ok' | 'sent' | 'failed';

/**
 * 禁用条件求值：字段值先复用 formatCellValue 转成展示文本（单选/多选按选项文本比较），
 * is=全等、contains=包含、isNotEmpty=去空后非空、isGreater/isLess 转不成数字视为不命中。
 */
function ruleHit(
  rule: ButtonDisableRule,
  cells: Record<string, unknown>,
  byId: Map<string, FieldMetaLite>,
): boolean {
  const text = formatCellValue(cells[rule.fieldId], byId.get(rule.fieldId)).trim();
  const expected = (rule.value ?? '').trim();
  switch (rule.operator) {
    case 'isNotEmpty':
      return text !== '';
    case 'is':
      return text === expected;
    case 'contains':
      return expected !== '' && text.includes(expected);
    case 'isGreater':
    case 'isLess': {
      if (!text || !expected) return false;
      const a = Number(text);
      const b = Number(expected);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
      return rule.operator === 'isGreater' ? a > b : a < b;
    }
    default:
      return false;
  }
}

/** 二次确认：确认返回 true，取消返回 false */
function confirmSend(text?: string): Promise<boolean> {
  return new Promise((resolve) => {
    Modal.confirm({
      title: '确认操作',
      content: text?.trim() || '确认发送该请求？',
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

const CONTENT_TYPE: Record<HttpBodyFormat, string> = {
  json: 'application/json',
  urlencoded: 'application/x-www-form-urlencoded',
  text: 'text/plain',
};

/** 模板变量的取值上下文 */
interface TemplateContext {
  /** 字段名 → 展示文本 */
  fields: Record<string, string>;
  /** 字段名 → 原始结构（人员/附件类字段） */
  raw: Record<string, unknown>;
  /** 字段 id → 展示文本 */
  byId: Record<string, string>;
  /** 字段 id → 原始结构 */
  rawById: Record<string, unknown>;
  /** 展示别名 → 字段 id */
  aliasToId: Record<string, string>;
  /** 内置变量（记录ID、数据表ID 等）→ 文本 */
  vars: Record<string, string>;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((k) => k.toLowerCase() === name);
}

/** 渲染 {{...}} 占位符为纯文本（Params / Headers 用）：未匹配的保留原样 */
function renderPlain(template: string, ctx: TemplateContext): string {
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (all, token: string) => {
    const key = token.trim();
    if (key in ctx.vars) return ctx.vars[key];
    if (key in ctx.fields) return ctx.fields[key];
    const aliasId = ctx.aliasToId[key];
    if (aliasId && ctx.byId[aliasId] !== undefined) return ctx.byId[aliasId];
    if (ctx.byId[key] !== undefined) return ctx.byId[key];
    return all;
  });
}

/** 请求参数拼到地址上（地址自带 ? 时用 & 续接），值支持 {{记录ID}} / {{字段名}} 等占位符 */
function buildUrl(url: string, params: Array<{ k: string; v: string }> | undefined, ctx: TemplateContext): string {
  const pairs = (params ?? []).filter((p) => p.k.trim());
  if (!pairs.length) return url;
  const qs = pairs
    .map(
      (p) =>
        `${encodeURIComponent(renderPlain(p.k.trim(), ctx))}=${encodeURIComponent(renderPlain(p.v ?? '', ctx))}`,
    )
    .join('&');
  return `${url}${url.includes('?') ? '&' : '?'}${qs}`;
}

/** 按请求体格式转义占位符的值，避免 JSON 被引号/换行破坏 */
function escapeValue(text: string, format: HttpBodyFormat): string {
  if (format === 'json') return JSON.stringify(text).slice(1, -1);
  if (format === 'urlencoded') return encodeURIComponent(text);
  return text;
}

/** 渲染 {{字段名}} / {{字段别名}} / {{记录ID}}；未匹配的占位符原样保留 */
function renderTemplate(template: string, format: HttpBodyFormat, ctx: TemplateContext): string {
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (all, token: string) => {
    const key = token.trim();
    if (key in ctx.vars) return escapeValue(ctx.vars[key], format);
    let fieldId = '';
    if (key in ctx.fields) {
      fieldId = '';
    } else if (ctx.aliasToId[key]) {
      fieldId = ctx.aliasToId[key];
    } else {
      return all;
    }
    const raw = fieldId ? ctx.rawById[fieldId] : ctx.raw[key];
    if (raw !== undefined && raw !== null) {
      return escapeValue(JSON.stringify(raw), format);
    }
    const text = fieldId ? ctx.byId[fieldId] : ctx.fields[key];
    return text === undefined ? all : escapeValue(text, format);
  });
}

/**
 * 探测/补发都不要做：任何额外的 HTTP 请求都会让接收方把一次点击当成两次。
 * 这里只做纯本地的判定，最终只投递一次真实请求。
 */
function isSameOrigin(url: string): boolean {
  try {
    return new URL(url, window.location.href).origin === window.location.origin;
  } catch {
    return true;
  }
}

const SIMPLE_CONTENT_TYPES = ['text/plain', 'multipart/form-data', 'application/x-www-form-urlencoded'];

/**
 * 真实投递的发送窗口：同一按钮（表/记录/字段/地址/方法）在窗口内只投递一次。
 * 组件内的同步锁只能挡住同一个实例；重复挂载或重复事件时由这里兜住。
 */
const RESEND_WINDOW = 2000;
const lastSentAt = new Map<string, number>();

function claimSend(key: string): boolean {
  const now = Date.now();
  if (now - (lastSentAt.get(key) ?? 0) < RESEND_WINDOW) return false;
  lastSentAt.set(key, now);
  return true;
}

/** CORS 简单请求判定：简单请求不触发预检，CORS 模式下浏览器也一定会把请求投递出去 */
function isSimpleRequest(method: string, headers: Record<string, string>): boolean {
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') return false;
  return Object.entries(headers).every(([k, v]) => {
    const name = k.toLowerCase();
    if (name === 'content-type') {
      return SIMPLE_CONTENT_TYPES.includes(v.split(';')[0].trim().toLowerCase());
    }
    return name === 'accept' || name === 'accept-language' || name === 'content-language';
  });
}

/**
 * 按配置发送 HTTP 请求（对齐工作流「发送 HTTP 请求」节点）。
 *
 * 一次点击只投递一次：
 * - 同源 / 简单请求：直接 CORS 发一次；跨域简单请求即使读不到响应，请求也已送达（不回退补发）。
 * - 跨域且非简单请求（如 JSON 请求体）：浏览器会先发预检，目标未开放跨域时真实请求不会被投递。
 *   没有自定义请求头时直接用 no-cors 发一次（无预检）；配置了自定义请求头则只能走 CORS，
 *   失败时提示用户，绝不重发——重发就是"一次点击两条请求"的根因。
 */
async function sendRequest(
  cfg: ButtonHttpConfig,
  autoPayload: Record<string, unknown>,
  ctx: TemplateContext,
): Promise<TriggerResult> {
  const method = (cfg.method || 'POST').toUpperCase();
  const url = buildUrl(cfg.url.trim(), cfg.params, ctx);
  const headers: Record<string, string> = {};
  (cfg.headers ?? []).forEach((h) => {
    const key = (h.k ?? '').trim();
    if (key) headers[key] = renderPlain(h.v ?? '', ctx);
  });
  const customHeader = Object.keys(headers).some((k) => k.toLowerCase() !== 'content-type');

  let body: string | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    if (cfg.bodyMode === 'template') {
      const format = cfg.bodyFormat ?? 'json';
      body = renderTemplate(cfg.body ?? '', format, ctx);
      if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = CONTENT_TYPE[format];
    } else {
      body = JSON.stringify(autoPayload);
      if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/json';
    }
  }

  // 跨域且非简单请求：预检会拦住真实请求，未配置自定义头时改用 no-cors 只发一次
  const sameOrigin = isSameOrigin(url);
  const simple = isSimpleRequest(method, headers);
  if (!sameOrigin && !simple && !customHeader && (method === 'GET' || method === 'HEAD' || method === 'POST')) {
    // no-cors 只允许简单请求头，非简单 Content-Type 会被浏览器丢弃（转为 text/plain）
    const simpleHeaders: Record<string, string> = {};
    const ctKey = Object.keys(headers).find((k) => k.toLowerCase() === 'content-type');
    const ct = ctKey ? headers[ctKey].split(';')[0].trim().toLowerCase() : '';
    if (ct === 'text/plain' || ct === 'application/x-www-form-urlencoded') {
      simpleHeaders['Content-Type'] = headers[ctKey as string];
    }
    try {
      await fetch(url, { method, mode: 'no-cors', headers: simpleHeaders, body });
      return 'sent';
    } catch {
      return 'failed';
    }
  }

  if (!sameOrigin && !simple && customHeader) {
    console.info(
      '[RecordButton] 跨域且配置了自定义请求头：浏览器会先发一条预检 OPTIONS，业务请求本身仍只有 1 条；接收端若统计全部 HTTP 请求，请忽略 OPTIONS。',
    );
  }

  try {
    const res = await fetch(url, { method, headers, body });
    return res.ok ? 'ok' : 'failed';
  } catch {
    // 跨域简单请求读不到响应不代表没发出去，请求已送达；同源失败才是真的发不出去
    return !sameOrigin && simple ? 'sent' : 'failed';
  }
}

interface RecordPayload {
  /** 字段名 → 展示文本 */
  fields: Record<string, string>;
  /** 字段名 → 原始结构（仅人员/附件类字段） */
  raw: Record<string, unknown>;
  /** 字段 id → 展示文本（模板用别名引用时需要） */
  byId: Record<string, string>;
  /** 字段 id → 原始结构 */
  rawById: Record<string, unknown>;
}

/** 附件字段：在原始结构（name/size/type/token）上追加临时下载链接，拿不到链接时留空字符串 */
async function withAttachmentUrls(
  tableId: string,
  recordId: string,
  fieldId: string,
  value: unknown,
): Promise<unknown> {
  const items = Array.isArray(value) ? value : [value];
  const tokens = items.map((it: any) => String(it?.token ?? '')).filter(Boolean);
  let urls: string[] = [];
  if (tokens.length) {
    try {
      const table: any = await getTableCached(tableId);
      urls = await withTimeout(
        Promise.resolve(table.getCellAttachmentUrls(tokens, fieldId, recordId)),
        METADATA_TIMEOUT,
        'getCellAttachmentUrls',
      );
    } catch {
      urls = [];
    }
  }
  return items.map((it: any, i: number) =>
    it && typeof it === 'object' ? { ...it, url: urls[i] ?? '' } : it,
  );
}

/**
 * 读取本记录的值：`fields` 为「字段名 → 文本」；人员/附件类字段另外在 `raw` 里透传原始结构。
 * 按钮字段本身没有值，跳过。读取失败不阻塞触发，退化为只发送记录标识，由自动化侧按 recordId 自行查找。
 */
async function collectRecordPayload(tableId: string, recordId: string): Promise<RecordPayload> {
  const fields: Record<string, string> = {};
  const raw: Record<string, unknown> = {};
  const byId: Record<string, string> = {};
  const rawById: Record<string, unknown> = {};
  try {
    const [metas, record] = await Promise.all([
      listFieldsCached(tableId),
      getRecordById(tableId, recordId),
    ]);
    const cells = record.fields ?? {};
    for (const meta of metas) {
      if (meta.isButton || meta.type === BUTTON_TYPE) continue;
      const value = cells[meta.id];
      const text = formatCellValue(value, meta);
      fields[meta.name] = text;
      byId[meta.id] = text;
      if (RAW_KEEP_TYPES.has(meta.type) && value !== null && value !== undefined) {
        const kept =
          meta.type === FT.Attachment
            ? await withAttachmentUrls(tableId, recordId, meta.id, value)
            : value;
        raw[meta.name] = kept;
        rawById[meta.id] = kept;
      }
    }
  } catch (e) {
    console.warn('[RecordButton] 读取记录字段失败，仅发送记录标识:', e);
  }
  return { fields, raw, byId, rawById };
}

interface Props {
  tableId?: string;
  /** 记录 id（新增态还没有记录，无法执行按钮动作） */
  recordId?: string;
  field: FieldMetaLite;
  /** 按钮文案：优先用配置里的展示别名 */
  title?: string;
  /** 按钮动作配置（配置在「字段配置」的按钮动作弹窗） */
  http?: ButtonHttpConfig;
  /** 展示别名映射（字段 id → 别名），模板里用 {{别名}} 引用字段时需要 */
  fieldLabels?: Record<string, string>;
  /** 当前记录（用于禁用条件实时求值） */
  record?: RecordRow | null;
  /** 全部字段元信息（用于把单元格值转成展示文本后比较） */
  fields?: FieldMetaLite[];
  /** 请求成功投递后回调：上层据此轮询记录，等审批流回写字段后自动刷新 */
  onTriggered?: (recordId: string) => void;
}

export function RecordButton({
  tableId,
  recordId,
  field,
  title,
  http,
  fieldLabels,
  record,
  fields,
  onTriggered,
}: Props) {
  const text = title || field.buttonTitle || field.name || '按钮';
  const bg = buttonColor(field.buttonColor);
  const [busy, setBusy] = useState(false);
  /** 同步防重入：state 更新是异步的，快速双击会在 busy 生效前再次进入 */
  const firingRef = useRef(false);

  // 提前取好 viewId，缩短点击后的等待
  useEffect(() => {
    if (tableId) void firstViewId(tableId);
  }, [tableId]);

  const fireRequest = async (cfg: ButtonHttpConfig): Promise<boolean> => {
    const viewId = tableId ? await firstViewId(tableId) : '';
    const payload: RecordPayload =
      tableId && recordId
        ? await collectRecordPayload(tableId, recordId)
        : { fields: {}, raw: {}, byId: {}, rawById: {} };
    const autoPayload = {
      plugin: 'base-table-view',
      event: 'button.click',
      requestId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      baseToken: getBaseToken(),
      tableId,
      viewId,
      recordId,
      fieldId: field.id,
      buttonTitle: text,
      timestamp: new Date().toISOString(),
      fields: payload.fields,
      raw: payload.raw,
    };
    const aliasToId: Record<string, string> = {};
    Object.entries(fieldLabels ?? {}).forEach(([id, alias]) => {
      if (alias) aliasToId[alias] = id;
    });
    const sendKey = [tableId ?? '', recordId ?? '', field.id, cfg.method ?? 'POST', cfg.url.trim()].join('|');
    if (!claimSend(sendKey)) {
      console.warn('[RecordButton] 2 秒内重复触发同一按钮，已忽略本次投递');
      return true;
    }
    console.info('[RecordButton] 投递 1 条请求', {
      requestId: autoPayload.requestId,
      method: (cfg.method || 'POST').toUpperCase(),
      url: cfg.url.trim(),
    });
    const result = await sendRequest(cfg, autoPayload, {
      ...payload,
      aliasToId,
      // 内置变量：Params / Headers / 请求体模板里都可引用当前记录 id
      vars: { 记录ID: recordId ?? '', recordId: recordId ?? '' },
    });
    if (result === 'ok') {
      Toast.success('已发送请求');
      if (recordId) onTriggered?.(recordId);
      return true;
    }
    if (result === 'sent') {
      Toast.info('已发送请求');
      if (recordId) onTriggered?.(recordId);
      return true;
    }
    Toast.error('按钮触发失败：无法访问该请求地址，请检查地址与跨域设置');
    return false;
  };

  const handleClick = async () => {
    // 同步加锁：确认框打开期间或请求进行中的重复点击直接忽略，保证一次操作只发一条请求
    if (firingRef.current) return;
    firingRef.current = true;
    try {
      if (!tableId) {
        Toast.warning('尚未配置数据表，无法执行按钮动作');
        return;
      }
      if (!recordId) {
        Toast.info('请先保存记录，保存后即可点击按钮执行');
        return;
      }

      // 开启「点击前二次确认」时先弹确认框，取消则不发请求
      if (http && http.url.trim() && http.confirmBeforeSend) {
        const ok = await confirmSend(http.confirmText);
        if (!ok) return;
      }

      setBusy(true);
      if (http && http.url.trim()) {
        await fireRequest(http);
        return;
      }
      Toast.warning('该按钮尚未配置动作，请在配置页「3. 字段配置」中点击「配置」后使用');
    } catch (e) {
      // 任何异常都只在本组件内消化，避免冒泡到宿主容器导致整页渲染失败
      console.error('[RecordButton] 按钮执行异常:', e);
      Toast.error('按钮执行出现异常，请检查按钮动作配置（详见控制台日志）');
    } finally {
      setBusy(false);
      firingRef.current = false;
    }
  };

  // 只有已保存的记录才有真实 record ID；新增态由 RecordForm 传 undefined，此时禁用按钮
  const locked = !recordId;
  const fieldById = useMemo(() => new Map((fields ?? []).map((f) => [f.id, f])), [fields]);
  // 禁用条件按当前记录实时求值：命中任意一条即置灰
  const hitRule = useMemo(
    () => (http?.disableRules ?? []).some((r) => ruleHit(r, record?.fields ?? {}, fieldById)),
    [http?.disableRules, record?.fields, fieldById],
  );
  const blocked = locked || hitRule;
  // 无 recordId 时沿用原有提示语；命中禁用条件时用配置的提示语，未填则兜底
  const tip = locked
    ? '记录保存后可点击（未保存时没有记录 ID）'
    : hitRule
      ? http?.disableHint?.trim() || '当前状态不可点击'
      : '';

  const inner = (
    <span style={{ display: 'inline-flex' }}>
      <Button
        className="record-button"
        theme="solid"
        disabled={blocked}
        loading={busy}
        style={blocked ? undefined : { background: bg, borderColor: bg, color: '#fff' }}
        onClick={() => void handleClick()}
      >
        {text}
      </Button>
    </span>
  );

  // 无受限原因（tip 为空）时不挂 Tooltip：Semi 对空内容仍会弹出空气泡
  return tip ? (
    <Tooltip content={tip} position="top">
      {inner}
    </Tooltip>
  ) : (
    inner
  );
}
