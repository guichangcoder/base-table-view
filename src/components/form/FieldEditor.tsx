import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import {
  Button,
  DatePicker,
  Input,
  InputNumber,
  Modal,
  Select,
  Switch,
  Tag,
  Toast,
} from '@douyinfe/semi-ui';
import { FieldType } from '@lark-base-open/js-sdk';
import type { FieldMetaLite, UserFieldRule } from '../../types';
import {
  getAttachmentUrl,
  uploadAttachments,
  type SelectOptionLite,
} from '../../services/baseService';
import {
  listUserCandidatesBySource,
  type UserCandidate,
} from '../../services/recordService';
import type { AttachmentValue, FormValue } from '../../utils/valueConverter';
import { typeLabel } from '../config/FieldSection';
import { LinkFieldSelect } from './LinkFieldSelect';

const FT = FieldType as any;

interface Props {
  field: FieldMetaLite;
  value: FormValue;
  onChange: (v: FormValue) => void;
  /** 单选/多选的可选选项（原生选项优先） */
  options?: SelectOptionLite[];
  /** 人员字段候选值 */
  userOptions?: UserCandidate[];
  /** 人员字段候选来源规则（引用其他表的人员字段，可带条件筛选） */
  userRule?: UserFieldRule;
  /** 人员来源规则的筛选值（本行对应关联字段的记录 id） */
  ruleValue?: string;
  /** 关联字段的目标表 id */
  linkTableId?: string;
  /** 当前记录 id（已保存记录的附件预览换取地址时使用） */
  recordId?: string;
  /** 关联字段的搜索字段（如合同编号）：按这些字段远程搜索关联记录 */
  linkSearchFieldIds?: string[];
  /** 展示用字段名（配置了自定义标签时优先） */
  label?: string;
  /** 取不到关联表等场景下的兜底展示文本 */
  fallbackText?: string;
}

/** 人员字段：候选项引用其他数据表的人员字段，并按条件筛选 */
function UserSourceSelect({
  rule,
  ruleValue,
  value,
  onChange,
  fallbackOptions,
}: {
  rule: UserFieldRule;
  ruleValue?: string;
  value: string[];
  onChange: (ids: string[]) => void;
  fallbackOptions: UserCandidate[];
}) {
  const [list, setList] = useState<UserCandidate[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    listUserCandidatesBySource(
      rule.sourceTableId,
      rule.sourceFieldId,
      rule.filterFieldId,
      ruleValue,
    )
      .then((users) => {
        if (alive) setList(users);
      })
      .catch(() => {
        if (alive) setList([]);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [rule.sourceTableId, rule.sourceFieldId, rule.filterFieldId, ruleValue]);

  // 已选值可能不在当前候选里（换条件/历史值）：用本表人员候选补名字，仍取不到则只保留选项不展示 id
  const labelOf = (id: string): string =>
    list.find((u) => u.id === id)?.name ??
    fallbackOptions.find((u) => u.id === id)?.name ??
    '已选人员';
  const optionList = [
    ...list.map((u) => ({ label: u.name, value: u.id })),
    ...value
      .filter((id) => !list.some((u) => u.id === id))
      .map((id) => ({ label: labelOf(id), value: id })),
  ];

  return (
    <Select
      multiple
      value={value}
      placeholder={
        loading
          ? '正在读取人员候选…'
          : optionList.length
            ? '请选择人员（来源：其他数据表）'
            : '暂无可选人员，请检查人员来源配置'
      }
      filter
      maxTagCount={4}
      style={{ width: '100%' }}
      optionList={optionList}
      onChange={(val) => onChange(Array.isArray(val) ? val.map(String) : [])}
    />
  );
}

/** 单个字段的录入控件：新增/编辑表单与单据表单共用 */
export function FieldEditor({
  field,
  value,
  onChange,
  options = [],
  userOptions = [],
  userRule,
  ruleValue,
  linkTableId,
  recordId,
  linkSearchFieldIds,
  label,
  fallbackText,
}: Props) {
  const v = value;
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  /** 附件预览弹窗：url 为本地 blob 或宿主换取的可访问地址 */
  const [preview, setPreview] = useState<{ name: string; url: string; type: string } | null>(
    null,
  );
  const [previewingToken, setPreviewingToken] = useState('');

  /** 预览单个附件：新上传文件直接用本地地址，已保存附件向宿主换取地址 */
  const openPreview = async (a: AttachmentValue) => {
    let url = a.url ?? '';
    if (!url) {
      try {
        setPreviewingToken(a.token);
        url = await getAttachmentUrl(
          a.token,
          a.permission?.fieldId ?? field.id,
          a.permission?.recordId ?? recordId,
        );
      } catch (err) {
        Toast.error(`附件预览失败：${String((err as Error)?.message ?? err)}`);
        return;
      } finally {
        setPreviewingToken('');
      }
    }
    if (!url) {
      Toast.error('未获取到附件地址');
      return;
    }
    setPreview({ name: a.name || '附件预览', url, type: a.type ?? '' });
  };

  /** 移除附件；本地 blob 地址随之释放 */
  const removeAttachment = (list: AttachmentValue[], token: string) => {
    const target = list.find((x) => x.token === token);
    if (target?.url?.startsWith('blob:') && typeof URL !== 'undefined') {
      URL.revokeObjectURL(target.url);
    }
    onChange(list.filter((x) => x.token !== token));
  };

  /** 上传附件：先上传取 token，再并入当前附件列表 */
  const onPickFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (!files.length) return;
    const current = Array.isArray(v)
      ? (v as AttachmentValue[]).filter((a) => !!a && !!a.token)
      : [];
    setUploading(true);
    try {
      const uploaded = await uploadAttachments(files);
      if (uploaded.length) onChange([...current, ...uploaded]);
    } catch (err) {
      Toast.error(`附件上传失败：${String((err as Error)?.message ?? err)}`);
    } finally {
      setUploading(false);
    }
  };

  switch (field.type) {
    case FT.Text:
      return (
        <Input
          value={String(v ?? '')}
          placeholder={`请输入${label || field.name}`}
          onChange={(val) => onChange(val)}
        />
      );
    case FT.Phone:
    case FT.Email:
    case FT.Url:
      return (
        <Input
          value={String(v ?? '')}
          placeholder={`请输入${typeLabel(field.type)}`}
          onChange={(val) => onChange(val)}
        />
      );
    case FT.Number:
    case FT.Currency:
    case FT.Progress:
    case FT.Rating:
      return (
        <InputNumber
          value={typeof v === 'number' ? v : undefined}
          placeholder="请输入数字"
          style={{ width: '100%' }}
          onChange={(n) => onChange(typeof n === 'number' ? n : '')}
        />
      );
    case FT.SingleSelect:
      return (
        <Select
          value={typeof v === 'string' && v ? v : undefined}
          placeholder="请选择"
          showClear
          filter
          style={{ width: '100%' }}
          optionList={options.map((o) => ({ label: o.name, value: o.id }))}
          onChange={(val) => onChange(val ? String(val) : '')}
        />
      );
    case FT.MultiSelect:
      return (
        <Select
          multiple
          value={Array.isArray(v) ? v : []}
          placeholder="可多选"
          filter
          maxTagCount={4}
          style={{ width: '100%' }}
          optionList={options.map((o) => ({ label: o.name, value: o.id }))}
          onChange={(val) => onChange(Array.isArray(val) ? val.map(String) : [])}
        />
      );
    case FT.DateTime:
      return (
        <DatePicker
          type="dateTime"
          style={{ width: '100%' }}
          value={typeof v === 'number' && v ? new Date(v) : undefined}
          onChange={(d: any) => onChange(d instanceof Date ? d.getTime() : '')}
        />
      );
    case FT.Checkbox:
      return <Switch checked={v === true} onChange={(checked) => onChange(!!checked)} />;
    case FT.User:
      if (userRule?.sourceTableId && userRule.sourceFieldId) {
        return (
          <UserSourceSelect
            rule={userRule}
            ruleValue={ruleValue}
            value={Array.isArray(v) ? v.map(String) : []}
            onChange={(ids) => onChange(ids)}
            fallbackOptions={userOptions}
          />
        );
      }
      return (
        <Select
          multiple
          value={Array.isArray(v) ? v : []}
          placeholder={userOptions.length ? '请选择人员' : '正在读取人员候选…'}
          filter
          maxTagCount={4}
          style={{ width: '100%' }}
          optionList={userOptions.map((u) => ({ label: u.name, value: u.id }))}
          onChange={(val) => onChange(Array.isArray(val) ? val.map(String) : [])}
        />
      );
    case FT.Attachment: {
      const list = Array.isArray(v)
        ? (v as AttachmentValue[]).filter((a) => !!a && !!a.token)
        : [];
      const path = (preview?.url ?? '').split('?')[0].toLowerCase();
      const isImage = preview
        ? /^image\//.test(preview.type) || /\.(png|jpe?g|gif|webp|bmp|svg)$/.test(path)
        : false;
      const isPdf = preview
        ? preview.type === 'application/pdf' || path.endsWith('.pdf')
        : false;
      return (
        <div className="form-attach">
          {list.length ? (
            <div className="form-attach-list">
              {list.map((a) => (
                <Tag
                  key={a.token}
                  size="small"
                  className="form-attach-tag"
                  onClick={() => void openPreview(a)}
                >
                  {previewingToken === a.token ? '读取中…' : a.name || '附件'}
                  <span
                    className="form-attach-remove"
                    role="button"
                    aria-label="移除附件"
                    onClick={(e) => {
                      e.stopPropagation();
                      removeAttachment(list, a.token);
                    }}
                  >
                    ×
                  </span>
                </Tag>
              ))}
            </div>
          ) : null}
          <input
            ref={fileRef}
            type="file"
            multiple
            style={{ display: 'none' }}
            onChange={onPickFiles}
          />
          <Button
            size="small"
            theme="outline"
            loading={uploading}
            onClick={() => fileRef.current?.click()}
          >
            上传附件
          </Button>

          <Modal
            title={preview?.name ?? '附件预览'}
            visible={!!preview}
            footer={null}
            width={820}
            onCancel={() => setPreview(null)}
          >
            {preview && isImage ? (
              <div className="attach-preview-body">
                <img src={preview.url} alt={preview.name} className="attach-preview-img" />
              </div>
            ) : preview && isPdf ? (
              <iframe
                title={preview.name}
                src={preview.url}
                className="attach-preview-frame"
              />
            ) : preview ? (
              <div className="attach-preview-body">
                <p className="cfg-hint">该附件类型暂不支持内嵌预览，可打开或下载后查看。</p>
                <Button
                  theme="solid"
                  onClick={() => window.open(preview.url, '_blank', 'noopener,noreferrer')}
                >
                  打开 / 下载附件
                </Button>
              </div>
            ) : null}
          </Modal>
        </div>
      );
    }
    case FT.SingleLink:
    case FT.DuplexLink: {
      if (!linkTableId) {
        return (
          <div className="form-readonly">
            {fallbackText || '—'}
            <Tag size="small" color="grey">
              无法获取关联表
            </Tag>
          </div>
        );
      }
      return (
        <LinkFieldSelect
          key={linkTableId}
          tableId={linkTableId}
          value={Array.isArray(v) ? v.map(String) : []}
          onChange={(ids) => onChange(ids)}
          searchFieldIds={linkSearchFieldIds}
        />
      );
    }
    default:
      return (
        <div className="form-readonly">
          {fallbackText || '—'}
          <Tag size="small" color="grey">
            暂不支持编辑
          </Tag>
        </div>
      );
  }
}
