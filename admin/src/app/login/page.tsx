'use client';
import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { erpLogin, erpSession, erpSignOut, ErpError } from '@/lib/erp';
import { hasPortalAccess, landingPath, withErpAccess } from '@/lib/portalAccess';
import type { User } from '@/types';

// Sign-in is the ERP's (ERP DECISIONS 233). There is no "Forgot password?" here: ERP passwords are reset in the ERP.
export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError]       = useState('');
  const [loading, setLoading]   = useState(false);

  async function enter() {
    const { uid, mine } = await erpSession();
    const snap = await getDoc(doc(db, 'users', uid));
    const u = snap.exists() ? withErpAccess({ id: snap.id, ...snap.data() } as User, mine) : null;
    if (!u || !hasPortalAccess(u)) {
      await erpSignOut();
      throw new ErpError(403, 'Access denied. This portal is for admins and tagged staff only.');
    }
    router.replace(landingPath(u));
  }

  // Already signed in to the ERP (framed inside it, or from last time): go straight in.
  useEffect(() => {
    enter().catch((e: unknown) => {
      if (e instanceof ErpError && e.status !== 401) setError(e.message);
    });
    // once per visit to this page
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      await erpLogin(email, password);
      await enter();
    } catch (err) {
      setError(err instanceof ErpError ? err.message : 'Could not sign in. Try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-4">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <div className="text-4xl mb-3">☕</div>
          <h1 className="text-2xl font-bold text-text-primary">WhiteCoffee Admin</h1>
          <p className="text-text-secondary text-sm mt-1">Senken Engineering — Operations Portal</p>
        </div>

        <div className="card">
          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="label">ERP email</label>
              <input
                type="email"
                className="input"
                placeholder="name@senkenindia.in"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={email}
                onChange={e => setEmail(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="label">Password</label>
              <input
                type="password"
                className="input"
                placeholder="••••••••"
                value={password}
                onChange={e => setPassword(e.target.value)}
                required
              />
            </div>
            {error && <p className="text-red-500 text-sm">{error}</p>}
            <button type="submit" className="btn-primary w-full" disabled={loading}>
              {loading ? 'Signing in…' : 'Sign In'}
            </button>
            <p className="text-center text-xs text-text-secondary">
              Forgotten your password? Ask an administrator to set a new one.
            </p>
          </form>
        </div>
      </div>
    </div>
  );
}
