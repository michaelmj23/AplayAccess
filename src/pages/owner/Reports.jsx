import { useEffect, useState, useMemo } from "react";
import { Helmet } from "react-helmet-async";
import { Bar, Line } from "react-chartjs-2";
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  BarElement,
  PointElement,
  LineElement,
  Tooltip,
  Legend,
  Filler,
} from "chart.js";
import { getAnalyticsReport, getAnalyticsBookings, getAnalyticsRooms, getAnalyticsOverview, getAnalyticsMonthly } from "../../lib/adminApi.js";
import Toast, { useToast } from "../../components/ui/Toast";
import KpiSummaryModal from "../../components/ui/KpiSummaryModal";
import { printHtml } from "../../lib/print.js";
import { usePagination, PaginationBar } from "../../lib/pagination.jsx";

ChartJS.register(CategoryScale, LinearScale, BarElement, PointElement, LineElement, Tooltip, Legend, Filler);

const fmt = (v) => `₱${Number(v || 0).toLocaleString("en-PH", { minimumFractionDigits: 0 })}`;
const esc = (s) => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
// Net cash the resort KEPT on a booking = gross paid minus any refund
// already written to the counter-ledger. CLAUDE.md revenue note:
// Reports/Transactions are cash-based — the right figure to show the
// owner is net of refunds, not gross receipts. paid_amount itself
// never decrements (paper trail), so the subtraction has to happen
// at read time everywhere a "revenue" number is rolled up.
const netCollected = (b) => Math.max(0, Number(b?.paidAmount ?? 0) - Number(b?.refundAmount ?? 0));

const MONTH_NAMES = ["January","February","March","April","May","June","July","August","September","October","November","December"];
const ROOM_COLORS = ["rgba(59,130,246,0.7)","rgba(16,185,129,0.7)","rgba(251,191,36,0.7)","rgba(139,92,246,0.7)","rgba(236,72,153,0.7)"];
const DOT_COLORS  = ["#3b82f6","#10b981","#fbbf24","#8b5cf6","#ec4899"];

function printReport({ bookings, active, revenue, forfeited, forfeitedCount, avgVal, period, roomTypes, roomRevenue, roomBookings }) {
  const now = new Date().toLocaleString('en-PH', { dateStyle: 'long', timeStyle: 'short' });
  const statusBadge = (s) => {
    const map = { Completed:'#1e40af:#dbeafe', Confirmed:'#065f46:#d1fae5', Pending:'#92400e:#fef3c7', Cancelled:'#991b1b:#fee2e2', 'Checked In':'#0f766e:#ccfbf1' };
    const [fg, bg] = (map[s] || '#374151:#f3f4f6').split(':');
    return `<span style="display:inline-block;padding:2px 8px;border-radius:20px;font-size:8pt;font-weight:bold;color:${fg};background:${bg}">${s}</span>`;
  };
  const fmtN = v => Number(v||0).toLocaleString('en-PH');
  const statusCount = (s) => bookings.filter(b => b.status === s).length;
  // Avg-per-booking in the Revenue by Room footer should divide only
  // stay-producing revenue by stay-producing bookings — otherwise the
  // forfeited portion inflates the per-room average even though
  // cancelled bookings don't contribute to room occupancy.
  const activeRevenue = active.reduce((s, b) => s + netCollected(b), 0);
  const roomRows = roomTypes.map((r, i) => roomBookings[i] > 0 ? `<tr><td>${esc(r)}</td><td style="text-align:center">${roomBookings[i]}</td><td style="text-align:right">₱${fmtN(roomRevenue[i])}</td><td style="text-align:right">₱${fmtN(Math.round(roomRevenue[i]/roomBookings[i]))}</td></tr>` : '').join('');
  // Booking details row — adds a Collected column that shows
  // paid_amount (highlighted emerald when > 0) so readers can trace the
  // Total Revenue KPI back to specific rows. For cancelled rows the
  // Room Total stays struck-through (historical quoted value) while
  // Collected reflects the actual money retained.
  const bookingRows = bookings.map(b => {
    const collected = netCollected(b);
    const dim = b.status === 'Cancelled' ? ' style="color:#94a3b8"' : '';
    const collectedCell = collected > 0
      ? `<td style="text-align:right;color:#059669;font-weight:bold">₱${fmtN(collected)}</td>`
      : `<td style="text-align:right;color:#94a3b8">—</td>`;
    const dmg      = Number(b.damagesTotal ?? 0);
    const lateFee  = Number(b.lateFee ?? 0);
    const dmgCell      = dmg > 0     ? `<td style="text-align:right;color:#991b1b">₱${fmtN(dmg)}</td>`      : `<td style="text-align:right;color:#94a3b8">—</td>`;
    const lateFeeCell  = lateFee > 0 ? `<td style="text-align:right;color:#9a3412">₱${fmtN(lateFee)}</td>` : `<td style="text-align:right;color:#94a3b8">—</td>`;
    return `<tr${dim}><td>${esc(b.guest)}</td><td>${esc(b.room)}</td><td>${esc(b.payment||'—')}</td><td style="text-align:center">${b.bookingType === 'day' ? '1 day' : (b.nights || 1) + ' night' + ((b.nights || 1) !== 1 ? 's' : '')}</td><td style="text-align:right">${b.status==='Cancelled'?`<s>₱${fmtN(b.total)}</s>`:`₱${fmtN(b.total)}`}</td><td style="text-align:right;color:#92400e">${Number(b.entranceFee)>0?`₱${fmtN(b.entranceFee)}`:'—'}</td>${dmgCell}${lateFeeCell}${collectedCell}<td>${statusBadge(esc(b.status))}</td></tr>`;
  }).join('');
  // Landscape — the Booking Details table's 8 columns + the 5-box
  // status breakdown both overflow A4 portrait, clipping the right
  // edge. Landscape (29.7cm) comfortably fits everything with room
  // to spare. Margin tightened from 1.5cm to 1cm for more usable
  // width.
  const css = `*{margin:0;padding:0;box-sizing:border-box}body{font-family:Arial,sans-serif;font-size:11pt;color:#1a1a1a;padding:24px}.hdr{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:3px solid #1e3a8a;padding-bottom:16px;margin-bottom:20px}.co{font-size:18pt;font-weight:bold;color:#1e3a8a}.cosub{font-size:9pt;color:#64748b;margin-top:3px}.rt{text-align:right}.rt h2{font-size:13pt;font-weight:bold;color:#1e3a8a}.rt p{font-size:10pt;color:#334155;margin-top:2px}.rt small{font-size:8pt;color:#94a3b8}.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:20px}.card{border:1px solid #e2e8f0;border-radius:6px;padding:12px 14px}.lbl{font-size:8pt;color:#64748b;text-transform:uppercase;letter-spacing:.05em}.val{font-size:17pt;font-weight:bold;color:#0f172a;margin-top:4px}.hint{font-size:8pt;color:#94a3b8;margin-top:2px}.srow{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:20px}.sbox{border:1px solid #e2e8f0;border-radius:6px;padding:10px;text-align:center}.sbox .n{font-size:20pt;font-weight:bold;color:#0f172a}.sbox .s{font-size:8pt;color:#64748b;text-transform:uppercase;letter-spacing:.04em}.sec{margin-bottom:18px}.sech{font-size:9pt;font-weight:bold;color:#1e3a8a;text-transform:uppercase;letter-spacing:.08em;border-bottom:1px solid #e2e8f0;padding-bottom:6px;margin-bottom:10px}table{width:100%;border-collapse:collapse;font-size:10pt}th{background:#1e3a8a;color:#fff;padding:8px 10px;text-align:left;font-size:8.5pt;text-transform:uppercase;letter-spacing:.04em}td{padding:7px 10px;border-bottom:1px solid #f1f5f9}tr:nth-child(even) td{background:#f8fafc}tfoot td{background:#1e3a8a!important;color:#fff!important;font-weight:bold;padding:8px 10px}.ftr{margin-top:22px;border-top:1px solid #e2e8f0;padding-top:10px;display:flex;justify-content:space-between;font-size:8pt;color:#94a3b8}@page{size:A4 landscape;margin:1cm}`;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Monthly Report — ${period}</title><style>${css}</style></head><body>
<div class="hdr"><div><div class="co">AplayAccess</div><div class="cosub">Aplaya Beach Resort · Booking Management System</div></div><div class="rt"><h2>Monthly Report</h2><p>${period}</p><small>Generated: ${now}</small></div></div>
<div class="cards"><div class="card"><div class="lbl">Total Revenue</div><div class="val">₱${fmtN(revenue)}</div><div class="hint">${forfeited>0?`incl. ₱${fmtN(forfeited)} forfeited`:'All collected payments'}</div></div><div class="card"><div class="lbl">Forfeited Revenue</div><div class="val">₱${fmtN(forfeited)}</div><div class="hint">${forfeitedCount>0?`${forfeitedCount} cancellation${forfeitedCount!==1?'s':''}`:'No cancellations'}</div></div><div class="card"><div class="lbl">Total Bookings</div><div class="val">${bookings.length}</div><div class="hint">${active.length} active · ${bookings.length-active.length} cancelled</div></div><div class="card"><div class="lbl">Avg. Stay Value</div><div class="val">₱${fmtN(Math.round(avgVal))}</div><div class="hint">Per active booking</div></div></div>
<div class="sec"><div class="sech">Booking Status Breakdown</div><div class="srow">${['Confirmed','Checked In','Completed','Cancelled'].map(s=>`<div class="sbox"><div class="n">${statusCount(s)}</div><div class="s">${s}</div></div>`).join('')}</div></div>
<div class="sec"><div class="sech">Revenue by Room</div><table><thead><tr><th>Room</th><th style="text-align:center">Bookings</th><th style="text-align:right">Revenue</th><th style="text-align:right">Avg / Booking</th></tr></thead><tbody>${roomRows}</tbody><tfoot><tr><td>Total</td><td style="text-align:center">${active.length}</td><td style="text-align:right">₱${fmtN(revenue)}</td><td style="text-align:right">₱${active.length?fmtN(Math.round(activeRevenue/active.length)):'—'}</td></tr></tfoot></table></div>
<div class="sec"><div class="sech">Booking Details</div><table><thead><tr><th>Guest</th><th>Room</th><th>Payment</th><th style="text-align:center">Duration</th><th style="text-align:right">Room Total</th><th style="text-align:right">Entrance Fee</th><th style="text-align:right">Damages</th><th style="text-align:right">Late Fee</th><th style="text-align:right">Collected</th><th>Status</th></tr></thead><tbody>${bookingRows}</tbody><tfoot><tr><td colspan="4">Totals</td><td style="text-align:right">₱${fmtN(active.reduce((s,b)=>s+Number(b.total??0),0))}<div style="font-size:7.5pt;opacity:0.75;font-weight:normal">excl. cancelled</div></td><td style="text-align:right">₱${fmtN(active.reduce((s,b)=>s+Number(b.entranceFee??0),0))}<div style="font-size:7.5pt;opacity:0.75;font-weight:normal">excl. cancelled</div></td><td style="text-align:right">₱${fmtN(active.reduce((s,b)=>s+Number(b.damagesTotal??0),0))}<div style="font-size:7.5pt;opacity:0.75;font-weight:normal">excl. cancelled</div></td><td style="text-align:right">₱${fmtN(active.reduce((s,b)=>s+Number(b.lateFee??0),0))}<div style="font-size:7.5pt;opacity:0.75;font-weight:normal">excl. cancelled</div></td><td style="text-align:right;color:#6ee7b7">₱${fmtN(revenue)}<div style="font-size:7.5pt;opacity:0.75;font-weight:normal">all rows</div></td><td></td></tr></tfoot></table></div>
<div class="ftr"><span>AplayAccess · Aplaya Beach Resort</span><span>Confidential — Internal use only</span><span>Generated: ${now}</span></div>
</body></html>`;
  // Hidden-iframe print via the shared util — works on mobile where
  // window.open popups are blocked or render as a dead tab without
  // a print dialog. See lib/print.js docstring.
  printHtml(html, { title: 'Aplaya Owner Report' });
}

const STATUS_CLASSES = {
  Confirmed:   "bg-success-bg text-success-fg",
  "Checked In":"bg-teal-100 text-teal-800",
  Completed:   "bg-blue-100 text-blue-800",
  Pending:     "bg-yellow-100 text-yellow-800",
  Cancelled:   "bg-red-100 text-red-800",
};


const BAR_COLORS = ["rgba(59,130,246,0.7)","rgba(16,185,129,0.7)","rgba(251,191,36,0.7)","rgba(139,92,246,0.7)","rgba(236,72,153,0.7)"];

export default function OwnerReports() {
  const now = new Date();
  const [toast, showToast, clearToast, toastType] = useToast();
  const [kpiMonthlyOpen,  setKpiMonthlyOpen]  = useState(false);
  const [kpiAnalyticsOpen, setKpiAnalyticsOpen] = useState(false);
  const [tab, setTab] = useState("monthly"); // "monthly" | "analytics"

  // ── Monthly Report state ──────────────────────────────────────────────────
  const [month,    setMonth]    = useState(now.getMonth() + 1);
  const [year,     setYear]     = useState(now.getFullYear());
  const [bookings, setBookings] = useState([]);
  const [loading,  setLoading]  = useState(true);

  useEffect(() => {
    setLoading(true);
    getAnalyticsReport(month, year)
      .then((res) => setBookings(res.data.data ?? []))
      .catch(() => { setBookings([]); showToast("Failed to load report data.", "error"); })
      .finally(() => setLoading(false));
  }, [month, year, showToast]);

  // ── Analytics state ───────────────────────────────────────────────────────
  const [chartDays,    setChartDays]    = useState(30);
  const [overview,     setOverview]     = useState(null);
  const [dailyData,    setDailyData]    = useState([]);
  const [roomsData,    setRoomsData]    = useState([]);
  const [loadingOv,    setLoadingOv]    = useState(true);
  const [loadingChart, setLoadingChart] = useState(true);

  useEffect(() => {
    getAnalyticsOverview()
      .then((res) => setOverview(res.data.data))
      .catch(() => showToast("Failed to load report data.", "error"))
      .finally(() => setLoadingOv(false));
  }, [showToast]);

  useEffect(() => {
    setLoadingChart(true);
    Promise.all([getAnalyticsBookings(chartDays), getAnalyticsRooms(chartDays)])
      .then(([dRes, rRes]) => { setDailyData(dRes.data.data ?? []); setRoomsData(rRes.data.data ?? []); })
      .catch(() => showToast("Failed to load report data.", "error"))
      .finally(() => setLoadingChart(false));
  }, [chartDays, showToast]);

  // Monthly trend state
  const [monthlyData,    setMonthlyData]    = useState([]);
  const [loadingMonthly, setLoadingMonthly] = useState(true);

  useEffect(() => {
    getAnalyticsMonthly(6)
      .then((res) => setMonthlyData(res.data.data ?? []))
      .catch(() => {})
      .finally(() => setLoadingMonthly(false));
  }, []);

  // `active` = bookings whose stay actually happens (or has happened).
  // Used for count-based KPIs like guest-days, discount totals, and
  // per-room booking charts — nothing "stayed" for a cancelled booking
  // even if money was forfeited.
  const active         = useMemo(() => bookings.filter((b) => b.status !== "Cancelled"), [bookings]);
  // Revenue sums paid_amount across EVERY booking — including cancelled
  // ones that forfeited their reservation fee. Abandoned cancellations
  // contribute ₱0 naturally (paid_amount = 0), so no status filter is
  // needed. This matches the backend Stats + Analytics-overview numbers.
  const revenue        = useMemo(() => bookings.reduce((s, b) => s + netCollected(b), 0), [bookings]);
  // Active-only revenue (excludes cancelled bookings' forfeited fees).
  // Used by the Monthly Booking Details tfoot — the label there is
  // "Total (excl. cancelled)" AND cancelled rows render their paidAmount
  // with line-through to signal they're excluded from the footer. The
  // visual + label were correct; the math was summing `revenue` (all
  // rows) which contradicted both. `revenue` itself stays as-is for the
  // Total Revenue summary card + Revenue-by-Room block, where the
  // "incl. forfeited" label makes the inclusion honest.
  const activeRevenue  = useMemo(() => active.reduce((s, b) => s + netCollected(b), 0), [active]);
  // Forfeited portion of the above — purely informational, so the owner
  // can see how much of total revenue came from cancellations rather
  // than actual stays. Shown as its own card below.
  const forfeited      = useMemo(
    () => bookings.filter(b => b.status === "Cancelled").reduce((s, b) => s + Number(b.paidAmount ?? 0), 0),
    [bookings]
  );
  const forfeitedCount = useMemo(
    () => bookings.filter(b => b.status === "Cancelled" && Number(b.paidAmount ?? 0) > 0).length,
    [bookings]
  );
  // Avg stay value divides by active-only count since a cancelled
  // booking didn't produce a "stay" — including it would depress the
  // average even though the money landed.
  const avgVal         = active.length ? revenue / active.length : 0;
  const nights         = useMemo(() => active.reduce((s, b) => s + Math.max(1, Number(b.nights ?? 0)), 0), [active]);
  const totalDiscounts = useMemo(() => active.reduce((s, b) => s + Number(b.discount ?? 0), 0), [active]);
  const period  = `${MONTH_NAMES[month - 1]} ${year}`;

  // Daily revenue trend — group ALL bookings (including cancelled with
  // forfeited fees) by check_in day using paidAmount. Using `bookings`
  // not `active` so the chart matches the Total Revenue headline.
  const dailyRevenueData = useMemo(() => {
    const daysInMonth = new Date(year, month, 0).getDate();
    const map = {};
    bookings.forEach((b) => {
      if (!b.checkIn) return;
      const day = parseInt(b.checkIn.split("-")[2], 10);
      map[day] = (map[day] ?? 0) + netCollected(b);
    });
    return Array.from({ length: daysInMonth }, (_, i) => ({
      day: i + 1,
      revenue: map[i + 1] ?? 0,
    }));
  }, [bookings, month, year]);

  // Room type breakdown — revenue uses ALL bookings (including cancelled
  // forfeitures) so the room chart totals match the headline Total
  // Revenue. Booking count stays on `active` since cancelled rows didn't
  // Pagination — two independent paginators on this page since the
  // Monthly and Analytics tabs render different datasets.
  //
  // 1. Monthly tab Booking Details — aggregates above (revenue,
  //    forfeited, roomTypes, etc.) still operate on the full
  //    `bookings` array; only the per-row listing renders the slice.
  //    Page resets when month/year changes.
  const { setPage, paginated, totalPages, safePage, info } = usePagination(bookings, 25);
  useEffect(() => { setPage(1); }, [month, year, setPage]);

  // 2. Analytics tab Daily Breakdown — paginates the reversed daily
  //    series (newest first). Default chartDays=30 fits in 2 pages
  //    of 25; higher windows (60/90 day views) can grow long enough
  //    that pagination becomes worthwhile. Aggregates (totalBk,
  //    totalRev, line chart) consume the full `dailyData`. Page
  //    resets when chartDays changes.
  const dailyReversed = useMemo(() => [...dailyData].reverse(), [dailyData]);
  const dailyPg = usePagination(dailyReversed, 25);
  useEffect(() => { dailyPg.setPage(1); }, [chartDays]); // eslint-disable-line react-hooks/exhaustive-deps

  // produce a stay for that room.
  const roomTypes    = useMemo(() => [...new Set(bookings.map((b) => b.room))], [bookings]);
  const roomRevenue  = useMemo(() => roomTypes.map((r) =>
    bookings.filter((b) => b.room === r).reduce((s, b) => s + netCollected(b), 0)
  ), [roomTypes, bookings]);
  const roomBookings = useMemo(() => roomTypes.map((r) => active.filter((b) => b.room === r).length), [roomTypes, active]);

  const roomBarData = useMemo(() => ({
    labels: roomTypes,
    datasets: [{
      label: "Revenue (₱)",
      data: roomRevenue,
      backgroundColor: ROOM_COLORS,
      borderRadius: 6,
    }],
  }), [roomTypes, roomRevenue]);

  // Daily Revenue Trend chart data
  const dailyLineData = useMemo(() => ({
    labels: dailyRevenueData.map((d) => d.day),
    datasets: [{
      label: "Revenue (₱)",
      data: dailyRevenueData.map((d) => d.revenue),
      borderColor: "rgba(59,130,246,0.9)",
      backgroundColor: "rgba(59,130,246,0.1)",
      tension: 0.3,
      fill: true,
      pointRadius: 3,
    }],
  }), [dailyRevenueData]);

  const dailyLineOptions = useMemo(() => ({
    responsive: true, maintainAspectRatio: false,
    plugins: { legend: { display: false } },
    scales: {
      x: { title: { display: true, text: `Day of ${MONTH_NAMES[month - 1]}`, font: { size: 11 } } },
      y: { ticks: { callback: (v) => `₱${(v / 1000).toFixed(0)}k` }, beginAtZero: true },
    },
  }), [month]);

  // Month-over-Month Revenue chart data
  const monthlyBarData = useMemo(() => ({
    labels: monthlyData.map((m) => m.label),
    datasets: [{
      label: "Revenue (₱)",
      data: monthlyData.map((m) => m.revenue),
      backgroundColor: monthlyData.map((m, i) =>
        i === monthlyData.length - 1 ? "rgba(59,130,246,0.85)" : "rgba(148,163,184,0.6)"
      ),
      borderRadius: 6,
    }],
  }), [monthlyData]);

  const monthlyBarOptions = {
    responsive: true, maintainAspectRatio: false,
    plugins: { legend: { display: false } },
    scales: { y: { ticks: { callback: (v) => `₱${(v / 1000).toFixed(0)}k` }, beginAtZero: true } },
  };

  const barOptions = {
    responsive: true, maintainAspectRatio: false,
    plugins: { legend: { display: false } },
    scales: { y: { ticks: { callback: (v) => `₱${(v / 1000).toFixed(0)}k` } } },
  };

  // Generate years: 2 years back to current
  const currentYear = now.getFullYear();
  const years = [currentYear - 2, currentYear - 1, currentYear];

  // ── Analytics chart data ─────────────────────────────────────────────────
  const shortLabel = (d) => (d ?? "").slice(5);
  const revThisMonth  = overview?.revenue_this_month ?? 0;
  const revLastMonth  = overview?.revenue_last_month ?? 0;
  const revPct = revLastMonth > 0 ? Math.round(((revThisMonth - revLastMonth) / revLastMonth) * 100) : 0;
  const totalRev = dailyData.reduce((s, r) => s + Number(r.revenue ?? 0), 0);
  const totalBk  = dailyData.reduce((s, r) => s + Number(r.bookings ?? 0), 0);

  const revenueLineData = useMemo(() => ({
    labels: dailyData.map((d) => shortLabel(d.date)),
    datasets: [{ label: "Revenue", data: dailyData.map((d) => Number(d.revenue ?? 0)), borderColor: "rgba(59,130,246,0.8)", backgroundColor: "rgba(59,130,246,0.1)", tension: 0.3, fill: true }],
  }), [dailyData]);

  const bookingsLineData = useMemo(() => ({
    labels: dailyData.map((d) => shortLabel(d.date)),
    datasets: [{ label: "Bookings", data: dailyData.map((d) => Number(d.bookings ?? 0)), borderColor: "rgba(16,185,129,0.8)", backgroundColor: "rgba(16,185,129,0.1)", tension: 0.3, fill: true }],
  }), [dailyData]);

  const analyticsRoomBarData = useMemo(() => ({
    labels: roomsData.map((r) => r.label),
    datasets: [{ label: "Revenue (₱)", data: roomsData.map((r) => Number(r.revenue ?? 0)), backgroundColor: roomsData.map((_, i) => BAR_COLORS[i % BAR_COLORS.length]), borderRadius: 6 }],
  }), [roomsData]);
  const lineOptions = { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: "top" } } };
  const analyticsBarOptions = { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: "top" } }, scales: { y: { ticks: { callback: (v) => `₱${(v/1000).toFixed(0)}k` } } } };

  return (
    <div className="p-6 space-y-6">
      <Helmet><title>Reports — Aplaya Beach Resort</title></Helmet>

      {/* Tab switcher */}
      <div className="flex gap-2 border-b border-slate-200 pb-0">
        {[["monthly","fa-file-alt","Monthly Report"],["analytics","fa-chart-line","Analytics"]].map(([key,icon,label]) => (
          <button key={key} onClick={() => setTab(key)}
            className={`flex items-center gap-2 px-5 py-2.5 text-sm font-medium border-b-2 transition-colors ${tab===key ? "border-brand text-brand" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
            <i className={`fas ${icon} text-xs`} aria-hidden="true"></i>{label}
          </button>
        ))}
      </div>

      {/* ── Analytics Tab ───────────────────────────────────────────────── */}
      {tab === "analytics" && (
        <div className="space-y-6">
          {/* Accounting-basis note — Reports uses cash collected
              (paid_at), Dashboard uses stay date (check_in). Panel
              and user asked this be visible so the two pages never
              confuse the reader when numbers diverge. */}
          <div className="rounded-lg border border-sky-200 bg-sky-50 px-4 py-3 text-xs text-sky-900 flex items-start gap-2">
            <i className="fas fa-circle-info mt-0.5 text-sky-600" aria-hidden="true"></i>
            <p>
              <strong>Revenue here is cash actually collected this month</strong> (keyed on payment date).
              A walk-in paid today for a future stay counts toward <strong>today's</strong> figures here.
              For revenue bucketed by stay date, see the <strong>Dashboard</strong>.
            </p>
          </div>
          {/* Summary cards */}
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            {[
              { label: "Revenue This Month", value: loadingOv ? "—" : fmt(revThisMonth), sub: `vs ${fmt(revLastMonth)} last month`, color: "bg-blue-50 text-blue-800", onClick: () => setKpiAnalyticsOpen(true) },
              { label: "Month-on-Month", value: loadingOv ? "—" : `${revPct >= 0 ? "+" : ""}${revPct}%`, sub: "vs previous month", color: revPct >= 0 ? "bg-green-50 text-green-800" : "bg-red-50 text-red-800" },
              { label: `Revenue (${chartDays}d)`, value: loadingChart ? "—" : fmt(totalRev), sub: `${totalBk} bookings`, color: "bg-purple-50 text-purple-800" },
              { label: "Avg / Booking", value: loadingChart ? "—" : fmt(totalBk > 0 ? Math.round(totalRev / totalBk) : 0), sub: `last ${chartDays} days`, color: "bg-yellow-50 text-yellow-800" },
            ].map(c => {
              const inner = (
                <>
                  <p className="text-xs font-semibold uppercase tracking-wide opacity-70">{c.label}</p>
                  <p className="text-2xl font-bold mt-1">{c.value}</p>
                  <p className="text-xs opacity-60 mt-1">{c.sub}</p>
                </>
              );
              return c.onClick ? (
                <button
                  key={c.label}
                  type="button"
                  onClick={c.onClick}
                  aria-label={`${c.label}: ${c.value}. Open summary.`}
                  className={`rounded-lg p-5 text-left w-full cursor-pointer hover:brightness-95 transition focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 focus-visible:ring-offset-1 ${c.color}`}
                >
                  {inner}
                </button>
              ) : (
                <div key={c.label} className={`rounded-lg p-5 ${c.color}`}>
                  {inner}
                </div>
              );
            })}
          </div>

          {/* Period selector */}
          <div className="flex justify-end">
            <select value={chartDays} onChange={(e) => setChartDays(Number(e.target.value))}
              className="border border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400">
              <option value={7}>Last 7 days</option>
              <option value={30}>Last 30 days</option>
              <option value={90}>Last 90 days</option>
              <option value={365}>Last 365 days</option>
            </select>
          </div>

          {/* Line charts */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-white rounded-lg shadow p-6"><h2 className="text-lg font-semibold mb-4">Daily Revenue</h2><div className="h-64">{loadingChart ? <p className="text-sm text-gray-400">Loading...</p> : <Line data={revenueLineData} options={lineOptions} />}</div></div>
            <div className="bg-white rounded-lg shadow p-6"><h2 className="text-lg font-semibold mb-4">Daily Bookings</h2><div className="h-64">{loadingChart ? <p className="text-sm text-gray-400">Loading...</p> : <Line data={bookingsLineData} options={lineOptions} />}</div></div>
          </div>

          {/* Revenue by room type */}
          <div className="bg-white rounded-lg shadow p-6">
            <h2 className="text-lg font-semibold mb-4">Revenue by Room</h2>
            {loadingChart ? <p className="text-sm text-gray-400">Loading...</p> : roomsData.length === 0 ? <p className="text-sm text-gray-400">No data for this period</p> : (
              <>
                <div style={{ height: Math.max(224, 224 + (roomsData.length - 4) * 28) }}><Bar data={analyticsRoomBarData} options={analyticsBarOptions} /></div>
                {/* Single column on phones — was forcing grid-cols-2
                    whenever there were 5+ rooms regardless of viewport,
                    which crushed each cell to ~150px on a 375px phone
                    and truncated room labels brutally. The 2-col
                    layout only kicks in at md+ now where each cell
                    has 280px+ to breathe. */}
                <div className={`mt-4 divide-y divide-slate-100 ${roomsData.length >= 5 ? "md:grid md:grid-cols-2 md:gap-x-6 md:divide-y-0" : ""}`}>
                  {roomsData.map((r, i) => (
                    <div key={r.label} className="flex items-center justify-between py-2 border-b border-slate-100">
                      <div className="flex items-center gap-2 min-w-0"><span className="w-3 h-3 rounded-full shrink-0" style={{ background: DOT_COLORS[i % DOT_COLORS.length] }} /><span className="text-sm text-gray-700 truncate">{r.label}</span></div>
                      <div className="text-right shrink-0 ml-3"><p className="text-sm font-semibold text-gray-900">{fmt(r.revenue)}</p><p className="text-xs text-gray-400">{r.bookings} bookings</p></div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>

          {/* Daily breakdown table */}
          <div className="rounded-2xl bg-white shadow-lg border border-slate-200 overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 bg-slate-50">
              <h3 className="font-semibold text-slate-800">Daily Breakdown</h3>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full text-sm text-slate-700">
                <thead className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wider">
                  <tr><th className="px-6 py-3 text-left">Date</th><th className="px-6 py-3 text-left">Bookings</th><th className="px-6 py-3 text-left">Revenue</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {loadingChart ? <tr><td colSpan={3} className="px-6 py-6 text-center text-slate-400">Loading...</td></tr>
                    : dailyPg.paginated.map((row, i) => (
                      <tr key={i} className="hover:bg-slate-50"><td className="px-6 py-3 text-slate-500">{row.date}</td><td className="px-6 py-3">{row.bookings}</td><td className="px-6 py-3 font-medium text-slate-900">{fmt(row.revenue)}</td></tr>
                    ))}
                </tbody>
                {!loadingChart && dailyData.length > 0 && (
                  <tfoot className="bg-slate-50 border-t-2 border-slate-300 text-sm font-semibold">
                    <tr><td className="px-6 py-3 text-slate-700">Total</td><td className="px-6 py-3 text-slate-900">{totalBk}</td><td className="px-6 py-3 text-slate-900">{fmt(totalRev)}</td></tr>
                  </tfoot>
                )}
              </table>
            </div>
            {/* Pagination — Tofoot above remains a full-period total. */}
            <PaginationBar
              safePage={dailyPg.safePage}
              totalPages={dailyPg.totalPages}
              onPageChange={dailyPg.setPage}
              info={dailyPg.info}
            />
          </div>
        </div>
      )}

      {/* ── Monthly Report Tab ───────────────────────────────────────────── */}
      {tab === "monthly" && (<>

      {/* Header controls */}
      <div className="bg-white rounded-xl shadow-sm p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <select
            value={month}
            onChange={(e) => setMonth(Number(e.target.value))}
            className="border border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400"
          >
            {MONTH_NAMES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
          </select>
          <select
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
            className="border border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400"
          >
            {years.map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
        </div>
        <button
          onClick={() => printReport({ bookings, active, revenue, forfeited, forfeitedCount, avgVal, period, roomTypes, roomRevenue, roomBookings })}
          disabled={loading || bookings.length === 0}
          className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-brand rounded-lg hover:bg-brand-dark disabled:opacity-40 transition"
        >
          <i className="fas fa-print text-xs" aria-hidden="true"></i>
          Print Report
        </button>
      </div>

      {/* Printable area */}
      <div className="space-y-6">

        {/* Report title */}
        <div className="bg-brand text-white rounded-xl px-6 py-5">
          <p className="text-blue-200 text-sm uppercase tracking-wide">Monthly Report</p>
          <h2 className="text-2xl font-bold mt-1">{period}</h2>
          <p className="text-blue-200 text-sm mt-1">Aplaya Beach Resort</p>
        </div>

        {/* Summary cards. Forfeited Revenue sits beside Total Revenue so
            the owner can see the split at a glance — same logical cluster
            as the money metrics. Forfeited is INCLUDED in Total Revenue;
            it's surfaced separately for transparency, not as additive. */}
        {/* 6 KPIs in one row at lg (1024px) truncated both labels and
            values; push the 6-col density to xl so each tile has room.
            Also stack to 1-col on narrow mobile (<640px) — at that
            width the icon badge + ₱-value wouldn't fit side-by-side and
            values were getting cut like '₱17,89…'. */}
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4">
          {[
            { label: "Total Revenue",      value: loading ? "—" : fmt(revenue),              icon: "fa-money-bill-wave", color: "bg-green-100 text-green-600",
              subtitle: forfeited > 0 ? `incl. ${fmt(forfeited)} forfeited` : null,
              onClick: () => setKpiMonthlyOpen(true) },
            { label: "Forfeited Revenue",  value: loading ? "—" : fmt(forfeited),            icon: "fa-ban",             color: "bg-rose-100 text-rose-600",
              subtitle: forfeitedCount > 0 ? `${forfeitedCount} cancellation${forfeitedCount !== 1 ? "s" : ""}` : "No cancellations" },
            { label: "Total Bookings",     value: loading ? "—" : bookings.length,           icon: "fa-calendar-check",  color: "bg-blue-100 text-blue-600"    },
            { label: "Avg. Stay Value",    value: loading ? "—" : fmt(Math.round(avgVal)),   icon: "fa-calculator",      color: "bg-purple-100 text-purple-600" },
            { label: "Total Guest-Days",   value: loading ? "—" : Math.round(nights),        icon: "fa-moon",            color: "bg-yellow-100 text-yellow-600" },
            { label: "Total Discounts",    value: loading ? "—" : fmt(totalDiscounts),       icon: "fa-tag",             color: "bg-amber-100 text-amber-600"  },
          ].map((c) => {
            const inner = (
              <div className="flex items-center justify-between">
                <div className="min-w-0">
                  <p className="text-gray-500 text-xs">{c.label}</p>
                  <p className="text-2xl font-bold mt-1">{c.value}</p>
                  {c.subtitle && <p className="text-[11px] text-gray-400 mt-0.5 truncate">{c.subtitle}</p>}
                </div>
                <div className={`p-3 rounded-full shrink-0 ${c.color}`}>
                  <i className={`fas ${c.icon} text-lg`} aria-hidden="true"></i>
                </div>
              </div>
            );
            return c.onClick ? (
              <button
                key={c.label}
                type="button"
                onClick={c.onClick}
                aria-label={`${c.label}: ${c.value}. Open summary.`}
                className="bg-white rounded-lg shadow p-5 text-left w-full cursor-pointer hover:shadow-md transition-shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 focus-visible:ring-offset-1"
              >
                {inner}
              </button>
            ) : (
              <div key={c.label} className="bg-white rounded-lg shadow p-5">
                {inner}
              </div>
            );
          })}
        </div>

        {/* Revenue by Room */}
        <div className="bg-white rounded-lg shadow p-6">
          <h3 className="font-semibold text-gray-800 mb-4">Revenue by Room</h3>
          {loading ? (
            <p className="text-gray-400 text-sm">Loading...</p>
          ) : active.length === 0 ? (
            <p className="text-gray-400 text-sm text-center py-8">No data for this period.</p>
          ) : (
            <>
              <div style={{ height: Math.max(208, 208 + (roomTypes.length - 4) * 28) }}>
                <Bar data={roomBarData} options={barOptions} />
              </div>
              <div className={`mt-4 ${roomTypes.length >= 5 ? "grid grid-cols-2 gap-x-6" : "divide-y divide-slate-100"}`}>
                {roomTypes.map((r, i) => (
                  roomBookings[i] > 0 && (
                    <div key={r} className="flex items-center justify-between py-2 border-b border-slate-100">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="w-3 h-3 rounded-full shrink-0" style={{ background: DOT_COLORS[i % DOT_COLORS.length] }} />
                        <span className="text-sm text-gray-700 truncate">{r}</span>
                      </div>
                      <div className="text-right shrink-0 ml-3">
                        <p className="text-sm font-semibold text-gray-900">{fmt(roomRevenue[i])}</p>
                        <p className="text-xs text-gray-400">{roomBookings[i]} booking{roomBookings[i] !== 1 ? "s" : ""}</p>
                      </div>
                    </div>
                  )
                ))}
              </div>
            </>
          )}
        </div>

        {/* Daily Revenue Trend + Month-over-Month */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Daily Revenue Trend */}
          <div className="bg-white rounded-lg shadow p-6">
            <h3 className="font-semibold text-gray-800 mb-1">Daily Revenue Trend</h3>
            <p className="text-xs text-slate-400 mb-4">{period} — by check-in date</p>
            <div className="h-52">
              {loading ? (
                <p className="text-gray-400 text-sm">Loading...</p>
              ) : active.length > 0 ? (
                <Line data={dailyLineData} options={dailyLineOptions} />
              ) : (
                <p className="text-gray-400 text-sm text-center pt-16">No data for this period.</p>
              )}
            </div>
          </div>

          {/* Month-over-Month Revenue */}
          <div className="bg-white rounded-lg shadow p-6">
            <h3 className="font-semibold text-gray-800 mb-1">Month-over-Month Revenue</h3>
            <p className="text-xs text-slate-400 mb-4">Last 6 months · current month highlighted</p>
            <div className="h-52">
              {loadingMonthly ? (
                <p className="text-gray-400 text-sm">Loading...</p>
              ) : monthlyData.length > 0 ? (
                <Bar data={monthlyBarData} options={monthlyBarOptions} />
              ) : (
                <p className="text-gray-400 text-sm text-center pt-16">No data available.</p>
              )}
            </div>
            {!loadingMonthly && monthlyData.length > 0 && (
              <div className="mt-3 flex gap-4 text-xs text-slate-500">
                <span className="flex items-center gap-1"><span className="w-3 h-3 rounded bg-blue-400 inline-block" /> Current month</span>
                <span className="flex items-center gap-1"><span className="w-3 h-3 rounded bg-slate-300 inline-block" /> Previous months</span>
              </div>
            )}
          </div>
        </div>

        {/* Booking list */}
        <div className="rounded-2xl bg-white shadow-lg border border-slate-200 overflow-hidden">
          <div className="px-6 py-4 bg-slate-50 border-b border-slate-200">
            <h3 className="font-semibold text-slate-800">Booking Details — {period}</h3>
          </div>
          {/* Desktop table — wrapped hidden md:block so the mobile
              card list (rendered below) is the sole listing visible
              <md. 6 cols including a Status pill column doesn't fit
              phone widths. */}
          <div className="hidden md:block overflow-x-auto">
            <table className="min-w-full text-sm text-slate-700">
              <thead className="bg-slate-50 text-xs text-slate-500 uppercase tracking-wider">
                <tr>
                  <th className="px-6 py-3 text-left">Guest</th>
                  <th className="px-6 py-3 text-left">Room</th>
                  <th className="px-6 py-3 text-left">Payment</th>
                  <th className="px-6 py-3 text-left">Duration</th>
                  <th className="px-6 py-3 text-left">Collected</th>
                  <th className="px-6 py-3 text-left">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {loading ? (
                  <tr><td colSpan={6} className="px-6 py-10 text-center text-slate-400">Loading...</td></tr>
                ) : bookings.length === 0 ? (
                  <tr><td colSpan={6} className="px-6 py-10 text-center text-slate-400">No bookings for this period.</td></tr>
                ) : paginated.map((b) => (
                  <tr key={b.id} className="hover:bg-slate-50">
                    <td className="px-6 py-3 font-medium text-slate-900">{b.guest}</td>
                    <td className="px-6 py-3 text-slate-500">{b.room}</td>
                    <td className="px-6 py-3 text-slate-500">{b.payment || "—"}</td>
                    <td className="px-6 py-3">{b.bookingType === 'day' ? '1 day' : `${b.nights || 1} night${(b.nights || 1) !== 1 ? 's' : ''}`}</td>
                    <td className="px-6 py-3 font-medium">
                      {/* Show collected money per row so non-cancelled rows
                          add up to the footer total (which is SUM(paidAmount)
                          on active bookings). Cancelled rows render the
                          forfeited fee with line-through since it's excluded
                          from the footer. */}
                      {b.status === "Cancelled"
                        ? <span className="line-through text-slate-400">{fmt(netCollected(b))}</span>
                        : fmt(netCollected(b))}
                    </td>
                    <td className="px-6 py-3">
                      <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-semibold ${STATUS_CLASSES[b.status] || "bg-gray-100 text-gray-800"}`}>
                        {b.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
              {!loading && bookings.length > 0 && (
                <tfoot className="bg-slate-50 border-t-2 border-slate-300 font-semibold text-sm">
                  <tr>
                    <td colSpan={4} className="px-6 py-3 text-slate-700">Total (excl. cancelled)</td>
                    <td className="px-6 py-3 text-slate-900">{fmt(activeRevenue)}</td>
                    <td />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>

          {/* Mobile card list — same data + tfoot summary card. */}
          {loading ? (
            <p className="md:hidden p-8 text-center text-slate-400">Loading...</p>
          ) : bookings.length === 0 ? (
            <p className="md:hidden p-8 text-center text-slate-400">No bookings for this period.</p>
          ) : (
            <ul className="md:hidden space-y-3 p-4">
              {paginated.map((b) => {
                const collected = netCollected(b);
                const isCancelled = b.status === 'Cancelled';
                return (
                  <li key={b.id} className="rounded-xl border border-slate-200 bg-white shadow-sm p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold text-slate-900 truncate">{b.guest}</p>
                        <p className="text-xs text-slate-500 truncate mt-0.5">{b.room}</p>
                      </div>
                      <span className={`shrink-0 inline-flex px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${STATUS_CLASSES[b.status] || 'bg-gray-100 text-gray-800'}`}>
                        {b.status}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-3 mt-3 pt-3 border-t border-slate-100">
                      <div>
                        <p className="text-[10px] uppercase font-semibold text-slate-400 tracking-wide">Payment</p>
                        <p className="text-xs text-slate-700 mt-0.5 truncate">{b.payment || '—'}</p>
                      </div>
                      <div>
                        <p className="text-[10px] uppercase font-semibold text-slate-400 tracking-wide">Duration</p>
                        <p className="text-xs text-slate-700 mt-0.5">
                          {b.bookingType === 'day' ? '1 day' : `${b.nights || 1} night${(b.nights || 1) !== 1 ? 's' : ''}`}
                        </p>
                      </div>
                      <div className="text-right">
                        <p className="text-[10px] uppercase font-semibold text-slate-400 tracking-wide">Collected</p>
                        <p className="text-sm font-semibold mt-0.5">
                          {isCancelled
                            ? <span className="line-through text-slate-400">{fmt(collected)}</span>
                            : <span className="text-slate-800">{fmt(collected)}</span>}
                        </p>
                      </div>
                    </div>
                  </li>
                );
              })}
              {/* Mobile equivalent of the desktop tfoot. */}
              <li className="rounded-xl border border-slate-200 bg-slate-50 p-4 mt-3">
                <div className="flex items-center justify-between text-sm">
                  <span className="font-semibold text-slate-600">Total (excl. cancelled)</span>
                  <span className="font-semibold text-slate-900">{fmt(activeRevenue)}</span>
                </div>
              </li>
            </ul>
          )}

          {/* Pagination — sits below both desktop table + mobile
              cards. Aggregates above (Total Revenue / Forfeited /
              Avg / etc.) reflect the FULL period; the page slice
              affects only the per-row listing. */}
          <PaginationBar
            safePage={safePage}
            totalPages={totalPages}
            onPageChange={setPage}
            info={info}
          />
        </div>

      </div>

      </>)}

      <KpiSummaryModal
        open={kpiMonthlyOpen}
        onClose={() => setKpiMonthlyOpen(false)}
        title="Total Revenue"
        value={fmt(revenue)}
        basis="Stay-based"
        basisDetail="Revenue from stays in this period, forfeited deposits included. Counts by when they stay, not when they paid."
        scope={`Monthly tab · ${period || 'current period'}`}
        breakdown={[
          { label: 'From active bookings', amount: fmt(activeRevenue), hint: `${active.length} booking${active.length === 1 ? '' : 's'}` },
          { label: 'From forfeited deposits', amount: fmt(forfeited), hint: `${forfeitedCount} cancellation${forfeitedCount === 1 ? '' : 's'}` },
          { label: 'Avg per active booking', amount: fmt(Math.round(avgVal)) },
        ]}
        note={<>Same accounting basis as <strong>Owner Dashboard → Monthly Revenue</strong>. For cash-based monthly totals (by payment date), see the <strong>Analytics tab</strong>.</>}
        iconClass="fa-money-bill-wave"
        accent="emerald"
      />
      <KpiSummaryModal
        open={kpiAnalyticsOpen}
        onClose={() => setKpiAnalyticsOpen(false)}
        title="Revenue This Month"
        value={fmt(revThisMonth)}
        basis="Cash-based"
        basisDetail="Cash that came in this month, whenever the stay is. A deposit for next month still counts today."
        scope={`${new Date().toLocaleDateString('en-PH', { month: 'long', year: 'numeric' })}`}
        breakdown={[
          { label: 'Received this month', amount: fmt(revThisMonth) },
          { label: 'Received last month', amount: fmt(revLastMonth) },
          { label: 'Month-over-month', amount: `${revPct >= 0 ? '+' : ''}${revPct}%` },
          { label: 'Forfeited portion (this month)', amount: fmt(overview?.forfeited_this_month ?? 0) },
        ]}
        note={<>For stay-based revenue (grouped by check-in date), see the <strong>Monthly tab</strong> or <strong>Owner Dashboard</strong>.</>}
        iconClass="fa-chart-column"
        accent="sky"
      />
      <Toast message={toast} type={toastType} onClose={clearToast} />
    </div>
  );
}
