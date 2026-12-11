export interface User {
  id: string;
  email: string;
}

export type DocumentStatus = 'processing' | 'ready' | 'failed';

export interface DocumentVersion {
  id: string;
  version: number;
  isCurrent: boolean;
  status: DocumentStatus;
  fileName: string;
  createdAt: string;
}

export interface DocumentItem {
  id: string;
  familyId: string;
  version: number;
  isCurrent: boolean;
  title: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  status: DocumentStatus;
  error: string | null;
  /** Failed for a temporary reason (rate limit, timeout), so Retry can help. */
  retryable: boolean;
  /** A long document's indexing paused part-way; the app resumes it by itself. */
  autoResume: boolean;
  /** Sections indexed so far while a long document is being indexed. */
  progress: { done: number; total: number } | null;
  pageCount: number | null;
  chunkCount: number | null;
  summary: string | null;
  suggestedQuestions: string[];
  warnings: string[];
  createdAt: string;
  pendingVersion: Omit<DocumentItem, 'pendingVersion' | 'versions' | 'likelyVersionOf'> | null;
  /** Uploaded as new, but looks like a newer version of this document. */
  likelyVersionOf: { familyId: string; title: string } | null;
  versions: DocumentVersion[];
}

export interface Citation {
  kind: 'quote' | 'passage';
  n: number;
  documentId: string;
  title: string;
  version: number;
  page: number | null;
  section: string | null;
  text: string;
}

export type MessageStatus = 'answered' | 'partial' | 'not_found' | 'unverified' | 'redacted' | 'error';

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: MessageStatus;
  citations: Citation[];
  createdAt: string;
}

export interface Conversation {
  id: string;
  title: string;
  updatedAt: string;
  /** Files (current versions) uploaded into this chat. */
  fileCount: number;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, headers, ...rest } = init;
  const res = await fetch(path, {
    ...rest,
    credentials: 'same-origin',
    headers: {
      ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: json !== undefined ? JSON.stringify(json) : init.body,
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON error page from a proxy/timeout */
  }
  if (!res.ok) {
    const message =
      (data as { error?: string } | null)?.error ??
      (res.status === 504 ? 'The server took too long to respond. Please try again.' : `Request failed (${res.status})`);
    throw new ApiError(message, res.status);
  }
  return data as T;
}

const EXTENSION_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
};

export const ACCEPT = '.pdf,.docx,.txt,.md,.markdown';
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** Browsers often report '' for .md; trust the extension for our small allow-list. */
export function mimeTypeFor(file: File): string | null {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return EXTENSION_TYPES[ext] ?? null;
}

export function titleFromFileName(name: string): string {
  return name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || name;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
