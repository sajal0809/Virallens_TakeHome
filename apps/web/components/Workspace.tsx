'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Conversation, type DocumentItem, type Message, type User } from '@/lib/api';
import { ChatView } from './ChatView';
import { DocumentList } from './DocumentList';

export function Workspace({ user }: { user: User }) {
  const router = useRouter();
  const [documents, setDocuments] = useState<DocumentItem[] | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [scope, setScope] = useState<DocumentItem | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const loadSeq = useRef(0);

  const refreshDocuments = useCallback(async () => {
    const { documents } = await api<{ documents: DocumentItem[] }>('/api/documents');
    setDocuments(documents);
    // Drop the scope if that document is gone.
    setScope((s) => (s && documents.some((d) => d.familyId === s.familyId) ? s : null));
  }, []);

  const refreshConversations = useCallback(async () => {
    const { conversations } = await api<{ conversations: Conversation[] }>('/api/conversations');
    setConversations(conversations);
  }, []);

  useEffect(() => {
    void refreshDocuments();
    void refreshConversations();
  }, [refreshDocuments, refreshConversations]);

  // While something is processing (e.g. after a reload mid-upload), poll for updates.
  const anyProcessing = documents?.some((d) => d.status === 'processing' || d.pendingVersion?.status === 'processing');
  useEffect(() => {
    if (!anyProcessing) return;
    const t = setInterval(() => void refreshDocuments(), 4000);
    return () => clearInterval(t);
  }, [anyProcessing, refreshDocuments]);

  async function openConversation(id: string | null) {
    const seq = ++loadSeq.current;
    setConversationId(id);
    setSidebarOpen(false);
    if (!id) {
      setMessages([]);
      return;
    }
    const { messages } = await api<{ messages: Message[] }>(`/api/conversations/${id}`);
    if (seq === loadSeq.current) setMessages(messages);
  }

  async function onDocumentDeleted() {
    await refreshDocuments();
    // Answers citing the deleted document were redacted server-side; reload the open chat.
    if (conversationId) await openConversation(conversationId);
  }

  async function deleteConversation(id: string) {
    await api(`/api/conversations/${id}`, { method: 'DELETE' });
    if (id === conversationId) await openConversation(null);
    await refreshConversations();
  }

  async function signOut() {
    await api('/api/auth/logout', { method: 'POST', json: {} });
    router.replace('/login');
  }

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

        <div className="flex-1 overflow-y-auto">
          <DocumentList
            user={user}
            documents={documents}
            scope={scope}
            onScope={(d) => {
              setScope(d);
              setSidebarOpen(false);
            }}
            onChanged={refreshDocuments}
            onDeleted={onDocumentDeleted}
          />

          <section className="px-4 py-4 border-t border-stone-200">
            <div className="flex items-center justify-between mb-2">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-stone-500">Chats</h2>
              <button onClick={() => void openConversation(null)} className="text-sm text-accent font-medium hover:underline">
                New chat
              </button>
            </div>
            {conversations.length === 0 ? (
              <p className="text-sm text-stone-400">No chats yet.</p>
            ) : (
              <ul className="space-y-0.5">
                {conversations.map((c) => (
                  <li key={c.id} className="group flex items-center">
                    <button
                      onClick={() => void openConversation(c.id)}
                      className={`flex-1 text-left truncate text-sm rounded-md px-2 py-1.5 hover:bg-stone-100 ${
                        c.id === conversationId ? 'bg-stone-100 font-medium' : ''
                      }`}
                    >
                      {c.title}
                    </button>
                    <button
                      onClick={() => void deleteConversation(c.id)}
                      aria-label={`Delete chat ${c.title}`}
                      className="opacity-0 group-hover:opacity-100 focus:opacity-100 text-stone-400 hover:text-red-600 px-2 text-sm"
                    >
                      ×
                    </button>
                  </li>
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
        <div className="md:hidden flex items-center gap-3 h-14 px-4 border-b border-stone-200 bg-white">
          <button onClick={() => setSidebarOpen(true)} className="text-sm font-medium">
            ☰ Documents
          </button>
          <span className="font-serif">DocChat</span>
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
            setConversationId(id);
            void refreshConversations();
          }}
          onAsked={() => void refreshConversations()}
        />
      </main>
    </div>
  );
}
