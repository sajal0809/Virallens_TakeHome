'use client';

import { useImperativeHandle, useRef, useState, type Ref } from 'react';
import { ACCEPT, api, formatBytes, type DocumentItem, type User } from '@/lib/api';
import { uploadDocument, validateFile } from '@/lib/upload';
import { findNameMatch } from '@/lib/versions';

interface PendingUpload {
  key: string;
  name: string;
  stage: 'uploading' | 'processing' | 'failed';
  progress: number;
  error?: string;
  replacesFamilyId?: string;
}

/** A file whose name matches an existing document: replace it, or keep both? */
interface VersionQuestion {
  key: string;
  file: File;
  match: DocumentItem;
}

/** Lets the chat's composer (+ button, drag and drop) start uploads here. */
export interface DocumentListHandle {
  openPicker: () => void;
  addFiles: (files: File[]) => void;
}

interface Props {
  ref?: Ref<DocumentListHandle>;
  /** Called when an upload starts or a question needs answering, so the panel can open. */
  onAttention?: () => void;
  user: User;
  /** Title of the open chat, or null for a new chat that doesn't exist yet. */
  chatTitle: string | null;
  documents: DocumentItem[] | null;
  /** The open chat's id, creating the chat first if it's new. */
  ensureConversation: () => Promise<string>;
  scope: DocumentItem | null;
  onScope: (doc: DocumentItem | null) => void;
  onChanged: () => Promise<void>;
  onDeleted: () => Promise<void>;
}

export function DocumentList({ ref, onAttention, user, chatTitle, documents, ensureConversation, scope, onScope, onChanged, onDeleted }: Props) {
  const [uploads, setUploads] = useState<PendingUpload[]>([]);
  const [dragging, setDragging] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [questions, setQuestions] = useState<VersionQuestion[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);

  function patch(key: string, change: Partial<PendingUpload>) {
    setUploads((list) => list.map((u) => (u.key === key ? { ...u, ...change } : u)));
  }

  useImperativeHandle(ref, () => ({
    openPicker: () => fileInput.current?.click(),
    addFiles: (files: File[]) => void startUploads(files),
  }));

  async function startUploads(files: File[], replacesFamilyId?: string, keepSeparate?: boolean) {
    if (files.length === 0) return;
    onAttention?.();
    let conversationId: string;
    try {
      conversationId = await ensureConversation();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not start a chat for this file';
      setUploads((list) => [...list, ...files.map((f) => ({ key: `${f.name}-${Math.random()}`, name: f.name, stage: 'failed' as const, progress: 0, error: message }))]);
      return;
    }
    for (const file of files) {
      const key = `${file.name}-${Date.now()}-${Math.random()}`;
      const invalid = validateFile(file);
      // Same name as a document we already have: almost always a newer version. Ask before
      // uploading, because two versions side by side would both answer questions.
      const match = !invalid && !replacesFamilyId && !keepSeparate && documents ? findNameMatch(file.name, documents) : null;
      if (match) {
        setQuestions((list) => [...list, { key, file, match }]);
        continue;
      }
      setUploads((list) => [
        ...list,
        invalid
          ? { key, name: file.name, stage: 'failed', progress: 0, error: invalid }
          : { key, name: file.name, stage: 'uploading', progress: 0, replacesFamilyId },
      ]);
      if (invalid) continue;
      void (async () => {
        try {
          await uploadDocument(file, user, {
            conversationId,
            replacesFamilyId,
            keepSeparate,
            onProgress: (pct) => {
              patch(key, { progress: pct, stage: pct >= 100 ? 'processing' : 'uploading' });
            },
          });
          setUploads((list) => list.filter((u) => u.key !== key));
          await onChanged();
        } catch (err) {
          patch(key, { stage: 'failed', error: err instanceof Error ? err.message : 'Upload failed' });
          await onChanged();
        }
      })();
    }
  }

  const replaceInput = useRef<HTMLInputElement>(null);
  const [replacing, setReplacing] = useState<DocumentItem | null>(null);

  return (
    <section className="px-4 py-4">
      <div className="flex items-center justify-between mb-3">
        <p className="text-xs text-stone-500">Answers in this chat come only from these files.</p>
        <button onClick={() => fileInput.current?.click()} className="text-sm text-accent font-medium hover:underline">
          Upload
        </button>
      </div>

      <input
        ref={fileInput}
        type="file"
        multiple
        accept={ACCEPT}
        className="hidden"
        onChange={(e) => {
          void startUploads([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />
      <input
        ref={replaceInput}
        type="file"
        accept={ACCEPT}
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file && replacing) void startUploads([file], replacing.familyId);
          setReplacing(null);
          e.target.value = '';
        }}
      />

      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void startUploads([...e.dataTransfer.files]);
        }}
        onClick={() => fileInput.current?.click()}
        className={`cursor-pointer rounded-xl border-2 border-dashed px-4 py-5 text-center text-sm transition ${
          dragging ? 'border-accent bg-accent-soft/40' : 'border-stone-200 hover:border-stone-300 text-stone-500'
        }`}
      >
        Drop files here or <span className="text-accent font-medium">browse</span>
        <div className="text-xs text-stone-400 mt-1">PDF, DOCX, TXT, MD · up to 50 MB</div>
      </div>

      {questions.length > 0 && (
        <ul className="mt-3 space-y-2">
          {questions.map((q) => {
            const answer = (choice: 'replace' | 'keep' | 'cancel') => {
              setQuestions((list) => list.filter((x) => x.key !== q.key));
              if (choice === 'replace') void startUploads([q.file], q.match.familyId);
              if (choice === 'keep') void startUploads([q.file], undefined, true);
            };
            return (
              <li key={q.key} className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2.5 text-sm text-amber-950">
                <p>
                  <strong className="break-all">{q.file.name}</strong> looks like a newer version of{' '}
                  <strong>{q.match.title}</strong>. Replace it, or keep both?
                </p>
                <p className="text-xs text-amber-900/80 mt-1">
                  Replacing keeps the old file in the version history, but answers then come only from the new one.
                </p>
                <div className="flex flex-wrap gap-2 mt-2">
                  <button onClick={() => answer('replace')} className="rounded-md bg-accent text-on-accent px-3 py-1.5 text-xs font-medium">
                    Replace {q.match.title}
                  </button>
                  <button onClick={() => answer('keep')} className="rounded-md border border-amber-300 bg-surface px-3 py-1.5 text-xs font-medium">
                    Keep both
                  </button>
                  <button onClick={() => answer('cancel')} className="px-2 py-1.5 text-xs text-stone-600 hover:text-ink">
                    Cancel
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {uploads.length > 0 && (
        <ul className="mt-3 space-y-2">
          {uploads.map((u) => (
            <li key={u.key} className="rounded-lg border border-stone-200 px-3 py-2 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium">{u.name}</span>
                {u.stage === 'failed' && (
                  <button
                    className="text-xs text-stone-400 hover:text-ink"
                    onClick={() => setUploads((l) => l.filter((x) => x.key !== u.key))}
                  >
                    Dismiss
                  </button>
                )}
              </div>
              {u.stage === 'failed' ? (
                <p className="text-xs text-red-700 mt-1">{u.error}</p>
              ) : (
                <>
                  <div className="mt-2 h-1 rounded bg-stone-100 overflow-hidden">
                    <div
                      className={`h-full bg-accent transition-all ${u.stage === 'processing' ? 'animate-pulse w-full' : ''}`}
                      style={u.stage === 'uploading' ? { width: `${Math.max(4, u.progress)}%` } : undefined}
                    />
                  </div>
                  <p className="text-xs text-stone-500 mt-1">
                    {u.stage === 'uploading'
                      ? `Uploading… ${Math.round(u.progress)}%`
                      : 'Reading, splitting and indexing. Long PDFs can take a minute.'}
                    {u.replacesFamilyId ? ' (new version)' : ''}
                  </p>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      <ul className="mt-3 space-y-1.5">
        {documents === null && <li className="text-sm text-stone-400">Loading…</li>}
        {documents?.length === 0 && uploads.length === 0 && (
          <li className="text-sm text-stone-400">
            {chatTitle
              ? 'No files in this chat yet. Answers here come only from files you upload to this chat.'
              : 'Upload files to start a new chat. Answers in a chat come only from its own files.'}
          </li>
        )}
        {documents?.map((doc) => (
          <DocumentRow
            key={doc.familyId}
            doc={doc}
            isScope={scope?.familyId === doc.familyId}
            expanded={expanded === doc.familyId}
            onToggle={() => setExpanded(expanded === doc.familyId ? null : doc.familyId)}
            onScope={() => onScope(scope?.familyId === doc.familyId ? null : doc)}
            onReplace={() => {
              setReplacing(doc);
              replaceInput.current?.click();
            }}
            onChanged={onChanged}
            onDeleted={onDeleted}
          />
        ))}
      </ul>
    </section>
  );
}

function StatusPill({ status, paused }: { status: DocumentItem['status']; paused?: boolean }) {
  // A paused long document is still on its way, not failed.
  const shown = paused ? 'processing' : status;
  const styles = {
    ready: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    processing: 'bg-amber-50 text-amber-700 border-amber-200',
    failed: 'bg-red-50 text-red-700 border-red-200',
  }[shown];
  const label = paused ? 'Indexing' : { ready: 'Ready', processing: 'Processing', failed: 'Failed' }[status];
  return <span className={`text-[11px] px-1.5 py-0.5 rounded border ${styles}`}>{label}</span>;
}

function DocumentRow({
  doc,
  isScope,
  expanded,
  onToggle,
  onScope,
  onReplace,
  onChanged,
  onDeleted,
}: {
  doc: DocumentItem;
  isScope: boolean;
  expanded: boolean;
  onToggle: () => void;
  onScope: () => void;
  onReplace: () => void;
  onChanged: () => Promise<void>;
  onDeleted: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/documents/families/${doc.familyId}`, { method: 'DELETE' });
      await onDeleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
      setBusy(false);
    }
  }

  async function retry(id: string) {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/documents/${id}/retry`, { method: 'POST', json: {} });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Retry failed');
    } finally {
      setBusy(false);
      await onChanged();
    }
  }

  async function resolveLikelyVersion(choice: 'replace' | 'keep') {
    if (!doc.likelyVersionOf) return;
    setBusy(true);
    setError(null);
    try {
      if (choice === 'replace') {
        await api(`/api/documents/${doc.id}/merge`, { method: 'POST', json: { intoFamilyId: doc.likelyVersionOf.familyId } });
      } else {
        await api(`/api/documents/${doc.id}/keep-separate`, { method: 'POST', json: {} });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Please try again.');
    } finally {
      setBusy(false);
      await onChanged();
    }
  }

  const pending = doc.pendingVersion;

  return (
    <li className={`rounded-lg border ${isScope ? 'border-accent ring-1 ring-accent' : 'border-stone-200'} bg-surface`}>
      <button onClick={onToggle} className="w-full text-left px-3 py-2" aria-expanded={expanded}>
        <div className="flex items-start justify-between gap-2">
          <span className="text-sm font-medium leading-snug break-words">{doc.title}</span>
          <StatusPill status={doc.status} paused={doc.autoResume} />
        </div>
        <div className="text-xs text-stone-500 mt-0.5">
          v{doc.version}
          {doc.pageCount ? ` · ${doc.pageCount} page${doc.pageCount === 1 ? '' : 's'}` : ''} · {formatBytes(doc.sizeBytes)}
          {pending && pending.status === 'processing' && ` · v${pending.version} processing`}
          {pending && pending.status === 'failed' && (pending.autoResume ? ` · v${pending.version} indexing` : ` · v${pending.version} failed`)}
        </div>
        {doc.progress && doc.status !== 'ready' && (
          <div className="mt-1.5">
            <div className="h-1 rounded bg-stone-100 overflow-hidden">
              <div className="h-full bg-accent transition-all" style={{ width: `${Math.round((doc.progress.done / doc.progress.total) * 100)}%` }} />
            </div>
            <p className="text-[11px] text-stone-500 mt-1">
              Indexed {doc.progress.done} of {doc.progress.total} sections
              {doc.autoResume ? ' · continues automatically (free AI tier limits)' : ''}
            </p>
          </div>
        )}
      </button>

      {doc.likelyVersionOf && (
        <div className="mx-3 mb-2 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-2 text-xs text-amber-950">
          <p>
            This looks like a newer version of <strong>{doc.likelyVersionOf.title}</strong>. Both are searched until you choose.
          </p>
          <div className="flex flex-wrap gap-2 mt-1.5">
            <button
              onClick={() => void resolveLikelyVersion('replace')}
              disabled={busy}
              className="rounded-md bg-accent text-on-accent px-2.5 py-1 font-medium disabled:opacity-60"
            >
              Replace {doc.likelyVersionOf.title}
            </button>
            <button
              onClick={() => void resolveLikelyVersion('keep')}
              disabled={busy}
              className="rounded-md border border-amber-300 bg-surface px-2.5 py-1 font-medium disabled:opacity-60"
            >
              Keep both
            </button>
          </div>
          {error && !expanded && <p className="text-red-700 mt-1">{error}</p>}
        </div>
      )}

      {expanded && (
        <div className="px-3 pb-3 space-y-3 text-sm border-t border-stone-100 pt-3">
          {doc.status === 'failed' && doc.error && !doc.autoResume && (
            <p className="text-red-700 text-xs">
              {doc.error}
              {!doc.retryable && ' Retrying the same file won\u2019t help: delete it and upload a different file.'}
            </p>
          )}
          {pending?.status === 'failed' && (
            <p className="text-red-700 text-xs">
              Version {pending.version} could not be processed: {pending.error} Answers still come from v{doc.version}.{' '}
              {pending.retryable && (
                <button className="underline" disabled={busy} onClick={() => void retry(pending.id)}>
                  Retry
                </button>
              )}
            </p>
          )}
          {doc.warnings.map((w) => (
            <p key={w} className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2 py-1.5">
              {w}
            </p>
          ))}
          {doc.summary && (
            <div>
              <div className="text-xs font-semibold text-stone-500 mb-1">What&apos;s in it</div>
              <p className="text-stone-700 leading-relaxed">{doc.summary}</p>
              <p className="text-[11px] text-stone-400 mt-1">AI-generated overview. Check important details in the document.</p>
            </div>
          )}
          {doc.versions.length > 1 && (
            <div>
              <div className="text-xs font-semibold text-stone-500 mb-1">Versions</div>
              <ul className="text-xs text-stone-600 space-y-0.5">
                {doc.versions.map((v) => (
                  <li key={v.id}>
                    v{v.version} · {v.fileName} · {new Date(v.createdAt).toLocaleDateString()}
                    {v.isCurrent ? ' · answers use this one' : v.status === 'ready' ? ' · replaced, not searched' : ` · ${v.status}`}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex flex-wrap gap-x-3 gap-y-1.5">
            {doc.status === 'ready' && (
              <button onClick={onScope} className="text-accent font-medium hover:underline">
                {isScope ? 'Ask all documents' : 'Ask only this'}
              </button>
            )}
            {doc.status === 'ready' && (
              <a href={`/api/documents/${doc.id}/file`} target="_blank" rel="noreferrer" className="text-stone-700 hover:underline">
                Open
              </a>
            )}
            {doc.status === 'failed' && doc.retryable && (
              <button onClick={() => void retry(doc.id)} disabled={busy} className="text-stone-700 hover:underline">
                {busy ? 'Retrying…' : 'Retry'}
              </button>
            )}
            {/* A new version only makes sense for a document that has worked at least once. */}
            {doc.versions.some((v) => v.status === 'ready') && (
              <button onClick={onReplace} className="text-stone-700 hover:underline">
                Upload new version
              </button>
            )}
            <button onClick={() => setConfirming(true)} className="text-red-700 hover:underline">
              Delete
            </button>
          </div>

          {confirming && (
            <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-900 space-y-2">
              <p>
                Permanently delete <strong>{doc.title}</strong>
                {doc.versions.length > 1 ? ` and all ${doc.versions.length} versions` : ''}? The file, its searchable text, and
                any chat answers that quoted it will be removed. This can&apos;t be undone.
              </p>
              <div className="flex gap-2">
                <button
                  onClick={() => void remove()}
                  disabled={busy}
                  className="rounded-md bg-red-700 dark:bg-red-600 text-white dark:text-stone-50 px-3 py-1.5 font-medium disabled:opacity-60"
                >
                  {busy ? 'Deleting…' : 'Delete permanently'}
                </button>
                <button onClick={() => setConfirming(false)} className="rounded-md px-3 py-1.5 text-stone-700">
                  Cancel
                </button>
              </div>
            </div>
          )}
          {error && <p className="text-xs text-red-700">{error}</p>}
        </div>
      )}
    </li>
  );
}
