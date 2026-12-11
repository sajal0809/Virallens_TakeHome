'use client';

import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api, type Citation, type DocumentItem, type Message } from '@/lib/api';
import { useSpeechInput } from '@/lib/speech';

interface Props {
  conversationId: string | null;
  messages: Message[];
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  documents: DocumentItem[];
  scope: DocumentItem | null;
  onClearScope: () => void;
  onConversationCreated: (id: string) => void;
  onAsked: () => void;
  /** Open the file picker / take dropped files: both upload into this chat. */
  onAddFiles: () => void;
  onDropFiles: (files: File[]) => void;
  onShowFiles: () => void;
}

export function ChatView({
  conversationId,
  messages,
  setMessages,
  documents,
  scope,
  onClearScope,
  onConversationCreated,
  onAsked,
  onAddFiles,
  onDropFiles,
  onShowFiles,
}: Props) {
  const [dragging, setDragging] = useState(false);
  const [input, setInput] = useState('');
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const readyDocs = documents.filter((d) => d.status === 'ready');
  const voice = useSpeechInput(setInput);

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, asking]);

  async function ask(question: string) {
    const q = question.trim();
    if (!q || asking) return;
    voice.stop();
    setAsking(true);
    setError(null);
    const optimistic: Message = {
      id: `local-${Date.now()}`,
      role: 'user',
      content: q,
      status: 'answered',
      citations: [],
      createdAt: new Date().toISOString(),
    };
    setMessages((m) => [...m, optimistic]);
    setInput('');
    try {
      const res = await api<{ conversationId: string; message: Message }>('/api/chat', {
        method: 'POST',
        json: { question: q, conversationId: conversationId ?? undefined, documentIds: scope ? [scope.id] : undefined },
      });
      setMessages((m) => [...m, res.message]);
      if (!conversationId) onConversationCreated(res.conversationId);
      else onAsked();
    } catch (err) {
      setMessages((m) => m.filter((x) => x.id !== optimistic.id));
      setInput(q);
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setAsking(false);
    }
  }

  const suggestions = (scope ? [scope] : readyDocs).flatMap((d) => d.suggestedQuestions).slice(0, 4);

  const processing = documents.some((d) => d.status === 'processing' || d.autoResume);
  const canAsk = readyDocs.length > 0;

  return (
    <div
      className="flex-1 min-w-0 flex flex-col min-h-0 relative"
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        setDragging(false);
        onDropFiles([...e.dataTransfer.files]);
      }}
    >
      {dragging && (
        <div className="pointer-events-none absolute inset-3 z-10 rounded-2xl border-2 border-dashed border-accent bg-accent-soft/40 grid place-items-center text-sm font-medium text-ink">
          Drop files to add them to this chat
        </div>
      )}

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto px-4 md:px-6 py-8 space-y-8">
          {messages.length === 0 && (
            <EmptyState hasDocs={canAsk} processing={processing} suggestions={suggestions} onAsk={ask} onAddFiles={onAddFiles} />
          )}
          {messages.map((m) =>
            m.role === 'user' ? (
              <div key={m.id} className="flex justify-end">
                <div className="max-w-[80%] rounded-3xl bg-chip px-4 py-2.5 whitespace-pre-wrap leading-relaxed">{m.content}</div>
              </div>
            ) : (
              <AnswerView key={m.id} message={m} documents={documents} />
            ),
          )}
          {asking && (
            <div className="text-sm text-stone-500 flex items-center gap-2">
              <span className="inline-block h-2 w-2 rounded-full bg-accent animate-pulse" />
              Searching this chat&apos;s files and checking every quote…
            </div>
          )}
          <div ref={bottom} />
        </div>
      </div>

      <div className="px-4 md:px-6 pb-5 pt-2">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void ask(input);
          }}
          className="max-w-3xl mx-auto"
        >
          {error && <p className="mb-2 text-sm text-red-700">{error}</p>}
          {voice.error && <p className="mb-2 text-sm text-red-700">{voice.error}</p>}
          <div className="rounded-3xl border border-line bg-surface shadow-sm focus-within:border-stone-400 px-3 pt-3 pb-2">
            {(documents.length > 0 || scope) && (
              <div className="flex flex-wrap gap-1.5 px-1 pb-2">
                {scope && (
                  <span className="inline-flex items-center gap-1.5 h-7 pl-2.5 pr-1.5 rounded-lg bg-accent-soft text-teal-900 text-xs">
                    Asking only: <strong className="font-semibold">{scope.title}</strong>
                    <button type="button" onClick={onClearScope} aria-label="Ask all files" className="px-1 hover:opacity-70">
                      ×
                    </button>
                  </span>
                )}
                {!scope &&
                  documents.slice(0, 4).map((d) => (
                    <button
                      type="button"
                      key={d.familyId}
                      onClick={onShowFiles}
                      title={d.fileName}
                      className="inline-flex items-center gap-1.5 h-7 max-w-[220px] px-2.5 rounded-lg bg-chip text-xs text-stone-700 hover:text-ink"
                    >
                      <span className="truncate">{d.fileName}</span>
                      <StatusDot status={d.autoResume ? 'processing' : d.status} />
                    </button>
                  ))}
                {!scope && documents.length > 4 && (
                  <button type="button" onClick={onShowFiles} className="h-7 px-2.5 rounded-lg bg-chip text-xs text-stone-600">
                    +{documents.length - 4} more
                  </button>
                )}
              </div>
            )}
            <label htmlFor="question" className="sr-only">
              Question
            </label>
            <textarea
              id="question"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void ask(input);
                }
              }}
              rows={1}
              maxLength={2000}
              placeholder={canAsk ? 'Ask about the files in this chat…' : processing ? 'Your file is being read…' : 'Add a file to this chat to start'}
              disabled={!canAsk}
              className="w-full resize-none bg-transparent px-1 py-1 text-[15px] outline-none placeholder:text-stone-400 disabled:cursor-not-allowed max-h-40"
            />
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={onAddFiles}
                aria-label="Add files"
                title="Add files"
                className="h-9 w-9 shrink-0 rounded-full border border-line grid place-items-center text-stone-600 hover:bg-chip hover:text-ink"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
              <span className="flex-1 min-w-0 truncate text-xs text-stone-500">
                {voice.listening ? "Listening… your browser's speech service turns your voice into text." : "Answers come only from this chat's files"}
              </span>
              {voice.supported && (
                <button
                  type="button"
                  onClick={() => (voice.listening ? voice.stop() : voice.start(input))}
                  disabled={asking || !canAsk}
                  aria-label={voice.listening ? 'Stop voice input' : 'Ask by voice'}
                  aria-pressed={voice.listening}
                  title={voice.listening ? 'Stop listening' : 'Ask by voice'}
                  className={`h-9 w-9 shrink-0 rounded-full grid place-items-center disabled:opacity-40 ${
                    voice.listening ? 'bg-red-50 text-red-600 animate-pulse' : 'text-stone-600 hover:bg-chip hover:text-ink'
                  }`}
                >
                  <MicIcon />
                </button>
              )}
              <button
                aria-label="Ask"
                disabled={asking || !input.trim() || !canAsk}
                className="h-9 w-9 shrink-0 rounded-full bg-ink text-paper grid place-items-center disabled:opacity-30"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 19V5M5 12l7-7 7 7" />
                </svg>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

function StatusDot({ status }: { status: DocumentItem['status'] }) {
  if (status === 'ready') return <span className="text-emerald-700" aria-label="ready">✓</span>;
  if (status === 'failed') return <span className="text-red-700" aria-label="failed">!</span>;
  return <span className="inline-block h-1.5 w-1.5 rounded-full bg-amber-700 animate-pulse" aria-label="processing" />;
}

function MicIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10a7 7 0 0 0 14 0" />
      <path d="M12 17v5" />
    </svg>
  );
}

function EmptyState({
  hasDocs,
  processing,
  suggestions,
  onAsk,
  onAddFiles,
}: {
  hasDocs: boolean;
  processing: boolean;
  suggestions: string[];
  onAsk: (q: string) => void;
  onAddFiles: () => void;
}) {
  return (
    <div className="pt-12 md:pt-24 text-center space-y-4">
      <h1 className="text-2xl md:text-3xl font-semibold tracking-tight">
        {hasDocs ? 'What do you want to know?' : processing ? 'Reading your file…' : 'Start by uploading a document'}
      </h1>
      <p className="text-stone-500 max-w-md mx-auto leading-relaxed">
        {hasDocs
          ? 'Every answer quotes the exact passage and page it came from. If the answer isn’t in these files, it says so.'
          : processing
            ? 'You can ask questions as soon as it is ready.'
            : 'Each chat has its own files, and answers here come only from them. PDF, Word, text or Markdown, up to 50 MB.'}
      </p>
      {!hasDocs && !processing && (
        <button
          onClick={onAddFiles}
          className="inline-flex items-center gap-2 h-10 px-4 rounded-xl bg-ink text-paper text-sm font-medium hover:opacity-90"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M12 5v14M5 12h14" />
          </svg>
          Add files
        </button>
      )}
      {!hasDocs && !processing && <p className="text-xs text-stone-400">or drop them anywhere here</p>}
      {suggestions.length > 0 && (
        <div className="flex flex-wrap justify-center gap-2 pt-2 max-w-2xl mx-auto">
          {suggestions.map((s) => (
            <button
              key={s}
              onClick={() => onAsk(s)}
              className="text-sm rounded-full border border-line bg-surface px-3.5 py-1.5 text-stone-700 hover:border-stone-400 hover:text-ink text-left"
            >
              {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const STATUS_BANNERS: Partial<Record<Message['status'], { text: string; className: string }>> = {
  partial: {
    text: "Partial answer: this chat's files only cover part of this question.",
    className: 'bg-amber-50 border-amber-200 text-amber-900',
  },
  not_found: {
    text: "Not found in this chat's files",
    className: 'bg-stone-100 border-stone-200 text-stone-700',
  },
  unverified: {
    text: 'No verified answer',
    className: 'bg-amber-50 border-amber-200 text-amber-900',
  },
  redacted: {
    text: 'Removed',
    className: 'bg-stone-100 border-stone-200 text-stone-500',
  },
};

/** For each cited document version that has since been replaced, the version that replaced it. */
function supersededBy(message: Message, documents: DocumentItem[]) {
  const out: { title: string; cited: number; current: number }[] = [];
  for (const c of message.citations) {
    const family = documents.find((d) => d.versions.some((v) => v.id === c.documentId));
    const cited = family?.versions.find((v) => v.id === c.documentId);
    if (family && cited && !cited.isCurrent && !out.some((o) => o.title === family.title)) {
      out.push({ title: family.title, cited: cited.version, current: family.version });
    }
  }
  return out;
}

function AnswerView({ message, documents }: { message: Message; documents: DocumentItem[] }) {
  const [active, setActive] = useState<number | null>(null);
  const banner = STATUS_BANNERS[message.status];
  const outdated = supersededBy(message, documents);
  const quotes = message.citations.filter((c) => c.kind === 'quote');
  const passages = message.citations.filter((c) => c.kind === 'passage');

  // Turn [1] markers into links the renderer below turns into citation buttons.
  const markdown = message.content.replace(/\[(\d{1,2})\]/g, (_m, n: string) => `[\\[${n}\\]](#cite-${n})`);

  return (
    <div className="space-y-3" data-answer>
      {banner && (
        <div className={`inline-block text-xs font-medium border rounded-md px-2 py-1 ${banner.className}`}>{banner.text}</div>
      )}
      {outdated.map((o) => (
        <div key={o.title} className="text-xs border rounded-md px-2 py-1.5 bg-amber-50 border-amber-200 text-amber-900">
          Outdated: this answer used <strong>{o.title}</strong> v{o.cited}, which has been replaced by v{o.current}. Ask again for an
          answer from the current version.
        </div>
      ))}
      <div className={`prose-answer ${message.status === 'redacted' ? 'text-stone-400 italic' : ''}`}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            a: ({ href, children }) => {
              const m = href?.match(/^#cite-(\d+)$/);
              if (m) {
                const n = Number(m[1]);
                return (
                  <button
                    type="button"
                    onClick={() => setActive(active === n ? null : n)}
                    className={`align-super text-[11px] font-semibold mx-0.5 rounded px-1 ${
                      active === n ? 'bg-accent text-on-accent' : 'bg-accent-soft text-teal-900 hover:opacity-80'
                    }`}
                    aria-label={`Show source ${n}`}
                  >
                    {n}
                  </button>
                );
              }
              return (
                <a href={href} target="_blank" rel="noreferrer noopener" className="text-accent underline">
                  {children}
                </a>
              );
            },
          }}
        >
          {markdown}
        </ReactMarkdown>
      </div>

      {quotes.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs font-semibold uppercase tracking-wide text-stone-500">Sources</div>
          {quotes.map((c) => (
            <SourceCard key={c.n} citation={c} highlighted={active === c.n} onClick={() => setActive(active === c.n ? null : c.n)} />
          ))}
        </div>
      )}
      {passages.length > 0 && (
        <div className="space-y-2">
          {passages.map((c) => (
            <SourceCard key={c.n} citation={c} highlighted={false} />
          ))}
        </div>
      )}
    </div>
  );
}

function SourceCard({ citation: c, highlighted, onClick }: { citation: Citation; highlighted: boolean; onClick?: () => void }) {
  return (
    <div
      onClick={onClick}
      className={`rounded-xl border bg-surface px-3.5 py-2.5 text-sm transition ${
        highlighted ? 'border-accent ring-2 ring-accent-soft' : 'border-line'
      } ${onClick ? 'cursor-pointer' : ''}`}
    >
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2 min-w-0">
          {c.kind === 'quote' && (
            <span className="shrink-0 text-[11px] font-semibold rounded bg-accent-soft text-teal-900 px-1.5">{c.n}</span>
          )}
          <span className="text-xs font-medium text-stone-700 truncate">{c.title}</span>
          <span className="shrink-0 text-xs text-stone-500">
            v{c.version}
            {c.page ? ` · page ${c.page}` : c.section ? ` · ${c.section}` : ''}
          </span>
        </div>
      </div>
      <blockquote className="mt-1.5 text-stone-700 whitespace-pre-line leading-relaxed">
        {c.kind === 'quote' ? `“${c.text}”` : c.text}
      </blockquote>
    </div>
  );
}
