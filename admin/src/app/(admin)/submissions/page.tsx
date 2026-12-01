'use client';
import { useEffect, useState } from 'react';
import { collectionGroup, getDocs, doc, updateDoc, addDoc, collection, serverTimestamp, runTransaction } from 'firebase/firestore';
import { getStorage, ref, getDownloadURL } from 'firebase/storage';
import { db, auth } from '@/lib/firebase';
import { stamped } from '@/lib/firestore';
import Icon from '@/components/Icon';
import { Avatar, TH, TD } from '@/components/ui';
import { downloadSheet } from '@/lib/excel';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useAccess } from '@/components/AccessContext';

type CollectionKey = 'material_requests' | 'material_purchases' | 'material_transfers' | 'tool_transfers' | 'work_progress';

const COLLECTIONS: { key: CollectionKey; label: string; icon: string }[] = [
  { key: 'material_requests',  label: 'M&T Requests',      icon: '🔧' },
  { key: 'material_purchases', label: 'M&T Purchases',     icon: '🛒' },
  { key: 'material_transfers', label: 'Material Transfers', icon: '📦' },
  { key: 'tool_transfers',     label: 'Tool Transfers',     icon: '🔨' },
  { key: 'work_progress',      label: 'Work Progress',      icon: '📊' },
];

type FieldType = 'text' | 'number' | 'textarea';
interface EditableField { key: string; label: string; type: FieldType }

const EDITABLE_FIELDS: Record<CollectionKey, EditableField[]> = {
  material_requests: [
    { key: 'siteId',   label: 'Site ID',   type: 'text' },
    { key: 'siteName', label: 'Site Name', type: 'text' },
    { key: 'notes',    label: 'Notes',     type: 'textarea' },
  ],
  material_purchases: [
    { key: 'siteId',     label: 'Site ID',     type: 'text' },
    { key: 'siteName',   label: 'Site Name',   type: 'text' },
    { key: 'grandTotal', label: 'Grand Total', type: 'number' },
    { key: 'purchaseDate', label: 'Purchase Date', type: 'text' },
    { key: 'notes',      label: 'Notes',       type: 'textarea' },
  ],
  material_transfers: [
    { key: 'fromLocation',  label: 'From Location',  type: 'text' },
    { key: 'toLocation',    label: 'To Location',    type: 'text' },
    { key: 'transferredBy', label: 'Transferred By', type: 'text' },
    { key: 'receivedBy',    label: 'Received By',    type: 'text' },
    { key: 'transferDate',  label: 'Transfer Date',  type: 'text' },
    { key: 'notes',         label: 'Notes',          type: 'textarea' },
  ],
  tool_transfers: [
    { key: 'fromLocation',  label: 'From Location',  type: 'text' },
    { key: 'toLocation',    label: 'To Location',    type: 'text' },
    { key: 'transferredBy', label: 'Transferred By', type: 'text' },
    { key: 'receivedBy',    label: 'Received By',    type: 'text' },
    { key: 'transferDate',  label: 'Transfer Date',  type: 'text' },
    { key: 'notes',         label: 'Notes',          type: 'textarea' },
  ],
  work_progress: [
    { key: 'date',            label: 'Date',             type: 'text' },
    { key: 'siteId',          label: 'Site ID',          type: 'text' },
    { key: 'siteName',        label: 'Site Name',        type: 'text' },
    { key: 'hoursWorked',     label: 'Hours Worked',     type: 'number' },
    { key: 'workDescription', label: 'Work Description', type: 'textarea' },
    { key: 'notes',           label: 'Notes',            type: 'textarea' },
  ],
};

interface Row { id: string; _path: string; [key: string]: unknown }

function isTimestamp(v: unknown): v is { toDate: () => Date } {
  return !!v && typeof v === 'object' && 'toDate' in v;
}

function fmtValue(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (isTimestamp(v)) return v.toDate().toLocaleString('en-IN');
  if (Array.isArray(v)) return v.map(item =>
    typeof item === 'object' && item !== null
      ? Object.entries(item).map(([k, val]) => `${k}: ${val}`).join(', ')
      : String(item)
  ).join(' | ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function PhotosSection({ paths }: { paths: string[] }) {
  const [urls, setUrls] = useState<(string | null)[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (paths.length === 0) { setLoading(false); return; }
    const storage = getStorage();
    Promise.all(
      paths.map(p =>
        p.startsWith('https://')
          ? Promise.resolve(p)
          : getDownloadURL(ref(storage, p)).catch(() => null)
      )
    ).then(resolved => { setUrls(resolved); setLoading(false); });
  }, [paths]);

  if (paths.length === 0) return <span className="text-text-secondary italic text-xs">No photos</span>;
  if (loading) return <span className="text-text-secondary text-xs">Loading photos…</span>;

  const resolved = urls.filter(Boolean) as string[];
  if (resolved.length === 0) {
    return (
      <div className="space-y-1">
        {paths.map((p, i) => (
          <a key={i} href="https://console.firebase.google.com/" className="text-xs text-primary underline block truncate" title={p}>
            Photo {i + 1}: {p.split('/').pop()}
          </a>
        ))}
      </div>
    );
  }

  return (
    <div className="flex flex-wrap gap-2 mt-1">
      {resolved.map((url, i) => (
        <a key={i} href={url} target="_blank" rel="noopener noreferrer" className="block">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={url} alt={`Photo ${i + 1}`} className="w-28 h-28 object-cover rounded-lg border border-border hover:opacity-90 transition-opacity" />
        </a>
      ))}
    </div>
  );
}

function DetailModal({ row, names, label, onClose }: { row: Row; names: Record<string, string>; label: string; onClose: () => void }) {
  const SKIP = new Set(['id', '_path']);
  const entries = Object.entries(row)
    .filter(([k]) => !SKIP.has(k))
    .map(([k, v]): [string, unknown] => k === 'receiverId' ? ['responsibleEmployee', names[String(v)] ?? '—'] : [k, v]);

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 md:px-4" onClick={onClose}>
      <div className="bg-white md:rounded-2xl shadow-xl w-full h-full md:h-auto md:max-w-2xl md:max-h-[85vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between p-6 border-b border-border flex-shrink-0">
          <h2 className="text-lg font-bold text-text-primary">{label} — Full Details</h2>
          <button onClick={onClose} className="text-text-secondary hover:text-text-primary text-xl leading-none">×</button>
        </div>
        <div className="overflow-y-auto p-6 space-y-3">
          {entries.map(([key, val]) => (
            <div key={key} className="grid grid-cols-1 sm:grid-cols-[180px_1fr] gap-1 sm:gap-3 text-sm">
              <span className="font-medium text-text-secondary capitalize">{key.replace(/([A-Z])/g, ' $1').trim()}</span>
              <span className="text-text-primary break-words">
                {key === 'photoUrls' && Array.isArray(val) ? (
                  <PhotosSection paths={val as string[]} />
                ) : Array.isArray(val) ? (
                  <ul className="space-y-1">
                    {(val as unknown[]).map((item, i) => (
                      <li key={i} className="bg-background rounded px-2 py-1">
                        {typeof item === 'object' && item !== null
                          ? Object.entries(item as Record<string, unknown>).map(([k, v]) => (
                              <span key={k} className="mr-3"><span className="text-text-secondary">{k}:</span> {String(v)}</span>
                            ))
                          : String(item)}
                      </li>
                    ))}
                  </ul>
                ) : fmtValue(val)}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function EditModal({
  row, collectionKey, label, onClose, onSaved,
}: {
  row: Row;
  collectionKey: CollectionKey;
  label: string;
  onClose: () => void;
  onSaved: (updated: Row) => void;
}) {
  const fields = EDITABLE_FIELDS[collectionKey];
  const [form, setForm] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    fields.forEach(f => { init[f.key] = String(row[f.key] ?? ''); });
    return init;
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  function set(key: string, value: string) {
    setForm(prev => ({ ...prev, [key]: value }));
  }

  async function handleSave() {
    setSaving(true);
    setError('');
    try {
      const changes: Record<string, { before: unknown; after: unknown }> = {};
      const updates: Record<string, unknown> = {};

      fields.forEach(f => {
        const before = row[f.key];
        const after: unknown = f.type === 'number' ? (parseFloat(form[f.key]) || 0) : form[f.key];
        if (String(before ?? '') !== String(after ?? '')) {
          changes[f.key] = { before: before ?? '', after };
          updates[f.key] = after;
        }
      });

      if (Object.keys(changes).length === 0) { onClose(); return; }

      // stamped() adds lastModifiedBy/lastModifiedAt so the audit trigger can attribute
      // this edit. Safe here: the submission update rule restricts keys
      // (changedKeysWithin(['photoUrls'])) only on the isOwner branch — the employee app
      // patching its own upload. The portal always writes through the
      // isAdmin() / canAccessSubmissions() branch, which has no key restriction.
      // `updates` itself stays unstamped so `changes` and onSaved keep the real diff.
      await updateDoc(doc(db, row._path), stamped(updates));

      await addDoc(collection(db, 'submission_edits'), stamped({
        collectionName: collectionKey,
        docPath: row._path,
        docId: row.id,
        employeeName: row.userName ?? '',
        editedBy: auth.currentUser?.displayName ?? auth.currentUser?.email ?? 'unknown',
        editedAt: serverTimestamp(),
        changes,
      }));

      onSaved({ ...row, ...updates });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setSaving(false);
  }

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 px-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between p-6 border-b border-border">
          <div>
            <h2 className="text-lg font-bold text-text-primary">Edit {label}</h2>
            <p className="text-xs text-text-secondary mt-0.5">{String(row.userName ?? '')} · {String(row.employeeId ?? '')}</p>
          </div>
          <button onClick={onClose} className="text-text-secondary hover:text-text-primary text-xl leading-none">×</button>
        </div>

        <div className="overflow-y-auto p-6 space-y-4">
          {fields.map(f => (
            <div key={f.key}>
              <label className="block text-xs font-semibold text-text-secondary uppercase tracking-wide mb-1">{f.label}</label>
              {f.type === 'textarea' ? (
                <textarea
                  value={form[f.key]}
                  onChange={e => set(f.key, e.target.value)}
                  rows={3}
                  className="w-full border border-border rounded-lg px-3 py-2 text-sm text-text-primary focus:outline-none focus:border-primary resize-none"
                />
              ) : (
                <input
                  type={f.type === 'number' ? 'number' : 'text'}
                  value={form[f.key]}
                  onChange={e => set(f.key, e.target.value)}
                  className="w-full border border-border rounded-lg px-3 py-2 text-sm text-text-primary focus:outline-none focus:border-primary"
                />
              )}
            </div>
          ))}

          {Array.isArray(row.items) && (row.items as unknown[]).length > 0 && (
            <div className="bg-background rounded-lg p-3">
              <p className="text-xs font-semibold text-text-secondary uppercase tracking-wide mb-2">Line Items (read-only)</p>
              <ul className="space-y-1">
                {(row.items as Record<string, unknown>[]).map((item, i) => (
                  <li key={i} className="text-xs text-text-secondary">
                    {Object.entries(item).map(([k, v]) => `${k}: ${v}`).join(' · ')}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {error && <p className="text-sm text-red-600 bg-red-50 rounded-lg p-3">{error}</p>}
        </div>

        <div className="p-6 border-t border-border flex gap-3 justify-end">
          <button onClick={onClose} className="btn-outline px-4 py-2 text-sm" disabled={saving}>Cancel</button>
          <button onClick={handleSave} disabled={saving}
            className="bg-primary text-white px-5 py-2 rounded-lg text-sm font-medium hover:bg-primary/90 disabled:opacity-50 transition-colors">
            {saving ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      </div>
    </div>
  );
}

const RECEIPT_STYLE: Record<string, [string, string]> = {
  pending:  ['Awaiting receipt', 'bg-amber-50 text-amber-700'],
  received: ['Received',         'bg-green-50 text-green-700'],
  problem:  ['Problem',          'bg-red-50 text-red-600'],
};

// Only transfers with a responsible employee (receiverId) carry a receipt; others render nothing.
function Receipt({ row, names, onClose }: { row: Row; names: Record<string, string>; onClose: (row: Row) => void }) {
  const style = RECEIPT_STYLE[String(row.receiptStatus ?? '')];
  const { user } = useAccess();
  // The rules refuse a non-admin closing their own transfer, unless they are the responsible employee.
  const me = auth.currentUser?.uid;
  const ownRow = row.userId === me && row.receiverId !== me && user?.role !== 'admin';
  if (!row.receiverId || !style) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span className="basis-full text-[12px] text-[#6B635C]">
        {String(row.receivedBy ?? '—')} · Responsible: {names[String(row.receiverId)] ?? '—'}
      </span>
      <span className={`px-2 py-0.5 rounded-md text-[11px] font-semibold whitespace-nowrap ${style[1]}`}
        title={String(row.receiptNote ?? '')}>{style[0]}</span>
      {row.receiptStatus !== 'received' && !ownRow && (
        <button onClick={() => onClose(row)} className="text-primary text-xs font-medium hover:underline whitespace-nowrap">
          Mark received
        </button>
      )}
    </span>
  );
}

const STALE = 'This transfer changed since the page loaded. Check it again before closing.';

export default function SubmissionsPage() {
  const isMobile = useIsMobile();
  const [active, setActive]   = useState<CollectionKey>('material_requests');
  const [rows, setRows]       = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState('');
  const [viewing, setViewing] = useState<Row | null>(null);
  const [editing, setEditing] = useState<Row | null>(null);
  const [employeeFilter, setEmployeeFilter] = useState('');
  const [names, setNames] = useState<Record<string, string>>({});
  const [namesFailed, setNamesFailed] = useState(false);

  // uid -> name. `directory` is readable by any signed-in user, unlike `users`.
  useEffect(() => {
    getDocs(collection(db, 'directory'))
      .then(s => setNames(Object.fromEntries(s.docs.map(d => [d.id, String(d.data().name ?? '')]))))
      .catch(err => { console.error('directory load failed', err); setNamesFailed(true); });
  }, []);

  async function load(col: CollectionKey) {
    setLoading(true);
    setError('');
    try {
      const snap = await getDocs(collectionGroup(db, col));
      const data: Row[] = snap.docs.map(d => ({ id: d.id, _path: d.ref.path, ...d.data() }));
      data.sort((a, b) => {
        const ta = (a.submittedAt as { seconds: number } | undefined)?.seconds ?? 0;
        const tb = (b.submittedAt as { seconds: number } | undefined)?.seconds ?? 0;
        return tb - ta;
      });
      setRows(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setRows([]);
    }
    setLoading(false);
  }

  useEffect(() => { load(active); }, [active]);

  function downloadExcel() {
    const exportRows = filteredRows.map(row => {
      const flat: Record<string, string> = {};
      for (const [k, v] of Object.entries(row)) {
        if (k === 'id' || k === '_path') continue;
        flat[k.replace(/([A-Z])/g, ' $1').trim()] = fmtValue(v);
      }
      if (row.receiverId) flat['Responsible Employee'] = names[String(row.receiverId)] ?? '';
      return flat;
    });
    downloadSheet(active, active.slice(0, 31), exportRows);
  }

  function fmtDate(ts: unknown) {
    if (!isTimestamp(ts)) return '—';
    return ts.toDate().toLocaleDateString('en-IN');
  }

  function handleSaved(updated: Row) {
    setRows(prev => prev.map(r => r.id === updated.id ? updated : r));
    setEditing(null);
  }

  async function markReceived(row: Row) {
    const note = row.receiptNote ? ` Reported problem: "${row.receiptNote}".` : '';
    if (!window.confirm(`Close this transfer as received by ${row.receivedBy}?${note} This cannot be undone by the employee.`)) return;
    try {
      // The row may be stale: never close over an answer this admin has not seen.
      await runTransaction(db, async tx => {
        const ref = doc(db, row._path);
        const live = (await tx.get(ref)).data();
        if (live?.receiptStatus !== row.receiptStatus || live?.receiptNote !== row.receiptNote) {
          throw new Error(STALE);
        }
        tx.update(ref, stamped({ receiptStatus: 'received', receiptAt: serverTimestamp() }));
      });
      await load(active); // picks up receiptAt and who closed it, for View and Excel
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message === STALE) await load(active); // load() clears the error, so set it after
      setError(message);
    }
  }

  const isTransfer = active === 'material_transfers' || active === 'tool_transfers';
  const activeLabel = COLLECTIONS.find(c => c.key === active)?.label ?? active;
  const filteredRows = employeeFilter ? rows.filter(r => String(r.userName ?? '') === employeeFilter) : rows;

  return (
    <div className="max-w-[1240px]">
      <div className="flex flex-wrap items-center gap-2 mb-[18px]">
        {COLLECTIONS.map(c => {
          const on = active === c.key;
          return (
            <button key={c.key} onClick={() => { setActive(c.key); setEmployeeFilter(''); }}
              className={`flex items-center gap-2 px-3.5 py-2 rounded-[9px] text-[13px] font-medium transition-colors ${on ? 'bg-[#1A1613] text-white' : 'bg-white border border-border text-[#6B635C] hover:bg-[#F5F2EE]'}`}>
              <span>{c.icon}</span>{c.label}
            </button>
          );
        })}
        <select
          value={employeeFilter}
          onChange={e => setEmployeeFilter(e.target.value)}
          className="ml-auto input text-sm !py-2 !w-auto min-w-[180px]"
        >
          <option value="">All Employees</option>
          {Array.from(new Map(rows.map(r => [String(r.userName ?? ''), String(r.userName ?? '')]))).filter(([n]) => n).sort((a, b) => a[0].localeCompare(b[0])).map(([name]) => (
            <option key={name} value={name}>{name}</option>
          ))}
        </select>
      </div>

      {namesFailed && <div className="mb-4 p-3 bg-amber-50 border border-amber-200 rounded-lg text-amber-700 text-sm">Could not load employee names, so responsible employees show blank (also in Excel). Reload the page.</div>}
      {error && <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg text-red-600 text-sm">{error}</div>}

      <div className="bg-white border border-[#E9E6E2] rounded-2xl overflow-hidden overflow-x-auto">
        {!loading && filteredRows.length > 0 && (
          <div className="flex items-center justify-between px-[18px] py-3 border-b border-[#F1EFEC]">
            <span className="text-[12px] text-[#9A938C] font-medium">{filteredRows.length} submission{filteredRows.length !== 1 ? 's' : ''}</span>
            <button onClick={downloadExcel} className="btn-outline text-xs py-1.5 px-3 flex items-center gap-1.5">
              <Icon name="download" size={14} /> Download Excel
            </button>
          </div>
        )}

        {loading ? (
          <div className="p-8 text-center text-text-secondary">Loading…</div>
        ) : filteredRows.length === 0 ? (
          <div className="p-8 text-center text-text-secondary">No submissions found.</div>
        ) : isMobile ? (
          <div className="divide-y divide-[#F4F2EF]">
            {filteredRows.map(row => (
              <div key={row.id} className="px-4 py-3">
                <div className="flex items-center gap-2.5">
                  <Avatar name={String(row.userName ?? '?')} size={32} />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-[#2A241F] truncate">{String(row.userName ?? '—')}</div>
                    <div className="text-[12px] text-[#9A938C] font-mono">{String(row.employeeId ?? '')}</div>
                  </div>
                  <div className="text-[11px] text-[#9A938C] font-mono whitespace-nowrap flex-shrink-0">{fmtDate(row.submittedAt)}</div>
                </div>
                <div className="text-[13px] text-[#4A433D] mt-2">
                  <span className="text-[#9A938C]">{String(row.siteName ?? row.fromLocation ?? '—')}</span>
                  {' · '}
                  {Array.isArray(row.items) ? (
                    <span>{(row.items as unknown[]).length} item{(row.items as unknown[]).length !== 1 ? 's' : ''}</span>
                  ) : row.workDescription ? (
                    <span>{String(row.workDescription)}</span>
                  ) : '—'}
                </div>
                <div className="mt-2 empty:hidden"><Receipt row={row} names={names} onClose={markReceived} /></div>
                <div className="flex items-center gap-4 mt-2">
                  <button onClick={() => setViewing(row)} className="text-primary text-xs font-medium hover:underline">View</button>
                  <button onClick={() => setEditing(row)} className="text-[#9A938C] text-xs font-medium hover:text-primary hover:underline">Edit</button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="overflow-x-auto">
          <table className="w-full border-collapse min-w-[700px]">
            <thead>
              <tr>
                <th className={`${TH} pl-[18px]`}>Submitted by</th>
                <th className={TH}>Site</th>
                <th className={TH}>Date</th>
                <th className={TH}>Items / Description</th>
                {isTransfer && <th className={TH}>Receipt</th>}
                <th className={`${TH} pr-[18px] text-right`}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filteredRows.map(row => (
                <tr key={row.id} className="border-t border-[#F4F2EF] hover:bg-[#FBFAF8] transition-colors">
                  <td className={`${TD} pl-[18px]`}>
                    <div className="flex items-center gap-2.5">
                      <Avatar name={String(row.userName ?? '?')} size={32} />
                      <div>
                        <div className="font-medium text-[#2A241F]">{String(row.userName ?? '—')}</div>
                        <div className="text-[12px] text-[#9A938C] font-mono">{String(row.employeeId ?? '')}</div>
                      </div>
                    </div>
                  </td>
                  <td className={`${TD} text-[#6B635C]`}>{String(row.siteName ?? row.fromLocation ?? '—')}</td>
                  <td className={`${TD} whitespace-nowrap font-mono text-[#6B635C]`}>{fmtDate(row.submittedAt)}</td>
                  <td className={`${TD} text-[#4A433D] max-w-xs`}>
                    {Array.isArray(row.items) ? (
                      <span>{(row.items as unknown[]).length} item{(row.items as unknown[]).length !== 1 ? 's' : ''}</span>
                    ) : row.workDescription ? (
                      <span className="truncate block max-w-xs">{String(row.workDescription)}</span>
                    ) : '—'}
                  </td>
                  {isTransfer && (
                    <td className={`${TD} text-[#9A938C]`}>
                      {row.receiverId ? <Receipt row={row} names={names} onClose={markReceived} /> : '—'}
                    </td>
                  )}
                  <td className={`${TD} pr-[18px] text-right`}>
                    <div className="flex items-center gap-3 justify-end">
                      <button onClick={() => setViewing(row)} className="text-primary text-xs font-medium hover:underline whitespace-nowrap">View</button>
                      <button onClick={() => setEditing(row)} className="text-[#9A938C] text-xs font-medium hover:text-primary hover:underline whitespace-nowrap">Edit</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </div>

      {viewing && <DetailModal row={viewing} names={names} label={activeLabel} onClose={() => setViewing(null)} />}
      {editing && (
        <EditModal
          row={editing}
          collectionKey={active}
          label={activeLabel}
          onClose={() => setEditing(null)}
          onSaved={handleSaved}
        />
      )}
    </div>
  );
}
