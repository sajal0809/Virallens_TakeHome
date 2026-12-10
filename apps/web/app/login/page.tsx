'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { api } from '@/lib/api';

export default function LoginPage() {
  const router = useRouter();
  const [mode, setMode] = useState<'login' | 'signup'>('signup');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(`/api/auth/${mode}`, { method: 'POST', json: { email, password } });
      router.replace('/');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="min-h-full grid md:grid-cols-2">
      <section className="hidden md:flex flex-col justify-between bg-ink text-stone-100 p-12">
        <div className="font-serif text-2xl">DocChat</div>
        <div className="space-y-6 max-w-md">
          <h1 className="font-serif text-4xl leading-tight">Ask your documents. See exactly where every answer comes from.</h1>
          <ul className="space-y-3 text-stone-300 text-sm leading-relaxed">
            <li>Every answer quotes the passage and page it came from. If the answer isn&apos;t in your documents, it says so.</li>
            <li>Your files are private to your account and are deleted completely when you delete them.</li>
            <li>Upload a new version and answers come only from the latest one.</li>
          </ul>
        </div>
        <p className="text-xs text-stone-500">PDF, Word, text and Markdown, up to 50 MB each.</p>
      </section>

      <section className="flex items-center justify-center p-6">
        <form onSubmit={submit} className="w-full max-w-sm space-y-5">
          <div>
            <div className="font-serif text-2xl md:hidden mb-6">DocChat</div>
            <h2 className="text-xl font-semibold">{mode === 'signup' ? 'Create your account' : 'Welcome back'}</h2>
            <p className="text-sm text-stone-500 mt-1">
              {mode === 'signup' ? 'Free. Takes ten seconds.' : 'Sign in to your documents.'}
            </p>
          </div>
          <label className="block">
            <span className="text-sm font-medium">Email</span>
            <input
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 outline-none focus:border-accent focus:ring-2 focus:ring-accent-soft"
            />
          </label>
          <label className="block">
            <span className="text-sm font-medium">Password</span>
            <input
              type="password"
              required
              minLength={8}
              autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 outline-none focus:border-accent focus:ring-2 focus:ring-accent-soft"
            />
            {mode === 'signup' && <span className="text-xs text-stone-500">At least 8 characters.</span>}
          </label>
          {error && (
            <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              {error}
            </p>
          )}
          <button
            disabled={busy}
            className="w-full rounded-lg bg-accent text-white py-2.5 font-medium hover:bg-teal-800 disabled:opacity-60"
          >
            {busy ? 'Please wait…' : mode === 'signup' ? 'Create account' : 'Sign in'}
          </button>
          <p className="text-sm text-center text-stone-600">
            {mode === 'signup' ? 'Already have an account?' : 'New here?'}{' '}
            <button
              type="button"
              onClick={() => {
                setMode(mode === 'signup' ? 'login' : 'signup');
                setError(null);
              }}
              className="text-accent font-medium hover:underline"
            >
              {mode === 'signup' ? 'Sign in' : 'Create an account'}
            </button>
          </p>
        </form>
      </section>
    </main>
  );
}
