import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';

const tempDir = mkdtempSync(path.join(tmpdir(), 'sorb-media-test-'));

vi.mock('../config.js', () => ({
  config: {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: 3000,
    CORS_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgresql://localhost/test',
    UPLOAD_DIR: tempDir,
  },
}));

const {
  deleteMediaFiles, detectImageFormat, readMediaFile, writeMediaFile,
} = await import('./media-storage.js');

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

it('detects allowed image signatures and rejects non-image payloads', () => {
  expect(detectImageFormat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))?.mimeType).toBe('image/jpeg');
  expect(detectImageFormat(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))?.mimeType).toBe('image/png');
  expect(detectImageFormat(new TextEncoder().encode('GIF89a...'))?.mimeType).toBe('image/gif');
  expect(detectImageFormat(new TextEncoder().encode('RIFF1234WEBP'))?.mimeType).toBe('image/webp');
  expect(detectImageFormat(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
});

it('writes, reads, and deletes files inside UPLOAD_DIR and rejects traversal keys', async () => {
  const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42]);
  const key = await writeMediaFile('.png', payload);
  expect(await readMediaFile(key)).toEqual(payload);
  await deleteMediaFiles([key]);
  expect(await readMediaFile(key)).toBeNull();
  await expect(readMediaFile('../secret.png')).rejects.toThrow(/Некорректный ключ/);
});
