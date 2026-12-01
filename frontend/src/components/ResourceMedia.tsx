import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, formatFileSize, type Resource, type ResourceMedia } from '../api/client';
import { Icon } from '../ui';

export function ResourceMediaImage({
  organizationId,
  resourceId,
  mediaId,
  alt,
  className,
  fallback = null,
}: {
  organizationId: string;
  resourceId: number;
  mediaId: string;
  alt: string;
  className?: string;
  fallback?: ReactNode;
}) {
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | null = null;
    api.get<Blob>(`/organizations/${organizationId}/resources/${resourceId}/media/${mediaId}`, {
      responseType: 'blob',
      signal: controller.signal,
    }).then(response => {
      objectUrl = URL.createObjectURL(response.data);
      setSrc(objectUrl);
    }).catch(() => {
      if (!controller.signal.aborted) setSrc(null);
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [organizationId, resourceId, mediaId]);

  if (!src) return <>{fallback}</>;
  return <img src={src} alt={alt} className={className} />;
}

export function ResourceGalleryDialog({
  organizationId,
  resource,
  initialMediaId,
  onClose,
}: {
  organizationId: string;
  resource: Resource;
  initialMediaId?: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const items: ResourceMedia[] = resource.media;
  const startIndex = initialMediaId ? Math.max(0, items.findIndex(item => item.id === initialMediaId)) : 0;
  const [index, setIndex] = useState(startIndex);
  const current = items[index] ?? items[0];

  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => { dialog?.close(); };
  }, []);

  if (!current) return null;

  return <dialog
    ref={ref}
    className="preview-dialog dialog-gallery"
    aria-labelledby="gallery-title"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}
  >
    <div className="dialog-header">
      <div>
        <span className="eyebrow">ФОТОГРАФИИ РЕСУРСА · {index + 1} ИЗ {items.length}</span>
        <h2 id="gallery-title">{resource.name}</h2>
      </div>
      <button type="button" className="icon-button" aria-label="Закрыть галерею" onClick={onClose}>
        <Icon name="x" />
      </button>
    </div>

    <div className="wp-gallery-body">
      <div className="wp-gallery-stage">
        <ResourceMediaImage
          organizationId={organizationId}
          resourceId={resource.id}
          mediaId={current.id}
          alt={`${resource.name} — ${current.fileName}`}
          className="wp-gallery-image"
          fallback={<div className="empty-state" role="status">Загружаем изображение…</div>}
        />
        {items.length > 1 && <>
          <button
            type="button"
            className="icon-button wp-gallery-nav wp-gallery-prev"
            aria-label="Предыдущее изображение"
            onClick={() => setIndex(i => (i - 1 + items.length) % items.length)}
          >
            <Icon name="chevron-left" />
          </button>
          <button
            type="button"
            className="icon-button wp-gallery-nav wp-gallery-next"
            aria-label="Следующее изображение"
            onClick={() => setIndex(i => (i + 1) % items.length)}
          >
            <Icon name="chevron-right" />
          </button>
        </>}
      </div>

      <p className="wp-gallery-caption">
        <span>{current.fileName}</span>
        <span>{formatFileSize(current.sizeBytes)}</span>
      </p>

      {items.length > 1 && <div className="wp-gallery-thumbs" role="list" aria-label="Миниатюры ресурса">
        {items.map((item, idx) => (
          <button
            type="button"
            key={item.id}
            aria-label={`Показать изображение ${idx + 1}: ${item.fileName}`}
            aria-current={idx === index ? 'true' : undefined}
            className={`wp-gallery-thumb${idx === index ? ' wp-gallery-thumb-active' : ''}`}
            onClick={() => setIndex(idx)}
          >
            <ResourceMediaImage
              organizationId={organizationId}
              resourceId={resource.id}
              mediaId={item.id}
              alt={item.fileName}
            />
          </button>
        ))}
      </div>}
    </div>
  </dialog>;
}
