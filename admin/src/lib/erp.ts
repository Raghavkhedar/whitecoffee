// The ERP decides who may use which screen (ERP DECISIONS 233, 234). Its API is on this same address
// (`/api/v1/`, passed through by the server). The access token lives in memory only; a reload gets a new
// one from the ERP that frames us, or from the ERP's httpOnly refresh cookie.
import { signInWithCustomToken, signOut } from 'firebase/auth';
import { auth } from './firebase';
import { ERP } from './config';

export interface Mine { admin: boolean; screens: string[] }
export interface PersonAccess extends Mine { public_id: string; name: string; employee_code: string }

export class ErpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

let access = '';
let company = '';

// Framed inside the ERP: whoever is signed in there is signed in here.
function askErp(): Promise<string> {
  if (window.parent === window) return Promise.resolve('');
  return new Promise(resolve => {
    const done = (token: string) => { window.removeEventListener('message', receive); clearTimeout(timer); resolve(token); };
    const receive = (event: MessageEvent) => {
      if (event.origin !== ERP || event.source !== window.parent || event.data?.type !== 'wc-session') return;
      done(event.data.access);
    };
    const timer = setTimeout(() => done(''), 3000);
    window.addEventListener('message', receive);
    window.parent.postMessage({ type: 'wc-need-session' }, ERP);
  });
}

async function renew(): Promise<boolean> {
  access = await askErp();
  if (!access) {
    const res = await fetch('/api/v1/auth/refresh/', { method: 'POST', credentials: 'same-origin' });
    access = res.ok ? (await res.json()).access : '';
  }
  return !!access;
}

async function call<T>(path: string, init: RequestInit = {}, again = true): Promise<T> {
  const res = await fetch(`/api/v1/${path}`, {
    ...init,
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(access ? { Authorization: `Bearer ${access}` } : {}),
      ...(company ? { 'X-Company-Id': company } : {}),
    },
  });
  if (res.status === 401 && again && !path.startsWith('auth/login') && (await renew())) return call<T>(path, init, false);
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new ErpError(res.status, body?.error?.message ?? 'The ERP did not answer.');
  return body as T;
}

/** Every row of a paged list. `path` ends in `?` or `&`. */
async function everyPage<T>(path: string): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 1; ; page++) {
    const data = await call<{ next: string | null; results: T[] }>(`${path}page=${page}&page_size=100`);
    rows.push(...data.results);
    if (!data.next) return rows;
  }
}

export async function erpLogin(email: string, password: string): Promise<void> {
  access = (await call<{ access: string }>('auth/login/', { method: 'POST', body: JSON.stringify({ email, password }) })).access;
}

/**
 * Sign in from the ERP session: this account's screens, and the Firebase sign-in the data still needs
 * until it moves to the ERP. Throws when there is no ERP session or no way into the panel.
 */
export async function erpSession(): Promise<{ uid: string; mine: Mine }> {
  if (window.parent !== window || !access) {
    if (!(await renew())) throw new ErpError(401, 'Sign in with your ERP email and password.');
  }
  const me = await call<{ companies: { public_id: string; grants: Record<string, string> }[] }>('auth/me/');
  company = me.companies.find(c => c.grants.whitecoffee)?.public_id ?? '';
  if (!company) throw new ErpError(403, 'This ERP account has no access to WhiteCoffee.');
  const mine = await call<Mine>('whitecoffee/me/');
  const { token } = await call<{ token: string }>('whitecoffee/token/', { method: 'POST' });
  const { user } = await signInWithCustomToken(auth, token);
  return { uid: user.uid, mine };
}

export async function erpSignOut(): Promise<void> {
  await call('auth/logout/', { method: 'POST' }).catch(() => {});
  access = '';
  company = '';
  await signOut(auth);
}

export interface CalendarLeave { name: string; employee_code: string; role: string; leave_type: string; dates: string[] }

/** Approved leave with a day off in the month (yyyy-MM). */
export const leaveCalendar = (month: string) => everyPage<CalendarLeave>(`whitecoffee/leave-calendar/?month=${month}&`);

export interface AttendanceMonth {
  people: { uid: string; name: string; employee_code: string; role: string; pl_balance: string | null }[];
  statuses: { uid: string; date: string; status: string }[];
  planned: { uid: string; date: string; start: string; end: string; declared_ot_minutes: number }[];
  holidays: { date: string; title: string; description: string }[];
}
export interface Punch { uid: string; type: string; at: number | null; place: string; auto_logout: boolean; flags: string[] }

export const attendanceMonth = (month: string) => call<AttendanceMonth>(`whitecoffee/attendance/month/?month=${month}`);
export const attendanceDay = (date: string) => call<Punch[]>(`whitecoffee/attendance/day/?date=${date}`);

export interface ActivityPunch { id: string; type: string; at: number | null; place: string }
export interface DayActivity {
  uid: string; name: string; employee_code: string; role: string;
  punches: ActivityPunch[];
  corrections: { id: string; removed: ActivityPunch[]; reason: string; by: string; at: number | null }[];
}
export interface DashboardCounts { staff: number; checked_in_today: number; pending_actions: number; earliest_pending: number | null }
export interface LivePerson { uid: string; name: string; role: string; type: string; at: number | null; place: string }
export interface DashboardLeave {
  id: string; uid: string; name: string; leave_type: string; from_date: string; to_date: string;
  total_days: string; status: string; submitted_at: number | null;
}

export const dailyActivity = (date: string) => everyPage<DayActivity>(`whitecoffee/daily-activity/?date=${date}&`);
export const dashboardCounts = () => call<DashboardCounts>('whitecoffee/dashboard/');
export const dashboardLive = () => everyPage<LivePerson>('whitecoffee/dashboard/live/?');
export const dashboardLeaves = () => everyPage<DashboardLeave>('whitecoffee/dashboard/leaves/?');

export type NoticeGroup = 'all' | 'operations' | 'office' | 'sales' | 'specific';
export interface NoticeRecipient { uid: string; name: string; employee_code: string; role: string }
export interface SentNotice {
  public_id: string; title: string; body: string; type: string; recipients: NoticeGroup;
  recipient_count: number; sent_by_name: string; sent_at: string | null;
}

export const noticeRecipients = () => everyPage<NoticeRecipient>('whitecoffee/notices/recipients/?');
/** The latest 20, as the screen shows. */
export const sentNotices = async () =>
  (await call<{ results: SentNotice[] }>('whitecoffee/notices/?page_size=20')).results;
export const sendNotice = (notice: { title: string; body: string; type: string; recipients: NoticeGroup; uid?: string }) =>
  call<SentNotice>('whitecoffee/notices/', { method: 'POST', body: JSON.stringify(notice) });

export const listAccess = () => everyPage<PersonAccess>('whitecoffee/access/?');

export async function setScreens(personId: string, screens: string[]): Promise<void> {
  await call(`whitecoffee/access/${personId}/`, { method: 'PUT', body: JSON.stringify({ screens }) });
}
