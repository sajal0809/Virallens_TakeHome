'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Conversation, type DocumentItem, type Message, type User } from '@/lib/api';
import { useTheme } from '@/lib/theme';
import { ChatView } from './ChatView';
import { DocumentList, type DocumentListHandle } from './DocumentList';

/**
 * Each chat is its own workspace: files are uploaded into the open chat, and answers
 * in that chat come only from its files.
 */
export function Workspace({ user }: { user: User }) {
  const router = useRouter();
  const [documents, setDocuments] = useState<DocumentItem[] | null>(null);
  const [conversations, setConversations] = useState<Conversation[] | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [scope, setScope] = useState<DocumentItem | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const files = useRef<DocumentListHandle>(null);
  const [theme, setTheme] = useTheme();
  const loadSeq = useRef(0);
  const currentChat = useRef<string | null>(null);
  currentChat.current = conversationId;

  const refreshDocuments = useCallback(async () => {
    const id = currentChat.current;
    if (!id) {
      setDocuments([]);
      setScope(null);
      return;
    }
    const { documents } = await api<{ documents: DocumentItem[] }>(`/api/documents?conversationId=${id}`);
    if (currentChat.current !== id) return; // the user switched chats meanwhile
    setDocuments(documents);
    // Drop the scope if that document is gone.
    setScope((s) => (s && documents.some((d) => d.familyId === s.familyId) ? s : null));
  }, []);

  const refreshConversations = useCallback(async () => {
    const { conversations } = await api<{ conversations: Conversation[] }>('/api/conversations');
    setConversations(conversations);
    return conversations;
  }, []);

  const openConversation = useCallback(
    async (id: string | null) => {
      const seq = ++loadSeq.current;
      currentChat.current = id;
      setConversationId(id);
      setScope(null);
      setSidebarOpen(false);
      setDocuments(id ? null : []);
      setMessages([]);
      void refreshDocuments();
      if (!id) return;
      const { messages } = await api<{ messages: Message[] }>(`/api/conversations/${id}`);
      if (seq === loadSeq.current) setMessages(messages);
    },
    [refreshDocuments],
  );

  // Open the most recent chat, so the user lands where they left off.
  useEffect(() => {
    void refreshConversations().then((list) => openConversation(list[0]?.id ?? null));
  }, [refreshConversations, openConversation]);

  // While something is processing (e.g. after a reload mid-upload), poll for updates.
  const anyProcessing = documents?.some(
    (d) => d.status === 'processing' || d.autoResume || d.pendingVersion?.status === 'processing' || d.pendingVersion?.autoResume,
  );

  // A long document whose indexing paused at the free tier's per-minute limit carries
  // on by itself after a minute, from where it stopped (finished batches are kept).
  const resuming = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const paused = (documents ?? []).flatMap((d) => [d, ...(d.pendingVersion ? [d.pendingVersion] : [])]).filter((d) => d.autoResume);
    for (const d of paused) {
      if (resuming.current.has(d.id)) continue;
      const timer = setTimeout(() => {
        void api(`/api/documents/${d.id}/retry`, { method: 'POST', json: {} })
          .catch(() => undefined)
          .finally(() => {
            resuming.current.delete(d.id);
            void refreshDocuments();
          });
      }, 60_000);
      resuming.current.set(d.id, timer);
    }
  }, [documents, refreshDocuments]);
  useEffect(() => {
    const timers = resuming.current;
    return () => timers.forEach((t) => clearTimeout(t));
  }, []);
  useEffect(() => {
    if (!anyProcessing) return;
    const t = setInterval(() => void refreshDocuments(), 4000);
    return () => clearInterval(t);
  }, [anyProcessing, refreshDocuments]);

  // A file waiting on "Replace or keep both?" must not sit hidden in a closed panel.
  const needsAnswer = documents?.some((d) => d.likelyVersionOf) ?? false;
  useEffect(() => {
    if (needsAnswer) setFilesOpen(true);
  }, [needsAnswer]);

  /** Uploading into a brand-new chat creates the chat first. */
  async function ensureConversation(): Promise<string> {
    if (currentChat.current) return currentChat.current;
    const { conversation } = await api<{ conversation: Conversation }>('/api/conversations', { method: 'POST', json: {} });
    loadSeq.current++;
    currentChat.current = conversation.id;
    setConversationId(conversation.id);
    void refreshConversations();
    return conversation.id;
  }

  async function onDocumentDeleted() {
    await refreshDocuments();
    void refreshConversations();
    // Answers citing the deleted document were redacted server-side; reload the open chat.
    if (conversationId) await openConversation(conversationId);
  }

  async function renameConversation(id: string, title: string) {
    await api(`/api/conversations/${id}`, { method: 'PATCH', json: { title } });
    await refreshConversations();
  }

  async function deleteConversation(id: string) {
    await api(`/api/conversations/${id}`, { method: 'DELETE' });
    const list = await refreshConversations();
    if (id === conversationId) await openConversation(list[0]?.id ?? null);
  }

  async function signOut() {
    await api('/api/auth/logout', { method: 'POST', json: {} });
    router.replace('/login');
  }

  const openTitle = conversations?.find((c) => c.id === conversationId)?.title;
  const fileCount = documents?.length ?? 0;
  const groups = groupByDay(conversations ?? []);

  return (
    <div className="h-full flex bg-paper text-ink">
      <aside
        aria-label="Chats"
        className={`${sidebarOpen ? 'flex' : 'hidden'} md:flex fixed md:static inset-0 z-30 md:z-auto w-full md:w-[260px] shrink-0 flex-col bg-sidebar border-r border-line`}
      >
        <header className="flex items-center justify-between px-5 h-14">
          <div className="font-semibold text-[17px] tracking-tight">DocChat</div>
          <button className="md:hidden text-sm text-stone-500" onClick={() => setSidebarOpen(false)}>
            Close
          </button>
        </header>

        <div className="px-3">
          <button
            onClick={() => void openConversation(null)}
            className="w-full flex items-center gap-2 h-10 px-3 rounded-xl border border-line bg-surface text-sm font-medium hover:bg-chip"
          >
            <PlusIcon />
            New chat
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-4">
          {conversations === null ? (
            <p className="px-2 text-sm text-stone-400">Loading…</p>
          ) : conversations.length === 0 ? (
            <p className="px-2 text-sm text-stone-500">No chats yet. Add a file or ask a question to start one.</p>
          ) : (
            groups.map((g) => (
              <section key={g.label}>
                <h2 className="px-2 pb-1 text-xs text-stone-500">{g.label}</h2>
                <ul className="space-y-0.5">
                  {g.chats.map((c) => (
                    <ChatRow
                      key={c.id}
                      chat={c}
                      active={c.id === conversationId}
                      onOpen={() => void openConversation(c.id)}
                      onRename={(title) => renameConversation(c.id, title)}
                      onDelete={() => deleteConversation(c.id)}
                    />
                  ))}
                </ul>
              </section>
            ))
          )}
        </nav>

        <footer className="px-3 pb-3 pt-2 space-y-1 border-t border-line">
          <button
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            role="switch"
            aria-checked={theme === 'dark'}
            className="w-full flex items-center gap-3 h-10 px-2 rounded-lg text-sm text-stone-600 hover:bg-chip"
          >
            {theme === 'dark' ? <MoonIcon /> : <SunIcon />}
            <span className="flex-1 text-left">Dark mode</span>
            <span
              aria-hidden="true"
              className={`relative w-9 h-5 rounded-full transition-colors ${theme === 'dark' ? 'bg-accent' : 'bg-stone-300'}`}
            >
              <span
                className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all ${theme === 'dark' ? 'left-[18px]' : 'left-0.5'}`}
              />
            </span>
          </button>
          <div className="flex items-center gap-3 px-2 h-11">
            <span className="w-7 h-7 shrink-0 rounded-full bg-accent text-on-accent grid place-items-center text-xs font-semibold">
              {user.email.slice(0, 1).toUpperCase()}
            </span>
            <span className="flex-1 min-w-0 truncate text-[13px] text-stone-600" title={user.email}>
              {user.email}
            </span>
            <button onClick={() => void signOut()} className="text-[13px] text-stone-500 hover:text-ink">
              Sign out
            </button>
          </div>
        </footer>
      </aside>

      <main className="flex-1 min-w-0 flex flex-col relative">
        <div className="flex items-center gap-3 h-14 px-4 md:px-6 border-b border-line">
          <button onClick={() => setSidebarOpen(true)} className="md:hidden text-sm font-medium" aria-label="Open chats">
            ☰
          </button>
          <span className="flex-1 min-w-0 truncate font-semibold">{openTitle ?? 'New chat'}</span>
          <button
            onClick={() => setFilesOpen((o) => !o)}
            aria-expanded={filesOpen}
            className="flex items-center gap-1.5 h-8 px-3 rounded-full border border-line text-[13px] text-stone-700 hover:bg-chip"
          >
            <FileIcon />
            {fileCount === 0 ? 'Add files' : `${fileCount} file${fileCount === 1 ? '' : 's'}`}
          </button>
        </div>

        <div className="flex-1 min-h-0 flex relative">
        <ChatView
          key={conversationId ?? 'new'}
          conversationId={conversationId}
          messages={messages}
          setMessages={setMessages}
          documents={documents ?? []}
          scope={scope}
          onClearScope={() => setScope(null)}
          onAddFiles={() => files.current?.openPicker()}
          onDropFiles={(list) => files.current?.addFiles(list)}
          onShowFiles={() => setFilesOpen(true)}
          onConversationCreated={(id) => {
            loadSeq.current++;
            currentChat.current = id;
            setConversationId(id);
            void refreshConversations();
          }}
          onAsked={() => void refreshConversations()}
        />

        {/* The chat's files: kept mounted (uploads keep running) and slid in when opened. */}
        {filesOpen && (
          <button
            aria-label="Close files"
            onClick={() => setFilesOpen(false)}
            className="absolute inset-0 z-10 bg-black/20 dark:bg-black/50 md:hidden"
          />
        )}
        <aside
          aria-label="Files in this chat"
          className={`${filesOpen ? 'flex' : 'hidden'} absolute inset-y-0 right-0 z-20 w-full sm:w-[380px] md:static md:w-[340px] md:shrink-0 md:shadow-none flex-col bg-surface border-l border-line shadow-xl`}
        >
          <div className="flex items-center justify-between px-4 h-12 border-b border-line">
            <span className="text-sm font-semibold">Files in this chat</span>
            <button onClick={() => setFilesOpen(false)} className="text-sm text-stone-500 hover:text-ink" aria-label="Close files">
              ✕
            </button>
          </div>
          <div className="flex-1 overflow-y-auto">
            <DocumentList
              ref={files}
              onAttention={() => setFilesOpen(true)}
              user={user}
              chatTitle={conversationId ? (openTitle ?? 'this chat') : null}
              documents={documents}
              scope={scope}
              ensureConversation={ensureConversation}
              onScope={(d) => {
                setScope(d);
                setFilesOpen(false);
              }}
              onChanged={async () => {
                await refreshDocuments();
                void refreshConversations();
              }}
              onDeleted={onDocumentDeleted}
            />
          </div>
        </aside>
        </div>
      </main>
    </div>
  );
}

/** "Today", "Yesterday", "Previous 7 days", "Earlier", like other chat apps. */
function groupByDay(chats: Conversation[]) {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const day = 24 * 60 * 60 * 1000;
  const label = (iso: string) => {
    const t = new Date(iso).getTime();
    if (t >= startOfToday.getTime()) return 'Today';
    if (t >= startOfToday.getTime() - day) return 'Yesterday';
    if (t >= startOfToday.getTime() - 7 * day) return 'Previous 7 days';
    return 'Earlier';
  };
  const groups: { label: string; chats: Conversation[] }[] = [];
  for (const c of chats) {
    const l = label(c.updatedAt);
    const g = groups.find((x) => x.label === l);
    if (g) g.chats.push(c);
    else groups.push({ label: l, chats: [c] });
  }
  return groups;
}

const iconProps = {
  width: 16,
  height: 16,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
};
function PlusIcon() {
  return (
    <svg {...iconProps}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}
function FileIcon() {
  return (
    <svg {...iconProps} width={14} height={14}>
      <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" />
      <path d="M14 3v6h6" />
    </svg>
  );
}
function SunIcon() {
  return (
    <svg {...iconProps}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </svg>
  );
}
function MoonIcon() {
  return (
    <svg {...iconProps}>
      <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
    </svg>
  );
}

function ChatRow({
  chat,
  active,
  onOpen,
  onRename,
  onDelete,
}: {
  chat: Conversation;
  active: boolean;
  onOpen: () => void;
  onRename: (title: string) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const [mode, setMode] = useState<'view' | 'rename' | 'confirm'>('view');
  const [title, setTitle] = useState(chat.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      setMode('view');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  if (mode === 'rename') {
    return (
      <li className="px-1 py-1">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const t = title.trim();
            if (t && t !== chat.title) void run(() => onRename(t));
            else setMode('view');
          }}
          className="flex items-center gap-1.5"
        >
          <input
            autoFocus
            value={title}
            maxLength={80}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setTitle(chat.title);
                setMode('view');
              }
            }}
            aria-label="Chat name"
            className="flex-1 min-w-0 rounded-md border border-stone-300 bg-surface px-2 py-1 text-sm outline-none focus:border-accent"
          />
          <button disabled={busy} className="text-xs font-medium text-accent px-1">
            Save
          </button>
        </form>
        {error && <p className="text-xs text-red-700 mt-1">{error}</p>}
      </li>
    );
  }

  return (
    <li className="group">
      <div className={`flex items-center rounded-lg ${active ? 'bg-chip' : 'hover:bg-chip'}`}>
        <button
          onClick={onOpen}
          aria-current={active ? 'page' : undefined}
          className={`flex-1 min-w-0 text-left px-2.5 py-2 text-sm ${active ? 'font-medium text-ink' : 'text-stone-700'}`}
        >
          <span className="block truncate">{chat.title}</span>
        </button>
        <button
          onClick={() => {
            setTitle(chat.title);
            setMode('rename');
          }}
          aria-label={`Rename chat ${chat.title}`}
          title="Rename"
          className="opacity-0 group-hover:opacity-100 focus:opacity-100 text-stone-400 hover:text-ink px-1.5 text-sm"
        >
          ✎
        </button>
        <button
          onClick={() => setMode('confirm')}
          aria-label={`Delete chat ${chat.title}`}
          title="Delete"
          className="opacity-0 group-hover:opacity-100 focus:opacity-100 text-stone-400 hover:text-red-600 px-2 text-sm"
        >
          ×
        </button>
      </div>
      {mode === 'confirm' && (
        <div className="mt-1 rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs text-red-900 space-y-2">
          <p>
            Delete <strong>{chat.title}</strong>
            {chat.fileCount > 0
              ? ` and its ${chat.fileCount} file${chat.fileCount === 1 ? '' : 's'}? The files and their searchable text are removed too.`
              : '?'}{' '}
            This can&apos;t be undone.
          </p>
          <div className="flex gap-2">
            <button
              onClick={() => void run(onDelete)}
              disabled={busy}
              className="rounded-md bg-red-700 dark:bg-red-600 text-white dark:text-stone-50 px-3 py-1.5 font-medium disabled:opacity-60"
            >
              {busy ? 'Deleting…' : 'Delete chat'}
            </button>
            <button onClick={() => setMode('view')} className="rounded-md px-3 py-1.5 text-stone-700">
              Cancel
            </button>
          </div>
          {error && <p className="text-red-700">{error}</p>}
        </div>
      )}
    </li>
  );
}
