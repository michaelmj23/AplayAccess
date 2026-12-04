import { useState, useEffect, useMemo } from 'react';
import { Helmet } from 'react-helmet-async';
import { Bar } from 'react-chartjs-2';
import {
  Chart as ChartJS, CategoryScale, LinearScale, BarElement, Tooltip, Legend,
} from 'chart.js';
import Sidebar from './Layout/Sidebar';
import { getFdBookings } from '../../lib/frontdeskApi';
import { api } from '../../lib/api';
import Toast, { useToast } from '../../components/ui/Toast';
import KpiSummaryModal from '../../components/ui/KpiSummaryModal';
import { fmtMoney, fmtTime, localDateStr } from '../../lib/format';
import { printHtml } from '../../lib/print.js';
import { usePagination, PaginationBar } from '../../lib/pagination.jsx';

ChartJS.register(CategoryScale, LinearScale, BarElement, Tooltip, Legend);

// ─── sample data (fallback when API has no bookings) ──────────────────────────
function makeSampleBookings() {
  const rooms  = ['Deluxe Room', 'Standard Room', 'Family Suite', 'Premium Cottage', 'Garden Villa'];
  const guests = ['Maria Santos', 'Juan dela Cruz', 'Ana Reyes', 'Pedro Lim', 'Rosa Garcia',
                  'Carlo Mendoza', 'Elena Torres', 'Miguel Cruz', 'Luz Bautista', 'Ramon Aquino',
                  'Celine Ramos', 'Dante Villanueva', 'Marites Ocampo', 'Ferdie Castillo', 'Liza Diaz'];
  const statuses = ['Completed','Completed','Completed','Confirmed','Cancelled','Completed','Confirmed'];
  const payments = ['gcash','cash','gcash','cash','gcash'];
  const slots    = ['08:00','09:00','10:00','11:00','13:00','14:00'];

  let id = 9001;
  const bookings = [];

  // Spread ~2–4 bookings across each of the last 7 days
  const counts = [2, 3, 2, 4, 3, 2, 4]; // Mon→today
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dateStr = localDateStr(d);
    const n = counts[6 - i];

    for (let j = 0; j < n; j++) {
      const g       = guests[(id - 9001) % guests.length];
      const room    = rooms[(id - 9001) % rooms.length];
      const slot    = slots[j % slots.length];
      const [hh]    = slot.split(':').map(Number);
      const checkIn = `${dateStr} ${slot}:00`;
      const durations = [12, 13, 24];                         // day=12h, night=13h, 24hr
      const dur = durations[j % durations.length];
      const outHH = (hh + dur) % 24;
      const outDate = dur + hh >= 24 ? (() => { const nd = new Date(d); nd.setDate(nd.getDate()+1); return localDateStr(nd); })() : dateStr;
      const checkOut = `${outDate} ${String(outHH).padStart(2, '0')}:00:00`;
      const gCount  = (j % 3) + 2;
      const total   = 1500 + Math.max(0, gCount - 5) * 50;
      const status  = i === 0
        ? (j % 3 === 0 ? 'Confirmed' : j % 3 === 1 ? 'Completed' : 'Pending')
        : statuses[(id - 9001) % statuses.length];

      bookings.push({
        id:              `APL-${localDateStr().replace(/-/g,'')}-${String(id).padStart(4, '0')}`,
        booking_id:      id,
        guest:           g,
        guest_email:     g.toLowerCase().replace(/\s+/g, '.') + '@example.com',
        guest_phone:     '+6391' + String(10000000 + id).slice(1),
        roomType:        room,
        checkIn,
        checkOut,
        guests:          gCount,
        total,
        status,
        paymentMethod:   payments[id % payments.length],
        specialRequests: '',
        createdAt:       checkIn,
      });
      id++;
    }
  }
  return bookings;
}

const SAMPLE_BOOKINGS = import.meta.env.DEV ? makeSampleBookings() : [];

// ─── helpers ──────────────────────────────────────────────────────────────────
const todayStr = () => localDateStr();

// '24hr-pm' is kept for legacy bookings created before the flexible 24hr
// start-hour; new bookings only use '24hr'. Priced the same as '24hr'.
const FALLBACK_RATES = { day: 50, night: 80, '24hr': 100, '24hr-pm': 100 };
function calcEntrance(b, entranceRates = FALLBACK_RATES) {
  if (b.entranceFee != null && Number(b.entranceFee) > 0) return Number(b.entranceFee);
  // Multi-room sibling: entrance lead-only convention applies here too
  // (see Billing.jsx / WalkInController). Siblings carry stored 0;
  // falling back would over-count entrance across the group total.
  if (Number(b?.groupSize ?? 1) > 1) return 0;
  const rate = entranceRates[b.bookingType ?? 'day'] ?? 50;
  return (b.guests ?? 1) * rate;
}


function calcDuration(checkIn, checkOut) {
  if (!checkIn || !checkOut) return '—';
  const msIn  = new Date(checkIn.replace(' ', 'T')).getTime();
  const msOut = new Date(checkOut.replace(' ', 'T')).getTime();
  if (isNaN(msIn) || isNaN(msOut) || msOut <= msIn) return '—';
  const hrs = Math.round((msOut - msIn) / 3600000);
  return `${hrs} hr${hrs !== 1 ? 's' : ''}`;
}

function buildWeekChart(bookings) {
  const labels = [], confirmed = [], completed = [], cancelled = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const key = localDateStr(d);
    const day = bookings.filter(b => b.checkIn?.slice(0, 10) === key);
    labels.push(d.toLocaleDateString('en-PH', { weekday: 'short', month: 'short', day: 'numeric' }));
    confirmed.push(day.filter(b => b.status === 'Confirmed').length);
    completed.push(day.filter(b => b.status === 'Completed').length);
    cancelled.push(day.filter(b => b.status === 'Cancelled').length);
  }
  return { labels, confirmed, completed, cancelled };
}


// ── HTML escape helper (prevent stored XSS in document.write exports) ───────
const esc = (s) => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");

function printDailyReport(dateBookings, reportDateLabel, totalRevenue, entranceRates = FALLBACK_RATES) {
  const now = new Date().toLocaleString('en-PH', { dateStyle: 'long', timeStyle: 'short' });
  const fmtM = n => '₱' + Number(n).toLocaleString('en-PH', { minimumFractionDigits: 2 });
  const fmtT = dt => { if (!dt) return '—'; return new Date(dt.replace(' ','T')).toLocaleTimeString('en-PH',{hour:'numeric',minute:'2-digit',hour12:true}); };
  const statusBadge = (s) => {
    const map = { Completed:'#1e40af:#dbeafe', Confirmed:'#065f46:#d1fae5', Pending:'#92400e:#fef3c7', Cancelled:'#991b1b:#fee2e2', 'Checked In':'#0f766e:#ccfbf1' };
    const [fg, bg] = (map[s] || '#374151:#f3f4f6').split(':');
    return `<span style="display:inline-block;padding:2px 8px;border-radius:20px;font-size:8pt;font-weight:bold;color:${fg};background:${bg}">${s}</span>`;
  };
  const statusCount = (s) => dateBookings.filter(b => b.status === s).length;
  // Gross = full value of all bookings regardless of status (shows potential earnings).
  // Used only for the "Gross Booking Value" summary card (labeled "Full value if no cancellations").
  // extensionsTotal + damagesTotal + lateFee must fold in — each one
  // is additional earned value staff billed on the booking.
  const grossTotal = dateBookings.reduce((s,b) =>
    s
    + Number(b.total||0)
    + Number(b.extensionsTotal||0)
    + Number(b.damagesTotal||0)
    + Number(b.lateFee||0)
    + calcEntrance(b, entranceRates),
  0);
  // Active-only sums for the "Total Guests" summary card + the per-row
  // Totals tfoot — cancelled rows contribute nothing to what the resort
  // actually served, so including them inflated the numbers.
  const activeDateBookings = dateBookings.filter(b => b.status !== 'Cancelled');
  const cancelledCount     = dateBookings.length - activeDateBookings.length;
  const activeRoomTotal    = activeDateBookings.reduce((s,b) => s + Number(b.total||0), 0);
  const efTotal            = activeDateBookings.reduce((s,b) => s + calcEntrance(b, entranceRates), 0);
  const totalGuests        = activeDateBookings.reduce((s,b) => s + (b.guests||0), 0);
  const tableRows = dateBookings.map(b => `<tr${b.status==='Cancelled'?' style="color:#94a3b8"':''}><td style="font-family:monospace;font-size:8.5pt;color:#64748b">${esc(b.id)}</td><td>${esc(b.guest)}</td><td>${esc(b.roomType)}</td><td>${fmtT(b.checkIn)}</td><td>${fmtT(b.checkOut)}</td><td style="text-align:center">${calcDuration(b.checkIn, b.checkOut)}</td><td style="text-align:center">${b.guests}</td><td style="text-align:right">${fmtM(b.total)}</td><td style="text-align:right;color:#92400e">${fmtM(calcEntrance(b, entranceRates))}</td><td>${statusBadge(esc(b.status))}</td></tr>`).join('');
  const css = `*{margin:0;padding:0;box-sizing:border-box}body{font-family:Arial,sans-serif;font-size:10pt;color:#1a1a1a;padding:32px}.hdr{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:3px solid #1e3a8a;padding-bottom:16px;margin-bottom:24px}.co{font-size:18pt;font-weight:bold;color:#1e3a8a}.cosub{font-size:9pt;color:#64748b;margin-top:3px}.rt{text-align:right}.rt h2{font-size:13pt;font-weight:bold;color:#1e3a8a}.rt p{font-size:10pt;color:#334155;margin-top:2px}.rt small{font-size:8pt;color:#94a3b8}.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:20px}.card{border:1px solid #e2e8f0;border-radius:6px;padding:12px 14px}.lbl{font-size:8pt;color:#64748b;text-transform:uppercase;letter-spacing:.05em}.val{font-size:16pt;font-weight:bold;color:#0f172a;margin-top:4px}.hint{font-size:8pt;color:#94a3b8;margin-top:2px}.srow{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:20px}.sbox{border:1px solid #e2e8f0;border-radius:6px;padding:10px;text-align:center}.sbox .n{font-size:18pt;font-weight:bold;color:#0f172a}.sbox .s{font-size:8pt;color:#64748b;text-transform:uppercase;letter-spacing:.04em}.sech{font-size:9pt;font-weight:bold;color:#1e3a8a;text-transform:uppercase;letter-spacing:.08em;border-bottom:1px solid #e2e8f0;padding-bottom:6px;margin-bottom:10px;margin-top:20px}table{width:100%;border-collapse:collapse;font-size:9pt}th{background:#1e3a8a;color:#fff;padding:7px 8px;text-align:left;font-size:8pt;text-transform:uppercase;letter-spacing:.04em}td{padding:6px 8px;border-bottom:1px solid #f1f5f9}tr:nth-child(even) td{background:#f8fafc}tfoot td{background:#1e3a8a!important;color:#fff!important;font-weight:bold;padding:7px 8px}.ftr{margin-top:28px;border-top:1px solid #e2e8f0;padding-top:10px;display:flex;justify-content:space-between;font-size:8pt;color:#94a3b8}@page{margin:1.5cm}`;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Daily Report — ${reportDateLabel}</title><style>${css}</style></head><body>
<div class="hdr"><div><div class="co">AplayAccess</div><div class="cosub">Aplaya Beach Resort · Front Desk</div></div><div class="rt"><h2>Daily Activity Report</h2><p>${reportDateLabel}</p><small>Generated: ${now}</small></div></div>
<div class="cards"><div class="card"><div class="lbl">Total Bookings</div><div class="val">${dateBookings.length}</div></div><div class="card"><div class="lbl">Total Guests</div><div class="val">${totalGuests}</div></div><div class="card"><div class="lbl">Revenue Collected</div><div class="val" style="font-size:13pt">${fmtM(totalRevenue)}</div><div class="hint">Completed + forfeited fees</div></div><div class="card"><div class="lbl">Gross Booking Value</div><div class="val" style="font-size:13pt">${fmtM(grossTotal)}</div><div class="hint">Full value if no cancellations</div></div></div>
<div class="sech" style="margin-top:0">Status Breakdown</div><div class="srow" style="grid-template-columns:repeat(3,1fr)">${['Confirmed','Completed','Cancelled'].map(s=>`<div class="sbox"><div class="n">${statusCount(s)}</div><div class="s">${s}</div></div>`).join('')}</div>
<div class="sech">Booking Details</div>
<table><thead><tr><th>ID</th><th>Guest</th><th>Room</th><th>Check-in</th><th>Check-out</th><th style="text-align:center">Duration</th><th style="text-align:center">Guests</th><th style="text-align:right">Room Total</th><th style="text-align:right">Entrance Fee</th><th>Status</th></tr></thead><tbody>${tableRows}</tbody><tfoot><tr><td colspan="6">Totals${cancelledCount > 0 ? ` (excl. ${cancelledCount} cancelled)` : ''}</td><td style="text-align:center">${totalGuests}</td><td style="text-align:right">${fmtM(activeRoomTotal)}</td><td style="text-align:right">${fmtM(efTotal)}</td><td style="text-align:right">${fmtM(totalRevenue)} collected</td></tr></tfoot></table>
<div class="ftr"><span>AplayAccess · Aplaya Beach Resort · Front Desk</span><span>Confidential — Internal use only</span><span>Generated: ${now}</span></div>
</body></html>`;
  // Hidden-iframe print via the shared util — works on mobile where
  // window.open popups are blocked or render as a dead tab without
  // a print dialog. CSP-safe (no inline script in the printable
  // HTML — print() fires from this module). See lib/print.js.
  printHtml(html, { title: 'Aplaya Front Desk Report' });
}

// ─── component ────────────────────────────────────────────────────────────────
export default function Reports() {
  const [bookings, setBookings]     = useState([]);
  const [loading, setLoading]       = useState(true);
  const [reportDate, setReportDate] = useState(todayStr());
  const [toast, showToast, clearToast, toastType] = useToast();
  const [kpiOpen, setKpiOpen] = useState(false);
  const [usingDemo, setUsingDemo]     = useState(false);
  const [entranceRates, setEntranceRates] = useState(FALLBACK_RATES);

  useEffect(() => {
    function load() {
      getFdBookings()
        .then(data => {
          if (data.length === 0) { setBookings(SAMPLE_BOOKINGS); setUsingDemo(true); }
          else { setBookings(data); setUsingDemo(false); }
        })
        .catch(() => {
          setBookings(SAMPLE_BOOKINGS);
          setUsingDemo(true);
          showToast('Failed to load report data. Showing demo data.', 'error');
        })
        .finally(() => setLoading(false));
    }
    load();
    const id = setInterval(load, 20_000);
    api.get('/api/pricing')
      .then(r => {
        const d = r.data?.data;
        if (d) setEntranceRates({
          day:       Number(d.entrance_fee_day   ?? 50),
          night:     Number(d.entrance_fee_night ?? 80),
          '24hr':    Number(d.entrance_fee_24hr  ?? 100),
          '24hr-pm': Number(d.entrance_fee_24hr  ?? 100),
        });
      })
      .catch(() => {});
    return () => clearInterval(id);
  }, []);

  // Include check-ins for the selected date PLUS any cancellations on that date
  const dateBookings = useMemo(() => bookings.filter(b =>
    b.checkIn?.slice(0, 10) === reportDate ||
    (b.status === 'Cancelled' && b.updatedAt?.slice(0, 10) === reportDate)
  ), [bookings, reportDate]);

  // Active = dateBookings minus cancellations. Used anywhere a "Totals"
  // sum should reflect what the resort actually served/charged — Room
  // Total, Entrance Fee, Guests. Cancelled rows contribute nothing to
  // those columns because nobody showed up, so including them in the
  // tfoot inflated the numbers and confused staff reading the report.
  // Revenue Collected (totalRevenue) is computed separately and still
  // uses the full dateBookings — a cancelled booking's forfeited
  // reservation fee is real money in hand and legitimately revenue.
  const activeDateBookings = useMemo(
    () => dateBookings.filter(b => b.status !== 'Cancelled'),
    [dateBookings]
  );
  const cancelledCount = dateBookings.length - activeDateBookings.length;

  // Pagination for the per-row Booking Details. Aggregates above
  // (totalRevenue, totalGuests, gross, etc.) still operate on the
  // full dateBookings array; only the listing renders the slice.
  // Page resets when the report date changes.
  const { setPage, paginated, totalPages, safePage, info } = usePagination(dateBookings, 25);
  useEffect(() => { setPage(1); }, [reportDate, setPage]);

  // Revenue actually collected per booking:
  //   Completed / fullyPaid  → total + persisted entrance fee
  // Revenue collected = SUM(paidAmount). paidAmount is the backend's single
  // source of truth for money actually in-hand — updated by the payment
  // webhook, collectPayment, and walk-in creation. Using it here keeps the
  // daily report in lockstep with the Billing page + owner Revenue Collected.
  const totalRevenue = useMemo(() =>
    dateBookings.reduce((s, b) => s + Number(b.paidAmount ?? 0), 0),
  [dateBookings]);

  const { labels, confirmed, completed, cancelled } = useMemo(() => buildWeekChart(bookings), [bookings]);
  const chartData = useMemo(() => ({
    labels,
    datasets: [
      { label: 'Confirmed', data: confirmed, backgroundColor: 'rgba(14,165,233,0.7)',  borderRadius: 3 },  // sky-500
      { label: 'Completed', data: completed, backgroundColor: 'rgba(16,185,129,0.7)',  borderRadius: 3 },  // emerald-500
      { label: 'Cancelled', data: cancelled, backgroundColor: 'rgba(244,63,94,0.5)',   borderRadius: 3 },   // rose-500
    ],
  }), [labels, confirmed, completed, cancelled]);


  const reportDateLabel = new Date(reportDate + 'T00:00:00').toLocaleDateString('en-PH', {
    month: 'long', day: 'numeric', year: 'numeric',
  });

  // ─── render ───────────────────────────────────────────────────────────────────
  return (
    <Sidebar>
      <Helmet><title>Reports — Frontdesk</title></Helmet>
      <main className="p-6">
        {/* Summary Cards for selected date */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
          {[
            { label: 'Total Bookings', value: dateBookings.length,                                              bg: 'bg-sky-100',     text: 'text-sky-600',     icon: 'fa-calendar'      },
            { label: 'Confirmed',      value: dateBookings.filter(b => b.status === 'Confirmed').length,        bg: 'bg-violet-100',  text: 'text-violet-600',  icon: 'fa-check-circle'  },
            { label: 'Completed',      value: dateBookings.filter(b => b.status === 'Completed').length,        bg: 'bg-emerald-100', text: 'text-emerald-600', icon: 'fa-check-double'  },
            { label: 'Revenue',        value: fmtMoney(totalRevenue),                                           bg: 'bg-amber-100',   text: 'text-amber-600',   icon: 'fa-peso-sign', onClick: () => setKpiOpen(true) },
          ].map(card => {
            const inner = (
              <>
                <div className={`p-3 rounded-full ${card.bg} ${card.text} mr-4`}>
                  <i className={`fas ${card.icon} text-lg`} aria-hidden="true"></i>
                </div>
                <div>
                  <p className="text-slate-500 text-xs">{card.label}</p>
                  <p className="text-xl font-bold">{loading ? '—' : card.value}</p>
                </div>
              </>
            );
            return card.onClick ? (
              <button
                key={card.label}
                type="button"
                onClick={card.onClick}
                aria-label={`${card.label}: ${card.value}. Open summary.`}
                className="bg-white rounded-lg shadow p-5 flex items-center text-left w-full cursor-pointer hover:bg-slate-50 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 focus-visible:ring-offset-1"
              >
                {inner}
              </button>
            ) : (
              <div key={card.label} className="bg-white rounded-lg shadow p-5 flex items-center">
                {inner}
              </div>
            );
          })}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 mb-6">
          {/* Weekly Chart */}
          <div className="lg:col-span-2 bg-white rounded-lg shadow p-6">
            <h2 className="text-lg font-semibold mb-4">Bookings — Last 7 Days</h2>
            {loading ? (
              <div className="h-52 animate-pulse flex items-end gap-3 px-2 pb-4" aria-busy="true" aria-label="Loading weekly chart">
                {Array.from({ length: 7 }).map((_, i) => (
                  <div key={i} className="flex-1 bg-slate-200 rounded-t" style={{ height: `${30 + ((i * 13) % 50)}%` }} />
                ))}
              </div>
            ) : (
              <div className="h-52">
                <Bar
                  data={chartData}
                  options={{
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: { legend: { position: 'bottom', labels: { boxWidth: 12 } } },
                    scales: { y: { beginAtZero: true, ticks: { stepSize: 1 } } },
                  }}
                />
              </div>
            )}
          </div>

          {/* Date selector + quick stats */}
          <div className="bg-white rounded-lg shadow p-6">
            <h2 className="text-lg font-semibold mb-4">Daily Report</h2>
            <div className="mb-4">
              <label htmlFor="reports-date" className="block text-sm font-medium text-slate-700 mb-1">Select Date</label>
              <input
                id="reports-date"
                type="date"
                value={reportDate}
                onChange={e => setReportDate(e.target.value)}
                className="border rounded px-3 py-2 w-full text-sm"
              />
            </div>
            <div className="space-y-2 text-sm">
              {[
                ['Total Bookings', dateBookings.length],
                ['Confirmed',      dateBookings.filter(b => b.status === 'Confirmed').length],
                ['Completed',      dateBookings.filter(b => b.status === 'Completed').length],
                ['Cancelled',      dateBookings.filter(b => b.status === 'Cancelled').length],
                ['Revenue',        fmtMoney(totalRevenue)],
              ].map(([label, val]) => (
                <div key={label} className="flex justify-between border-b pb-1 last:border-0">
                  <span className="text-slate-600">{label}</span>
                  <span className="font-medium">{loading ? '—' : val}</span>
                </div>
              ))}
            </div>
            <button
              onClick={() => printDailyReport(dateBookings, reportDateLabel, totalRevenue, entranceRates)}
              disabled={loading || dateBookings.length === 0}
              type="button"
              className="mt-4 w-full px-4 py-2.5 min-h-11 bg-brand text-white rounded text-sm hover:bg-brand-dark disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2"
            >
              <i className="fas fa-print mr-2" aria-hidden="true"></i>Print Report
            </button>
          </div>
        </div>

        {/* Activity Table */}
        <div className="bg-white rounded-lg shadow p-6">
          <div className="flex justify-between items-center mb-4">
            <h2 className="text-lg font-semibold">Activity for {reportDateLabel}</h2>
          </div>

          {loading ? (
            <div role="status" aria-live="polite" className="py-10 text-center text-slate-600">
              <i className="fas fa-spinner fa-spin text-2xl mb-2 block" aria-hidden="true"></i>Loading...
            </div>
          ) : dateBookings.length === 0 ? (
            <p className="text-slate-600 text-center py-6">No bookings for this date.</p>
          ) : (
            <>
            {/* Desktop table — wrapped hidden md:block so the mobile
                card list (rendered below) is the sole listing visible
                <md. 10 columns is the widest table in the app and was
                forcing major sideways scroll on phones during the
                daily report review. */}
            <div className="hidden md:block overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-200">
                <thead className="bg-slate-50">
                  <tr>
                    {['Booking ID', 'Guest', 'Room', 'Check-in', 'Check-out', 'Duration', 'Guests', 'Room Total', 'Entrance Fee', 'Status'].map(h => (
                      <th key={h} className="px-4 py-3 text-left text-xs font-medium text-slate-500 uppercase">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {paginated.map(b => (
                    <tr key={b.bookingId} className="hover:bg-slate-50">
                      <td className="px-4 py-3 text-xs text-slate-500">{b.id}</td>
                      <td className="px-4 py-3 text-sm font-medium">{b.guest}</td>
                      <td className="px-4 py-3 text-sm text-slate-600">{b.roomType}</td>
                      <td className="px-4 py-3 text-sm text-slate-600 whitespace-nowrap">{fmtTime(b.checkIn)}</td>
                      <td className="px-4 py-3 text-sm text-slate-600 whitespace-nowrap">{fmtTime(b.checkOut)}</td>
                      <td className="px-4 py-3 text-sm text-slate-500">{calcDuration(b.checkIn, b.checkOut)}</td>
                      <td className="px-4 py-3 text-sm text-center">{b.guests}</td>
                      <td className="px-4 py-3 text-sm">{fmtMoney(b.total)}</td>
                      <td className="px-4 py-3 text-sm text-amber-700">{fmtMoney(calcEntrance(b, entranceRates))}</td>
                      <td className="px-4 py-3">
                        <span className={`px-2 py-1 rounded text-xs font-medium ${
                          b.status === 'Completed' ? 'bg-emerald-100 text-emerald-800' :
                          b.status === 'Confirmed' ? 'bg-sky-100 text-sky-800' :
                          b.status === 'Cancelled' ? 'bg-rose-100 text-rose-800' :
                          'bg-amber-100 text-amber-800'
                        }`}>{b.status}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="bg-slate-50 font-semibold text-sm">
                  <tr>
                    <td colSpan={6} className="px-4 py-3 text-right text-slate-600">
                      Totals{cancelledCount > 0 ? <span className="font-normal text-slate-400"> (excl. {cancelledCount} cancelled)</span> : ''}:
                    </td>
                    <td className="px-4 py-3 text-center">
                      {activeDateBookings.reduce((s, b) => s + (b.guests || 0), 0)}
                    </td>
                    <td className="px-4 py-3">
                      {fmtMoney(activeDateBookings.reduce((s, b) => s + Number(b.total || 0), 0))}
                    </td>
                    <td className="px-4 py-3 text-amber-700">
                      {fmtMoney(activeDateBookings.reduce((s, b) => s + calcEntrance(b, entranceRates), 0))}
                    </td>
                    <td className="px-4 py-3 text-emerald-700">
                      {fmtMoney(totalRevenue)} collected
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>

            {/* Mobile card list — same data + tfoot summary card. */}
            <ul className="md:hidden space-y-3 p-4">
              {paginated.map(b => {
                const entrance = calcEntrance(b, entranceRates);
                return (
                  <li key={b.bookingId} className="rounded-xl border border-slate-200 bg-white shadow-sm p-4">
                    {/* Top — guest + booking id + status pill */}
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold text-slate-900 truncate">{b.guest}</p>
                        <p className="text-xs font-mono text-slate-500 truncate mt-0.5">{b.id}</p>
                      </div>
                      <span className={`shrink-0 inline-flex px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                        b.status === 'Completed' ? 'bg-emerald-100 text-emerald-800' :
                        b.status === 'Confirmed' ? 'bg-sky-100 text-sky-800' :
                        b.status === 'Cancelled' ? 'bg-rose-100 text-rose-800' :
                        'bg-amber-100 text-amber-800'
                      }`}>{b.status}</span>
                    </div>

                    {/* Body — Room + visit window */}
                    <div className="grid grid-cols-2 gap-3 mt-3 pt-3 border-t border-slate-100">
                      <div className="col-span-2">
                        <p className="text-[10px] uppercase font-semibold text-slate-600 tracking-wide">Room</p>
                        <p className="text-sm text-slate-700 mt-0.5 truncate">{b.roomType}</p>
                      </div>
                      <div>
                        <p className="text-[10px] uppercase font-semibold text-slate-600 tracking-wide">Visit</p>
                        <p className="text-xs text-slate-700 mt-0.5 whitespace-nowrap">
                          {fmtTime(b.checkIn)} → {fmtTime(b.checkOut)}
                        </p>
                        <p className="text-[10px] text-slate-400">{calcDuration(b.checkIn, b.checkOut)}</p>
                      </div>
                      <div>
                        <p className="text-[10px] uppercase font-semibold text-slate-600 tracking-wide">Guests</p>
                        <p className="text-sm text-slate-700 mt-0.5">{b.guests}</p>
                      </div>
                    </div>

                    {/* Money row — Room Total + Entrance Fee */}
                    <div className="grid grid-cols-2 gap-3 mt-3 pt-3 border-t border-slate-100">
                      <div>
                        <p className="text-[10px] uppercase font-semibold text-slate-600 tracking-wide">Room Total</p>
                        <p className="text-sm font-semibold text-slate-800 mt-0.5">{fmtMoney(b.total)}</p>
                      </div>
                      <div className="text-right">
                        <p className="text-[10px] uppercase font-semibold text-slate-600 tracking-wide">Entrance Fee</p>
                        <p className="text-sm font-semibold text-amber-700 mt-0.5">{fmtMoney(entrance)}</p>
                      </div>
                    </div>
                  </li>
                );
              })}
              {/* Mobile equivalent of the tfoot Totals row. */}
              <li className="rounded-xl border border-slate-200 bg-slate-50 p-4 mt-3">
                <p className="text-xs font-semibold text-slate-600 mb-2">
                  Totals — {activeDateBookings.length} booking{activeDateBookings.length !== 1 ? 's' : ''}
                  {cancelledCount > 0 && <span className="font-normal text-slate-400"> (excl. {cancelledCount} cancelled)</span>}
                </p>
                <div className="grid grid-cols-2 gap-2 text-sm">
                  <div>
                    <p className="text-[10px] uppercase font-semibold text-slate-600 tracking-wide">Guests</p>
                    <p className="font-semibold text-slate-800 mt-0.5">
                      {activeDateBookings.reduce((s, b) => s + (b.guests || 0), 0)}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-[10px] uppercase font-semibold text-slate-600 tracking-wide">Room Total</p>
                    <p className="font-semibold text-slate-800 mt-0.5">
                      {fmtMoney(activeDateBookings.reduce((s, b) => s + Number(b.total || 0), 0))}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] uppercase font-semibold text-slate-600 tracking-wide">Entrance</p>
                    <p className="font-semibold text-amber-700 mt-0.5">
                      {fmtMoney(activeDateBookings.reduce((s, b) => s + calcEntrance(b, entranceRates), 0))}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-[10px] uppercase font-semibold text-slate-600 tracking-wide">Collected</p>
                    <p className="font-semibold text-emerald-700 mt-0.5">{fmtMoney(totalRevenue)}</p>
                  </div>
                </div>
              </li>
            </ul>

            {/* Pagination — sits below both renders. The KPI cards
                + tfoot/summary aggregates above reflect the FULL
                day's bookings; only the per-row listing is sliced. */}
            <PaginationBar
              safePage={safePage}
              totalPages={totalPages}
              onPageChange={setPage}
              info={info}
            />
            </>
          )}
        </div>
      </main>
      {(() => {
        const activeRev = activeDateBookings.reduce((s, b) => s + Number(b.paidAmount ?? 0), 0);
        const forfeitedRev = Math.max(0, totalRevenue - activeRev);
        const forfeitedCount = cancelledCount;
        return (
          <KpiSummaryModal
            open={kpiOpen}
            onClose={() => setKpiOpen(false)}
            title="Revenue"
            value={fmtMoney(totalRevenue)}
            basis="Stay-based"
            basisDetail="What we collected on bookings that checked in this day. Forfeited deposits are in there too."
            scope={`Arrival date · ${reportDateLabel}`}
            breakdown={[
              { label: 'From active bookings', amount: fmtMoney(activeRev), hint: `${activeDateBookings.length} booking${activeDateBookings.length === 1 ? '' : 's'}` },
              { label: 'From forfeited deposits', amount: fmtMoney(forfeitedRev), hint: `${forfeitedCount} cancellation${forfeitedCount === 1 ? '' : 's'}` },
            ]}
            note={<>For cash flow by payment date (not stay date), owner <strong>Reports → Analytics</strong> shows the cash-based monthly figure.</>}
            iconClass="fa-peso-sign"
            accent="amber"
          />
        );
      })()}
      <Toast message={toast} type={toastType} onClose={clearToast} />
    </Sidebar>
  );
}
