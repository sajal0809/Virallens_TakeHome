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
}: Props) {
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

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto px-4 md:px-8 py-8 space-y-8">
          {messages.length === 0 && (
            <EmptyState hasDocs={readyDocs.length > 0} processing={documents.some((d) => d.status === 'processing')} suggestions={suggestions} onAsk={ask} />
          )}
          {messages.map((m) =>
            m.role === 'user' ? (
              <div key={m.id} className="flex justify-end">
                <div className="max-w-[85%] rounded-2xl rounded-br-md bg-ink text-stone-50 px-4 py-2.5 whitespace-pre-wrap">
                  {m.content}
                </div>
              </div>
            ) : (
              <AnswerView key={m.id} message={m} documents={documents} />
            ),
          )}
          {asking && (
            <div className="text-sm text-stone-500 flex items-center gap-2">
              <span className="inline-block h-2 w-2 rounded-full bg-accent animate-pulse" />
              Searching this chat's files and checking every quote…
            </div>
          )}
          <div ref={bottom} />
        </div>
      </div>

      <div className="border-t border-stone-200 bg-white">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void ask(input);
          }}
          className="max-w-3xl mx-auto px-4 md:px-8 py-4"
        >
          {scope && (
            <div className="mb-2 inline-flex items-center gap-2 text-xs rounded-full bg-accent-soft text-teal-900 px-3 py-1">
              Asking only: <strong className="font-semibold">{scope.title}</strong>
              <button type="button" onClick={onClearScope} aria-label="Ask all documents" className="hover:text-ink">
                ×
              </button>
            </div>
          )}
          {error && <p className="mb-2 text-sm text-red-700">{error}</p>}
          {voice.error && <p className="mb-2 text-sm text-red-700">{voice.error}</p>}
          <div className="flex gap-2 items-end">
            <textarea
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
              placeholder={readyDocs.length ? 'Ask a question about the files in this chat…' : 'Upload a file to this chat to start'}
              disabled={readyDocs.length === 0}
              className="flex-1 resize-none rounded-xl border border-stone-300 bg-white px-4 py-3 outline-none focus:border-accent focus:ring-2 focus:ring-accent-soft disabled:bg-stone-50 max-h-40"
            />
            {voice.supported && (
              <button
                type="button"
                onClick={() => (voice.listening ? voice.stop() : voice.start(input))}
                disabled={asking || readyDocs.length === 0}
                aria-label={voice.listening ? 'Stop voice input' : 'Ask by voice'}
                aria-pressed={voice.listening}
                title={voice.listening ? 'Stop listening' : 'Ask by voice'}
                className={`rounded-xl border px-3.5 py-3 disabled:opacity-50 ${
                  voice.listening
                    ? 'border-red-300 bg-red-50 text-red-700 animate-pulse'
                    : 'border-stone-300 bg-white text-stone-600 hover:border-accent hover:text-accent'
                }`}
              >
                <MicIcon />
              </button>
            )}
            <button
              disabled={asking || !input.trim() || readyDocs.length === 0}
              className="rounded-xl bg-accent text-white px-5 py-3 font-medium hover:bg-teal-800 disabled:opacity-50"
            >
              Ask
            </button>
          </div>
          <p className="text-[11px] text-stone-400 mt-2">
            {voice.listening
              ? "Listening… speak your question, check the text, then press Ask. Your browser's speech service turns your voice into text."
              : "Answers come only from this chat's files and every claim is linked to a quoted passage. Check the sources before you rely on an answer."}
          </p>
        </form>
      </div>
    </div>
  );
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
}: {
  hasDocs: boolean;
  processing: boolean;
  suggestions: string[];
  onAsk: (q: string) => void;
}) {
  return (
    <div className="pt-10 md:pt-20 text-center space-y-4">
      <h1 className="font-serif text-3xl">{hasDocs ? 'What do you want to know?' : 'Start by uploading a document'}</h1>
      <p className="text-stone-500 max-w-md mx-auto">
        {hasDocs
          ? "Ask in plain language. You'll get an answer with the exact passages and pages it came from, or a clear \"not in this chat's files\"."
          : processing
            ? 'Your document is being processed. You can ask questions as soon as it is ready.'
            : 'Each chat has its own files, and answers here come only from them. Contracts, policies, manuals, reports: PDF, Word, text or Markdown.'}
      </p>
      {suggestions.length > 0 && (
        <div className="flex flex-wrap justify-center gap-2 pt-2">
          {suggestions.map((s) => (
            <button
              key={s}
              onClick={() => onAsk(s)}
              className="text-sm rounded-full border border-stone-300 bg-white px-3 py-1.5 hover:border-accent hover:text-accent text-left"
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
    <div className="space-y-3">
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
                      active === n ? 'bg-accent text-white' : 'bg-accent-soft text-teal-900 hover:bg-teal-200'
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
  const fileUrl = `/api/documents/${c.documentId}/file${c.page ? `#page=${c.page}` : ''}`;
  return (
    <div
      onClick={onClick}
      className={`rounded-xl border bg-white px-4 py-3 text-sm transition ${
        highlighted ? 'border-accent ring-2 ring-accent-soft' : 'border-stone-200'
      } ${onClick ? 'cursor-pointer' : ''}`}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          {c.kind === 'quote' && (
            <span className="shrink-0 text-[11px] font-semibold rounded bg-accent-soft text-teal-900 px-1.5">{c.n}</span>
          )}
          <span className="font-medium truncate">{c.title}</span>
          <span className="shrink-0 text-xs text-stone-500">
            v{c.version}
            {c.page ? ` · page ${c.page}` : c.section ? ` · ${c.section}` : ''}
          </span>
        </div>
        <a
          href={fileUrl}
          target="_blank"
          rel="noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="shrink-0 text-xs text-accent hover:underline"
        >
          Open{c.page ? ` page ${c.page}` : ''} ↗
        </a>
      </div>
      <blockquote className="mt-2 border-l-2 border-stone-300 pl-3 text-stone-700 whitespace-pre-line font-serif">
        {c.kind === 'quote' ? `“${c.text}”` : c.text}
      </blockquote>
    </div>
  );
}
