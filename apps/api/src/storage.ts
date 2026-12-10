import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { del, get } from '@vercel/blob';
import { config } from './config.js';

/**
 * Original files live in a PRIVATE Vercel Blob store under users/<userId>/...
 * Browsers upload directly (bypassing the 4.5 MB function body limit) with a
 * short-lived token that only allows that user's prefix. Without a Blob token
 * (local development) files go to ./.uploads instead.
 */
export const usingBlob = () => Boolean(config.blobToken);

const LOCAL_DIR = path.resolve(process.cwd(), '.uploads');

export function userPrefix(userId: string) {
  return `users/${userId}/`;
}

/** Pathnames are only valid inside the caller's own prefix, with no traversal. */
export function isOwnPathname(userId: string, pathname: string): boolean {
  return (
    pathname.startsWith(userPrefix(userId)) &&
    !pathname.includes('..') &&
    !pathname.includes('\\') &&
    pathname.length < 500
  );
}

export async function readFileBytes(pathname: string): Promise<Uint8Array> {
  if (!usingBlob()) return new Uint8Array(await readFile(path.join(LOCAL_DIR, pathname)));
  const result = await get(pathname, { access: 'private', useCache: false });
  if (!result || result.statusCode !== 200) throw new Error('Uploaded file not found');
  return new Uint8Array(await new Response(result.stream).arrayBuffer());
}

export async function writeLocalFile(pathname: string, bytes: Uint8Array) {
  const target = path.join(LOCAL_DIR, pathname);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
}

export async function deleteFiles(pathnames: string[]) {
  if (pathnames.length === 0) return;
  if (!usingBlob()) {
    await Promise.all(pathnames.map((p) => rm(path.join(LOCAL_DIR, p), { force: true })));
    return;
  }
  await del(pathnames);
}

/** Streams a stored file back to its owner (the route has already checked ownership). */
export async function openFileStream(pathname: string): Promise<{ stream: ReadableStream<Uint8Array> | null; contentType: string | null }> {
  if (!usingBlob()) {
    const bytes = await readFile(path.join(LOCAL_DIR, pathname));
    return { stream: new Response(bytes).body, contentType: null };
  }
  const result = await get(pathname, { access: 'private' });
  if (!result || result.statusCode !== 200) return { stream: null, contentType: null };
  return { stream: result.stream, contentType: result.blob.contentType };
}
