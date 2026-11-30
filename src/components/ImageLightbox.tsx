import React, { useEffect, useState } from 'react';
import { X, ZoomIn, ZoomOut, Copy, Check, ExternalLink, FolderOpen } from 'lucide-react';

interface ImageLightboxProps {
  src: string;
  title: string;
  filePath?: string;
  onRevealPath?: (filePath: string) => void;
  onClose: () => void;
}

export const ImageLightbox: React.FC<ImageLightboxProps> = ({
  src,
  title,
  filePath,
  onRevealPath,
  onClose,
}) => {
  const [zoom, setZoom] = useState(1);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === '+' || e.key === '=') setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)));
      if (e.key === '-') setZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)));
      if (e.key === '0') setZoom(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleCopyPath = async () => {
    if (!filePath) return;
    await navigator.clipboard.writeText(filePath);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="lightbox-backdrop" onClick={onClose}>
      <div className="lightbox-header" onClick={(e) => e.stopPropagation()}>
        <div className="lightbox-title-wrap">
          <span className="lightbox-title">{title}</span>
          {filePath && <span className="lightbox-path">{filePath}</span>}
        </div>
        <div className="lightbox-actions">
          <button
            className="icon-btn"
            onClick={() => setZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
            title="축소 (-)"
          >
            <ZoomOut size={16} />
          </button>
          <span className="zoom-label tabular">{Math.round(zoom * 100)}%</span>
          <button
            className="icon-btn"
            onClick={() => setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
            title="확대 (+)"
          >
            <ZoomIn size={16} />
          </button>
          {filePath && onRevealPath && (
            <button
              className="icon-btn"
              onClick={() => onRevealPath(filePath)}
              title="탐색기에서 파일 위치 열기"
            >
              <FolderOpen size={16} />
            </button>
          )}
          {filePath && (
            <button className="icon-btn" onClick={handleCopyPath} title="경로 복사">
              {copied ? <Check size={16} /> : <Copy size={16} />}
            </button>
          )}
          <a
            className="icon-btn"
            href={src}
            target="_blank"
            rel="noreferrer"
            title="새 탭에서 열기"
          >
            <ExternalLink size={16} />
          </a>
          <button className="icon-btn" onClick={onClose} title="닫기 (Esc)">
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="lightbox-body" onClick={(e) => e.stopPropagation()}>
        <img
          src={src}
          alt={title}
          className="lightbox-img"
          style={{ transform: `scale(${zoom})` }}
        />
      </div>
    </div>
  );
};
