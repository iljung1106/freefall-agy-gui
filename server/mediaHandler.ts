import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Request, Response } from 'express';

const IMAGE_EXTENSIONS: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
};

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
};

export function isImageFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext in IMAGE_EXTENSIONS;
}

export function getUploadDir(): string {
  const dir = path.join(os.tmpdir(), 'freefall-agy-gui-images');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function normalizeLocalPath(raw: string): string {
  let cleaned = raw.trim().replace(/^["'`]+|["'`]+$/g, '');
  if (cleaned.startsWith('file:///')) {
    try {
      cleaned = decodeURIComponent(cleaned.slice('file:///'.length));
      if (process.platform === 'win32' && /^[A-Za-z]:/.test(cleaned)) {
        cleaned = cleaned.replace(/\//g, '\\');
      } else if (process.platform !== 'win32' && !cleaned.startsWith('/')) {
        cleaned = '/' + cleaned;
      }
    } catch {
      cleaned = cleaned.slice('file:///'.length);
    }
  }
  return path.normalize(cleaned);
}

export function handleGetMedia(req: Request, res: Response): void {
  const rawPath = typeof req.query.path === 'string' ? req.query.path : '';
  if (!rawPath) {
    res.status(400).json({ error: 'Missing path parameter' });
    return;
  }

  const resolved = normalizeLocalPath(rawPath);
  const ext = path.extname(resolved).toLowerCase();
  const contentType = IMAGE_EXTENSIONS[ext];
  if (!contentType) {
    res.status(403).json({ error: 'Only image files are allowed' });
    return;
  }

  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      res.status(404).json({ error: 'File not found' });
      return;
    }
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-cache');
    fs.createReadStream(resolved).pipe(res);
  } catch {
    res.status(404).json({ error: 'Image file not accessible' });
  }
}

export function handleGetArtifact(brainDir: string) {
  const normalizedBrain = path.resolve(brainDir).toLowerCase();

  return (req: Request, res: Response): void => {
    const rawPath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!rawPath) {
      res.status(400).json({ error: 'Missing path parameter' });
      return;
    }

    const resolved = path.resolve(normalizeLocalPath(rawPath));
    if (!resolved.toLowerCase().startsWith(normalizedBrain)) {
      res.status(403).json({ error: 'Artifact access restricted to Antigravity brain directory' });
      return;
    }

    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
        res.status(404).json({ error: 'Artifact not found or too large' });
        return;
      }
      const content = fs.readFileSync(resolved, 'utf8');
      res.json({ path: resolved, name: path.basename(resolved), content });
    } catch {
      res.status(404).json({ error: 'Artifact not readable' });
    }
  };
}

export function handleUploadImage(req: Request, res: Response): void {
  const { dataUrl, filename } = req.body as { dataUrl?: string; filename?: string };
  if (!dataUrl || typeof dataUrl !== 'string') {
    res.status(400).json({ error: 'Missing dataUrl' });
    return;
  }

  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) {
    res.status(400).json({ error: 'Invalid image data URL' });
    return;
  }

  const mime = match[1].toLowerCase();
  const ext = MIME_TO_EXT[mime];
  if (!ext) {
    res.status(400).json({ error: `Unsupported image MIME type: ${mime}` });
    return;
  }

  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > 20 * 1024 * 1024) {
    res.status(413).json({ error: 'Image exceeds 20MB limit' });
    return;
  }

  const baseName = filename
    ? path
        .basename(filename, path.extname(filename))
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(0, 48)
    : 'pasted';

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const shortId = crypto.randomBytes(3).toString('hex');
  const finalName = `${stamp}_${baseName}_${shortId}${ext}`;
  const targetPath = path.join(getUploadDir(), finalName);

  fs.writeFileSync(targetPath, buffer);
  const posixStyle = targetPath.replace(/\\/g, '/');

  res.json({
    path: targetPath,
    displayPath: posixStyle,
    filename: finalName,
    size: buffer.length,
    url: `/api/media?path=${encodeURIComponent(targetPath)}`,
  });
}
