'use client';

import { useEffect, useState } from 'react';

export default function LoginPage() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // The API redirects back here with ?error=... if Google sign-in fails or is cancelled.
    setError(new URLSearchParams(window.location.search).get('error'));
  }, []);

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
        <div className="w-full max-w-sm space-y-6">
          <div>
            <div className="font-serif text-2xl md:hidden mb-6">DocChat</div>
            <h2 className="text-xl font-semibold">Sign in to DocChat</h2>
            <p className="text-sm text-stone-500 mt-1">
              Use your Google account. New here? Signing in creates your private workspace.
            </p>
          </div>

          {error && (
            <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              {error}
            </p>
          )}

          {/* A plain link: the API starts the OAuth flow and redirects to Google. */}
          <a
            href="/api/auth/google"
            onClick={() => setBusy(true)}
            aria-disabled={busy}
            className={`flex w-full items-center justify-center gap-3 rounded-lg border border-stone-300 bg-surface py-2.5 font-medium hover:bg-stone-50 ${
              busy ? 'pointer-events-none opacity-60' : ''
            }`}
          >
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 48 48">
              <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
              <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
              <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
              <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
            </svg>
            {busy ? 'Redirecting to Google…' : 'Continue with Google'}
          </a>

          <p className="text-xs text-stone-500 leading-relaxed">
            We only receive your name and verified email address from Google. Your documents are never shared with
            other users.
          </p>
        </div>
      </section>
    </main>
  );
}
