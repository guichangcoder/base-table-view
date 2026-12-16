/** 请求参数 / 请求头的键值对 */
export interface HttpPair {
  k: string;
  v: string;
}

/**
 * 请求体内容格式。
 * 浏览器无法手写 multipart/form-data 的 boundary，故只提供 JSON、表单编码、纯文本三种。
 */
export type HttpBodyFormat = 'json' | 'urlencoded' | 'text';

/** 按钮禁用条件：按当前记录求值，命中任一条件即不可点击 */
export interface ButtonDisableRule {
  fieldId: string;
  operator: 'contains' | 'is' | 'isNotEmpty' | 'isGreater' | 'isLess';
  value: string;
}

/**
 * 按钮字段的 HTTP 请求配置，对齐数据表工作流「发送 HTTP 请求」节点：
 * 请求方法 + 请求地址 + 请求参数 + 请求头 + 请求体。
 */
export interface ButtonHttpConfig {
  /** 请求方法：POST / GET / PUT / PATCH / DELETE */
  method: string;
  /** 请求地址 */
  url: string;
  /** 请求参数（拼接到 URL 上），值支持 {{记录ID}} / {{字段名}} 占位符 */
  params?: HttpPair[];
  /** 请求头，值支持 {{记录ID}} / {{字段名}} 占位符 */
  headers?: HttpPair[];
  /**
   * 请求体：auto = 自动全集（fields + raw，与旧版一致）；
   * template = 自定义模板，可用 {{字段名}} / {{字段别名}} 引用本条记录的值。
   */
  bodyMode: 'auto' | 'template';
  /** 模板内容格式，决定 Content-Type */
  bodyFormat?: HttpBodyFormat;
  /** 自定义模板内容（bodyMode = template 时生效） */
  body?: string;
  /** 禁用条件：命中任一条件时按钮置灰不可点击（按当前记录实时求值） */
  disableRules?: ButtonDisableRule[];
  /** 禁用提示语，未填时前端兜底「当前状态不可点击」 */
  disableHint?: string;
  /** 点击前是否二次确认，默认关闭 */
  confirmBeforeSend?: boolean;
  /** 二次确认文案，未填时前端兜底「确认发送该请求？」 */
  confirmText?: string;
}

/** 字段强调样式 */
export interface EmphasisStyle {
  bold?: boolean;
  /** 字体颜色，CSS color */
  color?: string;
  /** 区块底色高亮，CSS color */
  highlight?: string;
}

/** 单字段配置（只存用户决策，不存字段名/类型，满足 10240 字节瘦身契约） */
export interface FieldConfig {
  fieldId: string;
  visible: boolean;
  required?: boolean;
  readonly?: boolean;
  /** 展示用别名，留空则用字段原名 */
  label?: string;
  emphasis?: EmphasisStyle;
  /**
   * 是否按「按钮」渲染。undefined = 自动识别，true/false = 用户手动指定。
   * 数据表里的按钮字段由宿主返回的元信息可能不带可识别类型，手动指定是保底开关。
   */
  asButton?: boolean;
  /**
   * 按钮字段的动作配置：点击后按该配置发送 HTTP 请求
   * （对齐工作流「发送 HTTP 请求」节点；旧版的 webhookUrl 读取时会自动升级成 POST + 自动全集）。
   */
  http?: ButtonHttpConfig;
  /** 日期字段显示精度：date = 仅年月日；datetime = 年月日 时:分；未配置保持原「零点省略时分」 */
  dateDisplay?: 'date' | 'datetime';
  /** 字段级条件规则：来源字段命中条件时，本字段的显隐 / 必填按规则变化 */
  condition?: FieldCondition;
}

/** 字段条件运算符 */
export type CondOp = 'is' | 'isNot' | 'contains' | 'notContains' | 'isEmpty' | 'isNotEmpty';

/**
 * 字段级条件规则（单条件）：来源字段满足条件时，本字段按 hide / require 生效。
 * - hide 维度：命中 → 隐藏；未命中 → 显示；
 * - require 维度：命中 → 必填；未命中 → 按静态 required；
 * 未配置的维度沿用静态配置。隐藏字段提交时不写入，编辑态库中原值保留。
 */
export interface FieldCondition {
  /** 来源字段 id（与本字段同表；子表场景为同一子表行的字段） */
  fieldId: string;
  op: CondOp;
  /** 比较值：选项类存选项名称，文本 / 数字存原文；isEmpty / isNotEmpty 忽略该值 */
  value?: string;
  /** 命中时隐藏（false = 命中时显示，即未命中时隐藏） */
  hide?: boolean;
  /** 命中时必填（false = 命中时改为非必填，覆盖静态 required） */
  require?: boolean;
}

/** 分组配置 */
export interface GroupConfig {
  id: string;
  name: string;
  /** 区块主题色（左侧色条 + 浅底色） */
  color: string;
  columns: 1 | 2 | 3;
  collapsed?: boolean;
  fieldIds: string[];
}

/** 关联字段纵向展开配置 */
export interface LinkDisplayConfig {
  fieldId: string;
  /** 关联目标表 id */
  tableId: string;
  /** 展示的目标表字段 */
  displayFieldIds: string[];
  /** 远程搜索参与匹配的目标表字段（如合同编号）；为空时按第一列搜索 */
  searchFieldIds?: string[];
  /** 最多展开行数 */
  maxRows: number;
}

/**
 * 单据字段来源：
 * - main：主表当前记录（含带出值）
 * - hop1：主表关联的合同记录
 * - hop2：合同关联的客户记录
 */
export type DocSource = 'main' | 'hop1' | 'hop2';

/** 单个目标字段的带出配置；from 为空串表示该字段不带出 */
export interface DocMapItem {
  /** 目标字段 id */
  to: string;
  /** 来源 */
  src: DocSource;
  /** 来源字段 id（空串 = 不带出） */
  from?: string;
  /**
   * 选项值映射：来源选项名 → 目标选项名（跨表选项 id 不同，故按名称存储，运行时再匹配目标选项 id）。
   * 仅对「单选 / 多选 → 单选 / 多选」生效；未命中的来源值按原同名匹配处理。
   */
  valueMap?: Array<{ from: string; to: string }>;
}

/** 目标字段 → 来源字段 的映射（缺省按同名字段自动匹配默认来源） */
export interface DocMapping {
  items: DocMapItem[];
}

/** 单张子表配置 */
export interface DocSubConfig {
  /** 子表 id */
  tableId: string;
  /** 子表上指向主表的关联字段 */
  linkFieldId: string;
  /** 子表必填字段 */
  required?: string[];
  /** 子表目标字段 → 来源字段 映射 */
  mapping?: DocMapping;
  /** 子表关联字段的搜索字段：字段 id → 目标表搜索字段 id（如客户编号） */
  linkSearchFields?: Record<string, string[]>;
  /** 子表字段展示顺序（字段 id 列表，未列出的字段按默认顺序追加） */
  fieldOrder?: string[];
  /** 子表隐藏字段 id（表单与浏览详情都不展示） */
  hiddenFieldIds?: string[];
  /** 子表字段级条件规则：目标字段 id → 规则（来源字段取同一子表行的值） */
  fieldConditions?: Record<string, FieldCondition>;
}

/**
 * 人员字段候选来源规则：
 * 选项取自「其他数据表的某个人员字段」，可按关联字段条件筛选
 * （如只取当前客户下的负责人）。
 */
export interface UserFieldRule {
  /** 规则所在表：主表即 config.tableId，子表为子表 id */
  tableId: string;
  /** 本表人员字段 id */
  fieldId: string;
  /** 选项来源表 id */
  sourceTableId: string;
  /** 来源表上的人员字段 id */
  sourceFieldId: string;
  /** 条件：来源表上的关联字段 id（为空表示不筛选） */
  filterFieldId?: string;
  /** 条件值来源字段 id：本表（子表行 / 主表行）上的关联字段 */
  filterValueFieldId?: string;
  /** 条件值取值位置：row=当前行，main=主表行（子表规则取主表值） */
  valueScope?: 'row' | 'main';
}

/** 级联关联字段的新建策略：草稿模式，提交单据时统一落库 */
export interface LinkRuleCreate {
  /** 是否允许在表单内新建候选记录 */
  enabled: boolean;
  /** 新建弹窗展示的目标表字段 id（勾选关键字段） */
  fieldIds: string[];
  /** 新建弹窗必填字段 id（提交时逐项校验） */
  requiredFieldIds?: string[];
  /** 创建时自动把依赖值写入目标表关联字段，如 所属客户 ← 客户名称 */
  preset?: Array<{ to: string; fromDependency: true }>;
}

/**
 * 级联关联规则：本表关联字段的候选项由本行依赖字段决定。
 * 例：子表「联系人」只能选择「客户名称」关联到的联系人。
 */
export interface LinkRule {
  /** 规则所在表 id（子表 tableId） */
  tableId: string;
  /** 本表关联字段 id：联系人 / 地址 */
  fieldId: string;
  /** 依赖字段 id：本行客户名称（须为关联字段） */
  dependsOn: string;
  /** 候选表上用于匹配依赖的关联字段 id：联系人.所属客户 */
  filterFieldId: string;
  /** 新建策略（草稿模式） */
  create?: LinkRuleCreate;
}

/**
 * 关联记录取值规则：字段值从「客户档案上反向关联的记录」中选择。
 * 例：子表「客户地址」从客户档案的地址关联字段中单选；
 * 文本字段「项目对接人」从客户档案的联系人关联字段中选姓名。
 */
export interface RelatedPickRule {
  /** 规则所在表：主表为 config.tableId，子表为子表 id */
  tableId: string;
  /** 本表字段 id（文本或关联字段）；字段为关联字段时走「直连模式」 */
  fieldId: string;
  /**
   * 旧链路：客户档案上指向候选记录表的反向关联字段 id。
   * 留空表示直连模式——本表触发字段本身是关联字段，选中记录即从该记录带出字段。
   */
  sourceFieldId?: string;
  /** 来源记录所在数据表 id：直连模式 = 触发字段的 linkTableId；旧链路 = sourceFieldId 的 linkTableId */
  sourceTableId: string;
  /**
   * 正向收窄的归属关联字段 id：候选表（sourceTableId）上指向「客户档案」的关联字段（如「所属客户」）。
   * 运行时据此按当前客户 id 反查候选，把可选范围收窄到当前客户关联的记录。
   * 留空时由自动识别按 linkTableId==客户表id 推导。
   */
  matchFieldId?: string;
  /** 新建记录时写入的「目标表指向客户档案」的关联字段 id */
  backLinkFieldId?: string;
  /** 新建弹窗可由管理员勾选的字段 id */
  createFieldIds?: string[];
  /** 新建弹窗必填字段 id（提交时逐项校验，未勾选为可填字段也会展示） */
  requiredFieldIds?: string[];
  /** 是否允许在表单内新建候选记录 */
  allowCreate?: boolean;
  /**
   * 选中已有记录后自动带出的字段映射：来源记录字段 from → 单据字段 to。
   * 带出后可在单据上修改；改动则提交单据时覆盖写回来源记录对应字段。
   * to 为规则所在表的字段 id：主表规则写主表字段，子表规则写该子表行的字段。
   */
  inheritFields?: Array<{ to: string; from: string }>;
}

/**
 * 主子表单据（如「项目立项单」）新增页配置。
 * 合同字段按映射自动带出到主表并置只读；可配置多张子表，各自指定带出字段与来源。
 */
export interface DocConfig {
  enabled: boolean;
  /** 单据名称，作为新增页标题与入口按钮文案 */
  name?: string;
  /** 主表上指向合同表的关联字段：选中合同后据此带出字段 */
  contractFieldId?: string;
  /** 合同表上指向客户表的关联字段：客户信息取自该关联记录 */
  customerFieldId?: string;
  /** 合同/客户 → 主表 字段映射 */
  main?: DocMapping;
  /** 子表列表（可多张） */
  subs: DocSubConfig[];
  /** 级联关联规则（子表关联字段按本行依赖字段过滤候选、支持内联新建） */
  linkRules?: LinkRule[];
  /** 人员字段候选来源规则（主表 / 子表） */
  userRules?: UserFieldRule[];
  /** 关联记录取值规则（从客户档案反向关联的地址 / 联系人中选择，支持新建） */
  relatedPickRules?: RelatedPickRule[];
  /** 组合推断规则（如：合同产品线 + 模组 → 产品系列） */
  inferRules?: DocInferRule[];
}

/**
 * 组合推断内置规则行：键（合同产品线）→ 结果值（项目管理产品选项）+ 开发变体。
 * 规则直接维护在插件后台，新建/编辑单据时无需读取数据表。
 */
export interface DocInferRow {
  /** 键：来源字段内容（如合同产品线「U8-C」） */
  key: string;
  /** 结果：目标字段的选项名称（如「U8C」） */
  value: string;
  /** 开发变体标记（如「有 / 无」）；不填则不参与后缀判断 */
  variant?: string;
}

/**
 * 组合推断规则：目标字段由「主键来源字段」查内置规则行得到一个基础值，
 * 再由「后缀来源字段」是否含触发值，决定是否追加后缀（如 (开发)）。
 * 例：目标=产品系列，主键=合同产品线，后缀来源=模组（含「开发费」），规则=内置产品线对照表。
 */
export interface DocInferRule {
  /** 目标表 id（主表 = config.tableId） */
  tableId: string;
  /** 目标字段 id（单选） */
  fieldId: string;
  /** 主键来源层级与字段（产品线） */
  keySrc: DocSource;
  keyFieldId: string;
  /** 后缀来源层级与字段（模组，多选）；不配置则不判断后缀 */
  suffixSrc?: DocSource;
  suffixFieldId?: string;
  /** 触发值（如「开发费」）与追加的后缀文本（如「(开发)」） */
  suffixTrigger?: string;
  suffixText?: string;
  /** 内置规则行（键 / 结果值 / 开发变体），按顺序匹配，重复键取第一条 */
  ruleRows: DocInferRow[];
  /** 变体列中视为「有开发变体」的值，默认「有」 */
  ruleVariantYes?: string;
  /** 键在规则里查不到时的展示文本，默认「待映射」 */
  missText?: string;
}

/** 持久化根对象（customConfig） */
export interface PluginData {
  version: number;
  /** 配置所属多维表格 token（应用模式契约 3） */
  baseToken?: string;
  /** 配置所属多维表格 id，读取侧据此丢弃别的 base 串入的配置 */
  baseId?: string;
  /** 主表 id */
  tableId?: string;
  groups: GroupConfig[];
  fields: FieldConfig[];
  /** 允许前端筛选的字段 */
  filterFieldIds: string[];
  /** 允许关键词搜索的字段（一期：文本类） */
  searchFieldIds: string[];
  links: LinkDisplayConfig[];
  /** 主子表单据新增配置（未启用时不落盘） */
  doc?: DocConfig;
}

export const CONFIG_VERSION = 1;

export function emptyConfig(): PluginData {
  return {
    version: CONFIG_VERSION,
    groups: [],
    fields: [],
    filterFieldIds: [],
    searchFieldIds: [],
    links: [],
  };
}

/** 展平后的可展示字段（含元信息，运行时从 Base 元信息还原，不落盘） */
export interface FieldMetaLite {
  id: string;
  name: string;
  type: number;
  options?: Array<{ id: string; name: string }>;
  /** 关联字段指向的表 id */
  linkTableId?: string;
  /** 是否主字段（浏览态据此取记录标题，避免额外的 base 级调用） */
  isPrimary?: boolean;
  /** 是否可编辑 */
  editable: boolean;
  /** 是否只读类型 */
  readonlyType: boolean;
  /** 是否结构不支持 */
  unsupported?: boolean;
  /** 是否「按钮」类型字段：前端渲染成可点击按钮，点击执行数据表内的按钮动作 */
  isButton?: boolean;
  /** 按钮文案（字段 property.title） */
  buttonTitle?: string;
  /** 按钮配色索引（字段 property.color） */
  buttonColor?: number;
}

export interface TableMetaLite {
  id: string;
  name: string;
}

export interface RecordRow {
  recordId: string;
  fields: Record<string, unknown>;
  /**
   * 只读展示侧信道：仅存放「宿主按展示文本返回」的字段值（当前为人员类字段的姓名）。
   * 不覆盖 fields，写入/编辑仍以 fields 里的原始值为准。展示时用 displayCell() 取值。
   */
  display?: Record<string, unknown>;
}

export interface LoadedRecordPage {
  records: RecordRow[];
  /** getRecordsByPage 的 pageToken 为数字 */
  pageToken?: number;
  hasMore: boolean;
  total?: number;
}

/** 筛选条件（前端态） */
export interface FilterItem {
  fieldId: string;
  operator: 'contains' | 'is' | 'isNotEmpty' | 'isGreater' | 'isLess';
  value: string;
}