import { useState, useEffect, useMemo, Fragment } from 'react';
import { Helmet } from 'react-helmet-async';
import { useLocation } from 'react-router-dom';
import Sidebar from './Layout/Sidebar';
import Toast, { useToast } from '../../components/ui/Toast';
import { getOnSiteManifest } from '../../lib/frontdeskApi';
import { fmtDateTime } from '../../lib/format';
import useDebounce from '../../hooks/useDebounce.js';

/**
 * OnSiteRoster — single answer to "who is physically on the property
 * right now?" across every Checked-In / Overdue booking.
 *
 * Primary use cases:
 *   - Incident response: fire alarm, drowning, barangay inquiry — the
 *     resort needs a headcount and a name list in <30 seconds.
 *   - Front desk search: "did Juan Dela Cruz check in yet?"
 *   - Compliance evidence: DOT inspector asks "who's on-site" — this
 *     is the page to show.
 *
 * The page is read-only. Staff edit manifest entries from the per-
 * booking detail modal (same place they captured them). Jumping to
 * the source booking is a click away via the row's booking id link.
 *
 * `embedded`: same pattern as every other reusable FD page — when
 * true, the front-desk Sidebar + top bar are skipped so AdminShell
 * can wrap the body instead. That lets admin see the same roster
 * under /admin/on-site without a separate component.
 */
export default function OnSiteRoster({ embedded = false }) {
  const Shell = embedded ? Fragment : Sidebar;
  const location = useLocation();
  const isAdminMount = location.pathname.startsWith('/admin');

  const [rows, setRows] = useState([]);
  const [missing, setMissing] = useState([]);
  const [summary, setSummary] = useState({ total_on_site: 0, adults: 0, minors: 0, seniors: 0, bookings_without_manifest: 0 });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [search, setSearch] = useState('');
  const debounced = useDebounce(search, 200);
  const [toast, showToast, clearToast, toastType] = useToast();

  async function load(silent = false) {
    if (silent) setRefreshing(true);
    try {
      const res = await getOnSiteManifest();
      setRows(res.data || []);
      setMissing(res.missing || []);
      setSummary(res.summary || {});
    } catch (e) {
      showToast('Failed to load on-site roster.', 'error');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => { load(); }, []);

  const filtered = useMemo(() => {
    if (!debounced.trim()) return rows;
    const q = debounced.trim().toLowerCase();
    return rows.filter(r =>
      r.name?.toLowerCase().includes(q) ||
      r.companionName?.toLowerCase().includes(q) ||
      r.roomName?.toLowerCase().includes(q) ||
      r.representative?.toLowerCase().includes(q) ||
      r.reservationResId?.toLowerCase().includes(q)
    );
  }, [rows, debounced]);

  // Group filtered rows by room so staff can see headcount per cottage.
  const byRoom = useMemo(() => {
    const m = new Map();
    for (const r of filtered) {
      const key = r.roomName || 'Unknown';
      if (!m.has(key)) m.set(key, []);
      m.get(key).push(r);
    }
    return Array.from(m.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [filtered]);

  const content = (
    <div className="p-6 bg-slate-50 min-h-full">
      <Helmet><title>On-site roster · {isAdminMount ? 'Admin' : 'Front Desk'}</title></Helmet>

      <div className="max-w-6xl mx-auto">
        <div className="flex items-start justify-between mb-5">
          <div>
            <h1 className="text-2xl font-bold text-slate-900">On-site roster</h1>
            <p className="text-sm text-slate-500 mt-0.5">
              Everyone currently checked in. Captured by staff at check-in; purged 90 days after check-out.
            </p>
          </div>
          <button
            onClick={() => load(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-2 h-10 px-4 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-sm font-medium text-slate-700 disabled:opacity-50 transition"
            type="button"
          >
            <i className={`fas fa-sync-alt ${refreshing ? 'fa-spin' : ''}`} aria-hidden="true"></i>
            Refresh
          </button>
        </div>

        {/* KPI row */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
          <KpiTile label="Total on-site" value={summary.total_on_site} icon="fa-users" tint="indigo" />
          <KpiTile label="Adults" value={summary.adults} icon="fa-user" tint="slate" />
          <KpiTile label="Minors" value={summary.minors} icon="fa-child" tint="amber" />
          <KpiTile label="Seniors" value={summary.seniors} icon="fa-user-shield" tint="emerald" />
        </div>

        {/* Missing manifest banner */}
        {missing.length > 0 && (
          <div className="mb-5 rounded-xl border border-amber-200 bg-amber-50 p-4">
            <div className="flex items-start gap-3">
              <i className="fas fa-exclamation-triangle text-amber-600 mt-0.5" aria-hidden="true"></i>
              <div className="flex-1">
                <p className="text-sm font-semibold text-amber-900">
                  {missing.length} booking{missing.length === 1 ? '' : 's'} on-site without a captured manifest
                </p>
                <p className="text-xs text-amber-800 mt-0.5">
                  Open each booking from the Bookings page and click <span className="font-medium">Capture manifest</span> to add names.
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  {missing.map(m => (
                    <span key={m.bookingId} className="inline-flex items-center gap-1.5 bg-white border border-amber-200 rounded-lg px-2.5 py-1 text-xs text-amber-900">
                      <i className="fas fa-bed text-[10px]" aria-hidden="true"></i>
                      <span className="font-medium">{m.roomName}</span>
                      <span className="text-amber-700">({m.representative || 'no rep'} · {m.guests} pax)</span>
                    </span>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Search */}
        <div className="mb-4 relative">
          <i className="fas fa-search absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 text-sm" aria-hidden="true"></i>
          <input
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search by name, room, representative, or reservation ID…"
            className="w-full h-11 pl-10 pr-10 rounded-xl border border-slate-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
            aria-label="Search roster"
          />
          {search && (
            <button
              onClick={() => setSearch('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 h-7 w-7 rounded-full hover:bg-slate-100 text-slate-400 hover:text-slate-600 transition"
              type="button"
              aria-label="Clear search"
            >
              <i className="fas fa-times-circle text-sm" aria-hidden="true"></i>
            </button>
          )}
        </div>

        {/* Roster */}
        {loading ? (
          <div className="rounded-xl bg-white border border-slate-200 p-10 text-center text-slate-500">
            <i className="fas fa-spinner fa-spin text-2xl mb-2" aria-hidden="true"></i>
            <p>Loading roster…</p>
          </div>
        ) : rows.length === 0 ? (
          <div className="rounded-xl bg-white border border-slate-200 p-10 text-center">
            <i className="fas fa-bed text-slate-300 text-3xl mb-2" aria-hidden="true"></i>
            <p className="text-slate-700 font-medium">No one is checked in right now.</p>
            <p className="text-slate-500 text-sm mt-0.5">The roster populates as staff capture the manifest at check-in.</p>
          </div>
        ) : filtered.length === 0 ? (
          <div className="rounded-xl bg-white border border-slate-200 p-10 text-center">
            <p className="text-slate-700 font-medium">No match for “{search}”.</p>
            <button onClick={() => setSearch('')} className="mt-2 text-sm text-indigo-600 hover:text-indigo-800 font-medium" type="button">
              Clear search
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            {byRoom.map(([roomName, roomRows]) => (
              <div key={roomName} className="rounded-xl bg-white border border-slate-200 overflow-hidden">
                <div className="flex items-center justify-between px-5 py-3 border-b border-slate-100 bg-slate-50">
                  <div className="flex items-center gap-2">
                    <i className="fas fa-bed text-slate-500" aria-hidden="true"></i>
                    <span className="font-semibold text-slate-800">{roomName}</span>
                    <span className="text-xs text-slate-500">· {roomRows.length} {roomRows.length === 1 ? 'person' : 'people'}</span>
                  </div>
                  <div className="text-xs text-slate-500">
                    <span className="font-medium text-slate-700">{roomRows[0].representative || '—'}</span>
                    {' · '}
                    <span>{roomRows[0].reservationResId}</span>
                  </div>
                </div>
                <table className="w-full text-sm">
                  <thead className="bg-white">
                    <tr className="text-left text-[11px] uppercase tracking-wide text-slate-400">
                      <th className="px-5 py-2 font-semibold">#</th>
                      <th className="px-5 py-2 font-semibold">Name</th>
                      <th className="px-5 py-2 font-semibold">Age bracket</th>
                      <th className="px-5 py-2 font-semibold">ID (last 4)</th>
                      <th className="px-5 py-2 font-semibold">Slot</th>
                    </tr>
                  </thead>
                  <tbody>
                    {roomRows.map((r, i) => (
                      <tr key={r.entryId} className="border-t border-slate-100">
                        <td className="px-5 py-2.5 text-slate-500">{i + 1}</td>
                        <td className="px-5 py-2.5">
                          <div className="font-medium text-slate-900">{r.name}</div>
                          {r.companionName && (
                            <div className="text-[11px] text-amber-700">with {r.companionName}</div>
                          )}
                        </td>
                        <td className="px-5 py-2.5">
                          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                            r.ageBracket === 'minor' ? 'bg-amber-50 text-amber-700' :
                            r.ageBracket === 'senior' ? 'bg-emerald-50 text-emerald-700' :
                            'bg-slate-100 text-slate-700'
                          }`}>
                            <span className="capitalize">{r.ageBracket}</span>
                          </span>
                        </td>
                        <td className="px-5 py-2.5 text-xs font-mono text-slate-600">
                          {r.idType && r.idLast4
                            ? <>{r.idType.toUpperCase()} · ****{r.idLast4}</>
                            : r.idLast4
                              ? <>****{r.idLast4}</>
                              : <span className="text-slate-400">—</span>}
                        </td>
                        <td className="px-5 py-2.5 text-xs text-slate-500">
                          {fmtDateTime(r.checkIn)}
                          <div className="text-slate-400 text-[10px]">→ {fmtDateTime(r.checkOut)}</div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
          </div>
        )}

        <Toast message={toast} type={toastType} onClose={clearToast} />
      </div>
    </div>
  );

  return <Shell>{content}</Shell>;
}

function KpiTile({ label, value, icon, tint = 'slate' }) {
  const tintClasses = {
    indigo:  'bg-indigo-50 text-indigo-700',
    slate:   'bg-slate-100 text-slate-700',
    amber:   'bg-amber-50 text-amber-700',
    emerald: 'bg-emerald-50 text-emerald-700',
  }[tint] || 'bg-slate-100 text-slate-700';

  return (
    <div className="rounded-xl bg-white border border-slate-200 p-4 flex items-center gap-3">
      <div className={`h-10 w-10 rounded-xl ${tintClasses} flex items-center justify-center`}>
        <i className={`fas ${icon}`} aria-hidden="true"></i>
      </div>
      <div>
        <div className="text-xs text-slate-500">{label}</div>
        <div className="text-2xl font-bold text-slate-900 tabular-nums">{value ?? 0}</div>
      </div>
    </div>
  );
}
