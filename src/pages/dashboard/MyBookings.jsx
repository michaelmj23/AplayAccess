// src/pages/dashboard/MyBookings.jsx
import { useEffect, useRef, useState, useMemo } from "react";
import { Link, useSearchParams, useNavigate } from "react-router-dom";
import { getBookings, cancelBooking, downloadReceipt, rescheduleBooking } from "../../lib/bookingApi.js";
import { submitReview, updateReview } from "../../lib/reviewApi.js";
import { api } from "../../lib/api.js";
import Modal from "../../components/modals/Modal.jsx";
import BookingModal from "../../components/modals/BookingModal.jsx";
import RescheduleModal from "../../components/modals/RescheduleModal.jsx";
import { getResortRooms } from "../../lib/resortApi.js";
import { RESORT_ID } from "../../lib/config.js";
import Toast, { useToast } from "../../components/ui/Toast";
import { Helmet } from "react-helmet-async";
import { fmtDateTime } from "../../lib/format";

// 10-minute post-payment grace window. The guest can make unlimited
// corrections during this window without burning their one allowed
// change and without the 24-hour prep-time rule. Mirrors the
// $inGraceWindow calculation in Api\BookingController::reschedule.
const GRACE_WINDOW_MS = 10 * 60 * 1000;
function graceMsLeft(b) {
  if (!b?.paidAt) return 0;
  const paidAtMs = new Date(b.paidAt).getTime();
  if (Number.isNaN(paidAtMs)) return 0;
  return Math.max(0, paidAtMs + GRACE_WINDOW_MS - Date.now());
}
function isInGraceWindow(b) {
  return graceMsLeft(b) > 0;
}

// Whether the Change button should appear at all on this row. Hides
// only for rows where "change booking" is nonsensical — not Confirmed
// yet (Pending needs Continue Payment, Checked In/Completed/Cancelled
// are past that stage) or no money collected (unpaid online draft).
// Everything else renders the button; if the action isn't currently
// allowed, rescheduleBlockedReason() returns a string explaining why
// and the button is disabled with a tooltip instead of hidden. Keeps
// the surface predictable so guests don't wonder "where did the
// Change button go?"
function showsReschedule(b) {
  if (!b || b.status !== "Confirmed") return false;
  if (Number(b.paidAmount ?? 0) <= 0) return false;
  return true;
}

// If reschedule can't proceed right now, return a short user-facing
// explanation. Null means "go ahead, it's clickable." Mirrors the
// backend gates in Api\BookingController::reschedule — if the
// backend adds a new refusal, surface it here too so the UI matches.
function rescheduleBlockedReason(b) {
  if (!b) return null;
  // Walk-in / counter payment — not self-serve. We rely on the
  // backend-computed `paidOnline` flag (true when there's a Xendit
  // invoice id or a legacy 'Online' payment_method). Don't infer
  // from `paymentMethod` alone — after Xendit confirms, the backend
  // overwrites 'Online' with the channel label ('GCash' / 'Maya' /
  // 'Card'), so a plain string check would wrongly reject online guests.
  if (b.paidOnline === false) {
    return "This booking was paid at the counter — please contact the resort to change it.";
  }
  const inGrace = isInGraceWindow(b);
  // Prefer the reservation-level sum so multi-room sibling rows share
  // one budget (3 changes total across the group inside grace, 1
  // outside). Fallback to per-booking count for legacy payloads that
  // don't carry reservationRescheduleCount yet.
  const count = Number(b.reservationRescheduleCount ?? b.rescheduleCount ?? 0);
  const ceiling = inGrace ? 3 : 1;
  const isGroup = Number(b.reservationRescheduleCount ?? 0) > Number(b.rescheduleCount ?? 0)
    || (Array.isArray(b.groupSiblings) && b.groupSiblings.length > 0);
  if (count >= ceiling) {
    return inGrace
      ? (isGroup
          ? "This group booking has used all 3 quick changes in the grace window. Contact the resort for further changes."
          : "You've used all 3 quick changes in the grace window. Contact the resort for further changes.")
      : (isGroup
          ? "This group booking has already been changed once. Contact the resort for further changes."
          : "You've already changed this booking once. Contact the resort for further changes.");
  }
  if (!b.checkIn) return "Check-in date missing — please contact the resort.";
  const ci = new Date(String(b.checkIn).replace(" ", "T"));
  if (Number.isNaN(ci.getTime())) return "Check-in date couldn't be read.";
  // Lead-time rule applies OUTSIDE the grace window only. Inside grace,
  // the per-slot cutoff in the RescheduleModal is the authoritative
  // same-day gate (matches the backend).
  if (!inGrace) {
    const cutoff = new Date();
    cutoff.setHours(cutoff.getHours() + 24);
    if (ci <= cutoff) {
      return "Changes close 24 hours before check-in. Contact the resort for urgent changes.";
    }
  }
  return null;
}

// Map a MyBookings row (list shape) to the resumeBooking prop shape
// that BookingModal expects. Centralised so row-click + action button
// + entry-point auto-resume stay in sync.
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
    resId:            b.id,                // display string APL-...
    roomName:         b.roomType,
    bookingType:      b.bookingType,
    bookingTypeLabel: typeLabels[b.bookingType] ?? null,
    checkIn:          b.checkIn ? fmtDateTime(b.checkIn) : null,
    checkOut:         b.checkOut ? fmtDateTime(b.checkOut) : null,
    guests:           b.guests ?? 1,
    total:            Number(b.total ?? 0),
    reservationFee:   Number(b.reservationFee ?? 0),
    payFull:          false,                // match original reservation-only default
    guestToken:       null,                 // MyBookings is authed-only
  };
}

// ─── Gate entrance fee helper ────────────────────────────────────────────────
// Matches Setting::pricing() defaults on the backend. Used to show an
// estimate BEFORE check-in (when entrance_fee on the row is still 0
// because staff hasn't collected it yet). Prevents the "Fully Paid →
// surprise at the gate" complaint.
const ENTRANCE_RATE_FALLBACK = { day: 50, night: 80, '24hr': 100, '24hr-pm': 100 };

function effectiveEntrance(b, rates = ENTRANCE_RATE_FALLBACK) {
  const stored = Number(b?.entranceFee ?? 0);
  if (stored > 0) return stored;
  // Multi-room sibling guard: entrance fee lands on the LEAD sibling
  // only in a group reservation (see WalkInController + checkIn-
  // Reservation). Non-lead siblings carry stored entrance_fee = 0 on
  // purpose. Without this guard the per-row fallback mints a phantom
  // entrance on every sibling row, showing a Fully-Paid guest as
  // owing money on the sibling display.
  if (Number(b?.groupSize ?? 1) > 1) return 0;
  const rate = rates[b?.bookingType ?? 'day'] ?? 50;
  return Number(b?.guests ?? 1) * rate;
}

// True when staff has finalised the entrance fee (check-in has happened
// or the booking is completed). Before that, any entrance figure shown
// is an estimate that will scale with real arrival count.
function entranceIsFinal(b) {
  return Number(b?.entranceFee ?? 0) > 0
    || b?.status === 'Checked In'
    || b?.status === 'Completed';
}

// ─── Special requests formatter ───────────────────────────────────────────────
function renderSpecialRequests(text) {
  if (!text) return null;
  const parts = text.split(/,\s*(?=(?:Walk-in|Phone|Type|Email|Name)\s*:)/i);
  const parsed = parts.length > 1
    ? parts.map(p => { const [k, ...v] = p.split(':'); return [k.trim(), v.join(':').trim()]; })
    : null;
  const icons = { 'walk-in': 'fa-user', phone: 'fa-phone', email: 'fa-envelope', type: 'fa-clock' };
  return (
    <div className="pt-3 border-t border-slate-200">
      <p className="text-xs font-medium text-slate-600 uppercase tracking-wider mb-2">
        {parsed ? "Walk-in Details" : "Special Requests"}
      </p>
      {parsed ? (
        <div className="space-y-2 bg-slate-50 rounded-lg p-3">
          {parsed.map(([key, val]) => (
            <div key={key} className="flex items-start gap-2">
              <i className={`fas ${icons[key.toLowerCase()] || 'fa-info-circle'} text-slate-400 w-4 text-center text-xs mt-0.5`} />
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

// ─── Status helpers ──────────────────────────────────────────────────────────
// No client-side "Expired" concept: the backend stale-Pending sweep is
// the single source of truth. While a booking reads status=Pending, the
// guest can still complete payment (even if the PayMongo session was
// closed) via the Continue Payment action. Once the sweep fires (15 min
// after creation), the backend flips the row to Cancelled and we render
// Cancelled. No flag-racing on the client.
const STATUS_STYLES = {
  Pending:      "text-amber-800 bg-amber-100",
  Confirmed:    "text-sky-700 bg-sky-100",
  "Checked In": "text-violet-700 bg-violet-100",
  Completed:    "text-emerald-700 bg-emerald-100",
  Cancelled:    "text-rose-700 bg-rose-100",
};

function statusPill(status) {
  const colors = STATUS_STYLES[status] || "text-slate-700 bg-slate-100";
  return `inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium ${colors}`;
}

function StatusLabel({ booking }) {
  const icons = {
    Pending: "fa-clock", Confirmed: "fa-check-circle", "Checked In": "fa-door-open",
    Completed: "fa-flag-checkered", Cancelled: "fa-ban",
  };
  return (
    <span className={statusPill(booking.status)}>
      {icons[booking.status] && <i className={`fas ${icons[booking.status]} text-[10px]`} />}
      {booking.status}
    </span>
  );
}

// ─── Star rating picker ───────────────────────────────────────────────────────
function StarRating({ value, onChange }) {
  const [hovered, setHovered] = useState(0);
  return (
    <div className="flex gap-1">
      {[1, 2, 3, 4, 5].map((star) => (
        <button key={star} type="button"
          onMouseEnter={() => setHovered(star)} onMouseLeave={() => setHovered(0)}
          onClick={() => onChange(star)} aria-label={`Rate ${star} star${star > 1 ? 's' : ''}`} className="text-2xl leading-none focus:outline-none focus:ring-2 focus:ring-brand/50">
          <i className={`fas fa-star ${(hovered || value) >= star ? "text-amber-400" : "text-slate-300"}`} />
        </button>
      ))}
    </div>
  );
}

// ─── Filter tabs ──────────────────────────────────────────────────────────────
const FILTERS = [
  { key: "all",        label: "All" },
  { key: "Pending",    label: "Pending",    icon: "fa-clock" },
  { key: "Confirmed",  label: "Confirmed",  icon: "fa-check-circle" },
  { key: "Checked In", label: "Checked In", icon: "fa-door-open" },
  { key: "Completed",  label: "Completed",  icon: "fa-flag-checkered" },
  { key: "Cancelled",  label: "Cancelled",  icon: "fa-ban" },
];

// ─── Cancel confirm modal ─────────────────────────────────────────────────────
function CancelModalContent({ booking, onClose, onConfirmed }) {
  const [error, setError] = useState("");

  // What's actually at stake = whatever the guest has paid so far.
  // Backend `cancel()` only flips status; it issues no refund (Terms §4:
  // "reservation deposits are non-refundable"). Showing the stored
  // reservation_fee guess would be wrong whenever the guest paid full
  // (promo / 100% slot) or when a per-slot pct differs from the legacy
  // global 20%.
  const paid = Number(booking.paidAmount ?? 0);
  const forfeit = paid;
  const hasPaid = forfeit > 0;

  // The actual API call doesn't fire here any more — the parent
  // optimistically marks the booking Cancelled, fans a 15s Undo
  // toast, and only hits the backend if the user doesn't take it
  // back. This modal just signals intent + closes.
  function handleConfirm() {
    setError("");
    onConfirmed(booking.bookingId);
    onClose();
  }

  return (
    <>
      <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
        <div className="flex items-center gap-3">
          <span className="w-9 h-9 rounded-lg bg-rose-100 flex items-center justify-center">
            <i className="fas fa-ban text-rose-600 text-sm" />
          </span>
          <h3 className="text-lg font-bold text-slate-900">Cancel Booking</h3>
        </div>
        <button onClick={onClose} className="w-11 h-11 inline-flex items-center justify-center rounded-md text-slate-500 hover:text-slate-700 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500"><i className="fas fa-times" /></button>
      </div>
      <div className="p-5 space-y-4">
        <p className="text-sm text-slate-700">
          Are you sure you want to cancel booking{" "}
          <span className="font-semibold text-slate-900">{booking.id}</span>?
        </p>
        <div className="bg-amber-50 border-l-4 border-amber-400 p-3 text-sm text-amber-800 space-y-1">
          {hasPaid ? (
            <p>
              You've paid <span className="font-semibold">₱{forfeit.toLocaleString()}</span> on this booking.
              Per our cancellation policy, this amount is{" "}
              <span className="font-semibold">non-refundable</span>.
            </p>
          ) : (
            <p>
              Nothing has been paid yet on this booking, so there's nothing to forfeit — cancelling
              simply releases the slot.
            </p>
          )}
          <p className="text-xs text-amber-700">
            If you skip without cancelling, the booking is marked No-Show and the same amount is
            forfeited.{" "}
            <Link to="/terms#cancellation-forfeiture" target="_blank" rel="noopener noreferrer"
              className="underline underline-offset-2 hover:text-amber-900">Full policy</Link>.
          </p>
        </div>
        {error && (
          <div className="rounded-md bg-rose-50 border border-rose-200 px-3 py-2 text-sm text-rose-700">{error}</div>
        )}
        <p className="text-[11px] text-slate-500">
          You'll have 15 seconds to undo this from the toast that appears.
        </p>
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose}
            className="px-4 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-sm text-slate-700">
            Keep Booking
          </button>
          <button type="button" onClick={handleConfirm}
            className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-sm font-medium">
            Yes, Cancel
          </button>
        </div>
      </div>
    </>
  );
}

// ─── Review modal ─────────────────────────────────────────────────────────────
function ReviewModalContent({ booking, onClose, onSubmitted }) {
  // Edit mode is driven by the booking already having a `review`
  // whose server-recorded createdAt is still inside the 5-minute
  // edit window. The modal prefills from the existing review and
  // swaps POST for PATCH on submit. Outside the window, the Edit
  // Review button that opens this modal is hidden upstream, so
  // this code path never fires stale.
  const editing = !!booking?.review?.id;
  const [rating, setRating]   = useState(editing ? Number(booking.review.rating) || 0 : 0);
  const [comment, setComment] = useState(editing ? (booking.review.comment ?? "") : "");
  const [saving, setSaving]   = useState(false);
  const [error, setError]     = useState("");
  const [success, setSuccess] = useState(false);

  const hasDraft = editing
    ? (rating !== Number(booking.review.rating) || comment !== (booking.review.comment ?? ""))
    : (rating > 0 || !!comment.trim());
  function guardedClose() { if (hasDraft && !confirm(editing ? "Discard your changes?" : "Discard your review?")) return; onClose?.(); }

  async function handleSubmit(e) {
    e.preventDefault();
    if (!rating) { setError("Please select a star rating."); return; }
    setError("");
    setSaving(true);
    try {
      let saved;
      if (editing) {
        const res = await updateReview(booking.review.id, { rating, comment });
        saved = { id: booking.review.id, ...res?.data, rating, comment };
      } else {
        // Capture the server-assigned id + createdAt from the create
        // response. Without this the parent falls back to id=undefined
        // and the "Edit review" PATCH call fires against
        // /api/reviews/undefined and 404s within the same session —
        // only a refresh (which re-fetches review.id via getBookings)
        // would recover. Pull id directly from the response, and a
        // best-effort createdAt so the 5-min window ticker matches
        // what the backend will enforce.
        const res = await submitReview({ booking_id: booking.bookingId, rating, comment });
        saved = {
          id:        res?.data?.id,
          createdAt: res?.data?.created_at,
          rating,
          comment,
        };
      }
      onSubmitted(booking.bookingId, saved, editing);
      setSuccess(true);
      setTimeout(onClose, 2500);
    } catch (err) {
      setError(
        err?.response?.data?.message ||
        Object.values(err?.response?.data?.errors || {})?.[0]?.[0] ||
        (editing ? "Failed to update review. Please try again." : "Failed to submit review. Please try again.")
      );
    } finally {
      setSaving(false);
    }
  }

  if (success) {
    return (
      <div className="p-8 text-center">
        <div className="w-16 h-16 rounded-full bg-emerald-100 flex items-center justify-center mx-auto mb-4">
          <i className="fas fa-check text-emerald-600 text-2xl" />
        </div>
        <h3 className="text-xl font-bold text-slate-900 mb-2">{editing ? "Review Updated!" : "Review Submitted!"}</h3>
        <p className="text-slate-500 text-sm mb-1">
          Thank you for your {rating}<i className="fas fa-star text-amber-400 mx-0.5" /> rating on <span className="font-medium">{booking.roomType}</span>.
        </p>
        <p className="text-slate-600 text-xs">{editing ? "Your update will appear shortly." : "Your review is pending approval and will appear shortly."}</p>
      </div>
    );
  }

  return (
    <>
      <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
        <div className="flex items-center gap-3">
          <span className="w-9 h-9 rounded-lg bg-amber-100 flex items-center justify-center">
            <i className="fas fa-star text-amber-600 text-sm" />
          </span>
          <h3 className="text-lg font-bold text-slate-900">{editing ? "Edit Your Review" : "Write a Review"}</h3>
        </div>
        <button onClick={guardedClose} className="w-11 h-11 inline-flex items-center justify-center rounded-md text-slate-500 hover:text-slate-700 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500"><i className="fas fa-times" /></button>
      </div>
      <form onSubmit={handleSubmit} className="p-5 space-y-4">
        <p className="text-sm text-slate-600">
          Reviewing: <span className="font-medium">{booking.roomType}</span>
          <br />
          <span className="text-slate-600">{fmtDateTime(booking.checkIn)} – {fmtDateTime(booking.checkOut)}</span>
        </p>

        {error && (
          <div className="rounded-md bg-rose-50 border border-rose-200 px-3 py-2 text-sm text-rose-700">{error}</div>
        )}

        <div>
          <label className="block text-sm font-medium text-slate-700 mb-2">Your Rating</label>
          <StarRating value={rating} onChange={setRating} />
          {rating > 0 && (
            <p className="mt-1 text-xs text-slate-500">
              {["", "Poor", "Fair", "Good", "Very Good", "Excellent"][rating]}
            </p>
          )}
        </div>

        <div>
          <label className="block text-sm font-medium text-slate-700 mb-1">Comment (optional)</label>
          <textarea rows={3} value={comment} onChange={(e) => setComment(e.target.value)}
            placeholder="Share your experience..."
            className="w-full px-4 py-2 border border-slate-300 rounded-xl focus:ring-sky-500 focus:border-sky-500 text-sm" />
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={guardedClose}
            className="px-4 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-sm text-slate-700">Cancel</button>
          <button type="submit" disabled={saving}
            className="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-700 disabled:opacity-60 text-white text-sm font-medium">
            {saving ? (editing ? "Saving..." : "Submitting...") : (editing ? "Save Changes" : "Submit Review")}
          </button>
        </div>
      </form>
    </>
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────
export default function MyBookings() {
  const [toast, showToast, clearToast, toastType, toastAction] = useToast();

  const [items, setItems]           = useState([]);
  const [loading, setLoading]       = useState(true);
  const [loadError, setLoadError]   = useState("");
  const [filter, setFilter]         = useState("all");
  const [reviewing, setReviewing]   = useState(null);
  const [cancelling, setCancelling] = useState(null);
  const [rescheduling, setRescheduling] = useState(null);
  const [selected, setSelected]     = useState(null);
  // Resume-payment flow — set when the user clicks a Pending row or
  // the Continue Payment action button. Feeds BookingModal's
  // resumeBooking prop. Null means the modal is closed.
  const [resuming, setResuming]     = useState(null);
  const [rebooking, setRebooking]   = useState(null); // booking shape passed to BookingModal as rebookFrom
  const [roomsCatalog, setRoomsCatalog] = useState([]);
  const [searchParams] = useSearchParams();
  const navigate       = useNavigate();
  const [checkingIn, setCheckingIn]     = useState(false);
  const [downloadingId, setDownloadingId] = useState(null);

  function load() {
    setLoading(true);
    setLoadError("");
    getBookings()
      .then(setItems)
      .catch(() => setLoadError("Failed to load bookings."))
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    load();
    // Room catalog, cached once. Needed by BookingModal for the rebook
    // flow (resume mode passes rooms={[]} because the room is locked
    // server-side; rebook needs the full picker so the guest can swap).
    getResortRooms(RESORT_ID)
      .then(data => setRoomsCatalog((data ?? []).map(r => ({
        id:                    r?.id ?? null,
        name:                  r?.name ?? "Room",
        image:                 r?.image ?? null,
        day_rate:              Number(r?.day_rate ?? 0),
        overnight_rate:        Number(r?.overnight_rate ?? 0),
        rate_24hr:             Number(r?.rate_24hr ?? 0),
        capacity_label:        r?.capacity_label ?? "",
        quantity:              Number(r?.quantity ?? 1),
        allowed_booking_types: r?.allowed_booking_types ?? null,
        attached_addons:       r?.attached_addons ?? [],
        category:              r?.category ?? "",
      }))))
      .catch(() => {});
  }, []);

  // Deep-link auto-resume — PendingPaymentBanner navigates here with
  // /dashboard/bookings?resume=<bookingId> when the guest closed the
  // PayMongo window mid-payment. We wait for items to load, find the
  // matching Pending row, open BookingModal in resume mode, and strip
  // the query param so a page refresh doesn't re-trigger the modal.
  useEffect(() => {
    const resumeId = searchParams.get('resume');
    if (!resumeId || loading) return;
    const booking = items.find(b => String(b.bookingId) === String(resumeId));
    if (booking && booking.status === 'Pending') {
      setResuming(toResumeBooking(booking));
    }
    navigate('/dashboard/bookings', { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, loading]);

  // Poll every 5s while any booking is in an active state
  const itemsRef = useRef(items);
  itemsRef.current = items; // sync ref without extra effect
  useEffect(() => {
    const ACTIVE = ["Pending", "Confirmed", "Checked In"];
    let active = true;
    const id = setInterval(() => {
      if (!itemsRef.current.some(b => ACTIVE.includes(b.status))) return;
      getBookings().then(fresh => {
        if (!active) return;
        // Preserve optimistic cancels that haven't hit the server
        // yet. Without this merge, the poll overwrites the locally-
        // set Cancelled status back to the backend's still-Pending
        // state, the Undo toast becomes orphaned, and the user may
        // click Cancel again on the re-appearing Pending row —
        // creating a loop of 15s cancel-with-undo timers racing to
        // fire against the backend.
        const pending = pendingCancelsRef.current;
        if (pending && pending.size > 0) {
          fresh = fresh.map(b => pending.has(b.bookingId) ? { ...b, status: "Cancelled" } : b);
        }
        setItems(fresh);
      }).catch(() => {});
    }, 5000);
    return () => { active = false; clearInterval(id); };
  }, []);

  // Filtered items
  const filtered = useMemo(() => {
    if (filter === "all") return items;
    return items.filter(b => b.status === filter);
  }, [items, filter]);

  // Filter counts
  const counts = useMemo(() => {
    const c = { all: items.length };
    FILTERS.forEach(f => {
      if (f.key !== "all") c[f.key] = items.filter(b => b.status === f.key).length;
    });
    return c;
  }, [items]);

  async function handleCheckIn(b) {
    setCheckingIn(true);
    try {
      await api.post(`/api/bookings/${b.bookingId}/checkin`);
      setItems(prev => prev.map(x => x.bookingId === b.bookingId ? { ...x, status: "Checked In" } : x));
      setSelected(prev => prev ? { ...prev, status: "Checked In" } : null);
      showToast('Checked in — enjoy your stay!', 'success');
    } catch (err) {
      // Surface the backend's specific guard message (e.g. "You can
      // only check in on or after your arrival date." or "Only fully
      // paid bookings can self check-in."). Silent catch was hiding
      // real errors from the guest, making the button feel broken.
      const msg = err?.response?.data?.message || 'Could not check in. Please try again.';
      showToast(msg, 'error');
    } finally {
      setCheckingIn(false);
    }
  }

  // Mirrors the backend's self-check-in date guard
  // (Api\BookingController::checkIn): the booking's arrival date
  // must be today or earlier. Local date comparison so a guest
  // whose phone clock is at 23:59 on the eve still can't check in
  // for tomorrow.
  function canCheckInToday(checkInRaw) {
    if (!checkInRaw) return false;
    try {
      const ci = new Date(String(checkInRaw).replace(' ', 'T'));
      if (Number.isNaN(ci.getTime())) return false;
      const ciDay = new Date(ci.getFullYear(), ci.getMonth(), ci.getDate());
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      return ciDay.getTime() <= today.getTime();
    } catch {
      return false;
    }
  }

  // ─── Undo-aware cancel ────────────────────────────────────────────
  // The CancelModal only signals intent now — the real API call
  // fires here after a 15-second Undo window. Flow:
  //   1. Save the row's prior status in a ref so Undo can restore it
  //      without a refetch round-trip.
  //   2. Flip the row to Cancelled in local state (optimistic).
  //   3. Schedule the real `cancelBooking` POST for 15s later.
  //   4. If the toast's Undo action fires first, clear the timer and
  //      put the saved status back.
  //   5. If the window expires, hit the backend; on failure we have
  //      no original state to roll back to (the user already saw
  //      "cancelled" for 15s), so we refetch + surface an error.
  const pendingCancelsRef = useRef(new Map()); // bookingId → { timerId, prevStatus }

  function handleCancelConfirmed(bookingId) {
    const prev = items.find(b => b.bookingId === bookingId);
    if (!prev) return;

    // If a previous Undo window is still open for this booking,
    // cancel its timer so we don't fire two API calls for one click.
    const existing = pendingCancelsRef.current.get(bookingId);
    if (existing?.timerId) clearTimeout(existing.timerId);

    setItems(list => list.map(b => b.bookingId === bookingId ? { ...b, status: "Cancelled" } : b));

    const timerId = setTimeout(async () => {
      pendingCancelsRef.current.delete(bookingId);
      try {
        await cancelBooking(bookingId);
      } catch (err) {
        // Backend refused the cancel — resync from truth and tell
        // the user. Common cause: slot already moved to Checked In
        // by staff in the meantime.
        showToast(
          err?.response?.data?.message || "We couldn't cancel this booking. It may no longer be cancellable.",
          "error"
        );
        load();
      }
    }, 15000);

    pendingCancelsRef.current.set(bookingId, { timerId, prevStatus: prev.status });

    showToast(
      "Booking cancelled — tap Undo to keep it.",
      "info",
      {
        label: "Undo",
        onClick: () => {
          const entry = pendingCancelsRef.current.get(bookingId);
          if (!entry) return; // timer already fired
          clearTimeout(entry.timerId);
          pendingCancelsRef.current.delete(bookingId);
          setItems(list => list.map(b => b.bookingId === bookingId ? { ...b, status: entry.prevStatus } : b));
          showToast("Cancellation undone — your booking is kept.", "success");
        },
      },
      15000
    );
  }

  // Fire any pending cancel immediately on unmount so a guest who
  // navigates away mid-undo-window doesn't leave state inconsistent
  // with the server. Also clears timers so we don't double-fire.
  useEffect(() => () => {
    for (const { timerId } of pendingCancelsRef.current.values()) {
      clearTimeout(timerId);
    }
    const toFlush = Array.from(pendingCancelsRef.current.keys());
    pendingCancelsRef.current.clear();
    for (const id of toFlush) {
      cancelBooking(id).catch(() => {});
    }
  }, []);

  // Tab close / page reload flush. Without this, closing the browser
  // tab inside the 15s undo window kills the setTimeout before the
  // POST fires — the guest sees "Cancelled" locally, walks away, and
  // the server still has the booking in its old status. fetch with
  // keepalive: true lets the request survive page teardown; we pull
  // the XSRF cookie manually because the axios interceptor only runs
  // in the live page lifecycle. beforeunload is also a reliable last
  // chance to flush — React's unmount cleanup runs on route change
  // but NOT on tab close, so we need both paths.
  useEffect(() => {
    const flush = (ev) => {
      if (pendingCancelsRef.current.size === 0) return;
      // pagehide fires on iOS/Safari every time the user switches
      // tabs or apps — not just on real teardown. When the page is
      // merely being frozen into the back-forward cache, event.persisted
      // is true, which means the page is coming back shortly. Flushing
      // then kills the Undo opportunity and leaves a phantom Undo
      // button in the toast (ref empty → click is a no-op). Only
      // flush on genuine termination.
      if (ev && ev.type === 'pagehide' && ev.persisted) return;

      const match = document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/);
      const xsrf  = match ? decodeURIComponent(match[1]) : '';
      const base  = api.defaults.baseURL || '';
      for (const id of pendingCancelsRef.current.keys()) {
        try {
          fetch(`${base}/api/bookings/${id}/cancel`, {
            method:      'PATCH',
            credentials: 'include',
            keepalive:   true,
            headers: {
              'X-XSRF-TOKEN':     xsrf,
              'Accept':           'application/json',
              'X-Requested-With': 'XMLHttpRequest',
            },
          });
        } catch { /* best-effort — nothing we can do if the browser rejects */ }
      }
      pendingCancelsRef.current.clear();
    };
    window.addEventListener('beforeunload', flush);
    window.addEventListener('pagehide',     flush); // Safari / iOS
    return () => {
      window.removeEventListener('beforeunload', flush);
      window.removeEventListener('pagehide',     flush);
    };
  }, []);

  // Review edit window ticker. canEditReview is a pure time check
  // against review.createdAt; without a periodic re-render React
  // never recomputes it after the initial paint, so a guest who
  // leaves this page open past the 5-minute window still sees
  // "Edit review" (clicking then 422s with a readable message, but
  // the UI is misleading). Tick every 30s while at least one row
  // has a review inside (or close to) the window, otherwise stay
  // idle so we don't burn cycles indefinitely.
  const [, forceTick] = useState(0);
  useEffect(() => {
    const hasActiveWindow = items.some(b => {
      const r = b?.review;
      if (!r?.createdAt) return false;
      const ageMs = Date.now() - new Date(r.createdAt).getTime();
      // 6 minutes covers the 5-minute window plus a buffer so the
      // last tick lands after the window closes and flips the UI.
      return ageMs >= 0 && ageMs < 6 * 60 * 1000;
    });
    if (!hasActiveWindow) return;
    const id = setInterval(() => forceTick(t => t + 1), 30 * 1000);
    return () => clearInterval(id);
  }, [items]);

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
      showToast('Failed to download confirmation. Please try again.', 'error');
    } finally {
      setDownloadingId(null);
    }
  }

  function handleReviewSubmitted(bookingId, review, wasEdit) {
    // On initial submit the modal passes the server-assigned id +
    // created_at so the Edit button inside the 5-min window hits the
    // correct PATCH URL. On edit, id is the existing one and
    // created_at stays frozen on the original (the server measures
    // the window from first submission, so we don't rewrite it).
    setItems(prev => prev.map(b => b.bookingId === bookingId
      ? {
          ...b,
          hasReview: true,
          review: {
            ...(b.review ?? {}),
            ...review,
            id:        b.review?.id        ?? review.id,
            createdAt: wasEdit
              ? (b.review?.createdAt ?? null)
              : (review.createdAt ?? new Date().toISOString()),
          },
        }
      : b));
    showToast(wasEdit ? "Review updated." : "Review submitted! Thank you.", "success");
  }

  // Review edit window — 5 minutes from createdAt. Mirrors the
  // backend gate in ReviewController::update; the button only shows
  // when both the id and createdAt are present (so a Pre-PATCH-API
  // deploy's cached row doesn't flash an edit CTA that will 422 at
  // the first click). Returns a boolean; MyBookings re-renders on
  // state changes so this re-evaluates when the toast appears.
  const REVIEW_EDIT_WINDOW_MS = 5 * 60 * 1000;
  function canEditReview(b) {
    const r = b?.review;
    if (!r?.id || !r?.createdAt) return false;
    const created = new Date(r.createdAt).getTime();
    if (Number.isNaN(created)) return false;
    return (Date.now() - created) < REVIEW_EDIT_WINDOW_MS;
  }

  // ─── Loading skeleton ────────────────────────────────────────────────────────
  if (loading) {
    return (
      <div className="space-y-6">
        <Helmet><title>My Bookings — Aplaya Beach Resort</title></Helmet>
        {/* Header skeleton */}
        <div className="animate-pulse flex items-center gap-3">
          <div className="w-11 h-11 rounded-xl bg-slate-200" />
          <div className="space-y-2">
            <div className="h-6 bg-slate-200 rounded w-40" />
            <div className="h-3 bg-slate-100 rounded w-56" />
          </div>
        </div>
        {/* Filter pills skeleton */}
        <div className="flex gap-2 animate-pulse">
          {[60, 70, 80, 80, 80, 80].map((w, i) => (
            <div key={i} className="h-8 bg-slate-100 rounded-full" style={{ width: w }} />
          ))}
        </div>
        {/* Table skeleton */}
        <div className="rounded-xl border border-slate-200 bg-slate-50/50 overflow-hidden">
          <div className="bg-white px-6 py-3 flex gap-6 border-b border-slate-200">
            {[80, 100, 120, 60, 70, 70, 80].map((w, i) => (
              <div key={i} className="h-3 bg-slate-200 rounded animate-pulse" style={{ width: w }} />
            ))}
          </div>
          {[1, 2, 3].map(i => (
            <div key={i} className="px-6 py-4 flex gap-6 border-t border-slate-100 animate-pulse">
              <div className="h-4 bg-slate-200 rounded w-20" />
              <div className="h-4 bg-slate-200 rounded w-24" />
              <div className="h-4 bg-slate-100 rounded w-32" />
              <div className="h-4 bg-slate-100 rounded w-10" />
              <div className="h-4 bg-slate-200 rounded w-16" />
              <div className="h-5 bg-slate-200 rounded-full w-16" />
              <div className="h-4 bg-slate-100 rounded w-14" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  // ─── Render ──────────────────────────────────────────────────────────────────
  return (
    <div className="space-y-6">
      <Helmet><title>My Bookings — Aplaya Beach Resort</title></Helmet>
      <Toast message={toast} type={toastType} onClose={clearToast} action={toastAction} />

      {/* ── Page header with icon badge ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="w-11 h-11 rounded-xl bg-sky-100 flex items-center justify-center">
            <i className="fas fa-calendar-alt text-sky-600 text-lg" />
          </span>
          <div>
            <h1 className="text-2xl font-bold text-slate-900">My Bookings</h1>
            <p className="text-slate-500 text-sm">View and manage your reservations</p>
          </div>
        </div>
      </div>

      {/* ── Load error banner ── */}
      {loadError && (
        <div className="flex items-center gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3">
          <i className="fas fa-exclamation-circle text-rose-500" />
          <span className="text-sm text-rose-700 flex-1">{loadError}</span>
          <button onClick={load} className="text-sm font-medium text-rose-700 hover:text-rose-800 underline">Retry</button>
        </div>
      )}

      {/* ── Status filter tabs ── */}
      <div className="flex flex-wrap gap-2">
        {FILTERS.map(f => {
          const active = filter === f.key;
          const count = counts[f.key] || 0;
          return (
            <button key={f.key} onClick={() => setFilter(f.key)}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-sm font-medium transition-all
                ${active
                  ? "bg-sky-600 text-white shadow-sm"
                  : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}>
              {f.icon && <i className={`fas ${f.icon} text-[11px]`} />}
              {f.label}
              <span className={`ml-0.5 text-xs ${active ? "text-sky-200" : "text-slate-400"}`}>({count})</span>
            </button>
          );
        })}
      </div>

      {/* ── Table (desktop) ── */}
      {/* Dashboard shell constrains the content column to ~940 px on a
          1280 px viewport (max-w-7xl minus 250 px sidebar, 24 px gap,
          and 64 px side padding). Even at that width 7 tightly-padded
          columns ran out of room and clipped Status/Actions. Moved
          the breakpoint to `xl:` (≥1280 px viewport) and dropped cell
          padding to `px-3` so the columns that remain actually fit
          inside the content column. Below xl, the mobile card stack
          below renders — which reads cleaner on narrow desktops than
          a horizontally-scrolling table anyway. */}
      <div className="rounded-xl border border-slate-200 bg-slate-50/50 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 hidden xl:table">
            <thead className="bg-white">
              <tr>
                {["Booking ID", "Room Type", "Visit Slot", "Guests", "Total", "Status", "Actions"].map(h => (
                  <th key={h} className="px-2 py-3 text-left text-xs font-medium text-slate-500 uppercase tracking-wider">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="bg-white divide-y divide-slate-100">
              {filtered.map(b => {
                // Pending rows are entry points to resume-payment — clicking
                // anywhere on the row opens BookingModal in resume mode
                // instead of the read-only details drawer. Matches the
                // "click the pending booking to continue" UX.
                const onRowActivate = () => b.status === 'Pending'
                  ? setResuming(toResumeBooking(b))
                  : setSelected(b);
                return (
                <tr key={b.id} role="button" tabIndex={0}
                    onClick={onRowActivate}
                    onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onRowActivate(); }}}
                    className={`cursor-pointer hover:bg-slate-50 transition-colors ${b.status === 'Pending' ? 'bg-amber-50/30' : ''}`}>
                  <td className="px-2 py-4 whitespace-nowrap text-sm text-slate-900 font-medium">
                    <div className="flex flex-col gap-1">
                      <span>{b.id}</span>
                      {Number(b.groupSize ?? 1) > 1 && (
                        <span
                          className="inline-flex items-center gap-1 self-start px-1.5 py-0.5 rounded-full bg-sky-100 text-sky-800 text-[10px] font-semibold"
                          title={`Part of a ${b.groupSize}-room reservation${b.reservationResId ? ` (${b.reservationResId})` : ''}`}
                        >
                          <i className="fas fa-layer-group text-[9px]" aria-hidden="true"></i>
                          Group of {b.groupSize}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-2 py-4 whitespace-nowrap text-sm text-slate-700">
                    {b.roomType}
                    {b.unitLabel && (
                      <span className="ml-1.5 inline-flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700 uppercase tracking-wide align-middle">
                        <i className="fas fa-key text-[9px]" aria-hidden="true"></i>{b.unitLabel}
                      </span>
                    )}
                  </td>
                  <td className="px-2 py-4 text-sm text-slate-700 whitespace-nowrap">
                    <div>{fmtDateTime(b.checkIn)}</div>
                    <div className="text-slate-400 text-xs">→ {fmtDateTime(b.checkOut)}</div>
                  </td>
                  <td className="px-2 py-4 whitespace-nowrap text-sm text-slate-700">{b.guests}</td>
                  <td className="px-2 py-4 whitespace-nowrap text-sm text-slate-700">
                    {(() => {
                      // Pre-check-in, b.entranceFee = 0. Use effectiveEntrance
                      // so the grand total reflects the REAL all-in cost,
                      // not just the room. Mark the figure "est." so guests
                      // know it scales with actual arrivals.
                      const entrance    = effectiveEntrance(b);
                      const entranceFinal = entranceIsFinal(b);
                      const dmg          = Number(b.damagesTotal ?? 0);
                      const lateFee      = Number(b.lateFee ?? 0);
                      const grandTotal  = Number(b.total ?? 0) + entrance + dmg + lateFee;
                      const outstanding = Math.max(0, grandTotal - Number(b.paidAmount ?? 0));
                      return (
                        <>
                          <div className="font-medium">₱{grandTotal.toLocaleString()}</div>
                          {entrance > 0 && (
                            <div className="text-[11px] text-slate-400">
                              incl. ₱{entrance.toLocaleString()} entrance
                              {!entranceFinal && <span className="ml-1 text-amber-600">est.</span>}
                            </div>
                          )}
                          {dmg > 0 && (
                            <div className="text-[11px] text-rose-600">
                              incl. ₱{dmg.toLocaleString()} damages
                            </div>
                          )}
                          {outstanding > 0 && b.status !== 'Pending' && b.status !== 'Cancelled' && (
                            <div className="mt-0.5 inline-flex items-center gap-1 text-[11px] bg-sky-100 text-sky-700 px-1.5 py-0.5 rounded-full font-medium">
                              <i className="fas fa-circle-exclamation text-[10px]"></i>
                              ₱{outstanding.toLocaleString()} owed
                            </div>
                          )}
                          {b.promoCode && Number(b.discount) > 0 && (
                            <div className="mt-0.5 flex items-center gap-1">
                              <span className="inline-flex items-center gap-1 text-xs bg-emerald-100 text-emerald-700 px-1.5 py-0.5 rounded-full font-medium">
                                <i className="fas fa-tag text-[10px]" />{b.promoCode}
                              </span>
                              <span className="text-xs text-emerald-600 font-medium">-₱{Number(b.discount).toLocaleString()}</span>
                            </div>
                          )}
                        </>
                      );
                    })()}
                  </td>
                  <td className="px-2 py-4 whitespace-nowrap"><StatusLabel booking={b} /></td>
                  {/* Actions: tighter px-1.5 on the left (next-column gap
                      already gives visual separation) and px-1 on the
                      right so the final button hugs the table edge
                      instead of leaving ~12 px of dead padding that
                      clipped Rebook/PDF on narrow desktops. */}
                  <td className="pl-1.5 pr-1 py-3 text-sm" onClick={e => e.stopPropagation()}>
                    <div className="flex flex-wrap gap-1.5 justify-end">
                      {/* Pending bookings: primary action is Continue Payment
                          (same as clicking the row). Shown first so the CTA
                          is obvious in the actions column. */}
                      {b.status === "Pending" && (
                        <button onClick={() => setResuming(toResumeBooking(b))}
                          className="inline-flex items-center gap-1 text-[11px] bg-blue-600 text-white px-2 py-1 rounded-lg hover:bg-blue-700 font-semibold whitespace-nowrap">
                          <i className="fas fa-arrow-right-to-bracket text-[10px]" />Continue
                        </button>
                      )}
                      {/* Backend allows self-cancel for Pending + Confirmed;
                          blocks Checked In / Completed / Cancelled. Button
                          visibility mirrors that so the UI doesn't promise
                          an action the API will reject at submit time. */}
                      {(b.status === "Pending" || b.status === "Confirmed") && (
                        <button onClick={() => setCancelling(b)}
                          className="inline-flex items-center gap-1 text-[11px] bg-rose-100 text-rose-700 px-2 py-1 rounded-lg hover:bg-rose-200 whitespace-nowrap">
                          <i className="fas fa-ban text-[10px]" />Cancel
                        </button>
                      )}
                      {/* Self-reschedule / room transfer — Confirmed only,
                          paid online. Always rendered for showsReschedule(b)
                          rows; blocked cases (used all changes, too close
                          to check-in, counter-paid) render disabled with a
                          tooltip reason so guests understand the state
                          instead of hunting for a missing button. Inside
                          the 10-min post-payment grace window the button
                          is highlighted amber (3 free changes + 2h lead-
                          time floor). */}
                      {showsReschedule(b) && (() => {
                        const reason = rescheduleBlockedReason(b);
                        const inGrace = isInGraceWindow(b);
                        const blocked = !!reason;
                        return (
                          <button onClick={() => !blocked && setRescheduling(b)}
                            disabled={blocked}
                            title={reason || (inGrace
                              ? "You just booked — changes are free for the first 10 minutes."
                              : "Change your booking (one change allowed; at least 24 hours before check-in).")}
                            className={`inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-lg whitespace-nowrap ${
                              blocked
                                ? "bg-slate-100 text-slate-400 cursor-not-allowed"
                                : inGrace
                                  ? "bg-amber-100 text-amber-800 hover:bg-amber-200 ring-1 ring-amber-200"
                                  : "bg-sky-100 text-sky-700 hover:bg-sky-200"
                            }`}>
                            <i className="fas fa-calendar-pen text-[10px]" />
                            {inGrace && !blocked ? "Change (free)" : "Change"}
                          </button>
                        );
                      })()}
                      {b.status === "Completed" && !b.hasReview && (
                        <button onClick={() => setReviewing(b)}
                          className="inline-flex items-center gap-1 text-[11px] bg-amber-100 text-amber-700 px-2 py-1 rounded-lg hover:bg-amber-200 whitespace-nowrap">
                          <i className="fas fa-star text-[10px]" />Review
                        </button>
                      )}
                      {b.status === "Completed" && b.hasReview && canEditReview(b) && (
                        <button onClick={(e) => { e.stopPropagation(); setReviewing(b); }}
                          className="inline-flex items-center gap-1 text-[11px] bg-amber-100 text-amber-700 px-2 py-1 rounded-lg hover:bg-amber-200 whitespace-nowrap"
                          title="Edit your review — available for 5 minutes after submission.">
                          <i className="fas fa-pen text-[10px]" />Edit
                        </button>
                      )}
                      {b.status === "Completed" && b.hasReview && !canEditReview(b) && (
                        <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700 bg-emerald-100 px-2 py-1 rounded-lg whitespace-nowrap" title={b.review?.comment || ""}>
                          <i className="fas fa-star text-[10px]" />{b.review?.rating}/5
                        </span>
                      )}
                      {/* Book Again — Completed + Cancelled only. Opens
                          the booking modal prefilled with the prior
                          room / slot type / nights / addons. Date,
                          promo, guest count, special requests are
                          intentionally NOT carried so the guest treats
                          this as a fresh stay. */}
                      {(b.status === "Completed" || b.status === "Cancelled") && (
                        <button onClick={() => setRebooking(b)}
                          className="inline-flex items-center gap-1 text-[11px] bg-emerald-100 text-emerald-700 px-2 py-1 rounded-lg hover:bg-emerald-200 whitespace-nowrap">
                          <i className="fas fa-rotate-right text-[10px]" />Rebook
                        </button>
                      )}
                      {["Confirmed", "Checked In", "Completed"].includes(b.status) && (
                        <button onClick={() => handleDownloadReceipt(b)}
                          disabled={downloadingId === b.bookingId}
                          title="Download booking confirmation (PDF)"
                          aria-label={`Download booking confirmation for ${b.id}`}
                          className="inline-flex items-center gap-1 text-[11px] bg-sky-100 text-sky-700 px-2 py-1 rounded-lg hover:bg-sky-200 disabled:opacity-50 whitespace-nowrap">
                          {downloadingId === b.bookingId
                            ? <><i className="fas fa-spinner fa-spin text-[10px]" /><span>…</span></>
                            : <><i className="fas fa-file-pdf text-[10px]" /><span>PDF</span></>}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
                );
              })}
              {filtered.length === 0 && !loadError && (
                <tr>
                  <td colSpan={7} className="px-2 py-12 text-center">
                    <i className="fas fa-calendar-times text-slate-200 text-4xl mb-3 block" />
                    <p className="text-slate-600 text-sm">
                      {filter !== "all" ? `No ${filter.toLowerCase()} bookings.` : "No bookings found."}
                    </p>
                    {filter === "all" && (
                      <Link to="/dashboard?book=1" className="mt-2 inline-block text-xs text-sky-600 hover:underline font-medium">
                        <i className="fas fa-plus mr-1" />Book a stay
                      </Link>
                    )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* ── Mobile cards ── */}
        {/* Mobile card stack — same data + actions as the desktop
            table, restyled to match the card-stack pattern used in
            frontdesk Bookings / Billing / GuestRecords (rounded
            border, soft shadow, breathing room between cards).
            Pending rows get an amber accent border so guests can
            scan their action queue at a glance. */}
        <ul className="xl:hidden space-y-3 px-2 py-3">
          {filtered.length === 0 && !loadError && (
            <li className="px-5 py-12 text-center bg-white rounded-xl border border-slate-200">
              <i className="fas fa-calendar-times text-slate-200 text-4xl mb-3 block" />
              <p className="text-slate-400 text-sm">
                {filter !== "all" ? `No ${filter.toLowerCase()} bookings.` : "No bookings found."}
              </p>
              {filter === "all" && (
                <Link to="/dashboard?book=1" className="mt-2 inline-block text-xs text-sky-600 hover:underline font-medium">
                  <i className="fas fa-plus mr-1" />Book a stay
                </Link>
              )}
            </li>
          )}
          {filtered.map(b => {
            const onCardActivate = () => b.status === 'Pending'
              ? setResuming(toResumeBooking(b))
              : setSelected(b);
            const cardCls = [
              'bg-white p-4 rounded-xl border shadow-sm cursor-pointer hover:bg-slate-50 transition-colors space-y-3 focus:outline-none focus:ring-2 focus:ring-sky-400',
              b.status === 'Pending'
                ? 'border-l-4 border-l-amber-400 border-amber-100 bg-amber-50/30'
                : 'border-slate-200',
            ].join(' ');
            return (
            <li key={b.id}>
            <div role="button" tabIndex={0} onClick={onCardActivate}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onCardActivate(); }}}
              className={cardCls}>
              {/* Top row: ID + status */}
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 min-w-0 flex-wrap">
                  <span className="text-sm font-semibold text-slate-900">{b.id}</span>
                  {/* Group-of-N chip: this booking was created as part
                      of a multi-room reservation at the counter. Guest
                      sees one card per room (the account is attached to
                      each); the chip ties them together. */}
                  {Number(b.groupSize ?? 1) > 1 && (
                    <span
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-sky-100 text-sky-800 text-[10px] font-semibold"
                      title={`Part of a ${b.groupSize}-room reservation${b.reservationResId ? ` (${b.reservationResId})` : ''}`}
                    >
                      <i className="fas fa-layer-group text-[9px]" aria-hidden="true"></i>
                      Group of {b.groupSize}
                    </span>
                  )}
                </div>
                <StatusLabel booking={b} />
              </div>
              {/* Room + slot */}
              <div>
                <p className="text-sm font-medium text-slate-700 flex items-center gap-1.5 flex-wrap">
                  {b.roomType}
                  {b.unitLabel && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700 uppercase tracking-wide">
                      <i className="fas fa-key text-[9px]" aria-hidden="true"></i>{b.unitLabel}
                    </span>
                  )}
                </p>
                <p className="text-xs text-slate-600 mt-0.5">
                  {fmtDateTime(b.checkIn)} → {fmtDateTime(b.checkOut)}
                  {Number(b.nights ?? 1) > 1 && (
                    <span className="ml-1 text-amber-700 font-medium">
                      · {b.nights} nights
                    </span>
                  )}
                </p>
              </div>
              {/* Bottom: total + actions */}
              <div className="flex items-center justify-between">
                <div>
                  {(() => {
                    const entrance      = effectiveEntrance(b);
                    const entranceFinal = entranceIsFinal(b);
                    const dmg          = Number(b.damagesTotal ?? 0);
                    const lateFee      = Number(b.lateFee ?? 0);
                    const grandTotal    = Number(b.total ?? 0) + entrance + dmg + lateFee;
                    const outstanding   = Math.max(0, grandTotal - Number(b.paidAmount ?? 0));
                    return (
                      <>
                        <span className="text-sm font-semibold text-slate-900">₱{grandTotal.toLocaleString()}</span>
                        {entrance > 0 && (
                          <span className="ml-1 text-[11px] text-slate-400">
                            {entranceFinal ? '(incl. entrance)' : '(incl. est. entrance)'}
                          </span>
                        )}
                        {dmg > 0 && (
                          <span className="ml-1 text-[11px] text-rose-600">(incl. damages)</span>
                        )}
                        {b.promoCode && Number(b.discount) > 0 && (
                          <span className="ml-2 text-xs text-emerald-600 font-medium">-₱{Number(b.discount).toLocaleString()}</span>
                        )}
                        {outstanding > 0 && b.status !== 'Pending' && b.status !== 'Cancelled' && (
                          <div className="mt-0.5 inline-flex items-center gap-1 text-[11px] bg-sky-100 text-sky-700 px-1.5 py-0.5 rounded-full font-medium">
                            <i className="fas fa-circle-exclamation text-[10px]"></i>
                            ₱{outstanding.toLocaleString()} owed
                          </div>
                        )}
                      </>
                    );
                  })()}
                </div>
                <div className="flex gap-2" onClick={e => e.stopPropagation()}>
                  {b.status === "Pending" && (
                    <button onClick={() => setResuming(toResumeBooking(b))}
                      className="text-xs bg-blue-600 text-white px-2 py-1 rounded-lg font-semibold">
                      <i className="fas fa-arrow-right-to-bracket mr-1" />Continue
                    </button>
                  )}
                  {(b.status === "Pending" || b.status === "Confirmed") && (
                    <button onClick={() => setCancelling(b)} className="text-xs bg-rose-100 text-rose-700 px-2 py-1 rounded-lg">Cancel</button>
                  )}
                  {showsReschedule(b) && (() => {
                    const reason = rescheduleBlockedReason(b);
                    const inGrace = isInGraceWindow(b);
                    const blocked = !!reason;
                    return (
                      <button onClick={() => !blocked && setRescheduling(b)}
                        disabled={blocked}
                        title={reason || (inGrace
                          ? "You just booked — changes are free for the first 10 minutes."
                          : "Change your booking (one change allowed; at least 24 hours before check-in).")}
                        className={`text-xs px-2 py-1 rounded-lg ${
                          blocked
                            ? "bg-slate-100 text-slate-400 cursor-not-allowed"
                            : inGrace
                              ? "bg-amber-100 text-amber-800 ring-1 ring-amber-200"
                              : "bg-sky-100 text-sky-700"
                        }`}>
                        <i className="fas fa-calendar-pen mr-1" />
                        {inGrace && !blocked ? "Change (free)" : "Change"}
                      </button>
                    );
                  })()}
                  {b.status === "Completed" && !b.hasReview && (
                    <button onClick={() => setReviewing(b)} className="text-xs bg-amber-100 text-amber-700 px-2 py-1 rounded-lg">
                      <i className="fas fa-star mr-1" />Review
                    </button>
                  )}
                  {b.status === "Completed" && b.hasReview && canEditReview(b) && (
                    <button onClick={() => setReviewing(b)} className="text-xs bg-amber-100 text-amber-700 px-2 py-1 rounded-lg"
                      title="Edit your review — available for 5 minutes after submission.">
                      <i className="fas fa-pen mr-1" />Edit review
                    </button>
                  )}
                  {(b.status === "Completed" || b.status === "Cancelled") && (
                    <button onClick={() => setRebooking(b)} className="text-xs bg-emerald-100 text-emerald-700 px-2 py-1 rounded-lg">
                      <i className="fas fa-rotate-right mr-1" />Book Again
                    </button>
                  )}
                  {["Confirmed", "Checked In", "Completed"].includes(b.status) && (
                    <button onClick={() => handleDownloadReceipt(b)} disabled={downloadingId === b.bookingId}
                      className="text-xs bg-sky-100 text-sky-700 px-2 py-1 rounded-lg disabled:opacity-50">
                      <i className={`fas ${downloadingId === b.bookingId ? 'fa-spinner fa-spin' : 'fa-file-pdf'}`} />
                    </button>
                  )}
                </div>
              </div>
            </div>
            </li>
            );
          })}
        </ul>
      </div>

      {/* ── Resume-payment modal — reuses BookingModal in resume mode.
           Mounted at the page level so clicking a Pending row / Continue
           button opens the same review + PayMongo flow a fresh booking
           uses. onBooked refreshes the list so the newly-paid booking
           flips to Confirmed without waiting on the 5s poll. ── */}
      <BookingModal
        open={!!resuming}
        onClose={() => setResuming(null)}
        rooms={[]}
        resumeBooking={resuming}
        onBooked={() => {
          setResuming(null);
          getBookings().then(fresh => setItems(fresh)).catch(() => {});
        }}
      />

      {/* Rebook flow — opens a FRESH booking modal with structural
          choices prefilled from a past booking. Separate mount so
          `open` can be true without conflicting with the resume flow
          above (different booking, different mode). */}
      <BookingModal
        open={!!rebooking}
        onClose={() => setRebooking(null)}
        rooms={roomsCatalog}
        rebookFrom={rebooking}
        onBooked={() => {
          setRebooking(null);
          getBookings().then(fresh => setItems(fresh)).catch(() => {});
        }}
      />

      {/* ── Cancel modal (shared Modal) ── */}
      <Modal open={!!cancelling} onClose={() => setCancelling(null)} maxWidth="max-w-sm" label="Cancel booking">
        {cancelling && (
          <CancelModalContent booking={cancelling}
            onClose={() => setCancelling(null)} onConfirmed={handleCancelConfirmed} />
        )}
      </Modal>

      {/* ── Reschedule modal ── */}
      {/* On success we snapshot the PRIOR slot of this booking from
          local state and expose an "Undo" action on the toast. Undo
          calls the same reschedule endpoint again with the previous
          room_id / date / booking_type / nights / assigned_unit, so
          the server re-validates availability — if the prior slot
          got taken in the meantime (rare in 15s) the 422 surfaces
          and we tell the guest to retry manually. */}
      <RescheduleModal
        open={!!rescheduling}
        booking={rescheduling}
        onClose={() => setRescheduling(null)}
        onSuccess={() => {
          const prior = rescheduling;
          setRescheduling(null);
          if (!prior) { load(); return; }
          const priorDate = prior.checkIn
            ? String(prior.checkIn).slice(0, 10) // YYYY-MM-DD
            : null;
          const priorPayload = priorDate ? {
            room_id:      Number(prior.roomId),
            date:         priorDate,
            booking_type: prior.bookingType,
            nights:       (prior.bookingType === '24hr' || prior.bookingType === '24hr-pm')
                            ? Math.max(1, Number(prior.nights || 1)) : 1,
            ...(prior.assignedUnit != null ? { assigned_unit: Number(prior.assignedUnit) } : {}),
            // Flags this call as an Undo so the server (a) skips the
            // "already changed once" refusal when reschedule_count is
            // already 1 and (b) decrements the counter so the guest
            // keeps their one allowed future change. Only honored
            // when the booking was rescheduled within the last 30s —
            // see BookingController::reschedule for the window check.
            is_undo: true,
          } : null;

          showToast(
            "Booking updated. We've emailed you an updated confirmation.",
            "success",
            priorPayload ? {
              label: "Undo",
              onClick: async () => {
                try {
                  await rescheduleBooking(prior.bookingId, priorPayload);
                  showToast("Change undone — your original slot is back.", "success");
                  load();
                } catch (err) {
                  showToast(
                    err?.response?.data?.message ||
                    "Couldn't restore the previous slot — it may have been taken. Please reschedule manually.",
                    "error"
                  );
                  load();
                }
              },
            } : null,
            15000
          );
          load();
        }} />

      {/* ── Review modal (shared Modal) ── */}
      <Modal open={!!reviewing} onClose={() => setReviewing(null)} maxWidth="max-w-md" label="Write a review">
        {reviewing && (
          <ReviewModalContent booking={reviewing}
            onClose={() => setReviewing(null)} onSubmitted={handleReviewSubmitted} />
        )}
      </Modal>

      {/* ── Booking detail drawer (shared Modal) ── */}
      <Modal open={!!selected} onClose={() => setSelected(null)} maxWidth="max-w-md" label="Booking details">
        {selected && (
          <>
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
              <div className="flex items-center gap-3">
                <span className="w-9 h-9 rounded-lg bg-sky-100 flex items-center justify-center">
                  <i className="fas fa-receipt text-sky-600 text-sm" />
                </span>
                <h3 className="text-lg font-semibold text-slate-900">Booking Details</h3>
              </div>
              <button onClick={() => setSelected(null)} className="w-11 h-11 inline-flex items-center justify-center rounded-md text-slate-500 hover:text-slate-700 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500" aria-label="Close">
                <i className="fas fa-times" />
              </button>
            </div>
            {(() => {
              const entrance      = effectiveEntrance(selected);
              const entranceFinal = entranceIsFinal(selected);
              const damages       = Number(selected.damagesTotal ?? 0);
              const lateFee       = Number(selected.lateFee ?? 0);
              const grandTotal    = Number(selected.total ?? 0) + entrance + damages + lateFee;
              const paid          = Number(selected.paidAmount ?? 0);
              // Refunds recorded against the booking (counter cash
              // handed back after a cancelled extension or a damage
              // that was deleted after the guest already paid for it).
              // paid_amount itself stays frozen as the gross receipt
              // total; the refund offsets what the resort actually
              // retained. Outstanding must use the NET figure.
              const refund        = Number(selected.refundAmount ?? 0);
              const effectivePaid = Math.max(0, paid - refund);
              const outstanding   = Math.max(0, grandTotal - effectivePaid);
              const fmtPHP        = (n) => `₱${Number(n || 0).toLocaleString()}`;
              const damageCount   = Array.isArray(selected.damages) ? selected.damages.length : 0;
              // Status pill colors. Keeps the modal visually consistent
              // with the status chips used across the rest of the app.
              const statusChip = {
                Confirmed:   { bg: 'bg-sky-100',     fg: 'text-sky-800',     icon: 'fa-circle-check' },
                'Checked In':{ bg: 'bg-violet-100',  fg: 'text-violet-800',  icon: 'fa-door-open' },
                Completed:   { bg: 'bg-emerald-100', fg: 'text-emerald-800', icon: 'fa-flag-checkered' },
                Cancelled:   { bg: 'bg-rose-100',    fg: 'text-rose-800',    icon: 'fa-ban' },
                Pending:     { bg: 'bg-amber-100',   fg: 'text-amber-800',   icon: 'fa-hourglass-half' },
              }[selected.status] ?? { bg: 'bg-slate-100', fg: 'text-slate-800', icon: 'fa-circle' };
              const paymentDone = outstanding <= 0 && selected.status !== 'Cancelled' && selected.status !== 'Pending';
              return (
                <div className="p-6 space-y-5 text-sm text-slate-700">
                  {/* ── Status + reference banner ── */}
                  <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 border border-slate-200 px-4 py-3">
                    <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold ${statusChip.bg} ${statusChip.fg}`}>
                      <i className={`fas ${statusChip.icon} text-[11px]`} aria-hidden="true" />
                      {selected.status}
                    </span>
                    <span className="font-mono text-xs text-slate-500 tracking-tight">{selected.id}</span>
                  </div>

                  {/* ── Stay card ── */}
                  <div className="rounded-xl border border-slate-200 overflow-hidden">
                    <div className="px-4 py-3 bg-white">
                      <p className="font-semibold text-slate-900 leading-tight">
                        {selected.roomType}
                        {selected.unitLabel && (
                          <span className="ml-1.5 inline-flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700 uppercase tracking-wide align-middle">
                            <i className="fas fa-key text-[9px]" aria-hidden="true" />{selected.unitLabel}
                          </span>
                        )}
                      </p>
                      <p className="text-xs text-slate-500 mt-0.5">
                        <i className="fas fa-user text-[10px] mr-1" aria-hidden="true" />{selected.guests} pax
                        <span className="mx-2 text-slate-300">·</span>
                        <i className="fas fa-money-bill-wave text-[10px] mr-1 text-emerald-500" aria-hidden="true" />{selected.paymentMethod}
                      </p>
                    </div>
                    <div className="px-4 py-3 bg-slate-50 border-t border-slate-200 text-xs text-slate-600 flex items-center justify-between gap-3">
                      <div className="flex items-center gap-1.5">
                        <i className="fas fa-arrow-right-to-bracket text-sky-500" aria-hidden="true" />
                        <span>{fmtDateTime(selected.checkIn)}</span>
                      </div>
                      <i className="fas fa-arrow-right text-slate-300" aria-hidden="true" />
                      <div className="flex items-center gap-1.5">
                        <i className="fas fa-arrow-right-from-bracket text-rose-500" aria-hidden="true" />
                        <span>{fmtDateTime(selected.checkOut)}</span>
                      </div>
                    </div>
                  </div>

                  {/* ── Pricing breakdown ── */}
                  <div className="rounded-xl border border-slate-200 overflow-hidden">
                    <div className="px-4 py-2 bg-slate-50 border-b border-slate-200">
                      <p className="text-[10px] font-bold uppercase tracking-widest text-slate-500">Pricing</p>
                    </div>
                    <div className="divide-y divide-slate-100">
                      <div className="px-4 py-2.5 flex justify-between items-center">
                        <span className="text-slate-600">Room Total</span>
                        <span className="font-medium tabular-nums">{fmtPHP(selected.total)}</span>
                      </div>
                      {entrance > 0 && (
                        <div className="px-4 py-2.5 flex justify-between items-center">
                          <span className="text-slate-600 flex items-center gap-1.5">
                            <i className="fas fa-ticket-alt text-amber-500 text-[10px]" aria-hidden="true" />
                            Entrance Fee
                            {!entranceFinal && (
                              <span className="text-[10px] text-amber-600 font-medium">(est. · at gate)</span>
                            )}
                          </span>
                          <span className="font-medium tabular-nums text-amber-700">{fmtPHP(entrance)}</span>
                        </div>
                      )}
                      {damages > 0 && (
                        <div className="px-4 py-2.5 flex justify-between items-center bg-rose-50/40">
                          <span className="text-rose-700 flex items-center gap-1.5">
                            <i className="fas fa-exclamation-triangle text-rose-500 text-[10px]" aria-hidden="true" />
                            Damages {damageCount > 0 && <span className="text-[10px] text-rose-500 font-medium">({damageCount} {damageCount === 1 ? 'item' : 'items'})</span>}
                          </span>
                          <span className="font-medium tabular-nums text-rose-700">+{fmtPHP(damages)}</span>
                        </div>
                      )}
                      {lateFee > 0 && (
                        <div className="px-4 py-2.5 flex justify-between items-center bg-orange-50/40">
                          <span className="text-orange-700 flex items-center gap-1.5">
                            <i className="fas fa-clock text-orange-500 text-[10px]" aria-hidden="true" />
                            Late Checkout Fee
                          </span>
                          <span className="font-medium tabular-nums text-orange-700">+{fmtPHP(lateFee)}</span>
                        </div>
                      )}
                      {selected.promoCode && Number(selected.discount) > 0 && (
                        <div className="px-4 py-2.5 flex justify-between items-center">
                          <span className="text-emerald-700 flex items-center gap-1.5">
                            <i className="fas fa-tag text-emerald-500 text-[10px]" aria-hidden="true" />
                            Promo ({selected.promoCode})
                          </span>
                          <span className="font-medium tabular-nums text-emerald-700">−{fmtPHP(selected.discount)}</span>
                        </div>
                      )}
                      <div className="px-4 py-3 flex justify-between items-baseline bg-slate-800 text-white">
                        <span className="font-semibold">Grand Total</span>
                        <span className="text-lg font-extrabold tabular-nums">{fmtPHP(grandTotal)}</span>
                      </div>
                    </div>
                  </div>

                  {/* ── Payment state ── */}
                  <div className="rounded-xl border border-slate-200 overflow-hidden">
                    <div className="px-4 py-2 bg-slate-50 border-b border-slate-200">
                      <p className="text-[10px] font-bold uppercase tracking-widest text-slate-500">Payment</p>
                    </div>
                    <div className="divide-y divide-slate-100">
                      {paid > 0 && (
                        <div className="px-4 py-2.5 flex justify-between items-center">
                          <span className="text-slate-600">Paid so far</span>
                          <span className="font-medium tabular-nums text-emerald-700">{fmtPHP(paid)}</span>
                        </div>
                      )}
                      {refund > 0 && (
                        <div className="px-4 py-2.5 flex justify-between items-center bg-rose-50/40">
                          <span className="text-rose-700 flex items-center gap-1.5">
                            <i className="fas fa-rotate-left text-[10px]" aria-hidden="true" />
                            Refund recorded
                          </span>
                          <span className="font-medium tabular-nums text-rose-700">− {fmtPHP(refund)}</span>
                        </div>
                      )}
                      {selected.status === 'Cancelled' && paid > 0 ? (
                        <div className="px-4 py-3 bg-rose-50 text-rose-800 font-semibold flex justify-between items-center">
                          <span><i className="fas fa-ban mr-1.5 text-xs" aria-hidden="true" />Forfeited</span>
                          <span className="tabular-nums">{fmtPHP(paid)}</span>
                        </div>
                      ) : outstanding > 0 && selected.status !== 'Pending' ? (
                        <div className="px-4 py-3 bg-sky-50 text-sky-800 font-semibold flex justify-between items-center">
                          <span>
                            Outstanding
                            {!entranceFinal && entrance > 0 && (
                              <span className="ml-1.5 text-[11px] font-normal text-sky-600">(incl. est. entrance)</span>
                            )}
                          </span>
                          <span className="tabular-nums">{fmtPHP(outstanding)}</span>
                        </div>
                      ) : paymentDone ? (
                        <div className="px-4 py-3 bg-emerald-50 text-emerald-800 font-semibold flex items-center gap-2">
                          <i className="fas fa-circle-check" aria-hidden="true" />
                          <span>Fully Paid</span>
                        </div>
                      ) : null}
                    </div>
                  </div>

                  {/* ── Damages detail (if any) ── */}
                  {damageCount > 0 && (
                    <div className="rounded-xl border border-rose-200 overflow-hidden">
                      <div className="px-4 py-2 bg-rose-50 border-b border-rose-200 flex items-center gap-1.5">
                        <i className="fas fa-exclamation-triangle text-rose-600" aria-hidden="true" />
                        <p className="text-[10px] font-bold uppercase tracking-widest text-rose-700">Damage Items</p>
                      </div>
                      <ul className="divide-y divide-rose-100">
                        {selected.damages.map(d => (
                          <li key={d.id} className="px-4 py-2.5 flex items-start justify-between gap-3">
                            <div className="flex-1 min-w-0">
                              <p className="text-rose-900 break-words" title={d.description}>{d.description}</p>
                              {d.photoUrl && (
                                <a href={d.photoUrl} target="_blank" rel="noreferrer" className="inline-block mt-1.5">
                                  <img src={d.photoUrl} alt="Damage evidence" className="w-14 h-14 object-cover rounded border border-rose-200" />
                                </a>
                              )}
                            </div>
                            <span className="font-semibold text-rose-700 tabular-nums shrink-0">{fmtPHP(d.amount)}</span>
                          </li>
                        ))}
                      </ul>
                      <p className="px-4 py-2 text-[11px] text-slate-500 bg-slate-50 border-t border-rose-100">
                        Settled in cash at the counter.
                      </p>
                    </div>
                  )}

                  {renderSpecialRequests(selected.specialRequests)}
                </div>
              );
            })()}
            <div className="px-6 pb-6 flex flex-wrap gap-2 justify-end">
              {selected.status === 'Confirmed' && selected.fullyPaid && canCheckInToday(selected.checkIn) && (
                <button onClick={() => handleCheckIn(selected)} disabled={checkingIn}
                  className="px-4 py-2 bg-violet-600 text-white rounded-xl text-sm hover:bg-violet-700 disabled:opacity-60">
                  {checkingIn ? <><i className="fas fa-spinner fa-spin mr-1" />Checking in...</> : <><i className="fas fa-door-open mr-1" />Check In</>}
                </button>
              )}
              {selected.status === 'Confirmed' && selected.fullyPaid && !canCheckInToday(selected.checkIn) && (
                <div className="w-full px-4 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-600">
                  <i className="fas fa-info-circle mr-1 text-slate-400" aria-hidden="true"></i>
                  Self check-in will unlock on your arrival date ({fmtDateTime(selected.checkIn)}). You can still check in at the front desk on the day.
                </div>
              )}
              {(selected.status === "Pending" || selected.status === "Confirmed") && (
                <button onClick={() => { setSelected(null); setCancelling(selected); }}
                  className="px-4 py-2 bg-rose-100 text-rose-700 rounded-xl text-sm hover:bg-rose-200">Cancel Booking</button>
              )}
              {showsReschedule(selected) && (() => {
                const reason = rescheduleBlockedReason(selected);
                const inGrace = isInGraceWindow(selected);
                const blocked = !!reason;
                return (
                  <div className="flex flex-col items-end gap-1">
                    <button onClick={() => { if (blocked) return; setSelected(null); setRescheduling(selected); }}
                      disabled={blocked}
                      title={reason || (inGrace
                        ? "You just booked — changes are free for the first 10 minutes."
                        : "Change your booking (one change allowed; at least 24 hours before check-in).")}
                      className={`px-4 py-2 rounded-xl text-sm ${
                        blocked
                          ? "bg-slate-100 text-slate-400 cursor-not-allowed"
                          : inGrace
                            ? "bg-amber-100 text-amber-800 hover:bg-amber-200 ring-1 ring-amber-200"
                            : "bg-sky-100 text-sky-700 hover:bg-sky-200"
                      }`}>
                      <i className="fas fa-calendar-pen mr-1" />
                      {inGrace && !blocked ? "Change Booking (free)" : "Change Booking"}
                    </button>
                    {blocked && (
                      <p className="text-[11px] text-slate-500 max-w-xs text-right">
                        <i className="fas fa-circle-info mr-1 text-slate-400" aria-hidden="true"></i>
                        {reason}
                      </p>
                    )}
                  </div>
                );
              })()}
              {(selected.status === "Completed" || selected.status === "Cancelled") && (
                <button onClick={() => { setSelected(null); setRebooking(selected); }}
                  className="px-4 py-2 bg-emerald-100 text-emerald-700 rounded-xl text-sm hover:bg-emerald-200">
                  <i className="fas fa-rotate-right mr-1" />Book Again
                </button>
              )}
              {selected.status === "Completed" && !selected.hasReview && (
                <button onClick={() => { setSelected(null); setReviewing(selected); }}
                  className="px-4 py-2 bg-amber-100 text-amber-700 rounded-xl text-sm hover:bg-amber-200">
                  <i className="fas fa-star mr-1" />Leave Review
                </button>
              )}
              {selected.status === "Completed" && selected.hasReview && canEditReview(selected) && (
                <button onClick={() => { setSelected(null); setReviewing(selected); }}
                  className="px-4 py-2 bg-amber-100 text-amber-700 rounded-xl text-sm hover:bg-amber-200"
                  title="Edit your review — available for 5 minutes after submission.">
                  <i className="fas fa-pen mr-1" />Edit Review
                </button>
              )}
              {["Confirmed", "Checked In", "Completed"].includes(selected.status) && (
                <button onClick={() => handleDownloadReceipt(selected)}
                  disabled={downloadingId === selected.bookingId}
                  className="px-4 py-2 bg-sky-100 text-sky-700 rounded-xl text-sm hover:bg-sky-200 disabled:opacity-50">
                  {downloadingId === selected.bookingId
                    ? <><i className="fas fa-spinner fa-spin mr-1" />Downloading...</>
                    : <><i className="fas fa-file-pdf mr-1" />Download Confirmation</>}
                </button>
              )}
              <button onClick={() => setSelected(null)}
                className="px-4 py-2 border border-slate-200 rounded-xl text-sm text-slate-600 hover:bg-slate-50">Close</button>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}
