'use client';
import { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { erpSession, erpSignOut } from '@/lib/erp';
import Sidebar from '@/components/Sidebar';
import Header from '@/components/Header';
import { AccessProvider } from '@/components/AccessContext';
import { hasPortalAccess, canAccess, landingPath, withErpAccess } from '@/lib/portalAccess';
import type { User } from '@/types';

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const router   = useRouter();
  const pathname = usePathname();
  const [user, setUser]   = useState<User | null>(null);
  const [ready, setReady] = useState(false);
  const [navOpen, setNavOpen] = useState(false);

  useEffect(() => {
    let gone = false;
    (async () => {
      try {
        const { uid, mine } = await erpSession();
        const snap = await getDoc(doc(db, 'users', uid));
        const u = snap.exists() ? withErpAccess({ id: snap.id, ...snap.data() } as User, mine) : null;
        if (!u || !hasPortalAccess(u)) { await erpSignOut(); throw new Error('no access'); }
        if (!gone) { setUser(u); setReady(true); }
      } catch {
        if (!gone) router.replace('/login');
      }
    })();
    return () => { gone = true; };
  }, [router]);

  // Central per-tab URL guard: a user who reaches a tab they lack — a hand-typed URL,
  // or the default /dashboard for a tagged manager — is redirected to their first
  // allowed tab. Loop-safe because landingPath() always returns an allowed path.
  useEffect(() => {
    if (ready && user && !canAccess(user, pathname)) {
      router.replace(landingPath(user));
    }
  }, [ready, user, pathname, router]);

  // Close the mobile nav drawer whenever the route changes.
  useEffect(() => { setNavOpen(false); }, [pathname]);

  // Hold the loading screen until access is verified AND the current path is allowed,
  // so a disallowed page's content never flashes before the redirect above fires.
  if (!ready || !user || !canAccess(user, pathname)) {
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="text-text-secondary">Verifying access…</div>
      </div>
    );
  }

  return (
    <AccessProvider value={{ user }}>
      <div className="flex h-screen w-full overflow-hidden bg-background">
        <Sidebar open={navOpen} onClose={() => setNavOpen(false)} />
        <div className="flex-1 flex flex-col min-w-0 h-full">
          <Header onMenuClick={() => setNavOpen(true)} />
          <main className="flex-1 overflow-y-auto px-4 py-4 md:px-[30px] md:py-[26px] pb-12">{children}</main>
        </div>
      </div>
    </AccessProvider>
  );
}
