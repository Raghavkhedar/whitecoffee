// The ERP decides who may use which screen (ERP DECISIONS 233, 234). Its API is on this same address
// (`/api/v1/`, passed through by the server). The access token lives in memory only; a reload gets a new
// one from the ERP that frames us, or from the ERP's httpOnly refresh cookie.
import type { AttendanceRecord, AttendanceStatus, Holiday, OtApproval, PlannedHours, User } from '@/types';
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

/** The reasons in an ERP error: a list, or lists by field. */
const reasons = (details: unknown): string[] =>
  details && typeof details === 'object' ? Object.values(details).flatMap(reasons) : details ? [String(details)] : [];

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
  if (!res.ok) {
    throw new ErpError(res.status, reasons(body?.error?.details).join(' ') || body?.error?.message || 'The ERP did not answer.');
  }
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
const put = <T>(path: string, body: object) => call<T>(path, { method: 'PUT', body: JSON.stringify(body) });
/** Times are HH:MM, 24-hour. Operations staff only. */
export const planShift = (uid: string, date: string, start: string, end: string, declaredOtMinutes: number) =>
  put<AttendanceMonth['planned'][number]>('whitecoffee/attendance/planned/', { uid, date, start, end, declared_ot_minutes: declaredOtMinutes });
/** Marking also owes 8 hours back; clearing removes that too. Operations staff only. */
export const setWeeklyOff = (uid: string, date: string, off: boolean) =>
  put<AttendanceMonth['statuses'][number]>('whitecoffee/attendance/weekly-off/', { uid, date, off });
export const saveHoliday = (date: string, title: string, description: string) =>
  put<AttendanceMonth['holidays'][number]>(`whitecoffee/attendance/holidays/${date}/`, { title, description });
export const removeHoliday = (date: string) => call<null>(`whitecoffee/attendance/holidays/${date}/`, { method: 'DELETE' });

export interface SiteEntry {
  id: string; uid: string; name: string; employee_code: string; type: string; at: number | null; place: string;
  site_id: string; visit_type: string; work_done: string[];
}
/** Operations staff's site check-ins and check-outs, by person and time. */
export const siteEntries = (date: string) => everyPage<SiteEntry>(`whitecoffee/manpower/?date=${date}&`);
export const saveSiteEntry = (id: string, body: { site_id: string; visit_type: string; work_done: string[] }) =>
  put<SiteEntry>(`whitecoffee/manpower/${id}/`, body);

export interface ActivityPunch { id: string; type: string; at: number | null; place: string }
export interface DayActivity {
  uid: string; name: string; employee_code: string; role: string;
  punches: ActivityPunch[];
  corrections: { id: string; removed: ActivityPunch[]; reason: string; by: string; at: number | null }[];
}
export interface DashboardCounts { staff: number; checked_in_today: number; pending_actions: number; earliest_pending: number | null }
export interface LivePerson { uid: string; name: string; role: string; type: string; at: number | null; place: string }
export interface DashboardLeave {
  id: string; name: string; leave_type: string; from_date: string; to_date: string;
  total_days: string; status: string; submitted_at: number | null;
}

export const dailyActivity = (date: string) => everyPage<DayActivity>(`whitecoffee/daily-activity/?date=${date}&`);
/** Removes today's punches after `keep`. `removing` is what was shown: the ERP refuses if there are others now. */
export const restorePunches = (body: { uid: string; date: string; keep: string; removing: string[]; reason: string }) =>
  call<{ removed: number }>('whitecoffee/daily-activity/restore/', { method: 'POST', body: JSON.stringify(body) });
export const dashboardCounts = () => call<DashboardCounts>('whitecoffee/dashboard/');
export const dashboardLive = () => everyPage<LivePerson>('whitecoffee/dashboard/live/?');
export const dashboardLeaves = () => everyPage<DashboardLeave>('whitecoffee/dashboard/leaves/?');

export interface Leave {
  id: string; uid: string; name: string; employee_code: string; leave_type: string; from_date: string; to_date: string;
  total_days: string; reason: string; status: string; submitted_at: number | null;
  approved_dates: string[] | null; approved_by: string | null; approver_comment: string | null;
  cancelled_dates: string[] | null; cancelled_by: string | null; cancel_comment: string | null;
  holidays: { date: string; title: string }[];
}

/** Every status when `status` is empty. */
export const leaveRequests = (status: string) => everyPage<Leave>(`whitecoffee/leaves/?status=${status}&`);
const decide = <T>(id: string, what: string, body: object) =>
  call<T>(`whitecoffee/leaves/${id}/${what}/`, { method: 'POST', body: JSON.stringify(body) });
/** Without `dates`, every day asked for. The ERP scores past days and tells the employee what they need to know. */
export const approveLeave = (id: string, comment = '', dates?: string[]) => decide<Leave>(id, 'approve', { comment, dates });
export const rejectLeave = (id: string, comment = '') => decide<Leave>(id, 'reject', { comment });
export const cancelLeave = (id: string, dates: string[], reason: string) =>
  decide<{ cancelled: string[]; skipped: string[]; refunded_days: number }>(id, 'cancel', { dates, reason });

export interface Regularization {
  id: string; uid: string; name: string; employee_code: string; date: string | null; original_status: string; reason: string;
  status: string; approved_status: string | null; approved_by: string | null; approver_comment: string | null;
  claimed_km: number | null; earns_conveyance: boolean; rest_day: boolean; punches: { type: string; at: number }[];
}

/** Every status when `status` is empty, every month when `month` (yyyy-MM) is. */
export const regularizations = (status: string, month: string) =>
  everyPage<Regularization>(`whitecoffee/regularizations/?status=${status}&month=${month}&`);
export const approveRegularization = (
  id: string, body: { status: string; comment: string; paid?: boolean; in_time?: string; out_time?: string; km?: string },
) => call<Regularization>(`whitecoffee/regularizations/${id}/approve/`, { method: 'POST', body: JSON.stringify(body) });
export const rejectRegularization = (id: string, comment: string) =>
  call<Regularization>(`whitecoffee/regularizations/${id}/reject/`, { method: 'POST', body: JSON.stringify({ comment }) });
/** Open: staff may ask about a past day, not only today. */
export const regularizationWindow = () => call<{ open: boolean }>('whitecoffee/regularizations/window/');
export const setRegularizationWindow = (open: boolean) =>
  call<{ open: boolean }>('whitecoffee/regularizations/window/', { method: 'PUT', body: JSON.stringify({ open }) });

/** Money and kilometres come as text. `amount` is what counts towards pay: 0 until approved. */
export interface ConveyanceDay {
  id: string; uid: string; name: string; employee_code: string; date: string; route: string;
  km: string; rate: string; computed: string; amount: string; status: string; decided_by: string;
}
export interface ConveyanceRates { public_transport: string; own_vehicle: string }

export const conveyanceMonth = (month: string) => everyPage<ConveyanceDay>(`whitecoffee/conveyance/?month=${month}&`);
export const approveConveyance = (id: string, amount: string, comment: string) =>
  call<ConveyanceDay>(`whitecoffee/conveyance/${id}/approve/`, { method: 'POST', body: JSON.stringify({ amount, comment }) });
export const rejectConveyance = (id: string, comment: string) =>
  call<ConveyanceDay>(`whitecoffee/conveyance/${id}/reject/`, { method: 'POST', body: JSON.stringify({ comment }) });
export const conveyanceRates = () => call<ConveyanceRates>('whitecoffee/conveyance/rates/');
export const setConveyanceRates = (rates: ConveyanceRates) => put<ConveyanceRates>('whitecoffee/conveyance/rates/', rates);

export interface Submission {
  id: string; uid: string; name: string; employee_code: string; submitted_at: string | null;
  /** Who answers for a transfer. null: nobody was named; empty: someone not in the ERP. */
  responsible: string | null;
  details: Record<string, unknown>; photos: string[]; missing_photos: number; can_edit: boolean; can_close: boolean;
}

export const submissions = (kind: string) => everyPage<Submission>(`whitecoffee/submissions/?kind=${kind}&`);
export const editSubmission = (id: string, changes: Record<string, string>) =>
  call<Submission>(`whitecoffee/submissions/${id}/`, { method: 'PATCH', body: JSON.stringify({ changes }) });
/** `seen…` is what the screen showed: the ERP refuses if the answer has changed since. */
export const receiveTransfer = (id: string, seenStatus: string, seenNote: string) =>
  call<Submission>(`whitecoffee/submissions/${id}/received/`, {
    method: 'POST', body: JSON.stringify({ seen_status: seenStatus, seen_note: seenNote }),
  });

/** A submission's photo, as an address for this page only. Give it to URL.revokeObjectURL when done. */
export async function submissionPhoto(id: string, again = true): Promise<string> {
  const res = await fetch(`/api/v1/whitecoffee/submissions/photos/${id}/`, {
    credentials: 'same-origin', headers: { Authorization: `Bearer ${access}`, 'X-Company-Id': company },
  });
  if (res.status === 401 && again && (await renew())) return submissionPhoto(id, false);
  if (!res.ok) throw new ErpError(res.status, 'The photo could not be opened.');
  return URL.createObjectURL(await res.blob());
}

interface HoursRange {
  people: AttendanceMonth['people'];
  punches: { uid: string; date: string; type: string; at: number | null }[];
  statuses: { uid: string; date: string; status: string; in_time: string; out_time: string }[];
  planned: AttendanceMonth['planned'];
  overtime: {
    uid: string; date: string; requested: number; approved: number; settled: number;
    status: string; manual: boolean; reason: string; by: string;
  }[];
  holidays: AttendanceMonth['holidays'];
}

/** What a range's hours are added up from, in the shapes `otLedger` and `otAggregate` read. */
export async function hoursRange(start: string, end: string) {
  const r = await call<HoursRange>(`whitecoffee/hours/?start=${start}&end=${end}`);
  return {
    users: r.people.map(p => ({
      id: p.uid, name: p.name, employeeId: p.employee_code, role: p.role,
      plBalance: p.pl_balance === null ? undefined : Number(p.pl_balance),
    }) as User),
    events: r.punches.map((p, i) => ({
      id: String(i), userId: p.uid, date: p.date, type: p.type, timestamp: { seconds: p.at ?? 0 },
    }) as unknown as AttendanceRecord),
    statuses: r.statuses.map(s => ({
      id: s.date, userId: s.uid, date: s.date, status: s.status, inTime: s.in_time, outTime: s.out_time,
    }) as AttendanceStatus),
    planned: r.planned.map((p): PlannedHours => ({
      id: p.date, userId: p.uid, date: p.date, startTime: p.start, endTime: p.end, declaredOtMins: p.declared_ot_minutes,
    })),
    approvals: r.overtime.map(o => ({
      id: o.date, userId: o.uid, date: o.date, requestedMins: o.requested, approvedMins: o.approved, settledMins: o.settled,
      status: o.status, manual: o.manual, reason: o.reason, approvedBy: o.by,
    }) as OtApproval),
    holidays: r.holidays.map((h): Holiday => ({ id: h.date, ...h })),
  };
}

/** `manual` grants minutes the punches do not show. The ERP never grants more than waits on the day. */
export const decideOvertime = (
  uid: string, date: string, decision: 'approve' | 'reject' | 'manual', reason: string, minutes = 0,
) => call<HoursRange['overtime'][number]>('whitecoffee/overtime/', {
  method: 'POST', body: JSON.stringify({ uid, date, decision, reason, minutes }),
});

/** Requests waiting, 0 for a screen this account does not have. */
export const waiting = () => call<{ leaves: number; regularizations: number; overtime_days: number }>('whitecoffee/waiting/');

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
