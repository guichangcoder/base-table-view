import { useState } from 'react';
import { Button, Modal, Tag, Toast } from '@douyinfe/semi-ui';
import { getAttachmentUrl } from '../services/baseService';
import type { AttachmentValue } from '../utils/valueConverter';

interface Props {
  items: AttachmentValue[];
  /** 附件所在字段 id，取预览地址时使用 */
  fieldId?: string;
  /** 附件所在记录 id，取预览地址时使用 */
  recordId?: string;
  className?: string;
  /** 传入后在标签右侧展示移除入口（编辑表单使用） */
  onRemove?: (token: string) => void;
}

/** 附件标签与预览弹窗：浏览态和编辑态共用 */
export function AttachmentPreview({ items, fieldId, recordId, className, onRemove }: Props) {
  const [preview, setPreview] = useState<{ name: string; url: string; type: string } | null>(null);
  const [loadingToken, setLoadingToken] = useState('');

  /** 预览：新上传文件用本地地址，已保存附件向宿主换取地址 */
  const openPreview = async (a: AttachmentValue) => {
    let url = a.url ?? '';
    if (!url) {
      try {
        setLoadingToken(a.token);
        url = await getAttachmentUrl(
          a.token,
          a.permission?.fieldId ?? fieldId,
          a.permission?.recordId ?? recordId,
        );
      } catch (err) {
        Toast.error(`附件预览失败：${String((err as Error)?.message ?? err)}`);
        return;
      } finally {
        setLoadingToken('');
      }
    }
    if (!url) {
      Toast.error('未获取到附件地址');
      return;
    }
    setPreview({ name: a.name || '附件预览', url, type: a.type ?? '' });
  };

  const path = (preview?.url ?? '').split('?')[0].toLowerCase();
  const isImage = preview
    ? /^image\//.test(preview.type) || /\.(png|jpe?g|gif|webp|bmp|svg)$/.test(path)
    : false;
  const isPdf = preview ? preview.type === 'application/pdf' || path.endsWith('.pdf') : false;

  return (
    <>
      <div className={className ?? 'form-attach-list'}>
        {items.map((a) => (
          <Tag
            key={a.token}
            size="small"
            className="form-attach-tag"
            onClick={() => void openPreview(a)}
          >
            {loadingToken === a.token ? '读取中…' : a.name || '附件'}
            {onRemove ? (
              <span
                className="form-attach-remove"
                role="button"
                aria-label="移除附件"
                onClick={(e) => {
                  e.stopPropagation();
                  onRemove(a.token);
                }}
              >
                ×
              </span>
            ) : null}
          </Tag>
        ))}
      </div>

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
          <iframe title={preview.name} src={preview.url} className="attach-preview-frame" />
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
    </>
  );
}
