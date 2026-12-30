'use client';

import {
  collection, collectionGroup, doc, getDocs, getDoc,
  setDoc, updateDoc, deleteDoc, deleteField, writeBatch,
  Timestamp, where, query, orderBy, limit, 
  
} from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { auth, db, functions } from './firebase';
import { istTodayStr, istDaysAgoStr } from './date';
import { PAY_FIELDS, type Pay } from './compensation';
import { usesConveyance, usesOtShortageLedger } from './roleCapabilities';
import { WO_DEBIT_MINS } from './otLedger';
import { pendingOtDayCount } from './otAggregate';
import { holidayEditError } from './holidayGuard';
// Site removed from import — site management not in use
// DailyAssignment, SiteAssignmentItem removed from import — daily assignment system not in use
import type { User, AttendanceRecord, AttendanceStatus, RegularizationRequest, ConveyanceRecord, PlannedHours, OtApproval, Holiday, Settlement, SpecialAllowance, AttendanceCorrection, WoLedgerEntry } from '@/types';

// ── Write attribution ─────────────────────────────────────────────────────
//
// Firestore triggers do NOT carry auth context: the onWrite trigger behind
// `firebase/functions/auditLog.js` receives the document, not the identity that wrote it.
// So "who changed this?" is answerable ONLY if the document records it. Every write that
// originates in this portal therefore stamps the acting auth uid; `lastModifiedBy` is the
// FIRST entry in the audit log's ACTOR_FIELDS list and is treated as authoritative there.
//
// `'unknown'` is written rather than omitting the field when there is no signed-in user —
// an explicit "we could not identify the writer" is more honest in an audit trail than a
// missing key, which reads identically to a legacy pre-stamping document.
//
// ⚠️ NOT every write may be stamped. Firestore rules use `changedKeysWithin(...)` to pin
// some updates to an exact key set; adding a key to one of those payloads makes the write
// DENIED. Those call sites are individually commented as EXEMPT below — do not "fix" them
// by wrapping them in stamped(). See `firebase/firestore.rules`.
export function stamped<T extends object>(data: T): T & { lastModifiedBy: string; lastModifiedAt: Timestamp } {
  return { ...data, lastModifiedBy: auth.currentUser?.uid ?? 'unknown', lastModifiedAt: Timestamp.now() };
}

// Add `months` calendar months to a "YYYY-MM-DD" date string, clamping to the target month's
// last day if it doesn't have enough days (2026-01-31 + 1 month → 2026-02-28, never the raw
// JS Date behavior of overflowing into March). Used only for wo_ledger's expiresAt (Protocol 3).
function addCalendarMonths(dateStr: string, months: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const targetIndex = (m - 1) + months;
  const targetYear = y + Math.floor(targetIndex / 12);
  const targetMonth = ((targetIndex % 12) + 12) % 12; // 0-11
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d, lastDayOfTargetMonth);
  return `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

// ── Users ─────────────────────────────────────────────────────────────────

// Offboarded users (`active === false`) are excluded by default so they drop out of
// every dashboard/attendance/notification view. Legacy users have no `active` field —
// missing must count as active. Pass `includeInactive` (Users page) to see everyone.
export async function getAllUsers(includeInactive = false): Promise<User[]> {
  const snap = await getDocs(collection(db, 'users'));
  const all  = snap.docs.map(d => ({ id: d.id, ...d.data() } as User));
  return includeInactive ? all : all.filter(u => u.active !== false);
}

/**
 * Pay lives in users/{uid}/compensation/current, NOT on the user doc — Firestore rules are
 * document-level, so any tab that reads a user doc to resolve a name would otherwise read
 * salaryRate too. Readable by admin and /ot-settlements only; written by admin only.
 */
export async function setCompensation(uid: string, pay: Partial<Pay>) {
  // Writes ONLY the fields actually supplied. Writing all four with `|| 0` would zero a
  // salary whenever a caller updated just one percentage — `merge: true` does not protect
  // against that, because the field IS present in the payload, explicitly set to 0.
  // Non-finite values are dropped rather than coerced, so an undefined or a stray string
  // can never overwrite real pay with 0.
  const payload: Record<string, unknown> = { updatedAt: Timestamp.now() };
  for (const field of PAY_FIELDS) {
    const v = pay[field];
    if (typeof v === 'number' && isFinite(v)) payload[field] = v;
  }
  await setDoc(doc(db, 'users', uid, 'compensation', 'current'), stamped(payload), { merge: true });
}

/**
 * uid → compensation doc, for the two surfaces allowed to see pay (Users, OT Settlements).
 * Callers merge it with `withPay`, which falls back per field to any legacy inline value.
 * Do NOT call this from a tab that lacks pay access — the read will be denied by rules.
 */
export async function getCompensationMap(): Promise<Map<string, Partial<Pay>>> {
  const snap = await getDocs(collectionGroup(db, 'compensation'));
  const out = new Map<string, Partial<Pay>>();
  for (const d of snap.docs) {
    const uid = d.ref.parent.parent?.id;
    if (uid) out.set(uid, d.data() as Partial<Pay>);
  }
  return out;
}

export async function createUserProfile(uid: string, data: Omit<User, 'id'>) {
  const { salaryRate, pfPercent, esiPercent, imprestPercent, homeLat, homeLng, conveyanceRateType, ...rest } = data;
  await setDoc(doc(db, 'users', uid), stamped({
    ...rest,
    homeLat: homeLat || null,
    homeLng: homeLng || null,
    conveyanceRateType: conveyanceRateType || null,
    plBalance: 0,
    active: true,
    createdAt: Timestamp.now(),
  }));
  // Pay goes to the restricted subcollection, never inline on the user doc.
  await setCompensation(uid, { salaryRate, pfPercent, esiPercent, imprestPercent });
}

// True if an ACTIVE user already holds this employee ID (blocks reuse of a live ID).
// Offboarded holders don't count — a new hire reuses the freed ID with a new UID.
export async function employeeIdInUse(employeeId: string): Promise<boolean> {
  const snap = await getDocs(query(
    collection(db, 'users'),
    where('employeeId', '==', employeeId.trim()),
  ));
  // Legacy users have no `active` field (missing = active), so filter in code
  // rather than a compound `active == true` query that would skip them.
  return snap.docs.some(d => (d.data() as User).active !== false);
}

export async function updateUserProfile(uid: string, data: Partial<Omit<User, 'id'>>) {
  // Pay fields are split out to users/{uid}/compensation/current and must never be
  // written back onto the user doc — doing so would re-expose salary to every tab that
  // reads a user doc to resolve a name.
  const payload: Record<string, unknown> = {};
  const pay: Partial<Pay> = {};
  let hasPay = false;
  for (const [k, v] of Object.entries(data)) {
    if ((PAY_FIELDS as string[]).includes(k)) {
      // Only forward real numbers. Coercing anything else to 0 here would wipe the stored
      // salary whenever a caller passed a pay key as undefined.
      if (typeof v === 'number' && isFinite(v)) {
        pay[k as keyof Pay] = v;
        hasPay = true;
      }
      continue;
    }
    payload[k] = v === undefined ? null : v;
  }
  // The emptiness guard tests the CALLER's payload, not the stamped one — stamping first
  // would make every no-op call write two attribution fields and nothing else.
  // Safe to stamp: user-doc writes from the portal are admin-only, and the rule's
  // `changedKeysWithin(['activeSessionToken','fcmToken'])` clause guards only the
  // isOwner branch, which this portal never uses (it writes no token fields at all).
  if (Object.keys(payload).length > 0) {
    await updateDoc(doc(db, 'users', uid), stamped(payload));
  }
  if (hasPay) await setCompensation(uid, pay);
}

export async function deleteUserProfile(uid: string) {
  await deleteDoc(doc(db, 'users', uid));
}

// Suspend / reactivate. The client SDK can't disable another user's Auth account, so this
// goes through the Admin-SDK Cloud Function, which sets `disabled` in Auth AND `active` on the
// user doc. Data is never deleted — attendance/salary history is retained. Suspending requires
// a reason (opts.reason) and may carry an optional expected-return date; the function records
// who/when server-side and appends to suspensionHistory.
export async function setUserActive(
  uid: string,
  active: boolean,
  opts?: { reason?: string; expectedReturn?: string | null },
) {
  await httpsCallable(functions, 'setUserActive')({ uid, active, ...opts });
}

// THE only way a password is ever set on this system: an admin, on /users, types one.
// Reset links and self-service resets were built and then deliberately removed — staff
// sign in as `<empId>@whitecoffee.internal`, which has no mailbox, so there is nowhere to
// deliver a link. Keeping one path means there is never a question of which one is live.
// See docs/password-policy.md before adding a second.
export async function resetUserPassword(uid: string, newPassword: string) {
  await httpsCallable(functions, 'resetUserPassword')({ uid, newPassword });
}

// Force this employee out of every signed-in session, on the phone and the portal.
// For "their password may be compromised" — it does NOT change the password, so pair it
// with a reset. Phones drop immediately (the app watches activeSessionToken live); a
// portal tab can survive up to an hour, until its current ID token expires.
export async function revokeUserSessions(uid: string) {
  await httpsCallable(functions, 'revokeUserSessions')({ uid });
}

// Admin changes the employee's login email. Updates Firebase Auth AND the user doc
// (Admin SDK) so the sign-in credential and the mirrored `email` field stay in sync.
export async function updateUserEmail(uid: string, email: string) {
  await httpsCallable(functions, 'updateUserEmail')({ uid, email });
}

// ── Sites — NOT IN USE ────────────────────────────────────────────────────
//
// Re-enable by:
//   1. Uncommenting these four functions
//   2. Uncommenting addDoc in the firebase/firestore import above
//   3. Adding Site back to the @/types import
//   4. Uncommenting the Site interface in src/types/index.ts
//   5. Uncommenting sites/page.tsx and the Sidebar.tsx nav entry
//
// export async function getAllSites(): Promise<Site[]> {
//   const snap = await getDocs(collection(db, 'sites'));
//   return snap.docs.map(d => ({ id: d.id, ...d.data() } as Site));
// }
//
// export async function createSite(data: Omit<Site, 'id'>): Promise<string> {
//   const ref = await addDoc(collection(db, 'sites'), data);
//   return ref.id;
// }
//
// export async function updateSite(siteId: string, data: Partial<Omit<Site, 'id'>>) {
//   await updateDoc(doc(db, 'sites', siteId), data as Record<string, unknown>);
// }
//
// export async function deleteSite(siteId: string) {
//   await deleteDoc(doc(db, 'sites', siteId));
// }

// ── Daily Assignments — NOT IN USE ────────────────────────────────────────
//
// Re-enable by:
//   1. Uncommenting these three functions
//   2. Uncommenting getDoc in the firebase/firestore import above
//   3. Adding DailyAssignment, SiteAssignmentItem back to the @/types import
//   4. Uncommenting SiteAssignmentItem + DailyAssignment in src/types/index.ts
//   5. Uncommenting daily-assignments/page.tsx and Sidebar.tsx nav entry
//   6. Uncommenting SiteTask + getTodayAssignedSites in the Android app
//
// export async function getDailyAssignments(date: string, users?: User[]): Promise<DailyAssignment[]> {
//   // Read documents directly by ID ({date}_{userId}) to avoid collection queries
//   // which can hang on new/empty collections in some Firestore configurations.
//   const allUsers = users ?? (await getDocs(collection(db, 'users'))).docs.map(d => ({ id: d.id, ...d.data() } as User));
//   const opUsers  = allUsers.filter(u => u.role === 'operations');
//   const results = await Promise.all(
//     opUsers.map(u => getDoc(doc(db, 'daily_assignments', `${date}_${u.id}`)))
//   );
//   return results
//     .filter(d => d.exists())
//     .map(d => {
//       const data = d.data()!;
//       const sites: SiteAssignmentItem[] = data.sites ??
//         (data.siteIds ?? []).map((id: string) => ({
//           siteId: id, siteName: id, workDescription: '', toolsRequired: '',
//         }));
//       return { id: d.id, ...data, sites } as DailyAssignment;
//     });
// }
//
// export async function setDailyAssignment(
//   date: string,
//   userId: string,
//   userName: string,
//   sites: SiteAssignmentItem[]
// ): Promise<void> {
//   const docId = `${date}_${userId}`;
//   await setDoc(doc(db, 'daily_assignments', docId), {
//     date, userId, userName, sites, assignedAt: Timestamp.now(),
//   });
// }
//
// export async function clearDailyAssignment(date: string, userId: string): Promise<void> {
//   await deleteDoc(doc(db, 'daily_assignments', `${date}_${userId}`));
// }

// ── Regularization Requests ───────────────────────────────────────────────

export async function getAllRegularizationRequests(status?: string): Promise<RegularizationRequest[]> {
  const snap = await getDocs(collectionGroup(db, 'regularization_requests'));
  const all  = snap.docs.map(d => ({ id: d.id, ...d.data() } as RegularizationRequest));
  const filtered = status ? all.filter(r => r.status === status) : all;
  return filtered.sort((a, b) => {
    const ta = (a.submittedAt as unknown as { seconds: number })?.seconds ?? 0;
    const tb = (b.submittedAt as unknown as { seconds: number })?.seconds ?? 0;
    return status === 'pending' ? ta - tb : tb - ta;
  });
}

// One employee's punches for a date, oldest first, as "HH:MM type" strings in IST — shown on the
// Regularization page so the reviewer sees what was actually recorded next to the reason.
export async function getPunchLabelsForDay(uid: string, date: string): Promise<string[]> {
  const snap = await getDocs(query(collection(db, 'users', uid, 'attendance'), where('date', '==', date)));
  return snap.docs
    .map(d => d.data() as { type: string; timestamp?: { seconds: number } })
    .filter(e => e.timestamp)
    .sort((a, b) => a.timestamp!.seconds - b.timestamp!.seconds)
    .map(e => {
      const t = new Date(e.timestamp!.seconds * 1000).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });
      return `${t} ${e.type.replace(/_/g, ' ')}`;
    });
}

// Approve a regularization request → write the admin attendance_status. When approving to a
// worked status (Present) the admin may pass effective in/out times ("HH:MM"), captured on the
// status doc so the OT/shortage ledger can carry that day's shortage/OT (missed-punch fix).
export async function approveRegularization(
  userId: string, requestId: string, date: string, approverName: string,
  comment: string, approvedStatus: string, userName = '', employeeId = '',
  inTime?: string, outTime?: string, km?: number, paid?: boolean,
) {
  // Re-check rather than trust the submitted form: the regularization page already excludes WO
  // from the outcome list for a rest-day request and refuses to file a request for one at all
  // (Android), but neither of those is load-bearing here — this write bypasses
  // setAttendanceStatus's assertNotRestDay (it goes straight to batch.set, per Protocol 1's
  // "no admin, manager, regularization, or backfill may write... on those dates"), so a stale
  // form, a race with a holiday just added, or a direct call must still be caught, with a clear
  // Error instead of a raw permission-denied from firestore.rules' `!isRestDate(date)`.
  const holidaysOnDate = await getHolidaysForDateRange(date, date);
  assertNotRestDay(date, new Set(holidaysOnDate.map(h => h.id)));

  const batch = writeBatch(db);
  batch.update(
    doc(db, 'users', userId, 'regularization_requests', requestId),
    stamped({ status: 'approved', approvedBy: approverName, approverComment: comment, approvedStatus, reviewedAt: Timestamp.now() })
  );
  // Set in/out only for a Present outcome with both times given; otherwise clear any stale pair
  // so a re-approval to a non-worked status doesn't leave orphan times on the doc.
  const carryHours = approvedStatus === 'Present' && !!inTime && !!outTime;
  batch.set(
    doc(db, 'users', userId, 'attendance_status', date),
    stamped({
      date, userId, userName, employeeId, status: approvedStatus, markedBy: 'admin',
      inTime: carryHours ? inTime : deleteField(),
      outTime: carryHours ? outTime : deleteField(),
      // Clear a stale credit from a previous auto SCHL/Holiday doc: the admin status is the truth now.
      // SCHL/Holiday are the only statuses whose pay is a credit: the admin picks paid/unpaid
      // (Holiday with no field is also paid). A paid SCHL here does NOT draw from plBalance.
      salaryCredit: (approvedStatus === 'SCHL' || approvedStatus === 'Holiday') && paid !== undefined
        ? (paid ? 1 : 0) : deleteField(),
      updatedAt: Timestamp.now(),
    }),
    { merge: true }
  );

  // Protocol 3 (docs/superpowers/specs/2026-09-14-ot-redesign-design.md): approving a
  // regularization TO a WO outcome creates the same wo_ledger debt record as marking WO
  // directly from the Attendance page — this is the second of the two real WO-creation paths
  // in the app (the other is attendance/page.tsx's markWo).
  if (approvedStatus === 'WO') {
    const userSnap = await getDoc(doc(db, 'users', userId));
    const targetRole = userSnap.exists() ? (userSnap.data().role as string) : '';
    if (usesOtShortageLedger(targetRole)) {
      const issuedAt = Timestamp.now();
      const expiresAtDate = addCalendarMonths(istTodayStr(), 2);
      batch.set(
        doc(db, 'users', userId, 'wo_ledger', date),
        stamped({
          date, userId, userName, employeeId,
          debitMins: WO_DEBIT_MINS, remainingMins: WO_DEBIT_MINS, status: 'outstanding',
          issuedAt, expiresAt: Timestamp.fromDate(new Date(`${expiresAtDate}T23:59:59+05:30`)),
          markedBy: 'admin',
        }),
      );
    }
  } else {
    // A date that was previously WO but is now being regularized to a different outcome must
    // have its wo_ledger entry deleted too — orphaned debt must not survive an outcome change.
    // batch.delete on a non-existent doc is a harmless no-op, so this is safe to run always.
    batch.delete(doc(db, 'users', userId, 'wo_ledger', date));
  }

  // Protocol 2 (docs/superpowers/specs/2026-09-14-ot-redesign-design.md): a claimed KM figure
  // fixes conveyance for a missed-punch day the same way inTime/outTime already fixes OT.
  // Independent of carryHours — an admin may want to correct conveyance without also touching
  // the ledger override. Scoped to usesConveyance(role): office/admin never earn conveyance,
  // so a stray km value on their request must never mint a conveyance doc for them.
  //
  // Re-checked here, not trusted from the page: conveyance is only claimable on a worked-day
  // outcome. Absent/USCHL/WO/SCHL either dock salary or formally assert the day was not worked —
  // crediting travel reimbursement on the same day would be internally contradictory.
  const canCreditKm = approvedStatus === 'Present' || approvedStatus === 'HalfDay' || approvedStatus === 'SL';
  if (canCreditKm && km !== undefined && km >= 0) {
    const userSnap = await getDoc(doc(db, 'users', userId));
    const userData = userSnap.exists() ? userSnap.data() : undefined;
    const targetRole = (userData?.role as string) ?? '';
    if (usesConveyance(targetRole)) {
      const rateType = userData?.conveyanceRateType;
      const { rate1, rate2 } = await getConveyanceConfig();
      // Mirrors firebase/functions/index.js's rateValues lookup (object-keyed, per-slot
      // 2.5 fallback) — a plain `(rateType === 2 ? rate2 : rate1) || rate1` diverges from
      // it whenever rate2 is unset (falls through to rate1 instead of its own 2.5) or
      // rateType is a legacy string "2" (fails the strict === check).
      const rates = { 1: rate1 || 2.5, 2: rate2 || 2.5 };
      const ratePerKm = rates[Number(rateType) as 1 | 2] || rates[1];
      const conveyance = km * ratePerKm;
      // This IS a human review — the admin is setting the figure themselves — so it's written
      // already `approved` (with approvedAmount == the entered figure), not `pending`. Otherwise
      // it would sit in the pending-approval queue for a second, redundant review.
      batch.set(
        doc(db, 'conveyance', `${userId}__${date}`),
        stamped({
          userId, userName, employeeId, date, month: date.slice(0, 7),
          route: 'Regularized (manual entry)', totalKm: km, ratePerKm,
          conveyance, markedBy: 'admin', computedAt: Timestamp.now(),
          status: 'approved', approvedAmount: conveyance, approvedBy: approverName, reviewedAt: Timestamp.now(),
        }),
        { merge: true },
      );
    }
  }

  await batch.commit();
}

export async function rejectRegularization(
  userId: string, requestId: string, approverName: string, comment: string
) {
  await updateDoc(
    doc(db, 'users', userId, 'regularization_requests', requestId),
    stamped({ status: 'rejected', approvedBy: approverName, approverComment: comment, reviewedAt: Timestamp.now() })
  );
}

// ── Attendance ────────────────────────────────────────────────────────────

export async function getAttendanceForDate(date: string): Promise<AttendanceRecord[]> {
  const snap = await getDocs(collectionGroup(db, 'attendance'));
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() } as AttendanceRecord))
    .filter(r => r.date === date)
    .sort((a, b) => {
      const ta = (a.timestamp as unknown as { seconds: number })?.seconds ?? 0;
      const tb = (b.timestamp as unknown as { seconds: number })?.seconds ?? 0;
      return ta - tb;
    });
}

// Same-day punch correction (Daily Activity page, admin-only). Rewinds one employee's
// timeline to `keepEventId`: hard-deletes every punch recorded AFTER it and snapshots
// those punches verbatim into users/{uid}/attendance_corrections/{autoId} with the
// admin, reason, and kept event. One atomic batch. Re-reads today's events inside the
// call so a stale client list can't delete the wrong punches. Returns the removed count.
//
// Callers MUST restrict this to the current IST day and enforce a non-empty reason;
// past-day corrections belong to the Regularization flow.
export async function restoreAttendanceToEvent(
  uid: string,
  date: string,
  keepEventId: string,
  reason: string,
  adminName: string,
  adminUid: string,
): Promise<number> {
  // Authoritative re-read of this employee's punches for the date, oldest first.
  const snap = await getDocs(
    query(collection(db, 'users', uid, 'attendance'), where('date', '==', date)),
  );
  const events = snap.docs
    .map(d => ({ id: d.id, ...d.data() } as AttendanceRecord))
    .sort((a, b) => {
      const ta = (a.timestamp as unknown as { seconds: number })?.seconds ?? 0;
      const tb = (b.timestamp as unknown as { seconds: number })?.seconds ?? 0;
      return ta - tb;
    });

  const keepIdx = events.findIndex(e => e.id === keepEventId);
  if (keepIdx === -1) throw new Error('The punch to restore to no longer exists — reload and try again.');

  const removed = events.slice(keepIdx + 1);
  if (removed.length === 0) return 0; // already the last punch — nothing to undo

  const batch = writeBatch(db);
  removed.forEach(e => batch.delete(doc(db, 'users', uid, 'attendance', e.id)));

  const logRef = doc(collection(db, 'users', uid, 'attendance_corrections'));
  batch.set(logRef, stamped({
    date,
    removedEvents: removed,
    reason,
    correctedBy: adminName,
    correctedByUid: adminUid,
    correctedAt: Timestamp.now(),
    keptEventId: keepEventId,
  } satisfies Omit<AttendanceCorrection, 'id'>));

  await batch.commit();
  return removed.length;
}

// ── Attendance Status ─────────────────────────────────────────────────────

// Rest-day write guard (Protocol 1 — docs/superpowers/specs/2026-09-14-ot-redesign-design.md).
// Sundays and company holidays are immutable rest days: no attendance_status doc may be
// written on them by anyone. Mirrors resolveRestDayType's precedence (holiday wins over
// Sunday) in firebase/functions/attendanceRules.js — the canonical definition of "is this
// date a rest day" — without importing that CommonJS module into a browser bundle.
//
// `holidays` is an OPTIONAL set of "yyyy-mm-dd" dates, defaulting to empty, per controller
// ruling: this unconditionally blocks Sundays the moment this guard lands, without requiring
// every existing call site to be updated to pass the real holiday set — that wiring is
// Task 4's job. Neither this nor isRestDay reads Firestore itself; the caller looks up
// holidays and passes them in.
//
// Split into a pure boolean (isRestDay) and a throwing wrapper (assertNotRestDay) because
// cancelLeave (below) needs the boolean form: a rest-day date reached while cancelling a
// leave range must be silently SKIPPED, not thrown on — see cancelLeave's doc comment.
// Exported so callers outside this file (e.g. the Regularization page, which needs to know
// whether a request's date is a rest day to exclude WO as an outcome) can reuse this exact
// check rather than re-deriving "is this a rest day" — see the module comment above.
export function isRestDay(date: string, holidays: Set<string> = new Set()): boolean {
  return holidays.has(date) || new Date(date + 'T00:00:00Z').getUTCDay() === 0;
}

function assertNotRestDay(date: string, holidays: Set<string> = new Set()): void {
  if (!isRestDay(date, holidays)) return;
  const kind = holidays.has(date) ? 'a holiday' : 'a Sunday';
  throw new Error(`Cannot write attendance status for ${date}: it is ${kind}, an immutable rest day.`);
}

export async function setAttendanceStatus(
  userId: string,
  date: string,
  data: Omit<AttendanceStatus, 'id' | 'updatedAt'>,
  holidays: Set<string> = new Set(),
): Promise<void> {
  assertNotRestDay(date, holidays);
  await setDoc(
    doc(db, 'users', userId, 'attendance_status', date),
    stamped({ ...data, updatedAt: Timestamp.now() }),
    { merge: true }
  );
}

// Mark a paid WO (no-work day off) for an employee. Writes a markedBy:'admin' status doc the
// nightly function won't overwrite, AND a matching wo_ledger doc (Protocol 3) that tracks the
// 480-minute debt as an outstanding, explicitly-settleable record with a 2-month hard expiry.
// WO is illegal on a rest day (Protocol 1) — a rest day already carries no obligation, so a WO
// there is meaningless; setAttendanceStatus's guard throws before any such write reaches
// Firestore, and this whole batch never gets built in that case.
export async function markWo(user: Pick<User, 'id' | 'name' | 'employeeId' | 'role'>, date: string, holidays: Set<string> = new Set()): Promise<void> {
  assertNotRestDay(date, holidays);
  const batch = writeBatch(db);
  batch.set(
    doc(db, 'users', user.id, 'attendance_status', date),
    stamped({
      date, userId: user.id, userName: user.name || '', employeeId: user.employeeId || '',
      role: user.role || '', status: 'WO', markedBy: 'admin', updatedAt: Timestamp.now(),
    }),
    { merge: true },
  );
  const issuedAt = Timestamp.now();
  const expiresAtDate = addCalendarMonths(istTodayStr(), 2);
  batch.set(
    doc(db, 'users', user.id, 'wo_ledger', date),
    stamped({
      date, userId: user.id, userName: user.name || '', employeeId: user.employeeId || '',
      debitMins: WO_DEBIT_MINS, remainingMins: WO_DEBIT_MINS, status: 'outstanding',
      issuedAt, expiresAt: Timestamp.fromDate(new Date(`${expiresAtDate}T23:59:59+05:30`)),
      markedBy: 'admin',
    }),
  );
  await batch.commit();
}

// Remove an admin-set status doc (e.g. clearing a WO) so the nightly function can recompute.
export async function deleteAttendanceStatus(userId: string, date: string): Promise<void> {
  await deleteDoc(doc(db, 'users', userId, 'attendance_status', date));
}

// Clear a WO: deletes both the attendance_status doc and its wo_ledger entry, regardless of
// settlement progress. Any OT minutes already consumed settling this WO are NOT refunded —
// a deliberate simplification (Protocol 3), not an oversight.
export async function clearWo(userId: string, date: string): Promise<void> {
  const batch = writeBatch(db);
  batch.delete(doc(db, 'users', userId, 'attendance_status', date));
  batch.delete(doc(db, 'users', userId, 'wo_ledger', date));
  await batch.commit();
}

// All outstanding wo_ledger docs across every employee, for the Outstanding WOs admin view.
// collectionGroup — see firestore.rules for the matching READ-ONLY collection-group rule.
// Filtered in application code (not a .where() on the collectionGroup) to avoid ever needing a
// COLLECTION_GROUP-scoped Firestore index — this repo's house pattern for small collections.
export async function getOutstandingWoDebits(): Promise<WoLedgerEntry[]> {
  const snap = await getDocs(collectionGroup(db, 'wo_ledger'));
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() } as WoLedgerEntry))
    .filter(w => w.status === 'outstanding');
}

// One employee's OT decisions (any date, any month) — the settlement picker needs to offer
// sources beyond just the current settlement range, since a WO can be settled with OT from
// any earlier unlocked month.
export async function getOtApprovalsForUser(userId: string): Promise<OtApproval[]> {
  const snap = await getDocs(collection(db, 'users', userId, 'ot_approvals'));
  return snap.docs.map(d => ({ id: d.id, ...d.data() } as OtApproval));
}

// One employee's settlement docs (any month) — used to determine which of their ot_approvals
// dates fall in an already-locked (unavailable) month.
export async function getSettlementsForUser(userId: string): Promise<Settlement[]> {
  const snap = await getDocs(collection(db, 'users', userId, 'settlements'));
  return snap.docs.map(d => ({ id: d.id, ...d.data() } as Settlement));
}

// Apply `minsApplied` minutes of OT from `otDate` to reduce the outstanding balance of the WO
// on `woDate`. Validates both sides' remaining capacity client-side before writing (rules
// independently enforce access + the "OT source's month isn't locked" check — see
// firestore.rules). Throws with a clear message rather than letting a batch fail opaquely.
export async function settleWoDebit(
  userId: string, woDate: string, otDate: string, minsApplied: number, appliedBy: string,
): Promise<void> {
  if (minsApplied <= 0) throw new Error('minsApplied must be positive.');

  const [woSnap, otSnap, settlementSnap] = await Promise.all([
    getDoc(doc(db, 'users', userId, 'wo_ledger', woDate)),
    getDoc(doc(db, 'users', userId, 'ot_approvals', otDate)),
    getDoc(doc(db, 'users', userId, 'settlements', otDate.slice(0, 7))),
  ]);
  if (!woSnap.exists()) throw new Error(`No wo_ledger entry for ${woDate}.`);
  if (!otSnap.exists()) throw new Error(`No ot_approvals entry for ${otDate}.`);
  if (settlementSnap.exists() && settlementSnap.data().locked) {
    throw new Error(`${otDate}'s month is already Settled & Locked — its OT can no longer be redirected.`);
  }

  const wo = woSnap.data();
  if (wo.status !== 'outstanding') {
    throw new Error(`This WO (${woDate}) is no longer outstanding (status: ${wo.status}) and cannot be settled.`);
  }
  const ot = otSnap.data();
  const woRemaining = Number(wo.remainingMins) || 0;
  const otAvailable = Math.max(0, (Number(ot.approvedMins) || 0) - (Number(ot.settledMins) || 0));
  if (minsApplied > woRemaining) throw new Error(`Cannot apply ${minsApplied} min — only ${woRemaining} min remain outstanding on ${woDate}.`);
  if (minsApplied > otAvailable) throw new Error(`Cannot apply ${minsApplied} min — only ${otAvailable} min available on ${otDate}.`);

  const newRemaining = woRemaining - minsApplied;
  const batch = writeBatch(db);
  const settlementRef = doc(collection(db, 'users', userId, 'wo_ledger', woDate, 'settlements'));
  batch.set(settlementRef, stamped({ otDate, minsApplied, appliedBy, appliedAt: Timestamp.now() }));
  batch.update(
    doc(db, 'users', userId, 'wo_ledger', woDate),
    stamped({
      remainingMins: newRemaining,
      status: newRemaining <= 0 ? 'settled' : 'outstanding',
      ...(newRemaining <= 0 ? { settledAt: Timestamp.now() } : {}),
    }),
  );
  batch.update(
    doc(db, 'users', userId, 'ot_approvals', otDate),
    stamped({ settledMins: (Number(ot.settledMins) || 0) + minsApplied }),
  );
  await batch.commit();
}

export async function getAttendanceStatusForDateRange(start: string, end: string): Promise<AttendanceStatus[]> {
  const q = query(
    collectionGroup(db, 'attendance_status'),
    where('date', '>=', start),
    where('date', '<=', end)
  );
  const snap = await getDocs(q);
  return snap.docs.map(d => ({ id: d.id, ...d.data() } as AttendanceStatus));
}

// ── Planned Hours (operations shift windows) ──────────────────────────────

export async function getPlannedHoursForDateRange(start: string, end: string): Promise<PlannedHours[]> {
  const q = query(
    collectionGroup(db, 'planned_hours'),
    where('date', '>=', start),
    where('date', '<=', end)
  );
  const snap = await getDocs(q);
  return snap.docs.map(d => ({ id: d.id, ...d.data() } as PlannedHours));
}

export async function getAttendanceForDateRange(start: string, end: string): Promise<AttendanceRecord[]> {
  const snap = await getDocs(collectionGroup(db, 'attendance'));
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() } as AttendanceRecord))
    .filter(r => r.date >= start && r.date <= end)
    .sort((a, b) => {
      const ta = (a.timestamp as unknown as { seconds: number })?.seconds ?? 0;
      const tb = (b.timestamp as unknown as { seconds: number })?.seconds ?? 0;
      return ta - tb;
    });
}

export async function setPlannedHours(
  userId: string,
  date: string,
  startTime: string,
  endTime: string,
  declaredOtMins = 0,
): Promise<void> {
  await setDoc(
    doc(db, 'users', userId, 'planned_hours', date),
    stamped({ userId, date, startTime, endTime, declaredOtMins, updatedAt: Timestamp.now() }),
    { merge: true }
  );
}

// ── Overtime Approvals ────────────────────────────────────────────────────

export async function getOtApprovalsForDateRange(start: string, end: string): Promise<OtApproval[]> {
  // Fetch + client-filter (no collection-group index required; this set stays small).
  const snap = await getDocs(collectionGroup(db, 'ot_approvals'));
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() } as OtApproval))
    .filter(a => a.date >= start && a.date <= end);
}

// Approve a day's overtime with an admin-adjusted amount + reason. Writes a per-day
// record at users/{uid}/ot_approvals/{date} (idempotent and safe to re-approve).
export async function approveOt(
  user: Pick<User, 'id' | 'name' | 'employeeId' | 'role'>,
  date: string,
  requestedMins: number,
  approvedMins: number,
  reason: string,
  approverName: string,
): Promise<void> {
  await writeOtDecision(user, date, requestedMins, approvedMins, 'approved', reason, approverName);
}

// Reject a day's overtime: records a 0-minute decision so the day stops showing as pending
// and is logged in history. Reason required (enforced by the caller).
export async function rejectOt(
  user: Pick<User, 'id' | 'name' | 'employeeId' | 'role'>,
  date: string,
  requestedMins: number,
  reason: string,
  approverName: string,
): Promise<void> {
  await writeOtDecision(user, date, requestedMins, 0, 'rejected', reason, approverName);
}

// Manually grant OT for a day the system didn't auto-detect (e.g. a missed punch where OT
// really happened). Records an approved decision flagged `manual:true`; the ledger counts it
// as granted OT exactly like an approval. Reason required (enforced by the caller).
export async function setManualOt(
  user: Pick<User, 'id' | 'name' | 'employeeId' | 'role'>,
  date: string,
  approvedMins: number,
  reason: string,
  approverName: string,
): Promise<void> {
  await writeOtDecision(user, date, approvedMins, approvedMins, 'approved', reason, approverName, true);
}

// Shared writer for an OT decision (approve / reject / manual). One doc per day at
// users/{uid}/ot_approvals/{date}; the ledger sums approvedMins live (no lifetime counter).
async function writeOtDecision(
  user: Pick<User, 'id' | 'name' | 'employeeId' | 'role'>,
  date: string,
  requestedMins: number,
  approvedMins: number,
  status: 'approved' | 'rejected',
  reason: string,
  approverName: string,
  manual = false,
): Promise<void> {
  await setDoc(
    doc(db, 'users', user.id, 'ot_approvals', date),
    stamped({
      date, userId: user.id, userName: user.name || '', employeeId: user.employeeId || '',
      role: user.role || '', requestedMins, approvedMins, status, manual, reason,
      approvedBy: approverName, approvedAt: Timestamp.now(),
    }),
    { merge: true },
  );
}

// Total pending-OT DAYS across every ledger-tracking (operations) employee, over the same
// last-30-days range /ot-shortage itself defaults to. Used only by the admin login reminder
// popup — pays the same collectionGroup(attendance) cost that page already pays on open; this
// just moves it to login time (see docs/superpowers/specs/2026-09-17-admin-login-pending-reminder-popup-design.md).
export async function getPendingOtCount(): Promise<number> {
  const end   = istTodayStr();
  const start = istDaysAgoStr(30);
  const [users, events, planned, approvals, holidaysList, statuses] = await Promise.all([
    getAllUsers(),
    getAttendanceForDateRange(start, end),
    getPlannedHoursForDateRange(start, end),
    getOtApprovalsForDateRange(start, end),
    getHolidaysForDateRange(start, end),
    getAttendanceStatusForDateRange(start, end),
  ]);
  const holidaySet = new Set(holidaysList.map(h => h.date));
  return pendingOtDayCount(users, events, planned, approvals, statuses, holidaySet);
}

// ── Monthly Settlements ───────────────────────────────────────────────────
// Frozen at users/{uid}/settlements/{YYYY-MM} when admin Settle & Locks a month.
// The Cloud Function reads locked settlements and adds settlementCash to payroll.

export async function getSettlementsForMonth(month: string): Promise<Settlement[]> {
  // Fetch + client-filter (set stays small; avoids a collection-group index).
  const snap = await getDocs(collectionGroup(db, 'settlements'));
  return snap.docs.map(d => ({ id: d.id, ...d.data() } as Settlement)).filter(s => s.month === month);
}

// Write/overwrite a batch of locked settlement docs for a month (one per ops employee).
export async function settleMonth(rows: Omit<Settlement, 'id' | 'settledAt'>[]): Promise<void> {
  const batch = writeBatch(db);
  const now = Timestamp.now();
  rows.forEach(s => {
    batch.set(doc(db, 'users', s.userId, 'settlements', s.month), stamped({ ...s, id: s.month, settledAt: now }), { merge: true });
  });
  await batch.commit();
}

// Unlock a settled month so it can be revised (excluded from payroll until re-settled).
export async function unlockMonthSettlement(userId: string, month: string): Promise<void> {
  await updateDoc(doc(db, 'users', userId, 'settlements', month), stamped({ locked: false }));
}

// ── Monthly Special Allowance ─────────────────────────────────────────────
// Stored at users/{uid}/specialAllowance/{YYYY-MM} — a sibling of settlements/{YYYY-MM},
// shaped like it, but covering ALL FOUR roles (SA is not a ledger/ops concept). Entered
// fresh each month in the Users page pay block; frozen alongside the OT settlement when
// admin Settle & Locks the month on OT Settlements.
//
// ⚠️ The ABSENCE of a doc means "not yet decided", NOT ₹0 — so a blank amount must write
// nothing at all rather than a zero doc.
//
// NOT stored on users/{uid}/compensation/current: that document is one standing record of
// rates, so writing August's SA there would destroy July's. See `SpecialAllowance` in
// @/types and docs/superpowers/specs/2026-07-25-special-allowance-design.md.

export async function getSpecialAllowance(uid: string, month: string): Promise<SpecialAllowance | null> {
  const snap = await getDoc(doc(db, 'users', uid, 'specialAllowance', month));
  return snap.exists() ? ({ id: snap.id, userId: uid, ...snap.data() } as SpecialAllowance) : null;
}

export async function getSpecialAllowancesForMonth(month: string): Promise<SpecialAllowance[]> {
  // Fetch + client-filter (set stays small; avoids a collection-group index) — as
  // getSettlementsForMonth does. `userId` is seeded from the parent path so the doc's own
  // field wins when present but a doc written without it is still attributable.
  //
  // ⚠️ Filtered on the DOC ID, not the `month` field — the doc id IS the month, and it is
  // what `snapshotDailySpend` keys off (functions/index.js). Filtering on the field instead
  // made this view diverge from the backend's for any doc missing it, so a doc the functions
  // happily read could be invisible here (locked, with no unlock path on this page).
  const snap = await getDocs(collectionGroup(db, 'specialAllowance'));
  return snap.docs
    .filter(d => d.id === month)
    .map(d => ({ id: d.id, userId: d.ref.parent.parent?.id ?? '', ...d.data() } as SpecialAllowance));
}

/**
 * Is this month frozen for editing? True when EITHER half of Settle & Lock has fired: any
 * locked `settlements/{month}` doc or any locked `specialAllowance/{month}` doc — the same
 * union `snapshotDailySpend` builds its `lockedSet` from, and both keyed on the doc id
 * (=== the month) for exactly that reason.
 *
 * ⚠️ The lock is a property of the MONTH, not of one employee's document. An employee with no
 * SA doc at lock time is still inside a locked month: a value typed for them afterwards
 * reaches nothing — snapshotDailySpend never recomputes a locked month (it reconciles SA once,
 * on the run that freezes it), exportToSheets only rebuilds the CURRENT month's block, and OT
 * Settlements offers only "Unlock to revise". So gate on this, never on `saDoc?.locked`.
 */
export async function isMonthLocked(month: string): Promise<boolean> {
  const [settle, sa] = await Promise.all([
    getDocs(collectionGroup(db, 'settlements')),
    getDocs(collectionGroup(db, 'specialAllowance')),
  ]);
  const hasLocked = (docs: { id: string; data: () => Record<string, unknown> }[]) =>
    docs.some(d => d.id === month && d.data().locked === true);
  return hasLocked(settle.docs) || hasLocked(sa.docs);
}

/**
 * Set one employee's SA for one month. Callers must only reach here with a real amount —
 * a blank input means "not yet decided" and must not call this at all.
 *
 * ⚠️ Never writes `locked` on an existing doc: saving an amount must not be able to
 * silently unlock a month that Settle & Lock froze. The lock defaults are written only on
 * FIRST creation, where there is by definition no lock to destroy; unlocking is an
 * explicit action on the OT Settlements page.
 */
export async function setSpecialAllowance(
  uid: string, month: string, data: { amount: number; date: string },
): Promise<void> {
  const ref = doc(db, 'users', uid, 'specialAllowance', month);
  const existing = await getDoc(ref);
  const lockDefaults = existing.exists() ? {} : { locked: false, lockedBy: null, lockedAt: null };
  await setDoc(
    ref,
    stamped({ id: month, month, userId: uid, amount: data.amount, date: data.date, ...lockDefaults }),
    { merge: true },
  );
}

// Freeze every ENTERED SA for a month (one batch, called by Settle & Lock beside settleMonth).
// Only pass employees that actually have an SA doc — this must not conjure ₹0 rows for the
// people the manager deliberately left blank.
export async function lockSpecialAllowances(
  rows: { userId: string; month: string; lockedBy: string }[],
): Promise<void> {
  if (rows.length === 0) return;
  const batch = writeBatch(db);
  const now = Timestamp.now();
  rows.forEach(r => {
    batch.set(
      doc(db, 'users', r.userId, 'specialAllowance', r.month),
      // `id`/`month`/`userId` are re-asserted, not decoration: a merge-set CREATES the doc if
      // it vanished between load and commit, and a doc carrying only lock fields would be a
      // zombie — locked with no amount, no unlock path on the Users page, and read as ₹0 by
      // the functions. Identity fields keep even that degenerate doc self-describing.
      stamped({ id: r.month, month: r.month, userId: r.userId, locked: true, lockedBy: r.lockedBy, lockedAt: now }),
      { merge: true },
    );
  });
  await batch.commit();
}

// Release one employee's frozen SA so it can be revised (mirrors unlockMonthSettlement).
export async function unlockSpecialAllowance(userId: string, month: string): Promise<void> {
  await updateDoc(doc(db, 'users', userId, 'specialAllowance', month), stamped({ locked: false }));
}

// ── Holidays (company-wide) ───────────────────────────────────────────────
// Stored at holidays/{date}; a marked day is payroll-neutral everywhere attendance
// is evaluated (no penalty, excluded from working days) — it now gets an explicit
// "Holiday" attendance_status doc (see computeDailyAttendanceStatus) instead of no doc at all.

export async function getHolidaysForDateRange(start: string, end: string): Promise<Holiday[]> {
  const q = query(
    collection(db, 'holidays'),
    where('date', '>=', start),
    where('date', '<=', end),
  );
  const snap = await getDocs(q);
  return snap.docs.map(d => ({ id: d.id, ...d.data() } as Holiday));
}

export async function setHoliday(date: string, title: string, description: string, createdBy: string): Promise<void> {
  const blocked = holidayEditError(date, istTodayStr());
  if (blocked) throw new Error(blocked);
  await setDoc(
    doc(db, 'holidays', date),
    stamped({ date, title: title.trim(), description: description.trim(), createdBy, createdAt: Timestamp.now() }),
    { merge: true },
  );
}

export async function deleteHoliday(date: string): Promise<void> {
  const blocked = holidayEditError(date, istTodayStr());
  if (blocked) throw new Error(blocked);
  await deleteDoc(doc(db, 'holidays', date));
}

// ── Conveyance Config ────────────────────────────────────────────────────

export async function getConveyanceConfig(): Promise<{ rate1: number; rate2: number }> {
  const snap = await getDoc(doc(db, 'config', 'conveyance'));
  if (snap.exists()) {
    const data = snap.data();
    return { rate1: data.rate1 || 0, rate2: data.rate2 || 0 };
  }
  return { rate1: 0, rate2: 0 };
}

export async function setConveyanceConfig(rate1: number, rate2: number): Promise<void> {
  await setDoc(doc(db, 'config', 'conveyance'), stamped({ rate1, rate2 }));
}

// ── Regularization Window ────────────────────────────────────────────────
// Global admin-only toggle: while open, employees may file a regularization for a past
// date (normally only today is allowed) — see firebase/firestore.rules, which is what
// actually enforces this, not this function.

export async function getRegularizationWindow(): Promise<{ open: boolean }> {
  const snap = await getDoc(doc(db, 'config', 'regularizationWindow'));
  return { open: snap.exists() ? snap.data().open === true : false };
}

export async function setRegularizationWindowOpen(open: boolean): Promise<void> {
  await setDoc(doc(db, 'config', 'regularizationWindow'), stamped({ open }));
}

// ── Site ID entry ────────────────────────────────────────────────────────
// Ops type the site name at check-in but leave Site ID + Visit Type + Work Done
// blank. Admin fills all three directly onto each individual attendance entry from
// the portal. (Firestore rules allow admins — and managers holding the Attendance or
// Manpower Utilisation Input tab — to change only these three keys; the rest of the
// event stays immutable.)
export async function updateAttendanceSiteId(
  userId: string, eventId: string, siteId: string, visitType: string, workDoneCategories: string[],
): Promise<void> {
  // ⚠️ EXEMPT FROM stamped() — DO NOT ADD lastModifiedBy/lastModifiedAt HERE.
  // The attendance update rule is:
  //   allow update: if (isAdmin() || canWriteAttendance())
  //                 && changedKeysWithin(['siteId', 'visitType', 'workDoneCategories']);
  // `changedKeysWithin` is `hasOnly(...)`, and it is ANDed onto BOTH branches — the admin
  // branch does not escape it. A fourth key in this payload therefore makes the write
  // PERMISSION_DENIED for everyone, silently breaking Site ID entry on the Manpower
  // Utilisation Input page. The tight key set is deliberate: it is what keeps a punch's
  // timestamp/location/type tamper-proof, so widening the rule is not the fix either.
  // The audit trigger still records this change (path, before/after, changedKeys); only
  // the actor falls back to "unknown" for these three fields.
  await updateDoc(doc(db, 'users', userId, 'attendance', eventId), {
    siteId: siteId.trim(),
    visitType: visitType.trim(),
    workDoneCategories,
  });
}

// ── Conveyance Records ──────────────────────────────────────────────────

export async function getConveyanceForMonth(month: string): Promise<ConveyanceRecord[]> {
  const snap = await getDocs(query(collection(db, 'conveyance'), where('month', '==', month)));
  return snap.docs.map(d => ({ id: d.id, ...d.data() } as ConveyanceRecord));
}

// Approve a pending conveyance day, with the approver's own (possibly edited) amount — the
// nightly exportToSheets recompute treats any `status: 'approved'` doc as frozen and will never
// overwrite it (see firebase/functions/conveyanceApproval.js). Reason required for the audit
// trail, matching the OT/Regularization approval pattern.
export async function approveConveyance(
  docId: string, approvedAmount: number, approverName: string, comment: string,
): Promise<void> {
  await updateDoc(
    doc(db, 'conveyance', docId),
    stamped({ status: 'approved', approvedAmount, approvedBy: approverName, approverComment: comment, reviewedAt: Timestamp.now() }),
  );
}

// Reject a pending conveyance day — it stops counting toward payroll and stays frozen (the
// nightly recompute will never overwrite it). Reason required.
export async function rejectConveyance(
  docId: string, approverName: string, comment: string,
): Promise<void> {
  await updateDoc(
    doc(db, 'conveyance', docId),
    stamped({ status: 'rejected', approvedBy: approverName, approverComment: comment, reviewedAt: Timestamp.now() }),
  );
}

// ── Audit log ─────────────────────────────────────────────────────────────

