import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Select } from '@douyinfe/semi-ui';
import type { FilterItem } from '../../types';
import { listLinkCandidates, type LinkCandidate } from '../../services/recordService';

interface Props {
  /** 关联表 id */
  tableId: string;
  value: string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
  /** 单选模式：用于「合同」这类单值关联字段 */
  single?: boolean;
  /** 配置的搜索字段（如合同编号）：按这些字段远程搜索，并展示编号以区分重名 */
  searchFieldIds?: string[];
  /** 级联筛选条件：由本行依赖字段决定候选范围 */
  filterItems?: FilterItem[];
  /** 固定候选记录 id（如客户档案反向关联的地址/联系人）；提供后不再远程搜索 */
  recordIds?: string[];
  /** 草稿记录（提交时才落库）：作为可选项展示，值为临时 id */
  drafts?: Array<{ value: string; label: string }>;
  /** 提供后在下方展示「新建」入口 */
  onCreate?: () => void;
  createText?: string;
  createDisabled?: boolean;
  /** 自定义占位文案（如候选为空时提示可新建） */
  placeholder?: string;
}

const SEARCH_DEBOUNCE = 300;
const OPTION_LIMIT = 50;
/** 关联记录取不到首列文本时的展示占位，任何情况下都不向用户暴露记录 ID */
const FALLBACK_LABEL = '未命名记录';

/** 下拉项与已选标签的展示文本：名称重名时拼上搜索字段值（如合同编号）区分 */
function labelOf(c: LinkCandidate): string {
  const name = c.name || FALLBACK_LABEL;
  return c.hint ? `${name}（${c.hint}）` : name;
}

/**
 * 关联字段编辑器：候选记录取自关联表首列，支持远程搜索。
 * 已选记录即使不在当前候选里也会保留标题，避免编辑态回显丢失。
 */
export function LinkFieldSelect({
  tableId,
  value,
  onChange,
  disabled,
  single,
  searchFieldIds,
  filterItems,
  recordIds,
  drafts,
  onCreate,
  createText = '新建',
  createDisabled,
  placeholder,
}: Props) {
  const [candidates, setCandidates] = useState<LinkCandidate[]>([]);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const alive = useRef(true);
  /** 请求序号：级联条件快速变化时丢弃过期响应，避免旧候选覆盖新候选 */
  const seq = useRef(0);

  /** 候选与已知标题一起更新：搜索结果被替换后，已选项仍能显示标题 */
  const updateCandidates = (list: LinkCandidate[]) => {
    setCandidates(list);
    setLabels((prev) => {
      const next = { ...prev };
      list.forEach((c) => {
        next[c.id] = labelOf(c);
      });
      return next;
    });
  };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, []);

  const searchKey = (searchFieldIds ?? []).join(',');
  const filterKey = JSON.stringify(filterItems ?? []);
  const recordKey = (recordIds ?? []).join(',');
  /** 固定候选模式：只展示传入的记录，不发起远程搜索 */
  const fixed = recordIds !== undefined;

  // 打开表单 / 级联条件变化 / 固定候选变化：重新拉候选
  useEffect(() => {
    if (!tableId) return;
    let active = true;
    const mySeq = ++seq.current;
    setLoading(true);
    const request = fixed
      ? listLinkCandidates(tableId, { recordIds: recordIds ?? [], searchFieldIds })
      : listLinkCandidates(tableId, { limit: OPTION_LIMIT, searchFieldIds, filterItems });
    request
      .then((list) => {
        if (active && alive.current && mySeq === seq.current) updateCandidates(list);
      })
      .catch(() => undefined)
      .finally(() => {
        if (active && mySeq === seq.current) setLoading(false);
      });
    return () => {
      active = false;
    };
    // searchFieldIds / filterItems 用字符串化后的 key 作为依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tableId, searchKey, filterKey, recordKey, fixed]);

  // 已选记录标题回显：值来源可能是编辑态、草稿或前一次打开的表单
  const selectedKey = value.join(',');
  const draftKey = (drafts ?? []).map((d) => d.value).join(',');
  useEffect(() => {
    if (!tableId) return;
    const known = new Set(candidates.map((c) => c.id));
    const draftSet = new Set((drafts ?? []).map((d) => d.value));
    const missing = selectedKey
      ? selectedKey
          .split(',')
          .filter((id) => id && !known.has(id) && !labels[id] && !draftSet.has(id))
      : [];
    if (!missing.length) return;
    let active = true;
    listLinkCandidates(tableId, { recordIds: missing, searchFieldIds })
      .then((list) => {
        if (!active || !alive.current || !list.length) return;
        setLabels((prev) => {
          const next = { ...prev };
          list.forEach((c) => {
            next[c.id] = labelOf(c);
          });
          return next;
        });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
    // candidates / labels 仅用于跳过已缓存项，变化时无需重新拉取已选标题
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tableId, selectedKey, draftKey]);

  const options = useMemo(() => {
    const map = new Map<string, string>();
    candidates.forEach((c) => map.set(c.id, labelOf(c)));
    // 草稿记录始终保留：远程搜索结果替换候选后，已新建待保存的记录不能丢了
    (drafts ?? []).forEach((d) => map.set(d.value, d.label));
    Object.entries(labels).forEach(([id, name]) => {
      if (!map.has(id)) map.set(id, name || FALLBACK_LABEL);
    });
    value.forEach((id) => {
      if (!map.has(id)) map.set(id, FALLBACK_LABEL);
    });
    return Array.from(map, ([id, name]) => ({ value: id, label: name }));
  }, [candidates, labels, value, drafts]);

  const handleSearch = (keyword: string) => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const mySeq = ++seq.current;
      setLoading(true);
      listLinkCandidates(tableId, { keyword, limit: OPTION_LIMIT, searchFieldIds, filterItems })
        .then((list) => {
          if (alive.current && mySeq === seq.current) updateCandidates(list);
        })
        .catch(() => undefined)
        .finally(() => {
          if (alive.current && mySeq === seq.current) setLoading(false);
        });
    }, SEARCH_DEBOUNCE);
  };

  return (
    <div className="link-select-wrap">
      <Select
        multiple={!single}
        remote={!fixed}
        filter
        showClear
        maxTagCount={single ? undefined : 4}
        style={{ width: '100%' }}
        disabled={disabled}
        loading={loading}
        value={single ? value[0] ?? '' : value}
        placeholder={placeholder ?? (fixed ? '请选择' : '搜索并选择关联记录')}
        optionList={options}
        onSearch={fixed ? undefined : handleSearch}
        onChange={(v) => {
          if (single) onChange(v === undefined || v === null || v === '' ? [] : [String(v)]);
          else onChange(Array.isArray(v) ? v.map(String) : []);
        }}
      />
      {onCreate ? (
        <div className="link-create-row">
          <Button
            theme="borderless"
            size="small"
            disabled={disabled || createDisabled}
            onClick={onCreate}
          >
            + {createText}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
