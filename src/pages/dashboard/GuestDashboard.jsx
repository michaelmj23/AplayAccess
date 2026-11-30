// src/pages/dashboard/GuestDashboard.jsx
import { Link, useSearchParams, useNavigate } from "react-router-dom";
import { useEffect, useMemo, useState } from "react";
import { getBookings, downloadReceipt } from "../../lib/bookingApi.js";
import { getResortRooms } from "../../lib/resortApi.js";
import { RESORT_ID } from "../../lib/config.js";
import { Helmet } from "react-helmet-async";
import BookingModal from "../../components/modals/BookingModal.jsx";
import SuccessModal from "../../components/modals/SuccessModal.jsx";
import Modal from "../../components/modals/Modal.jsx";
import Toast, { useToast } from "../../components/ui/Toast.jsx";
import { useAuth } from "../../context/AuthContext.jsx";
import { fmtDateTime, fmtDate } from "../../lib/format";
import Card from "../../components/ui/Card.jsx";

/** Days from now until a date string. Negative = past. */
function daysUntil(str) {
  if (!str) return null;
  const d = new Date(str.replace(" ", "T"));
  if (isNaN(d)) return null;
  return Math.ceil((d - Date.now()) / 86_400_000);
}

const STATUS_STYLE = {
  Pending:      "bg-amber-100 text-amber-800",
  Confirmed:    "bg-sky-100 text-sky-800",
  "Checked In": "bg-violet-100 text-violet-800",
  Completed:    "bg-emerald-100 text-emerald-800",
  Cancelled:    "bg-rose-100 text-rose-800",
};

function StatusBadge({ status }) {
  return (
    <span className={`inline-block px-2 py-0.5 rounded-full text-xs font-semibold ${STATUS_STYLE[status] ?? "bg-slate-100 text-slate-700"}`}>
      {status}
    </span>
  );
}

function ReceiptBtn({ bookingId }) {
  const [busy, setBusy] = useState(false);
  async function handle() {
    setBusy(true);
    try {
      const blob = await downloadReceipt(bookingId);
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement("a");
      a.href     = url;
      a.download = `${bookingId}-booking-confirmation.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch { /* silent */ } finally { setBusy(false); }
  }
  return (
    <button onClick={handle} disabled={busy}
      type="button"
      className="inline-flex items-center gap-1.5 px-2.5 py-2 min-h-11 text-xs font-medium text-slate-700 hover:text-slate-900 hover:bg-slate-100 rounded-md disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500">
      <i className={`fas ${busy ? "fa-spinner fa-spin" : "fa-download"} text-[10px]`} aria-hidden="true"></i>
      Confirmation
    </button>
  );
}

// Map a GuestDashboard booking row → BookingModal's resumeBooking prop.
// Mirrors the same shape MyBookings produces so both pages feed the
// modal's resume path identically.
function toResumeBooking(b) {
  if (!b) return null;
  const typeLabels = {
    day: 'Day Visit (7 AM – 5 PM)',
    night: 'Night Stay (6 PM – 6 AM)',
    '24hr':    '24 Hours (AM)',
    '24hr-pm': '24 Hours (PM)',
    '24hr-pm': '24 Hours',
  };
  return {
    bookingId:        b.bookingId,
    resId:            b.id,
    roomName:         b.roomType,
    bookingType:      b.bookingType,
    bookingTypeLabel: typeLabels[b.bookingType] ?? null,
    checkIn:          b.checkIn ? fmtDateTime(b.checkIn) : null,
    checkOut:         b.checkOut ? fmtDateTime(b.checkOut) : null,
    guests:           b.guests ?? 1,
    total:            Number(b.total ?? 0),
    reservationFee:   Number(b.reservationFee ?? 0),
    payFull:          false,
    guestToken:       null,
  };
}

function renderSpecialRequests(text) {
  if (!text) return null;
  const parts = text.split(/,\s*(?=(?:Walk-in|Phone|Type|Email|Name)\s*:)/i);
  const parsed = parts.length > 1
    ? parts.map(p => { const [k, ...v] = p.split(':'); return [k.trim(), v.join(':').trim()]; })
    : null;
  const icons = { 'walk-in': 'fa-user', phone: 'fa-phone', email: 'fa-envelope', type: 'fa-clock' };
  return (
    <div className="pt-3 border-t border-slate-100">
      <p className="text-xs font-medium text-slate-400 uppercase tracking-wider mb-2">
        {parsed ? "Walk-in Details" : "Special Requests"}
      </p>
      {parsed ? (
        <div className="space-y-2 bg-slate-50 rounded-lg p-3">
          {parsed.map(([key, val]) => (
            <div key={key} className="flex items-start gap-2">
              <i className={`fas ${icons[key.toLowerCase()] || 'fa-info-circle'} text-slate-400 w-4 text-center text-xs mt-0.5`}></i>
              <span className="text-xs text-slate-500 min-w-[56px] shrink-0">{key}</span>
              <span className="text-sm text-slate-700 font-medium break-all">{val}</span>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-sm text-slate-700 bg-slate-50 rounded-lg p-3 whitespace-pre-wrap">{text}</p>
      )}
    </div>
  );
}

export default function GuestDashboard() {
  const [bookings,     setBookings]     = useState([]);
  const [loading,      setLoading]      = useState(true);
  const [error,        setError]        = useState("");
  const [rooms,        setRooms]        = useState([]);
  const [bookingOpen,  setBookingOpen]  = useState(false);
  const [lastBooking,  setLastBooking]  = useState(null);
  const [successOpen,  setSuccessOpen]  = useState(false);
  const [selected,     setSelected]     = useState(null);
  const [downloadingId, setDownloadingId] = useState(null);
  const [toast, showToast, clearToast, toastType] = useToast();

  // Success handoff from the verify-email flow (either the standalone
  // /verify-email page or the dashboard's inline VerifyEmailModal).
  // A sessionStorage flag survives the navigation/modal-close so the
  // user still sees a confirmation even if the inline celebration was
  // brief. Flag is cleared after we read it — one-shot.
  useEffect(() => {
    if (sessionStorage.getItem("aplaya_just_verified") === "1") {
      showToast("Email verified — welcome to Aplaya Beach Resort!", "success");
      sessionStorage.removeItem("aplaya_just_verified");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Resume-payment state — funnels every "Book a Stay" / Pending-card
  // click through this when the user has an existing Pending booking.
  // Enforces the one-Pending-at-a-time rule on the UX side; backend
  // /api/bookings returns 409 as authoritative enforcement.
  const [resuming, setResuming] = useState(null);

  const [searchParams] = useSearchParams();
  const navigate       = useNavigate();
  const { user }       = useAuth();

  useEffect(() => {
    getBookings()
      .then(setBookings)
      .catch(() => setError("Could not load your bookings. Please try again later."))
      .finally(() => setLoading(false));
    getResortRooms(RESORT_ID)
      .then(data => setRooms(
        (data ?? []).map(r => ({
          id:             r?.id             ?? null,
          name:                  r?.name           ?? "Room",
          // Catalog photo for the BookingModal room-picker card.
          image:                 r?.image ?? null,
          day_rate:              Number(r?.day_rate       ?? 0),
          overnight_rate:        Number(r?.overnight_rate ?? 0),
          rate_24hr:             Number(r?.rate_24hr      ?? 0),
          capacity_label:        r?.capacity_label ?? "",
          quantity:              Number(r?.quantity ?? 1),
          allowed_booking_types: r?.allowed_booking_types ?? null,
          // BookingModal needs this to render the Package bundle +
          // Optional add-on picker. Stripped previously meant the
          // picker was invisible from the dashboard's Book Now.
          attached_addons:       r?.attached_addons ?? [],
        }))
      ))
      .catch(() => {});
  }, []);

  async function handleDownloadReceipt(b) {
    setDownloadingId(b.bookingId);
    try {
      const blob = await downloadReceipt(b.bookingId);
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement('a');
      a.href     = url;
      a.download = `${b.id}-booking-confirmation.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      // silent
    } finally {
      setDownloadingId(null);
    }
  }

  const { upcoming, past, totalSpent, nextStay, pendingCount } = useMemo(() => {
    const now = new Date();
    const upcoming = [];
    const past     = [];
    let totalSpent  = 0;
    let pendingCount = 0;
    let nextStay    = null;

    // Terminal statuses — Cancelled and Completed/Checked Out are never
    // "upcoming" regardless of check_in date. Otherwise a cancelled
    // booking with a future date would inflate the Upcoming Bookings
    // count + appear in the upcoming list as a stale ghost row, and
    // a cancelled future booking would also be picked as nextStay,
    // making the "Next Stay 1d away" card lie to the guest.
    const TERMINAL_STATUSES = new Set(["Cancelled", "Completed", "Checked Out"]);

    for (const b of bookings) {
      const ci = new Date(b.checkIn.replace(" ", "T"));
      if (b.status === "Pending") pendingCount += 1;

      // Total spent = money actually collected (paid_amount, backend source of truth).
      if (b.status === "Completed") totalSpent += Number(b.paidAmount ?? b.total ?? 0);

      const isUpcoming = ci >= now && !TERMINAL_STATUSES.has(b.status);
      if (isUpcoming) {
        upcoming.push(b);
        if (!nextStay || ci < new Date(nextStay.checkIn.replace(" ", "T"))) nextStay = b;
      } else {
        past.push(b);
      }
    }

    // sort upcoming ascending (soonest first), past descending (most recent first)
    upcoming.sort((a, b) => new Date(a.checkIn.replace(" ", "T")) - new Date(b.checkIn.replace(" ", "T")));
    past.sort((a, b) => new Date(b.checkIn.replace(" ", "T")) - new Date(a.checkIn.replace(" ", "T")));

    return { upcoming, past, totalSpent, nextStay, pendingCount };
  }, [bookings]);

  const nextDays = nextStay ? daysUntil(nextStay.checkIn) : null;

  // Oldest Pending booking — the one a new Book a Stay click should
  // funnel into. Chosen by creation order so the user resumes the
  // one that's closest to the 15-min expiry window.
  const pendingBooking = useMemo(() => bookings.find(b => b.status === 'Pending') ?? null, [bookings]);

  // Entry point for every Book a Stay / Book Now / Pending-card click
  // on this page. If the guest has an existing Pending, force them
  // into the resume-or-cancel flow. Otherwise open a fresh modal.
  function openBookingFlow() {
    if (pendingBooking) {
      setResuming(toResumeBooking(pendingBooking));
    } else {
      setBookingOpen(true);
    }
  }

  // Handle the ?book=1 deep-link (e.g. from the "Book a stay" CTA in
  // MyBookings empty state). Placed AFTER pendingBooking + openBookingFlow
  // are declared so the deps array doesn't hit a TDZ on pendingBooking.
  useEffect(() => {
    if (searchParams.get("book") !== "1") return;
    // Wait for bookings to load so openBookingFlow can see a Pending.
    if (loading) return;
    openBookingFlow();
    navigate("/dashboard", { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, navigate, loading, pendingBooking]);

  // ── KPI cards ────────────────────────────────────────────────────────────────
  const kpis = [
    {
      label: "Upcoming Bookings",
      value: loading ? "\u2014" : upcoming.length,
      icon: "fa-calendar-alt",
      iconBg: "bg-sky-100",
      iconColor: "text-sky-600",
      sub: pendingCount > 0 ? `${pendingCount} awaiting payment` : "All confirmed",
      subColor: pendingCount > 0 ? "text-yellow-700" : "text-slate-600",
    },
    {
      label: "Past Stays",
      value: loading ? "\u2014" : past.length,
      icon: "fa-history",
      iconBg: "bg-emerald-100",
      iconColor: "text-emerald-600",
      sub: past.filter(b => b.status === "Completed" && !b.hasReview).length > 0
        ? `${past.filter(b => b.status === "Completed" && !b.hasReview).length} awaiting review`
        : "Thank you for visiting!",
      subColor: past.filter(b => b.status === "Completed" && !b.hasReview).length > 0
        ? "text-orange-600"
        : "text-slate-600",
    },
    {
      label: "Total Spent",
      value: loading ? "\u2014" : `\u20B1${totalSpent.toLocaleString()}`,
      icon: "fa-peso-sign",
      iconBg: "bg-violet-100",
      iconColor: "text-violet-600",
      sub: "Completed bookings only",
      subColor: "text-slate-600",
    },
    {
      label: "Next Stay",
      value: loading ? "\u2014" : nextDays === null ? "None" : nextDays === 0 ? "Today!" : `${nextDays}d away`,
      // Icon + tint both flip for the \u22643-day "imminent" case so
      // urgency reads at a glance even before the user parses the
      // sub-text. Without the icon swap the urgency was carried
      // by the bg-tint alone, which is color-only.
      icon: nextDays !== null && nextDays <= 3 ? "fa-bell" : "fa-plane-arrival",
      iconBg: nextDays !== null && nextDays <= 3 ? "bg-rose-100" : "bg-amber-100",
      iconColor: nextDays !== null && nextDays <= 3 ? "text-rose-600" : "text-amber-600",
      sub: nextStay ? fmtDate(nextStay.checkIn) : "Book your next visit",
      subColor: "text-slate-600",
    },
  ];

  return (
    <div className="space-y-6">
      <Helmet><title>Dashboard — Aplaya Beach Resort</title></Helmet>
      <Toast message={toast} type={toastType} onClose={clearToast} />
      <BookingModal
        open={bookingOpen}
        onClose={() => setBookingOpen(false)}
        selectedRoom=""
        rooms={rooms}
        onBooked={(details) => {
          setLastBooking(details);
          setBookingOpen(false);
          setSuccessOpen(true);
        }}
      />
      {/* Resume-payment instance — separate mount so open=true doesn't
          race with the fresh-booking modal. Refetches bookings on close
          so a just-paid or just-cancelled booking updates immediately. */}
      <BookingModal
        open={!!resuming}
        onClose={() => setResuming(null)}
        rooms={[]}
        resumeBooking={resuming}
        onBooked={() => {
          setResuming(null);
          getBookings().then(setBookings).catch(() => {});
        }}
      />
      <SuccessModal
        open={successOpen}
        onClose={() => { setSuccessOpen(false); setLastBooking(null); }}
        booking={lastBooking}
      />

      {/* Header — primary card (sky left stripe distinguishes it from
          the KPI row below). First adoption of the shared Card
          component; migration of the rest of the dashboard can
          happen opportunistically as pages get touched.
          flex-wrap so the longer "Resume Pending Booking" label
          drops below the welcome line on narrow phones instead of
          squeezing it. */}
      <Card variant="primary" className="p-6 flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-slate-900">
            Welcome back, {user?.name?.split(' ')[0] || 'Guest'}!
          </h1>
          <p className="text-slate-600 text-sm mt-0.5">Manage your bookings, profile, and messages.</p>
        </div>
        <button
          onClick={openBookingFlow}
          className="bg-sky-600 hover:bg-sky-700 text-white px-5 py-2.5 min-h-11 inline-flex items-center rounded-lg text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 focus-visible:ring-offset-2"
          title={pendingBooking ? 'You have a pending booking — continue or cancel it' : undefined}
          type="button"
        >
          <i className="fas fa-plus mr-2" aria-hidden="true"></i>
          {pendingBooking ? 'Resume Pending Booking' : 'Book a Stay'}
        </button>
      </Card>

      {/* Error state — rose callout card. Tinted bg + border
          signals "attention" without resorting to a modal. */}
      {error && (
        <Card variant="callout" tone="rose" className="px-5 py-4 flex items-start gap-3">
          <i className="fas fa-exclamation-circle text-rose-500 mt-0.5 shrink-0"></i>
          <div>
            <p className="text-sm font-medium">{error}</p>
            <button
              type="button"
              onClick={() => { setError(""); setLoading(true); getBookings().then(setBookings).catch(() => setError("Could not load your bookings. Please try again later.")).finally(() => setLoading(false)); }}
              aria-label="Retry loading bookings"
              className="inline-flex items-center min-h-11 mt-1 px-3 py-2 rounded text-xs font-medium text-rose-700 hover:bg-rose-50 hover:text-rose-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 focus-visible:ring-offset-2"
            >
              <i className="fas fa-redo mr-1.5" aria-hidden="true"></i>Retry
            </button>
          </div>
        </Card>
      )}

      {/* KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {loading ? (
          Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="bg-white rounded-xl shadow-sm border border-slate-200 p-5 animate-pulse">
              <div className="flex items-start gap-3">
                <div className="h-10 w-10 rounded-lg bg-slate-200 shrink-0"></div>
                <div className="flex-1 space-y-2 pt-1">
                  <div className="h-3 bg-slate-200 rounded w-20"></div>
                  <div className="h-6 bg-slate-200 rounded w-14"></div>
                  <div className="h-2.5 bg-slate-100 rounded w-24"></div>
                </div>
              </div>
            </div>
          ))
        ) : (
          kpis.map((k) => (
            <div key={k.label} className="bg-white rounded-xl shadow-sm border border-slate-200 p-5">
              <div className="flex items-start gap-3">
                <div className={`p-2.5 rounded-lg ${k.iconBg} shrink-0`}>
                  <i className={`fas ${k.icon} ${k.iconColor} text-base`} aria-hidden="true"></i>
                </div>
                <div className="min-w-0">
                  {/* No truncation — on narrow phones (≤375 px) the
                      2-col KPI grid was hiding labels like "Upcoming
                      Bookings" mid-word. Allowing wrap keeps the
                      content readable; cards align by their flex
                      container, not by uniform height. */}
                  <p className="text-xs text-slate-600 font-medium leading-snug">{k.label}</p>
                  <p className="text-2xl font-bold text-slate-900 leading-tight tabular-nums">{k.value}</p>
                  <p className={`text-xs mt-0.5 leading-snug ${k.subColor}`}>{k.sub}</p>
                </div>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Quick-action cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Link to="/rooms" className="bg-white rounded-xl shadow-sm border border-slate-200 p-5 flex items-center gap-4 hover:border-sky-300 hover:shadow-md transition group focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500">
          <div className="h-11 w-11 rounded-xl bg-sky-100 flex items-center justify-center shrink-0 group-hover:bg-sky-200 transition">
            <i className="fas fa-bed text-sky-600" aria-hidden="true"></i>
          </div>
          <div>
            <p className="font-semibold text-slate-800 text-sm">Browse Rooms</p>
            <p className="text-xs text-slate-600">View available rooms &amp; cottages</p>
          </div>
        </Link>
        <Link to="/dashboard/messages" className="bg-white rounded-xl shadow-sm border border-slate-200 p-5 flex items-center gap-4 hover:border-emerald-300 hover:shadow-md transition group focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
          <div className="h-11 w-11 rounded-xl bg-emerald-100 flex items-center justify-center shrink-0 group-hover:bg-emerald-200 transition">
            <i className="fas fa-envelope text-emerald-600" aria-hidden="true"></i>
          </div>
          <div>
            <p className="font-semibold text-slate-800 text-sm">Messages</p>
            <p className="text-xs text-slate-600">View your inbox &amp; notifications</p>
          </div>
        </Link>
        <Link to="/dashboard/profile" className="bg-white rounded-xl shadow-sm border border-slate-200 p-5 flex items-center gap-4 hover:border-violet-300 hover:shadow-md transition group focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500">
          <div className="h-11 w-11 rounded-xl bg-violet-100 flex items-center justify-center shrink-0 group-hover:bg-violet-200 transition">
            <i className="fas fa-user-edit text-violet-600" aria-hidden="true"></i>
          </div>
          <div>
            <p className="font-semibold text-slate-800 text-sm">Edit Profile</p>
            <p className="text-xs text-slate-600">Update your account details</p>
          </div>
        </Link>
      </div>

      {/* Empty dashboard CTA */}
      {!loading && bookings.length === 0 && !error && (
        <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-12 text-center">
          <div className="inline-flex items-center justify-center h-20 w-20 rounded-2xl bg-sky-100 mb-4">
            <i className="fas fa-umbrella-beach text-sky-600 text-3xl"></i>
          </div>
          <h2 className="text-xl font-bold text-slate-900 mb-2">Ready for your first stay?</h2>
          <p className="text-slate-600 text-sm mb-6 max-w-md mx-auto">
            Browse our rooms, cottages, and pavilions to plan your perfect beach getaway at Aplaya Beach Resort.
          </p>
          <div className="flex items-center justify-center gap-3">
            <Link to="/rooms"
              className="px-5 py-2.5 border border-slate-200 rounded-lg text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors">
              Browse Rooms
            </Link>
            <button onClick={openBookingFlow}
              className="px-5 py-2.5 bg-sky-600 hover:bg-sky-700 text-white rounded-lg text-sm font-medium transition-colors">
              Book Now
            </button>
          </div>
        </div>
      )}

      {/* Upcoming + Past — items-start keeps the shorter panel (often
          the empty Upcoming side) from stretching to match the taller
          Past Stays column. */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">

        {/* Upcoming Bookings */}
        <div className="bg-white rounded-xl shadow-sm border border-slate-200">
          <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
            <h2 className="text-base font-semibold text-slate-800">
              <i className="fas fa-calendar-check text-sky-500 mr-2"></i>Upcoming Bookings
            </h2>
            {upcoming.length > 3 && (
              <Link
                to="/dashboard/bookings"
                aria-label={`View all ${upcoming.length} upcoming bookings`}
                className="inline-flex items-center min-h-9 px-2 py-1 rounded text-xs font-medium text-sky-700 hover:bg-sky-50 hover:text-sky-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 focus-visible:ring-offset-2"
              >
                View all ({upcoming.length})
              </Link>
            )}
          </div>
          <div className="divide-y divide-slate-50">
            {loading ? (
              <div className="divide-y divide-slate-50">
                {[1, 2].map((i) => (
                  <div key={i} className="px-6 py-4 animate-pulse">
                    <div className="flex justify-between mb-2">
                      <div className="space-y-2">
                        <div className="h-4 bg-slate-200 rounded w-32"></div>
                        <div className="h-3 bg-slate-100 rounded w-20"></div>
                      </div>
                      <div className="h-5 bg-slate-200 rounded-full w-16"></div>
                    </div>
                    <div className="h-3 bg-slate-100 rounded w-48 mb-2"></div>
                    <div className="h-4 bg-slate-200 rounded w-20"></div>
                  </div>
                ))}
              </div>
            ) : upcoming.length === 0 ? (
              <div className="px-6 py-10 text-center">
                <i className="fas fa-calendar-times text-slate-300 text-4xl mb-3 block" aria-hidden="true"></i>
                <p className="text-slate-600 text-sm">No upcoming bookings.</p>
                <button onClick={openBookingFlow}
                  type="button"
                  className="mt-3 text-xs text-sky-700 hover:underline font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 rounded">
                  Book a stay →
                </button>
              </div>
            ) : (
              upcoming.slice(0, 3).map((b) => {
                const days = daysUntil(b.checkIn);
                const onActivate = () => b.status === 'Pending'
                  ? setResuming(toResumeBooking(b))
                  : setSelected(b);
                const isPending = b.status === 'Pending';
                // Row is presentational \u2014 the explicit Details /
                // Continue-payment button is the only interactive
                // element. Avoids the nested-interactive ARIA pitfall
                // and gives keyboard users a single, predictable
                // tab stop with a \u226544 pt hit area.
                return (
                  <div key={b.id} className={`px-6 py-4 transition-colors ${isPending ? 'bg-amber-50/30' : ''}`}>
                    <div className="flex items-start justify-between gap-2 mb-2">
                      <div>
                        <p className="font-semibold text-slate-800 text-sm">{b.roomType}</p>
                        <p className="text-xs text-slate-600 font-mono">{b.id}</p>
                      </div>
                      <div className="flex flex-col items-end gap-1 shrink-0">
                        <StatusBadge status={b.status} />
                        {days !== null && days >= 0 && (
                          <span className={`text-xs font-medium ${days <= 3 ? "text-rose-600" : "text-slate-600"}`}>
                            {days === 0 ? "Today!" : days === 1 ? "Tomorrow" : `in ${days} days`}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 text-xs text-slate-600 mb-2">
                      <i className="fas fa-clock text-[10px]" aria-hidden="true"></i>
                      <span>{fmtDateTime(b.checkIn)}</span>
                      <span className="text-slate-400" aria-hidden="true">{"\u2192"}</span>
                      <span>{fmtDateTime(b.checkOut)}</span>
                    </div>
                    <div className="flex items-center justify-between gap-3 flex-wrap">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-bold text-slate-900 tabular-nums">{"\u20B1"}{(Number(b.total ?? 0) + Number(b.entranceFee ?? 0) + Number(b.damagesTotal ?? 0) + Number(b.lateFee ?? 0)).toLocaleString()}</span>
                        {b.promoCode && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-emerald-50 text-emerald-700 text-xs rounded font-medium">
                            <i className="fas fa-tag text-[9px]" aria-hidden="true"></i>{b.promoCode}
                          </span>
                        )}
                        {b.fullyPaid && (
                          <span className="text-xs text-green-700 font-medium">
                            <i className="fas fa-check-circle mr-0.5" aria-hidden="true"></i>Paid
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={onActivate}
                        aria-label={isPending ? `Continue payment for ${b.id}` : `View details for ${b.id}`}
                        className={`inline-flex items-center gap-1 px-3 py-2 min-h-11 rounded-md text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 ${isPending ? 'bg-amber-100 text-amber-800 hover:bg-amber-200' : 'bg-sky-50 text-sky-700 hover:bg-sky-100'}`}
                      >
                        {isPending ? 'Continue payment' : 'Details'}
                        <i className="fas fa-chevron-right text-[9px] ml-0.5" aria-hidden="true"></i>
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Past Bookings */}
        <div className="bg-white rounded-xl shadow-sm border border-slate-200">
          <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
            <h2 className="text-base font-semibold text-slate-800">
              <i className="fas fa-history text-emerald-500 mr-2"></i>Past Stays
            </h2>
            {past.length > 3 && (
              <Link
                to="/dashboard/bookings"
                aria-label={`View all ${past.length} past bookings`}
                className="inline-flex items-center min-h-9 px-2 py-1 rounded text-xs font-medium text-sky-700 hover:bg-sky-50 hover:text-sky-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 focus-visible:ring-offset-2"
              >
                View all ({past.length})
              </Link>
            )}
          </div>
          <div className="divide-y divide-slate-50">
            {loading ? (
              <div className="divide-y divide-slate-50">
                {[1, 2].map((i) => (
                  <div key={i} className="px-6 py-4 animate-pulse">
                    <div className="flex justify-between mb-2">
                      <div className="space-y-2">
                        <div className="h-4 bg-slate-200 rounded w-32"></div>
                        <div className="h-3 bg-slate-100 rounded w-20"></div>
                      </div>
                      <div className="h-5 bg-slate-200 rounded-full w-16"></div>
                    </div>
                    <div className="h-3 bg-slate-100 rounded w-48 mb-2"></div>
                    <div className="h-4 bg-slate-200 rounded w-20"></div>
                  </div>
                ))}
              </div>
            ) : past.length === 0 ? (
              <div className="px-6 py-10 text-center">
                <i className="fas fa-umbrella-beach text-slate-300 text-4xl mb-3 block" aria-hidden="true"></i>
                <p className="text-slate-600 text-sm">No past stays yet.</p>
                <p className="text-xs text-slate-500 mt-1">Your completed bookings will appear here.</p>
              </div>
            ) : (
              past.slice(0, 3).map((b) => {
                const onActivate = () => b.status === 'Pending'
                  ? setResuming(toResumeBooking(b))
                  : setSelected(b);
                // Like Upcoming, the row is presentational and the
                // explicit "Details" / receipt / review buttons are
                // the only interactive elements. The previous role=
                // "button" wrapper held nested controls \u2014 invalid
                // ARIA + ambiguous keyboard activation.
                return (
                <div key={b.id} className={`px-6 py-4 transition-colors ${b.status === 'Pending' ? 'bg-amber-50/30' : ''}`}>
                  <div className="flex items-start justify-between gap-2 mb-2">
                    <div>
                      <p className="font-semibold text-slate-800 text-sm">{b.roomType}</p>
                      <p className="text-xs text-slate-600 font-mono">{b.id}</p>
                    </div>
                    <StatusBadge status={b.status} />
                  </div>
                  <div className="flex items-center gap-2 text-xs text-slate-600 mb-2">
                    <i className="fas fa-clock text-[10px]" aria-hidden="true"></i>
                    <span>{fmtDate(b.checkIn)}</span>
                    <span className="text-slate-400" aria-hidden="true">{"\u2192"}</span>
                    <span>{fmtDate(b.checkOut)}</span>
                  </div>
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-bold text-slate-900 tabular-nums">{"\u20B1"}{(Number(b.total ?? 0) + Number(b.entranceFee ?? 0) + Number(b.damagesTotal ?? 0) + Number(b.lateFee ?? 0)).toLocaleString()}</span>
                      {b.promoCode && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-emerald-50 text-emerald-700 text-xs rounded font-medium">
                          <i className="fas fa-tag text-[9px]" aria-hidden="true"></i>{b.promoCode}
                        </span>
                      )}
                      {b.status === "Completed" && b.hasReview && (
                        <span className="inline-flex items-center gap-1 text-xs text-green-700 font-medium">
                          <i className="fas fa-star text-[10px]" aria-hidden="true"></i>
                          {b.review?.rating}/5
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1 flex-wrap">
                      {b.status === "Completed" && (
                        <ReceiptBtn bookingId={b.bookingId} />
                      )}
                      {b.status === "Completed" && !b.hasReview && (
                        <Link to="/dashboard/bookings"
                          className="inline-flex items-center gap-1.5 px-2.5 py-2 min-h-11 rounded-md text-xs font-medium text-amber-700 hover:text-amber-800 hover:bg-amber-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500">
                          <i className="fas fa-star text-[10px]" aria-hidden="true"></i>Review
                        </Link>
                      )}
                      <button
                        type="button"
                        onClick={onActivate}
                        aria-label={`View details for ${b.id}`}
                        className="inline-flex items-center gap-1 px-3 py-2 min-h-11 rounded-md text-xs font-medium bg-sky-50 text-sky-700 hover:bg-sky-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500"
                      >
                        Details
                        <i className="fas fa-chevron-right text-[9px] ml-0.5" aria-hidden="true"></i>
                      </button>
                    </div>
                  </div>
                </div>
                );
              })
            )}
          </div>
        </div>

      </div>

      {/* Booking detail modal (shared Modal component) */}
      <Modal open={!!selected} onClose={() => setSelected(null)} maxWidth="max-w-md" label={selected ? `Booking details — ${selected.id || selected.bookingId || ''}` : 'Booking details'}>
        {selected && (
          <>
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
              <div className="flex items-center gap-3">
                <span className="h-10 w-10 rounded-xl bg-sky-100 flex items-center justify-center shrink-0">
                  <i className="fas fa-receipt text-sky-600 text-lg"></i>
                </span>
                <div>
                  <h3 className="text-lg font-bold text-slate-900">Booking Details</h3>
                  <p className="text-xs text-slate-400">{selected.id}</p>
                </div>
              </div>
              <button onClick={() => setSelected(null)} className="w-11 h-11 inline-flex items-center justify-center rounded-md text-slate-500 hover:text-slate-700 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500" aria-label="Close" type="button">
                <i className="fas fa-times" aria-hidden="true"></i>
              </button>
            </div>
            <div className="p-6 space-y-3 text-sm text-slate-700">
              {(() => {
                const entrance    = Number(selected.entranceFee ?? 0);
                const grandTotal  = Number(selected.total ?? 0) + entrance;
                const paid        = Number(selected.paidAmount ?? 0);
                const outstanding = Math.max(0, grandTotal - paid);
                const rows = [
                  ["Booking ID",      selected.id],
                  ["Room",            selected.roomType],
                  ["Booking Type",    selected.bookingType],
                  ["Check-in",        fmtDateTime(selected.checkIn)],
                  ["Check-out",       fmtDateTime(selected.checkOut)],
                  ["Guests",          selected.guests],
                  ["Room Total",      `\u20B1${Number(selected.total).toLocaleString()}`],
                ];
                if (entrance > 0) rows.push(["Entrance Fee", `\u20B1${entrance.toLocaleString()}`]);
                rows.push(["Grand Total", `\u20B1${grandTotal.toLocaleString()}`]);
                // Only show "Reservation Fee Paid" when paid_amount covers
                // the quoted reservation fee. Otherwise the UI claims a
                // payment happened when the reservation_fee column is
                // just the quoted upfront charge, not a receipt.
                if (Number(selected.reservationFee) > 0 && paid >= Number(selected.reservationFee)) {
                  rows.push(["Reservation Fee Paid", `\u20B1${Number(selected.reservationFee).toLocaleString()}`]);
                }
                if (paid > 0) rows.push(["Paid so far", `\u20B1${paid.toLocaleString()}`]);
                if (outstanding > 0 && selected.status !== 'Cancelled' && selected.status !== 'Pending') {
                  rows.push(["Outstanding", `\u20B1${outstanding.toLocaleString()}`]);
                }
                rows.push(
                  ["Payment",         selected.paymentMethod],
                  ["Status",          selected.status],
                );
                return rows.map(([label, val]) => (
                  <div key={label} className="flex justify-between gap-4">
                    <span className="text-slate-600">{label}</span>
                    <span className={[
                      "text-right tabular-nums",
                      label === "Outstanding"
                        ? "font-semibold text-sky-700"
                        : label === "Grand Total"
                          ? "font-semibold"
                          : "font-medium",
                    ].join(" ")}>{val}</span>
                  </div>
                ));
              })()}
              {selected.promoCode && Number(selected.discount) > 0 && (
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">Promo</span>
                  <span className="font-medium text-green-600">{selected.promoCode} (-{"\u20B1"}{Number(selected.discount).toLocaleString()})</span>
                </div>
              )}
              {selected.fullyPaid && (
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">Payment Status</span>
                  <span className="font-medium text-green-600"><i className="fas fa-check-circle mr-1"></i>Fully Paid</span>
                </div>
              )}
              {renderSpecialRequests(selected.specialRequests)}
            </div>
            <div className="px-6 pb-6 flex flex-wrap gap-2 justify-end">
              {["Confirmed", "Checked In", "Completed"].includes(selected.status) && (
                <button onClick={() => handleDownloadReceipt(selected)}
                  disabled={downloadingId === selected.bookingId}
                  type="button"
                  className="px-4 py-2.5 min-h-11 bg-sky-100 text-sky-700 rounded-xl text-sm hover:bg-sky-200 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500">
                  {downloadingId === selected.bookingId
                    ? <><i className="fas fa-spinner fa-spin mr-1" aria-hidden="true"></i>Downloading...</>
                    : <><i className="fas fa-file-pdf mr-1" aria-hidden="true"></i>Download Confirmation</>}
                </button>
              )}
              <Link to="/dashboard/bookings"
                onClick={() => setSelected(null)}
                className="px-4 py-2.5 min-h-11 inline-flex items-center bg-sky-600 text-white rounded-xl text-sm hover:bg-sky-700 font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 focus-visible:ring-offset-2">
                <i className="fas fa-list mr-1" aria-hidden="true"></i>View All Bookings
              </Link>
              <button onClick={() => setSelected(null)}
                type="button"
                className="px-4 py-2.5 min-h-11 border border-slate-200 rounded-xl text-sm text-slate-700 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500">
                Close
              </button>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}
