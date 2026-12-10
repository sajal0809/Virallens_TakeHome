'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Workspace } from '@/components/Workspace';
import { api, ApiError, type User } from '@/lib/api';

export default function Home() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);

  useEffect(() => {
    api<{ user: User }>('/api/auth/me')
      .then((r) => setUser(r.user))
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) router.replace('/login');
      });
  }, [router]);

  if (!user) {
    return <div className="h-full grid place-items-center text-stone-400 text-sm">Loading…</div>;
  }
  return <Workspace user={user} />;
}
