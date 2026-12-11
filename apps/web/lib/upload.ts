import { upload as blobUpload } from '@vercel/blob/client';
import { api, MAX_UPLOAD_BYTES, mimeTypeFor, titleFromFileName, type DocumentItem, type User } from './api';

let uploadMode: Promise<'blob' | 'direct'> | null = null;
function getUploadMode() {
  uploadMode ??= api<{ uploadMode: 'blob' | 'direct' }>('/api/config').then((c) => c.uploadMode);
  return uploadMode;
}

export function validateFile(file: File): string | null {
  if (!mimeTypeFor(file)) return `${file.name}: only PDF, DOCX, TXT and Markdown files are supported.`;
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size > MAX_UPLOAD_BYTES) return `${file.name} is larger than 50 MB.`;
  return null;
}

/**
 * 1. Send the bytes to private storage (directly to Vercel Blob in production,
 *    so large files skip the serverless request-size limit).
 * 2. Register the document; the API parses, embeds and indexes it before replying.
 */
export async function uploadDocument(
  file: File,
  user: User,
  opts: { conversationId: string; replacesFamilyId?: string; keepSeparate?: boolean; onProgress?: (pct: number) => void },
): Promise<DocumentItem> {
  const mimeType = mimeTypeFor(file)!;
  const safeName = file.name.replace(/[^\w.\- ]+/g, '_');
  let pathname: string;

  if ((await getUploadMode()) === 'blob') {
    const blob = await blobUpload(`users/${user.id}/${safeName}`, file, {
      access: 'private',
      handleUploadUrl: '/api/uploads/token',
      contentType: mimeType,
      multipart: file.size > 8 * 1024 * 1024,
      onUploadProgress: (e) => opts.onProgress?.(e.percentage),
    });
    pathname = blob.pathname;
  } else {
    const res = await fetch(`/api/uploads/local?name=${encodeURIComponent(safeName)}`, {
      method: 'POST',
      body: file,
      headers: { 'Content-Type': 'application/octet-stream' },
      credentials: 'same-origin',
    });
    if (!res.ok) throw new Error('Upload failed');
    pathname = ((await res.json()) as { pathname: string }).pathname;
    opts.onProgress?.(100);
  }

  const { document } = await api<{ document: DocumentItem }>('/api/documents', {
    method: 'POST',
    json: {
      pathname,
      title: titleFromFileName(file.name),
      fileName: file.name,
      mimeType,
      sizeBytes: file.size,
      conversationId: opts.conversationId,
      replacesFamilyId: opts.replacesFamilyId,
      keepSeparate: opts.keepSeparate,
    },
  });
  return document;
}
