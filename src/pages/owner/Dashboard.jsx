import { useEffect, useState, useCallback, useMemo } from "react";
import { Helmet } from "react-helmet-async";
import { Line, Doughnut } from "react-chartjs-2";
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  ArcElement,
  Tooltip,
  Legend,
  Filler,
} from "chart.js";
import { getAdminBookings } from "../../lib/adminApi.js";
import { api } from "../../lib/api";
import { localDateStr } from "../../lib/format";
import Toast, { useToast } from "../../components/ui/Toast";
import KpiSummaryModal from "../../components/ui/KpiSummaryModal";
import { useAuth } from "../../context/AuthContext.jsx";
import LowStockAlert from "../../components/addons/LowStockAlert.jsx";

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, ArcElement, Tooltip, Legend, Filler);

// Entrance fee fallback — live values come from /api/pricing on mount.
// '24hr-pm' is kept for legacy bookings created before the flexible 24hr
// start-hour; new bookings only use '24hr'. Priced the same as '24hr'.
const FALLBACK_RATES = { day: 50, night: 80, '24hr': 100, '24hr-pm': 100 };
function calcEntrance(b, entranceRates = FALLBACK_RATES) {
  if (b.entranceFee != null && Number(b.entranceFee) > 0) return Number(b.entranceFee);
  // Multi-room sibling guard — entrance lands on the LEAD sibling
  // only in a group reservation. Non-lead siblings carry stored 0;
  // the fallback would over-count entrance in owner KPIs.
  if (Number(b?.groupSize ?? 1) > 1) return 0;
  const rate = entranceRates[b.bookingType ?? 'day'] ?? 50;
  return (b.guests ?? 1) * rate;
}

// ── Helpers ──────────────────────────────────────────────────────────────────
const fmt = (v) => `₱${Number(v || 0).toLocaleString("en-PH", { minimumFractionDigits: 0 })}`;

const chartOptions = {
  responsive: true,
  maintainAspectRatio: false,
  plugins: { legend: { display: false } },
  scales: { y: { ticks: { callback: (v) => `₱${(v / 1000).toFixed(0)}k` } } },
};

// ── Component ────────────────────────────────────────────────────────────────
function greetForHour() {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

export default function OwnerDashboard() {
  const { user } = useAuth();
  const [toast, showToast, clearToast, toastType] = useToast();
  const [kpiOpen, setKpiOpen] = useState(false);
  const [bookings,   setBookings]   = useState([]);

  const [loading,    setLoading]    = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error,      setError]      = useState(null);

  // Live entrance-fee rates from /api/pricing. Falls back to FALLBACK_RATES
  // until the fetch resolves so cards still render during the first paint.
  const [entranceRates, setEntranceRates] = useState(FALLBACK_RATES);
  useEffect(() => {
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
  }, []);

  const load = useCallback((silent = false) => {
    if (!silent) setLoading(true);
    else setRefreshing(true);

    getAdminBookings()
      .then(bkRes => {
        const data = bkRes.data?.data ?? bkRes.data ?? bkRes;
        setBookings(Array.isArray(data) ? data : []);
        setError(null);
      })
      .catch(() => setError("Failed to load dashboard data."))
      .finally(() => { setLoading(false); setRefreshing(false); });
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const id = setInterval(() => load(true), 20_000);
    return () => clearInterval(id);
  }, [load]);

  // ── Derived analytics — all computed from bookings array for consistency ──
  // Helper: money actually NET collected for a booking (paid minus refunds).
  // paidAmount is a gross counter that only ever increments; refundAmount is
  // the counter-ledger that tracks returns to the guest when damages are
  // removed or stays are shortened. Every other revenue surface on the
  // owner side (Reports, Transactions, Analytics, StatsController) nets
  // refunds this exact same way, so this dashboard matches them.
  const bookingRevenue = (b) => Math.max(0, Number(b.paidAmount ?? 0) - Number(b.refundAmount ?? 0));
  // Source is emitted by the backend ('online' | 'walk-in') — use it directly
  // instead of reverse-engineering from special_requests or reservation_fee,
  // which misclassifies zero-fee online bookings and imported rows.
  const isWalkIn = (b) => b.source === 'walk-in';

  const derivedKpis = useMemo(() => {
    const now = new Date();
    const monthStart     = localDateStr(new Date(now.getFullYear(), now.getMonth(), 1));
    const nextMonthStart = localDateStr(new Date(now.getFullYear(), now.getMonth() + 1, 1));
    const lastMonthStart = localDateStr(new Date(now.getFullYear(), now.getMonth() - 1, 1));
    const lastMonthEnd   = localDateStr(new Date(now.getFullYear(), now.getMonth(), 0));
    const today          = localDateStr(now);
    const days30ago      = localDateStr(new Date(now.getTime() - 30 * 86400000));

    // Active = not Cancelled/Pending. Used only for STAY-based KPIs
    // (occupancy counts, top-room-by-count). Revenue uses the full set
    // because forfeited cancellation fees are real collected money.
    const activeBookings = bookings.filter(b => !['Cancelled', 'Pending'].includes(b.status));

    // This month bookings (by check-in date). Upper bound matters — without
    // it, a booking whose check-in is in a future month (e.g. June visits
    // booked in April) gets counted as "this month" and inflates the KPI.
    const thisMonthAll    = bookings.filter(b => {
      const d = b.checkIn?.slice(0, 10) ?? '';
      return d >= monthStart && d < nextMonthStart;
    });
    const thisMonthActive = thisMonthAll.filter(b => !['Cancelled', 'Pending'].includes(b.status));
    const lastMonthAll    = bookings.filter(b => { const d = b.checkIn?.slice(0, 10) ?? ''; return d >= lastMonthStart && d <= lastMonthEnd; });

    // Revenue sums paidAmount across ALL bookings in the month — including
    // cancelled ones whose reservation fees were forfeited. Pending
    // bookings contribute ₱0 naturally (paidAmount = 0). No status filter
    // is needed; paidAmount is the single source of truth for money
    // actually received.
    const revThisMonth = thisMonthAll.reduce((s, b) => s + bookingRevenue(b), 0);
    const revLastMonth = lastMonthAll.reduce((s, b) => s + bookingRevenue(b), 0);
    const revMoM = revLastMonth > 0 ? Math.round(((revThisMonth - revLastMonth) / revLastMonth) * 100) : 0;
    const txThisMonth = thisMonthAll.length;
    const txLastMonth = lastMonthAll.length;
    const txMoM = txThisMonth - txLastMonth;

    const avgBookingValue = thisMonthActive.length > 0
      ? Math.round(thisMonthActive.reduce((s, b) => s + bookingRevenue(b), 0) / thisMonthActive.length)
      : 0;

    // Top-booked room of the month. Aggregates active bookings (not
    // Pending / Cancelled) per roomType and sorts:
    //   1. booking count DESC (most-booked wins)
    //   2. revenue DESC      (ties broken by highest earner — owner
    //                         cares more about money than headcount)
    //   3. name ASC          (final deterministic fallback when both
    //                         count and revenue tie, e.g. two rooms at
    //                         the same rate each booked once)
    const roomStats = {};
    for (const b of thisMonthActive) {
      const name = b.roomType || 'Unknown';
      if (!roomStats[name]) roomStats[name] = { count: 0, revenue: 0 };
      roomStats[name].count   += 1;
      roomStats[name].revenue += bookingRevenue(b);
    }
    const sortedRooms = Object.entries(roomStats).sort((a, b) => {
      if (b[1].count   !== a[1].count)   return b[1].count   - a[1].count;
      if (b[1].revenue !== a[1].revenue) return b[1].revenue - a[1].revenue;
      return a[0].localeCompare(b[0]);
    });
    const topRoomName    = sortedRooms[0]?.[0] ?? null;
    const topRoomCount   = sortedRooms[0]?.[1].count   ?? 0;
    const topRoomRevenue = sortedRooms[0]?.[1].revenue ?? 0;

    const totalGuests = activeBookings.reduce((s, b) => s + Number(b.guests ?? 0), 0);

    // New Customers (MTD) — unique guests whose FIRST booking (by check-in
    // date) falls within this month. Dedupe on userId first, falling back
    // to email / phone so walk-ins that entered contact info still count
    // against the same identity. Anonymous walk-ins with no identifier are
    // excluded (we can't tell if they're new or returning) — the subtext
    // says "identifiable" so the number isn't overclaimed.
    const identityOf = (b) => {
      const id = b.userId ?? b.user_id;
      if (id != null && id !== '') return `u:${id}`;
      const email = (b.guestEmail || '').trim().toLowerCase();
      if (email) return `e:${email}`;
      const phone = (b.guestPhone || '').replace(/\D/g, '');
      if (phone) return `p:${phone}`;
      return null;
    };
    const firstSeenDate = {};
    for (const b of bookings) {
      const key = identityOf(b);
      if (!key) continue;
      const d = b.checkIn?.slice(0, 10) ?? '';
      if (!d) continue;
      if (!firstSeenDate[key] || d < firstSeenDate[key]) firstSeenDate[key] = d;
    }
    let newCustomersThisMonth = 0;
    for (const d of Object.values(firstSeenDate)) {
      if (d >= monthStart && d < nextMonthStart) newCustomersThisMonth++;
    }

    const walkinBookings  = bookings.filter(b => isWalkIn(b)).length;
    const onlineBookings  = bookings.length - walkinBookings;
    const onlinePct       = bookings.length > 0 ? Math.round((onlineBookings / bookings.length) * 100) : 0;

    // No-shows this month — counted via no_show_at falling inside the window.
    // This captures front-desk-marked no-shows regardless of the booking's
    // original check_in date (a booking from last week that FD didn't mark
    // until today still counts for today's month).
    const noShowsThisMonth = bookings.filter(b => {
      if (b.status !== 'No-Show') return false;
      const nsAt = b.noShowAt ? new Date(String(b.noShowAt).replace(' ', 'T')) : null;
      return nsAt && nsAt >= monthStart && nsAt < nextMonthStart;
    }).length;

    // Peak day of week (from last 30 days bookings)
    const dayOfWeekCounts = [0, 0, 0, 0, 0, 0, 0];
    const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    // Only past-through-today bookings count toward "peak day" — upcoming
    // reservations would skew this into a forecast, not a historical trend.
    bookings.forEach(b => {
      const d = b.checkIn?.slice(0, 10) ?? '';
      if (d < days30ago || d > today) return;
      const dayIdx = new Date(d + 'T00:00:00').getDay();
      dayOfWeekCounts[dayIdx] += 1;
    });
    const peakDayIdx = dayOfWeekCounts.indexOf(Math.max(...dayOfWeekCounts));
    const peakDay    = dayLabels[peakDayIdx];

    // Monthly Revenue tile's modal breakdown — partitions revThisMonth by
    // booking status so the segments sum back to the headline exactly
    // (every peso of paidAmount lands in exactly one bucket). No status
    // is excluded since paidAmount already filters down to money that
    // actually moved.
    const monthlyRevByStatus = { completed: 0, inProgress: 0, confirmed: 0, forfeited: 0, noShow: 0, other: 0 };
    thisMonthAll.forEach(b => {
      const paid = Number(b.paidAmount ?? 0);
      if (paid <= 0) return;
      if (b.status === 'Completed')      monthlyRevByStatus.completed  += paid;
      else if (b.status === 'Checked In') monthlyRevByStatus.inProgress += paid;
      else if (b.status === 'Confirmed')  monthlyRevByStatus.confirmed  += paid;
      else if (b.status === 'Cancelled')  monthlyRevByStatus.forfeited  += paid;
      else if (b.status === 'No-Show')    monthlyRevByStatus.noShow     += paid;
      else                                monthlyRevByStatus.other      += paid;
    });

    return {
      activeBookings, revThisMonth, revMoM, txThisMonth, txMoM,
      avgBookingValue, topRoomName, topRoomCount, topRoomRevenue, newCustomersThisMonth,
      walkinBookings, onlineBookings, onlinePct, peakDay, peakDayIdx,
      noShowsThisMonth,
      dayOfWeekCounts, days30ago, today,
      monthlyRevByStatus,
    };
  }, [bookings, entranceRates]);

  const {
    activeBookings, revThisMonth, revMoM, txThisMonth, txMoM,
    avgBookingValue, topRoomName, topRoomCount, topRoomRevenue, newCustomersThisMonth,
    walkinBookings, onlineBookings, onlinePct, peakDay, peakDayIdx,
    noShowsThisMonth,
    dayOfWeekCounts, days30ago, today,
    monthlyRevByStatus,
  } = derivedKpis;

  // Revenue breakdown — decomposes COLLECTED revenue into room/entrance/addons.
  // Only bookings whose grand total is fully paid contribute; partially-paid
  // bookings are excluded so the segments sum to paidAmount of those rows
  // (matching the Revenue Collected KPI, not gross booking value).
  const revBreakdown = useMemo(() => {
    let room = 0, entrance = 0, addons = 0, promos = 0;
    let damages = 0, lateFees = 0;
    activeBookings.forEach(b => {
      // Grand must include every post-check-in money column so the
      // fully-paid gate reflects what the guest really paid for:
      // extensions (Day→Night extensions), damages (broken items
      // settled at the counter), late fees (overstay charges), and
      // entrance. Without these, paid ≥ room+entrance passed too
      // easily and the donut silently under-reported collected
      // revenue by the extra-column sum.
      const extensions = Number(b.extensionsTotal ?? 0);
      const damagesBk  = Number(b.damagesTotal ?? 0);
      const lateFeeBk  = Number(b.lateFee ?? 0);
      const grand = Number(b.total ?? 0) + Number(b.entranceFee ?? 0) + extensions + damagesBk + lateFeeBk;
      const paid  = Number(b.paidAmount ?? 0);
      if (paid <= 0 || paid + 0.01 < grand) return; // skip unpaid + partial
      const amenityTotal = Array.isArray(b.amenities)
        ? b.amenities.reduce((s, a) => s + Number(a.total ?? (Number(a.unitPrice ?? 0) * Number(a.qty ?? 0))), 0)
        : 0;
      const disc = Number(b.discount ?? 0);
      const tot  = Number(b.total ?? 0);
      // Extensions are extra room-nights so they fold into the room slice.
      room     += tot + disc - amenityTotal + extensions;
      entrance += Number(b.entranceFee ?? 0);
      addons   += amenityTotal;
      promos   += disc;
      damages  += damagesBk;
      lateFees += lateFeeBk;
    });
    return { room: Math.max(room, 0), entrance, addons, promos, damages, lateFees };
  }, [activeBookings]);

  const revGrand = revBreakdown.room + revBreakdown.entrance + revBreakdown.addons
    + revBreakdown.damages + revBreakdown.lateFees;
  const revSlices = useMemo(() => [
    { label: 'Room Rates',    value: revBreakdown.room,     color: '#3b82f6', icon: 'fa-bed' },
    { label: 'Entrance Fees', value: revBreakdown.entrance, color: '#10b981', icon: 'fa-ticket' },
    { label: 'Add-ons',       value: revBreakdown.addons,   color: '#f59e0b', icon: 'fa-concierge-bell' },
    { label: 'Damage Charges', value: revBreakdown.damages, color: '#f43f5e', icon: 'fa-triangle-exclamation' },
    { label: 'Late Fees',      value: revBreakdown.lateFees, color: '#f97316', icon: 'fa-clock' },
  ].filter(s => s.value > 0), [revBreakdown]);

  const doughnutData = useMemo(() => ({
    labels: revSlices.map(s => s.label),
    datasets: [{
      data: revSlices.map(s => s.value),
      backgroundColor: revSlices.map(s => s.color),
      borderWidth: 2,
      borderColor: '#fff',
      hoverOffset: 6,
    }],
  }), [revSlices]);

  const doughnutOpts = {
    responsive: true,
    maintainAspectRatio: false,
    cutout: '65%',
    plugins: {
      legend: { display: false },
      tooltip: { callbacks: { label: ctx => `${ctx.label}: ${fmt(ctx.raw)}` } },
    },
  };

  // Top performing rooms (revenue over the last 30 days, paidAmount sum).
  // Uses the full `bookings` set so cancelled-but-forfeited revenue
  // contributes — consistent with the Monthly Revenue headline. Booking
  // count is drawn from the same set; a cancellation still "touched" a
  // room in the catalog sense, and a room with many cancellations IS a
  // data point the owner should see. Upper bound at today so upcoming
  // reservations don't appear in a historical "top performer" ranking.
  const topRooms = useMemo(() => {
    const map = {};
    bookings.forEach(b => {
      const d = b.checkIn?.slice(0, 10) ?? '';
      if (d < days30ago || d > today) return;
      const key = b.roomType ?? 'Unknown';
      if (!map[key]) map[key] = { label: key, bookings: 0, revenue: 0 };
      map[key].bookings += 1;
      map[key].revenue  += bookingRevenue(b);
    });
    return Object.values(map).sort((a, b) => b.revenue - a.revenue).slice(0, 5);
  }, [bookings, days30ago, today]);

  // Daily revenue chart — sums paidAmount across all bookings so
  // cancellation forfeits show up. Matches the headline Monthly Revenue.
  const chartData = useMemo(() => {
    const now = new Date();
    const dayMap = {};
    for (let i = 29; i >= 0; i--) {
      const d = localDateStr(new Date(now.getTime() - i * 86400000));
      dayMap[d] = 0;
    }
    bookings.forEach(b => {
      const d = b.checkIn?.slice(0, 10) ?? '';
      if (d in dayMap) dayMap[d] += bookingRevenue(b);
    });
    const entries = Object.entries(dayMap).sort((a, b) => a[0].localeCompare(b[0]));
    return {
      labels: entries.map(([d]) => d.slice(5)),
      datasets: [{
        label: "Revenue (₱)",
        data: entries.map(([, v]) => v),
        borderColor: "rgba(59, 130, 246, 0.8)",
        backgroundColor: "rgba(59, 130, 246, 0.1)",
        tension: 0.3,
        fill: true,
        pointRadius: 2,
      }],
    };
  }, [bookings]);

  // ── Loading skeleton ────────────────────────────────────────────────────
  if (loading) return (
    <div className="p-6 space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {[1, 2, 3].map(i => (
          <div key={i} className="bg-white rounded-xl shadow p-5 animate-pulse">
            <div className="flex items-center gap-4">
              <div className="h-12 w-12 rounded-xl bg-slate-200"></div>
              <div className="space-y-2 flex-1">
                <div className="h-3 bg-slate-200 rounded w-24"></div>
                <div className="h-7 bg-slate-200 rounded w-12"></div>
              </div>
            </div>
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        {[1, 2, 3, 4].map(i => (
          <div key={i} className="bg-white rounded-xl shadow p-5 animate-pulse">
            <div className="space-y-2">
              <div className="h-3 bg-slate-200 rounded w-20"></div>
              <div className="h-7 bg-slate-200 rounded w-24"></div>
              <div className="h-2 bg-slate-100 rounded w-32"></div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );

  // ── Error state ─────────────────────────────────────────────────────────
  if (error) return (
    <div className="p-6">
      <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-xl p-6 text-center">
        <i className="fas fa-exclamation-triangle text-3xl mb-3 block" aria-hidden="true"></i>
        <p className="font-medium mb-3">{error}</p>
        <button onClick={() => load()} className="px-4 py-2 bg-rose-600 text-white rounded-lg text-sm hover:bg-rose-700 transition">
          <i className="fas fa-redo mr-2" aria-hidden="true"></i>Retry
        </button>
      </div>
    </div>
  );

  return (
    <div className="p-6 space-y-6">
      <Helmet><title>Owner Dashboard — Aplaya Beach Resort</title></Helmet>

      {/* Header + refresh */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl md:text-2xl font-semibold text-slate-900">
            {greetForHour()}, {user?.name?.split(" ")[0] || "Owner"}.
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            {new Date().toLocaleDateString("en-PH", { weekday: "long", month: "long", day: "numeric", year: "numeric" })}
          </p>
        </div>
        <button
          onClick={() => load(true)}
          disabled={refreshing}
          aria-label="Refresh dashboard"
          className="text-slate-400 hover:text-slate-600 transition disabled:opacity-50 h-11 w-11 flex items-center justify-center rounded-lg"
        >
          <i className={`fas fa-sync-alt ${refreshing ? "fa-spin" : ""}`} aria-hidden="true"></i>
        </button>
      </div>

      {/* Low-stock alert — renders nothing when the pool is healthy, so
          it stays invisible on a clean dashboard. */}
      <LowStockAlert portal="owner" />

      {/* KPI Cards — Row 1: Revenue & Bookings */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
        <button
          type="button"
          onClick={() => setKpiOpen(true)}
          aria-label={`Monthly Revenue: ${fmt(revThisMonth)}. Open summary.`}
          className="bg-white rounded-xl shadow p-5 hover:shadow-md transition text-left w-full cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 focus-visible:ring-offset-1"
        >
          <div className="flex items-center justify-between">
            <div>
              <p className="text-slate-500 text-sm">Monthly Revenue</p>
              <h3 className="text-2xl font-bold mt-1">{fmt(revThisMonth)}</h3>
              <p className={`text-xs mt-1 ${revMoM >= 0 ? "text-success-fg" : "text-danger-fg"}`}>
                <i className={`fas fa-arrow-${revMoM >= 0 ? "up" : "down"} mr-1`} aria-hidden="true"></i>
                {revMoM >= 0 ? "+" : ""}{revMoM}% from last month
              </p>
            </div>
            <div className="p-3 rounded-xl bg-emerald-100 text-emerald-600"><i className="fas fa-chart-line text-xl" aria-hidden="true"></i></div>
          </div>
        </button>

        <div className="bg-white rounded-xl shadow p-5 hover:shadow-md transition">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-slate-500 text-sm">Monthly Bookings</p>
              <h3 className="text-2xl font-bold mt-1">{txThisMonth}</h3>
              <p className={`text-xs mt-1 ${txMoM >= 0 ? "text-success-fg" : "text-danger-fg"}`}>
                <i className={`fas fa-arrow-${txMoM >= 0 ? "up" : "down"} mr-1`} aria-hidden="true"></i>
                {txMoM >= 0 ? "+" : ""}{txMoM} from last month
              </p>
            </div>
            <div className="p-3 rounded-xl bg-sky-100 text-sky-600"><i className="fas fa-calendar-check text-xl" aria-hidden="true"></i></div>
          </div>
        </div>

        <div className="bg-white rounded-xl shadow p-5 hover:shadow-md transition">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-slate-500 text-sm">Avg Booking Value</p>
              <h3 className="text-2xl font-bold mt-1">{fmt(avgBookingValue)}</h3>
              <p className="text-xs text-slate-400 mt-1">per completed booking</p>
            </div>
            <div className="p-3 rounded-xl bg-violet-100 text-violet-600"><i className="fas fa-peso-sign text-xl" aria-hidden="true"></i></div>
          </div>
        </div>
      </div>

      {/* KPI Cards — Row 2: Operations & Growth */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {/* Top-booked Room (MTD). Sort key: count DESC → revenue DESC →
            alphabetical. Shows a single name always; subtext carries both
            the count and the revenue so the tiebreak basis is visible
            when it matters (two rooms at the same count, one earning
            more, the one on display is the earner). */}
        <div className="bg-white rounded-xl shadow p-5 hover:shadow-md transition">
          <div className="flex items-center justify-between">
            <div className="min-w-0">
              <p className="text-slate-500 text-sm">Top Room (MTD)</p>
              <h3 className="text-2xl font-bold mt-1 truncate" title={topRoomName ?? undefined}>
                {topRoomName ?? '—'}
              </h3>
              <p className="text-xs text-slate-400 mt-1">
                {topRoomCount > 0
                  ? `${topRoomCount} booking${topRoomCount === 1 ? '' : 's'} · ${fmt(topRoomRevenue)} this month`
                  : 'No bookings yet this month'}
              </p>
            </div>
            <div className="p-3 rounded-xl bg-amber-100 text-amber-600 shrink-0">
              <i className="fas fa-bed text-xl" aria-hidden="true"></i>
            </div>
          </div>
        </div>

        <div className="bg-white rounded-xl shadow p-5 hover:shadow-md transition">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-slate-500 text-sm">Online vs Walk-in</p>
              <h3 className="text-2xl font-bold mt-1">{onlinePct}% online</h3>
              <p className="text-xs text-slate-400 mt-1">{onlineBookings} online · {walkinBookings} walk-in</p>
            </div>
            <div className="p-3 rounded-xl bg-indigo-100 text-indigo-600"><i className="fas fa-globe text-xl" aria-hidden="true"></i></div>
          </div>
        </div>

        {/* New Customers (MTD) — replaced "Registered Guests", whose label
            claimed "total accounts" but whose value was actually a sum of
            guest-counts across every active booking ever (a lifetime pax
            tally that just grows and tells the owner nothing actionable).
            New Customers answers "who found us this month?" — the
            acquisition lens that pairs with Monthly Revenue (money) and
            a future retention KPI. Dedupes on userId → email → phone so
            walk-ins with contact info aren't counted twice. */}
        <div className="bg-white rounded-xl shadow p-5 hover:shadow-md transition">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-slate-500 text-sm">New Customers (MTD)</p>
              <h3 className="text-2xl font-bold mt-1">{newCustomersThisMonth}</h3>
              <p className="text-xs text-slate-400 mt-1">
                {newCustomersThisMonth === 0
                  ? 'No identifiable new guests yet'
                  : `${newCustomersThisMonth === 1 ? 'new guest' : 'new guests'} this month (identifiable)`}
              </p>
            </div>
            <div className="p-3 rounded-xl bg-teal-100 text-teal-600">
              <i className="fas fa-user-plus text-xl" aria-hidden="true"></i>
            </div>
          </div>
        </div>

        {/* No-Shows (MTD) — counts bookings marked as No-Show by front
            desk this calendar month, keyed on no_show_at (the moment FD
            flipped the status) rather than check_in. Lets owner track
            the no-show rate independently of when the slot was scheduled. */}
        <div className="bg-white rounded-xl shadow p-5 hover:shadow-md transition">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-slate-500 text-sm">No-Shows (MTD)</p>
              <h3 className="text-2xl font-bold mt-1">{noShowsThisMonth}</h3>
              <p className="text-xs text-slate-400 mt-1">
                {noShowsThisMonth === 0
                  ? 'No guests marked as no-show'
                  : `${noShowsThisMonth === 1 ? 'guest' : 'guests'} didn't arrive this month`}
              </p>
            </div>
            <div className="p-3 rounded-xl bg-slate-200 text-slate-600">
              <i className="fas fa-user-slash text-xl" aria-hidden="true"></i>
            </div>
          </div>
        </div>

        <div className="bg-white rounded-xl shadow p-5 hover:shadow-md transition">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-slate-500 text-sm">Peak Day</p>
              <h3 className="text-2xl font-bold mt-1">{peakDay}</h3>
              {/* Previous subtext "2 bookings (30d)" read as if Saturday had
                  2 bookings total across all time. What it actually means
                  is: sum of bookings whose check-in fell on any Saturday in
                  the last 30 days. Clarified so the owner knows the scope. */}
              <p className="text-xs text-slate-400 mt-1">
                {dayOfWeekCounts[peakDayIdx] === 0
                  ? 'No bookings in the last 30 days'
                  : `${dayOfWeekCounts[peakDayIdx]} booking${dayOfWeekCounts[peakDayIdx] === 1 ? '' : 's'} on ${peakDay}s (last 30 days)`}
              </p>
            </div>
            <div className="p-3 rounded-xl bg-amber-100 text-amber-600"><i className="fas fa-fire text-xl" aria-hidden="true"></i></div>
          </div>
        </div>
      </div>


      {/* Revenue Chart */}
      <div className="bg-white rounded-xl shadow p-6">
        <h2 className="text-lg font-semibold mb-4">Revenue — Last 30 Days</h2>
        <div className="h-64">
          {chartData.datasets[0].data.some(v => v > 0) ? (
            <Line data={chartData} options={chartOptions} />
          ) : (
            <div className="flex items-center justify-center h-full">
              <p className="text-sm text-slate-400">No revenue data available</p>
            </div>
          )}
        </div>
      </div>

      {/* Revenue Breakdown */}
      {revGrand > 0 && (
        <div className="bg-white rounded-xl shadow p-6">
          <h2 className="text-lg font-semibold mb-4">
            <i className="fas fa-chart-pie text-sky-500 mr-2" aria-hidden="true"></i>Revenue Breakdown
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-center">
            {/* Donut */}
            <div className="relative mx-auto w-52 h-52">
              <Doughnut data={doughnutData} options={doughnutOpts} />
              <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
                <span className="text-xs text-slate-400">Collected</span>
                <span className="text-lg font-bold text-slate-800">{fmt(Math.max(0, revGrand - revBreakdown.promos))}</span>
                {revBreakdown.promos > 0 && (
                  <span className="text-[10px] text-slate-400 mt-0.5">after −{fmt(revBreakdown.promos)} promo</span>
                )}
              </div>
            </div>
            {/* Line items */}
            <div className="space-y-3">
              {revSlices.map(s => {
                const pct = revGrand > 0 ? ((s.value / revGrand) * 100).toFixed(1) : 0;
                return (
                  <div key={s.label} className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0" style={{ backgroundColor: s.color + '1a' }}>
                      <i className={`fas ${s.icon}`} style={{ color: s.color }} aria-hidden="true"></i>
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex justify-between text-sm">
                        <span className="text-slate-600">{s.label}</span>
                        <span className="font-semibold text-slate-800">{fmt(s.value)}</span>
                      </div>
                      <div className="w-full bg-slate-100 rounded-full h-1.5 mt-1">
                        <div className="h-1.5 rounded-full" style={{ width: `${pct}%`, backgroundColor: s.color }} />
                      </div>
                    </div>
                    <span className="text-xs font-medium text-slate-500 w-12 text-right">{pct}%</span>
                  </div>
                );
              })}
              {revBreakdown.promos > 0 && (
                <div className="flex items-center gap-3 pt-2 border-t border-slate-100">
                  <div className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0 bg-rose-50">
                    <i className="fas fa-tag text-rose-500" aria-hidden="true"></i>
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex justify-between text-sm">
                      <span className="text-slate-600">Promo Discounts</span>
                      <span className="font-semibold text-rose-600">−{fmt(revBreakdown.promos)}</span>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Top Performing Rooms */}
      {topRooms.length > 0 && (
        <div className="bg-white rounded-xl shadow p-6">
          <h2 className="text-lg font-semibold mb-4">
            <i className="fas fa-trophy text-amber-500 mr-2" aria-hidden="true"></i>Top Rooms — Last 30 Days
          </h2>
          <div className="space-y-3">
            {topRooms.map((r, i) => {
              const maxRev = topRooms[0]?.revenue ?? 1;
              const pct = maxRev > 0 ? Math.round((r.revenue / maxRev) * 100) : 0;
              const medals = ['🥇', '🥈', '🥉'];
              return (
                <div key={r.label} className="flex items-center gap-3">
                  <span className="text-lg w-8 text-center">{medals[i] ?? `#${i + 1}`}</span>
                  <div className="flex-1 min-w-0">
                    <div className="flex justify-between text-sm mb-1">
                      <span className="font-medium text-slate-700 truncate">{r.label}</span>
                      <span className="text-slate-500 shrink-0 ml-2">{r.bookings} bookings · {fmt(r.revenue)}</span>
                    </div>
                    <div className="w-full bg-slate-100 rounded-full h-2">
                      <div className="bg-sky-500 h-2 rounded-full transition-all" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <KpiSummaryModal
        open={kpiOpen}
        onClose={() => setKpiOpen(false)}
        title="Monthly Revenue"
        value={fmt(revThisMonth)}
        basis="Stay-based"
        basisDetail="Revenue from stays happening this month. If a guest paid today for next month, it shows up next month."
        scope={`${new Date().toLocaleDateString('en-PH', { month: 'long', year: 'numeric' })}`}
        breakdown={[
          { label: 'Completed stays', amount: fmt(monthlyRevByStatus.completed) },
          { label: 'Currently checked-in', amount: fmt(monthlyRevByStatus.inProgress) },
          { label: 'Confirmed (upcoming this month)', amount: fmt(monthlyRevByStatus.confirmed) },
          ...(monthlyRevByStatus.forfeited > 0 ? [{ label: 'Forfeited (cancellations)', amount: fmt(monthlyRevByStatus.forfeited) }] : []),
          ...(monthlyRevByStatus.noShow > 0 ? [{ label: 'Forfeited (no-shows)', amount: fmt(monthlyRevByStatus.noShow) }] : []),
          ...(monthlyRevByStatus.other > 0 ? [{ label: 'Other', amount: fmt(monthlyRevByStatus.other) }] : []),
        ]}
        note={<>For cash flow by payment date (what hit the bank this month), see <strong>Reports → Analytics</strong> and <strong>Transactions</strong>.</>}
        iconClass="fa-chart-line"
        accent="emerald"
      />
      <Toast message={toast} type={toastType} onClose={clearToast} />
    </div>
  );
}
