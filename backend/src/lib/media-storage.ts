import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

export const MAX_MEDIA_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_MEDIA_PER_RESOURCE = 10;

export const ALLOWED_IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;
export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIMES)[number];

const IMAGE_EXTENSIONS: Record<AllowedImageMime, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.slice(start, end));
}

/** Detect image MIME type from magic bytes so spoofed file extensions or Content-Type headers are rejected. */
export function detectImageFormat(bytes: Uint8Array): { mimeType: AllowedImageMime; ext: string } | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: IMAGE_EXTENSIONS['image/jpeg'] };
  }
  if (
    bytes.length >= 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: IMAGE_EXTENSIONS['image/png'] };
  }
  if (bytes.length >= 6) {
    const sig6 = asciiSlice(bytes, 0, 6);
    if (sig6 === 'GIF87a' || sig6 === 'GIF89a') {
      return { mimeType: 'image/gif', ext: IMAGE_EXTENSIONS['image/gif'] };
    }
  }
  if (bytes.length >= 12 && asciiSlice(bytes, 0, 4) === 'RIFF' && asciiSlice(bytes, 8, 12) === 'WEBP') {
    return { mimeType: 'image/webp', ext: IMAGE_EXTENSIONS['image/webp'] };
  }
  return null;
}

function resourceUploadRoot(): string {
  return path.resolve(config.UPLOAD_DIR, 'resources');
}

function safeMediaPath(storageKey: string): string {
  const root = resourceUploadRoot();
  const baseName = path.basename(storageKey);
  if (!baseName || baseName !== storageKey || baseName === '.' || baseName === '..') {
    throw new Error('Некорректный ключ медиафайла');
  }
  const resolved = path.resolve(root, baseName);
  if (!resolved.startsWith(root + path.sep)) {
    throw new Error('Некорректный путь к медиафайлу');
  }
  return resolved;
}

export async function writeMediaFile(ext: string, bytes: Uint8Array): Promise<string> {
  const storageKey = `${randomUUID()}${ext}`;
  const target = safeMediaPath(storageKey);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
  return storageKey;
}

export async function readMediaFile(storageKey: string): Promise<Uint8Array | null> {
  try {
    const buffer = await readFile(safeMediaPath(storageKey));
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export async function deleteMediaFiles(storageKeys: string[]): Promise<void> {
  await Promise.all(storageKeys.map(async key => {
    try {
      await unlink(safeMediaPath(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }));
}
