'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Conversation, type DocumentItem, type Message, type User } from '@/lib/api';
import { ChatView } from './ChatView';
import { DocumentList } from './DocumentList';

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
  const anyProcessing = documents?.some((d) => d.status === 'processing' || d.pendingVersion?.status === 'processing');
  useEffect(() => {
    if (!anyProcessing) return;
    const t = setInterval(() => void refreshDocuments(), 4000);
    return () => clearInterval(t);
  }, [anyProcessing, refreshDocuments]);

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

  return (
    <div className="h-full flex">
      <aside
        className={`${sidebarOpen ? 'flex' : 'hidden'} md:flex fixed md:static inset-0 z-30 md:z-auto w-full md:w-[340px] shrink-0 flex-col border-r border-stone-200 bg-white`}
      >
        <header className="flex items-center justify-between px-4 h-14 border-b border-stone-200">
          <div className="font-serif text-xl">DocChat</div>
          <button className="md:hidden text-sm text-stone-500" onClick={() => setSidebarOpen(false)}>
            Close
          </button>
        </header>

        <div className="px-4 pt-4">
          <button
            onClick={() => void openConversation(null)}
            className="w-full rounded-lg border border-stone-300 px-3 py-2 text-sm font-medium text-left hover:bg-stone-50"
          >
            + New chat
          </button>
        </div>

        <div className="flex-1 overflow-y-auto">
          <DocumentList
            user={user}
            chatTitle={conversationId ? (openTitle ?? 'this chat') : null}
            documents={documents}
            scope={scope}
            ensureConversation={ensureConversation}
            onScope={(d) => {
              setScope(d);
              setSidebarOpen(false);
            }}
            onChanged={async () => {
              await refreshDocuments();
              void refreshConversations();
            }}
            onDeleted={onDocumentDeleted}
          />

          <section className="px-4 py-4 border-t border-stone-200">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-stone-500 mb-2">Chats</h2>
            {conversations === null ? (
              <p className="text-sm text-stone-400">Loading…</p>
            ) : conversations.length === 0 ? (
              <p className="text-sm text-stone-400">No chats yet. Upload a file or ask a question to start one.</p>
            ) : (
              <ul className="space-y-0.5">
                {conversations.map((c) => (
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
            )}
          </section>
        </div>

        <footer className="px-4 py-3 border-t border-stone-200 flex items-center justify-between text-sm">
          <span className="truncate text-stone-500" title={user.email}>
            {user.email}
          </span>
          <button onClick={() => void signOut()} className="text-stone-600 hover:text-ink">
            Sign out
          </button>
        </footer>
      </aside>

      <main className="flex-1 min-w-0 flex flex-col">
        <div className="flex items-center gap-3 h-14 px-4 border-b border-stone-200 bg-white">
          <button onClick={() => setSidebarOpen(true)} className="md:hidden text-sm font-medium">
            ☰ Chats &amp; files
          </button>
          <span className="truncate font-medium text-sm md:text-base">{openTitle ?? 'New chat'}</span>
          {documents && documents.length > 0 && (
            <span className="shrink-0 text-xs text-stone-500">
              · {documents.length} file{documents.length === 1 ? '' : 's'}
            </span>
          )}
        </div>
        <ChatView
          key={conversationId ?? 'new'}
          conversationId={conversationId}
          messages={messages}
          setMessages={setMessages}
          documents={documents ?? []}
          scope={scope}
          onClearScope={() => setScope(null)}
          onConversationCreated={(id) => {
            loadSeq.current++;
            currentChat.current = id;
            setConversationId(id);
            void refreshConversations();
          }}
          onAsked={() => void refreshConversations()}
        />
      </main>
    </div>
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
            className="flex-1 min-w-0 rounded-md border border-stone-300 px-2 py-1 text-sm outline-none focus:border-accent"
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
      <div className={`flex items-center rounded-md ${active ? 'bg-stone-100' : 'hover:bg-stone-100'}`}>
        <button onClick={onOpen} className={`flex-1 min-w-0 text-left px-2 py-1.5 text-sm ${active ? 'font-medium' : ''}`}>
          <span className="block truncate">{chat.title}</span>
          {chat.fileCount > 0 && (
            <span className="block text-[11px] text-stone-400 font-normal">
              {chat.fileCount} file{chat.fileCount === 1 ? '' : 's'}
            </span>
          )}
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
              className="rounded-md bg-red-700 text-white px-3 py-1.5 font-medium disabled:opacity-60"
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
