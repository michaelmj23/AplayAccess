import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import Modal from "./Modal";
import ConfirmDialog from "../ui/ConfirmDialog";
import useFocusTrap from "../../hooks/useFocusTrap.js";
import { api } from "../../lib/api";
import { getResortRooms } from "../../lib/resortApi";
import { rescheduleBooking } from "../../lib/bookingApi";
import { staffRescheduleBooking } from "../../lib/frontdeskApi";
import { RESORT_ID } from "../../lib/config";
import { fmtMoney } from "../../lib/format";

// Fallback room thumbnail when the catalog row has no image.
// Public asset so the image works offline / without Cloudinary.
const ROOM_IMAGE_FALLBACK = "/cottage.svg";

/**
 * Guest-initiated reschedule / room transfer modal. Opens from
 * MyBookings on a Confirmed, paid-online booking. Backend policy
 * (see Api\BookingController::reschedule):
 *
 *   - Confirmed status only
 *   - >= 24h before check_in
 *   - 1 change per booking
 *   - Downgrade allowed, delta stays with resort (no refund)
 *   - Upgrade blocked online — guest must message the resort
 *
 * The room picker shows every room filtered to those the guest can
 * afford with what they already paid, with live availability for the
 * chosen date + slot. Fixtures the new room doesn't support will be
 * dropped on confirm; the preview card warns before the guest clicks.
 */

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// min date = tomorrow (lead-time cutoff is 24h; backend enforces exact).
function minDateIso() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return d.toISOString().slice(0, 10);
}

// 10-minute post-payment grace window — mirror of the backend check in
// Api\BookingController::reschedule. Inside this window the 24-hour
// lead-time rule relaxes to "same day or later", so the date picker's
// floor drops from tomorrow to today.
const GRACE_WINDOW_MS = 10 * 60 * 1000;
function isInGraceWindow(booking) {
  if (!booking?.paidAt) return false;
  const paidAtMs = new Date(booking.paidAt).getTime();
  if (Number.isNaN(paidAtMs)) return false;
  return Date.now() < paidAtMs + GRACE_WINDOW_MS;
}

// ISO (YYYY-MM-DD) local-date arithmetic. Mirrors BookingModal.
function addDaysIso(iso, n) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return "";
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + n);
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, "0");
  const dd = String(dt.getDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

function diffDaysIso(startIso, endIso) {
  if (!startIso || !endIso) return 0;
  const [sy, sm, sd] = startIso.split("-").map(Number);
  const [ey, em, ed] = endIso.split("-").map(Number);
  const a = new Date(sy, sm - 1, sd);
  const b = new Date(ey, em - 1, ed);
  return Math.round((b - a) / 86400000);
}

function rateForSlot(room, slot) {
  if (!room) return 0;
  if (slot === "night") return Number(room.overnight_rate ?? 0);
  if (slot === "24hr")  return Number(room.rate_24hr ?? 0);
  return Number(room.day_rate ?? 0);
}

// Slot options. Guest UI stays on the 3 clean options; staff can also
// pick 24hr-pm since legacy bookings and some operational preferences
// (afternoon check-in start) use it.
const GUEST_SLOT_OPTIONS = [
  { value: "day",   label: "Day",     hours: "7 AM – 5 PM" },
  { value: "night", label: "Night",   hours: "6 PM – 6 AM next day" },
  { value: "24hr",  label: "24 Hours", hours: "7 AM – 6 AM next day" },
];
const STAFF_SLOT_OPTIONS = [
  ...GUEST_SLOT_OPTIONS,
  { value: "24hr-pm", label: "24 Hours (PM)", hours: "6 PM – 6 PM next day" },
];

// Same-day slot cutoffs — mirror of HasSameDayCutoff::sameDayCutoffMessage
// on the backend. Applied uniformly to guest AND staff flows so the UI
// can't contradict the server. Two families:
//   Morning (start 7 AM): Day + 24hr-AM → cutoff 2 PM (14)
//   Evening (start 6 PM): Night + 24hr-PM → cutoff midnight (24 —
//                         never hits while the chosen date is today
//                         since the date rolls over first)
const SLOT_CUTOFF_HOUR = { day: 14, night: 24, "24hr": 14, "24hr-pm": 24 };
function slotCutoffPassed(slotValue, dateIso /*, staffMode */) {
  const today = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  })();
  if (dateIso !== today) return false;
  const cutoff = SLOT_CUTOFF_HOUR[slotValue];
  return cutoff != null && new Date().getHours() >= cutoff;
}

// mode: 'both' (default) exposes everything — guest Change flow and
// staffMode can both use this; 'schedule' hides the room list and
// locks target to the booking's current room (change date/slot/nights);
// 'room' hides the date/slot/nights pickers and locks those to the
// booking's current values (change room only).
export default function RescheduleModal({
  open,
  booking,
  onClose,
  onSuccess,
  staffMode = false,
  mode = "both",
}) {
  const [rooms, setRooms]           = useState([]);
  const [roomsLoading, setRoomsLoading] = useState(false);
  const [availability, setAvailability] = useState([]);
  const [availLoading, setAvailLoading] = useState(false);

  const [date, setDate]             = useState("");
  const [slot, setSlot]             = useState("day");
  const [nights, setNights]         = useState(1);
  const [targetRoomId, setTargetRoomId] = useState(null);
  // Specific unit on the TARGET room. null = "any available" — backend
  // auto-picks lowest free. Resets whenever the target room changes.
  const [targetUnit, setTargetUnit] = useState(null);
  const [targetUnitAvail, setTargetUnitAvail] = useState([]);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError]           = useState("");
  // Confirm-first flow — click Confirm, review summary dialog, then
  // actually submit. Prevents accidental double-taps and surfaces the
  // before/after side-by-side so guests can't say "I didn't mean to
  // pick that slot." Staff mode keeps the same pattern for symmetry.
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Fullscreen room-image lightbox. Mirror of the BookingModal pattern
  // — portaled to body so it sits above the modal; Escape + backdrop
  // tap close. Only rooms with an image get an eye icon.
  const [lightboxRoom, setLightboxRoom] = useState(null);
  const lightboxDialogRef = useFocusTrap(!!lightboxRoom);
  useEffect(() => {
    if (!lightboxRoom) return;
    function handleKey(e) { if (e.key === 'Escape') setLightboxRoom(null); }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [lightboxRoom]);

  // Grace-window flag is sampled on open (the modal typically closes on
  // success/cancel well within 10 min, so sampling once is fine); it
  // decides whether the date picker's floor starts at today vs tomorrow.
  const inGrace = !staffMode && isInGraceWindow(booking);
  const guestDateFloor = inGrace ? todayIso() : minDateIso();

  // Initialise target to the booking's own room + slot + tomorrow when
  // the modal opens, so the preview is meaningful from the first render.
  // Nights carries over from the original booking so a paid 3-night
  // 24hr stay doesn't silently collapse to 1 night on reschedule.
  useEffect(() => {
    if (!open || !booking) return;
    const bookingDate = booking.checkIn ? String(booking.checkIn).slice(0, 10) : "";
    const normalisedSlot = staffMode
      ? (booking.bookingType || "day")
      : (booking.bookingType === "24hr-pm" ? "24hr" : (booking.bookingType || "day"));
    const currentNights = Number(booking.nights ?? 1);

    // In 'room' mode the date/slot/nights are locked to the booking's
    // current values — staff is only changing rooms, same window.
    // In every other mode the defaults are: today-or-tomorrow for the
    // date, booking's current slot, booking's current nights.
    if (mode === "room") {
      setDate(bookingDate);
      setSlot(normalisedSlot);
      setNights(Math.max(1, currentNights));
    } else {
      setDate(staffMode ? todayIso() : guestDateFloor);
      setSlot(normalisedSlot);
      const is24 = normalisedSlot === "24hr" || normalisedSlot === "24hr-pm";
      setNights(is24 ? Math.max(1, currentNights) : 1);
    }

    setTargetRoomId(booking.roomId ?? null);
    // Seed with the booking's own assigned unit so the current pick is
    // reflected as the default on open; a later target-room change
    // resets this (see effect below).
    setTargetUnit(Number(booking.assignedUnit ?? 0) > 0 ? Number(booking.assignedUnit) : null);
    setError("");
  }, [open, booking, staffMode, mode]);

  // Reset target unit whenever the target room swaps — a unit label on
  // Cottage A doesn't mean anything on Pavilion B.
  useEffect(() => {
    if (!open || !booking) return;
    if (Number(targetRoomId) !== Number(booking.roomId)) setTargetUnit(null);
  }, [targetRoomId, open, booking]);

  // Fetch per-unit availability for the target room when it's multi-
  // unit AND we have date/slot. Uses /api/availability (same endpoint
  // as BookingModal); excludes this booking server-side via
  // except_booking_id is not needed here — the overlap predicate is
  // the same and only reads the destination row set.
  useEffect(() => {
    if (!open || !date || !slot || !targetRoomId) {
      setTargetUnitAvail([]);
      return;
    }
    const picked = rooms.find(r => Number(r.id) === Number(targetRoomId));
    if (!picked || Number(picked.quantity ?? 1) <= 1) {
      setTargetUnitAvail([]);
      return;
    }
    let cancelled = false;
    const params = new URLSearchParams({ date, booking_type: slot });
    api.get(`/api/availability?${params}`)
      .then(r => {
        if (cancelled) return;
        const row = (r?.data?.data ?? []).find(x => Number(x.id) === Number(targetRoomId));
        setTargetUnitAvail(Array.isArray(row?.units) ? row.units : []);
      })
      .catch(() => { if (!cancelled) setTargetUnitAvail([]); });
    return () => { cancelled = true; };
  }, [open, date, slot, targetRoomId, rooms]);

  // Clamp nights back to 1 whenever the slot leaves 24hr/24hr-pm —
  // Day/Night bookings are single-window only and the backend rejects
  // nights > 1 on those types.
  useEffect(() => {
    const is24 = slot === "24hr" || slot === "24hr-pm";
    if (!is24 && nights !== 1) setNights(1);
  }, [slot, nights]);

  // If the chosen slot is closed for the picked date (same-day cutoff
  // passed), auto-switch to the first open option. Applied to both
  // guest and staff flows — the backend enforces identical rules.
  useEffect(() => {
    if (!open) return;
    if (!date || !slot) return;
    if (!slotCutoffPassed(slot, date)) return;
    const options = staffMode ? STAFF_SLOT_OPTIONS : GUEST_SLOT_OPTIONS;
    const nextOpen = options.find(o => !slotCutoffPassed(o.value, date));
    if (nextOpen) setSlot(nextOpen.value);
  }, [open, date, slot, staffMode]);

  // Fetch rooms catalog once per open — rate / fixture data not in availability response.
  useEffect(() => {
    if (!open) return;
    setRoomsLoading(true);
    getResortRooms(RESORT_ID)
      .then(data => setRooms((data ?? []).map(r => ({
        id:                    r?.id ?? null,
        name:                  r?.name ?? "Room",
        image:                 r?.image ?? null,
        day_rate:              Number(r?.day_rate ?? 0),
        overnight_rate:        Number(r?.overnight_rate ?? 0),
        rate_24hr:             Number(r?.rate_24hr ?? 0),
        capacity_label:        r?.capacity_label ?? "",
        quantity:              Number(r?.quantity ?? 1),
        category:              r?.category ?? "",
        allowed_booking_types: r?.allowed_booking_types ?? null,
        attached_addons:       r?.attached_addons ?? [],
      }))))
      .catch(() => setError("Could not load rooms. Please try again."))
      .finally(() => setRoomsLoading(false));
  }, [open]);

  // Fetch availability each time date or slot changes.
  useEffect(() => {
    if (!open || !date || !slot) return;
    setAvailLoading(true);
    const params = new URLSearchParams({ date, booking_type: slot });
    api.get(`/api/availability?${params}`)
      .then(res => setAvailability(res?.data?.data ?? []))
      .catch(() => setAvailability([]))
      .finally(() => setAvailLoading(false));
  }, [open, date, slot]);

  // Max-nights cap for the picked target room. Only meaningful for
  // 24hr/24hr-pm; single-slot types always cap at 1. except_booking_id
  // keeps the booking from self-colliding on nights-only changes.
  const [maxNightsForTarget, setMaxNightsForTarget] = useState(30);
  const is24Slot = slot === "24hr" || slot === "24hr-pm";
  useEffect(() => {
    if (!open || !date || !is24Slot || !targetRoomId) {
      setMaxNightsForTarget(30);
      return;
    }
    let cancelled = false;
    const params = {
      room_id:           targetRoomId,
      date,
      booking_type:      slot,
      except_booking_id: booking?.bookingId,
    };
    // Per-unit cap when the user picked a specific target unit —
    // pool count would overstate the ceiling when the chosen unit
    // is held mid-window while others are free.
    if (targetUnit != null) params.assigned_unit = Number(targetUnit);
    api.get(`/api/availability/max-nights`, { params })
      .then(res => {
        if (cancelled) return;
        setMaxNightsForTarget(Math.max(1, Math.min(30, Number(res?.data?.data?.max_nights ?? 30))));
      })
      .catch(() => { if (!cancelled) setMaxNightsForTarget(30); });
    return () => { cancelled = true; };
  }, [open, date, slot, targetRoomId, targetUnit, booking?.bookingId, is24Slot]);

  // Shrink nights if target room can't accommodate the current count.
  useEffect(() => {
    if (!is24Slot) return;
    if (nights > maxNightsForTarget) setNights(maxNightsForTarget);
  }, [maxNightsForTarget, is24Slot, nights]);

  // How much the guest has already paid. This is our price ceiling —
  // target room must cost less-than-or-equal when all deductions
  // (promo discount) + additions (existing amenities) are applied.
  const paidAmount    = Number(booking?.paidAmount ?? 0);
  const discount      = Number(booking?.discount ?? 0);
  const amenityTotal  = (booking?.amenities ?? []).reduce(
    (sum, a) => sum + Number(a.total ?? 0), 0
  );

  // Backend reschedule performs a fixture swap before recomputing the
  // total: drops amenities that were fixtures on the OLD room and
  // aren't on the new room, then auto-attaches new-room packages the
  // booking doesn't already have. The preview used to ignore both
  // sides of the swap, so `amenityTotal` reflected the old room's
  // fixture bill even on a change-of-room reschedule. That made
  //   (a) Blue Pavilion → Rohan look like an upgrade (+₱500 videoke)
  //       when the backend would drop the videoke and land at the
  //       original price, so guests saw a false "not affordable"
  //       rejection on what was really a lateral move; and
  //   (b) Rohan → Blue Pavilion look like a lateral when the backend
  //       would auto-attach a ₱500 videoke, so the picker showed
  //       Blue Pavilion as "affordable" and the submit then 422'd
  //       on the server-computed delta.
  // effectiveAmenityTotalFor mirrors the backend's drop+attach exactly
  // using the rooms list already loaded, so preview totals and
  // affordability gates match what the server will compute.
  const originalRoom = useMemo(
    () => rooms.find(r => Number(r.id) === Number(booking?.roomId)),
    [rooms, booking?.roomId]
  );
  const effectiveAmenityTotalFor = (targetRoom) => {
    if (!targetRoom) return amenityTotal;
    if (Number(targetRoom.id) === Number(booking?.roomId)) return amenityTotal;

    const originalFixtureIds = new Set(
      (originalRoom?.attached_addons ?? []).map(a => Number(a.id))
    );
    const targetAddonIds = new Set(
      (targetRoom.attached_addons ?? []).map(a => Number(a.id))
    );

    // Keep amenities that aren't an old-room fixture, or that the
    // new room also carries as an attached addon.
    const kept = (booking?.amenities ?? []).filter(a => {
      const addonId = Number(a.addonId ?? a.addon_id ?? a.id);
      const wasFixture = originalFixtureIds.has(addonId);
      return !wasFixture || targetAddonIds.has(addonId);
    });
    let total = kept.reduce((s, a) => s + Number(a.total ?? 0), 0);

    // Attach new-room packages not already present. Pivot price × qty,
    // flat per booking — mirrors attachPackageAddons.
    const presentAddonIds = new Set(
      kept.map(a => Number(a.addonId ?? a.addon_id ?? a.id))
    );
    for (const pkg of (targetRoom.attached_addons ?? [])) {
      if (pkg.relation !== 'package') continue;
      if (presentAddonIds.has(Number(pkg.id))) continue;
      total += (Number(pkg.price) || 0) * (Number(pkg.qty) || 1);
    }
    return total;
  };
  // ORIGINAL booking's total — this is what "upgrade vs not" is measured
  // against. Reservation-paid guests who shift to the same-rate room on
  // a different date should pass the gate even though their paid_amount
  // is lower; they committed to the original total already and the
  // remaining balance just carries over.
  const originalTotal = Math.max(0, Number(booking?.total ?? 0));

  const availabilityById = useMemo(() => {
    const map = new Map();
    for (const a of availability) map.set(Number(a.id), a);
    return map;
  }, [availability]);

  // Filter rooms to those the guest can see as options. `rate` is the
  // per-night snapshot; affordability compares rate * nights against
  // what the guest paid (matches backend reschedule pricing).
  const displayRooms = useMemo(() => {
    return rooms
      .filter(r => {
        if (r.category === "admission") return false; // gate-only pseudo-row always excluded
        if (!staffMode && r.category === "tent") return false; // guests don't self-book tents
        return true;
      })
      .map(r => {
        const rate   = rateForSlot(r, slot);
        const avail  = availabilityById.get(Number(r.id));
        const allowed = r.allowed_booking_types;
        const slotAllowed = !Array.isArray(allowed) || allowed.length === 0 || allowed.includes(slot);
        const subtotal = rate * nights;
        return {
          ...r,
          rate,
          subtotal,
          available: Boolean(avail?.available),
          remaining: Number(avail?.remaining ?? 0),
          slotAllowed,
          // Staff mode: upgrades allowed (balance accrues). Guest mode:
          // must fit within the original total they already committed
          // to — same-rate shifts work even for reservation-paid
          // guests whose paid_amount is below the full total.
          affordable: staffMode
            ? rate > 0
            : (rate > 0 && subtotal - discount + effectiveAmenityTotalFor(r) <= originalTotal + 0.01),
        };
      });
  // effectiveAmenityTotalFor closes over rooms/originalRoom/amenityTotal;
  // those drive this memo so the shape stays stable across renders.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rooms, slot, nights, availabilityById, originalTotal, discount, amenityTotal, staffMode, originalRoom, booking]);

  const targetRoom = displayRooms.find(r => Number(r.id) === Number(targetRoomId));

  // Preview math — same formula as backend: roomSubtotal = rate * nights.
  // Use effectiveAmenityTotalFor so the preview reflects the backend's
  // fixture swap (drop old, attach new) instead of the pre-swap list.
  const rawNewTotal = targetRoom
    ? Math.max(0, rateForSlot(targetRoom, slot) * nights - discount + effectiveAmenityTotalFor(targetRoom))
    : 0;
  // D1 clamp still uses paidAmount — a fully-paid guest who downgrades
  // shouldn't get a receipt total below what they already paid.
  const newTotal    = Math.max(rawNewTotal, paidAmount);
  // Upgrade detection uses originalTotal, not paidAmount. A guest who
  // only paid the reservation fee still "committed" to the original
  // full total; a same-rate shift to another room on a different date
  // is NOT an upgrade even though newTotal > paidAmount.
  const delta       = rawNewTotal - originalTotal; // signed vs commitment: >0 means genuine upgrade
  // Delta vs PAID governs whether a downgrade note is shown (D1 case)
  // — resort keeps whatever the paid amount exceeded the new raw total
  // by. Only meaningful for guests who already paid above the new raw.
  const paidDelta   = rawNewTotal - paidAmount;

  // Fixtures the new room doesn't have — exact mirror of the backend
  // drop list using the ORIGINAL room's attached_addons as the fixture
  // source of truth (previously hardcoded to /videoke|karaoke/ which
  // missed every other attachment type). Pairs with addedPackageNames
  // below so the preview can tell the user both sides of the swap.
  const droppedFixtureNames = useMemo(() => {
    if (!targetRoom || !booking) return [];
    if (Number(targetRoom.id) === Number(booking.roomId)) return [];
    const originalFixtureIds = new Set(
      (originalRoom?.attached_addons ?? []).map(a => Number(a.id))
    );
    const targetAddonIds = new Set((targetRoom.attached_addons ?? []).map(a => Number(a.id)));
    return (booking.amenities ?? [])
      .filter(a => {
        const addonId = Number(a.addonId ?? a.addon_id ?? a.id);
        return originalFixtureIds.has(addonId) && !targetAddonIds.has(addonId);
      })
      .map(a => a.name);
  }, [targetRoom, booking, originalRoom]);

  // Packages the new room auto-attaches on arrival — surface these
  // so the guest knows the preview balance includes them and can't
  // claim surprise at check-in.
  const addedPackageNames = useMemo(() => {
    if (!targetRoom || !booking) return [];
    if (Number(targetRoom.id) === Number(booking.roomId)) return [];
    const presentIds = new Set((booking.amenities ?? []).map(a =>
      Number(a.addonId ?? a.addon_id ?? a.id)
    ));
    return (targetRoom.attached_addons ?? [])
      .filter(a => a.relation === 'package' && !presentIds.has(Number(a.id)))
      .map(a => a.name);
  }, [targetRoom, booking]);

  // Submit guards — wraps all the UI gates in one predicate.
  const canSubmit = useMemo(() => {
    if (!targetRoom) return false;
    if (!date || !slot) return false;
    if (!targetRoom.slotAllowed) return false;
    if (!targetRoom.available)   return false;
    if (!targetRoom.affordable)  return false;
    if (slotCutoffPassed(slot, date)) return false;
    if (!staffMode && delta > 0.01) return false; // guests: no upgrade; staff: allowed
    // In staff mode, slot matches must honour 24hr-pm as its own
    // value; guest mode coalesces it to 24hr because the guest UI
    // doesn't offer 24hr-pm.
    const normalisedBookingSlot = staffMode
      ? (booking?.bookingType || "day")
      : (booking?.bookingType === "24hr-pm" ? "24hr" : (booking?.bookingType || "day"));
    const sameRoom   = Number(targetRoomId) === Number(booking?.roomId);
    const sameSlot   = slot === normalisedBookingSlot;
    const sameDate   = booking?.checkIn && date === String(booking.checkIn).slice(0, 10);
    const sameNights = Number(nights) === Math.max(1, Number(booking?.nights ?? 1));
    // A unit-only change on the same room is still a valid change —
    // staff wants this for 'move John from A to C'. Only treat as a
    // no-op when every dimension matches, including the unit.
    const sameUnit = (targetUnit == null)
      ? true
      : Number(targetUnit) === Number(booking?.assignedUnit);
    if (sameRoom && sameSlot && sameDate && sameNights && sameUnit) return false;
    return true;
  }, [targetRoom, date, slot, nights, delta, targetRoomId, targetUnit, booking, staffMode]);

  async function handleConfirm() {
    if (!canSubmit || submitting || !booking) return;
    setSubmitting(true);
    setError("");
    try {
      const payload = {
        room_id:      Number(targetRoomId),
        date,
        booking_type: slot,
        nights:       (slot === "24hr" || slot === "24hr-pm") ? Math.max(1, Number(nights)) : 1,
      };
      if (targetUnit != null) payload.assigned_unit = Number(targetUnit);
      const res = staffMode
        ? await staffRescheduleBooking(booking.bookingId, payload)
        : await rescheduleBooking(booking.bookingId, payload);
      onSuccess?.(res);
    } catch (e) {
      setError(e?.response?.data?.message || "Could not update your booking. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  if (!booking) return null;

  const currentRoomName = booking.roomType || "—";
  const currentDate     = booking.checkIn ? String(booking.checkIn).slice(0, 10) : "—";
  const currentSlot     = booking.bookingType === "24hr-pm" ? "24hr" : (booking.bookingType || "—");

  return (
    <Modal open={open} onClose={onClose} maxWidth="max-w-2xl" label="Change booking">
      <div className="p-5">
        {/* Header */}
        <div className="flex items-start gap-3 mb-4">
          <div className="p-2.5 rounded-lg bg-sky-100 text-sky-600 shrink-0">
            <i className="fas fa-calendar-pen text-lg" aria-hidden="true"></i>
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-base font-bold text-slate-900">
              {mode === "room"
                ? (staffMode ? "Transfer room" : "Change room")
                : mode === "schedule"
                  ? (staffMode ? "Reschedule booking" : "Change schedule")
                  : (staffMode ? "Reschedule booking" : "Change booking")}
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              {mode === "room"
                ? (staffMode
                    ? "Move this booking to a different room. Dates and slot stay the same. Upgrades create a balance the guest settles at check-in."
                    : "Move your stay to a different room. Dates stay the same.")
                : mode === "schedule"
                  ? (staffMode
                      ? "Move this booking to a different date, slot, or length of stay. Room stays the same. Upgrades create a balance the guest settles at check-in."
                      : inGrace
                        ? "Move your stay to a different date or slot. Room stays the same."
                        : "Move your stay to a different date or slot. Room stays the same. Available up to 24 hours before check-in · One change allowed per booking.")
                  : (staffMode
                      ? "Move this booking to a different date, slot, or room. Upgrades create a balance the guest settles at check-in."
                      : inGrace
                        ? "Move your stay to a different date, slot, or room."
                        : "Move your stay to a different date, slot, or room. Available up to 24 hours before check-in · One change allowed per booking.")}
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close"
            className="w-9 h-9 inline-flex items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500">
            <i className="fas fa-times" aria-hidden="true"></i>
          </button>
        </div>

        {/* Current booking strip */}
        <div className="rounded-lg bg-slate-50 border border-slate-200 p-3 mb-4 text-xs">
          <p className="text-slate-500 font-semibold uppercase tracking-wide text-[10px] mb-1">
            Current booking
            {Number(booking?.groupSize ?? 1) > 1 && (() => {
              // Resolve this row's index within its multi-room group.
              // Sort siblings by bookingId so the "Room N of M" numbering
              // is stable and matches MyBookings' group-list ordering.
              const siblings = Array.isArray(booking?.groupSiblings) ? booking.groupSiblings : [];
              const sorted = [...siblings].sort((a, b) => Number(a.bookingId ?? 0) - Number(b.bookingId ?? 0));
              const idx = sorted.findIndex(s => Number(s.bookingId) === Number(booking?.bookingId));
              const n = idx >= 0 ? idx + 1 : 1;
              const m = Number(booking?.groupSize ?? siblings.length ?? 1);
              return (
                <span className="ml-2 inline-flex items-center gap-1 text-[10px] font-normal text-indigo-700 bg-indigo-50 border border-indigo-200 rounded-full px-1.5 py-0.5 normal-case tracking-normal">
                  <i className="fas fa-layer-group text-[9px]" aria-hidden="true"></i>
                  Room {n} of {m}
                </span>
              );
            })()}
          </p>
          <p className="text-slate-900 font-medium">
            {currentRoomName} · {currentDate} · {currentSlot}
          </p>
          <p className="text-slate-600 mt-0.5">
            {staffMode ? "Guest paid" : "You paid"} <span className="font-semibold">{fmtMoney(paidAmount)}</span>.
          </p>
          {Number(booking?.groupSize ?? 1) > 1 && !staffMode && (
            <p className="text-indigo-700 mt-1 text-[11px]">
              <i className="fas fa-circle-info mr-1 text-indigo-500" aria-hidden="true"></i>
              Changes in this group share one budget — up to 3 quick changes in the first 10 minutes, 1 after that.
            </p>
          )}
        </div>

        {/* Grace-window banner — surfaces the relaxed rules so the
            guest knows how many quick changes are left and that
            same-day slots are reachable (subject to a 2-hour head
            room so staff can re-prep the room). */}
        {inGrace && (() => {
          // reservationRescheduleCount shares the grace budget across
          // multi-room siblings. For single-room bookings it equals
          // rescheduleCount, so the fallback keeps legacy payloads working.
          const used = Number(booking?.reservationRescheduleCount ?? booking?.rescheduleCount ?? 0);
          const left = Math.max(0, 3 - used);
          return (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 mb-4 text-xs text-amber-900">
              <p className="font-semibold">
                <i className="fas fa-clock mr-1" aria-hidden="true"></i>
                Fresh booking — {left === 1 ? 'one quick change left' : `${left} quick changes left`} in the first 10 minutes.
              </p>
              <p className="mt-0.5 text-amber-800">
                Same-day slots are open until each slot's cutoff — morning slots (Day / 24-hour AM) until 2 PM, evening slots (Night / 24-hour PM) until midnight. The usual 24-hour rule returns once the window closes.
              </p>
            </div>
          );
        })()}

        {/* Target picker — hidden in 'room' mode (staff is only
            changing rooms; the schedule is locked). */}
        {mode !== "room" && (
        <div className={`grid grid-cols-1 ${(slot === "24hr" || slot === "24hr-pm") ? "md:grid-cols-3" : "md:grid-cols-2"} gap-3 mb-4`}>
          <label className="block">
            <span className="text-xs font-semibold text-slate-700">New date</span>
            <input type="date"
              value={date}
              min={staffMode ? todayIso() : guestDateFloor}
              onChange={e => setDate(e.target.value)}
              className="mt-1 w-full border border-slate-300 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-sky-500" />
          </label>
          <label className="block">
            <span className="text-xs font-semibold text-slate-700">Slot</span>
            <select value={slot} onChange={e => setSlot(e.target.value)}
              className="mt-1 w-full border border-slate-300 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-sky-500">
              {(staffMode ? STAFF_SLOT_OPTIONS : GUEST_SLOT_OPTIONS).map(o => {
                const closed = slotCutoffPassed(o.value, date);
                return (
                  <option key={o.value} value={o.value} disabled={closed}>
                    {o.label} — {o.hours}{closed ? ' · closed for today' : ''}
                  </option>
                );
              })}
            </select>
            {slotCutoffPassed(slot, date) && (
              <p className="mt-1 text-[11px] text-rose-700">
                <i className="fas fa-triangle-exclamation mr-1" aria-hidden="true"></i>
                This slot is closed for today — morning slots (Day / 24-hour AM) close at 2 PM. Pick a later date.
              </p>
            )}
          </label>
          {(slot === "24hr" || slot === "24hr-pm") && (
            <label className="block">
              <span className="text-xs font-semibold text-slate-700 flex items-center justify-between">
                <span>Check-out</span>
                <span className="font-bold tabular-nums text-slate-500">
                  {nights} {nights === 1 ? "night" : "nights"}
                </span>
              </span>
              <input type="date"
                value={addDaysIso(date, nights)}
                min={addDaysIso(date, 1)}
                max={addDaysIso(date, maxNightsForTarget)}
                onChange={e => {
                  const n = diffDaysIso(date, e.target.value);
                  if (n >= 1 && n <= maxNightsForTarget) setNights(n);
                }}
                className="mt-1 w-full border border-slate-300 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-sky-500" />
              {targetRoomId && maxNightsForTarget < 30 && (
                <p className="mt-1 text-[11px] text-amber-700">
                  <i className="fas fa-info-circle mr-1" aria-hidden="true"></i>
                  {maxNightsForTarget === 1
                    ? 'Only 1 night free before the next booking on this room.'
                    : `Up to ${maxNightsForTarget} nights free before the next booking.`}
                </p>
              )}
            </label>
          )}
        </div>

        )}

        {/* Room list — hidden in 'schedule' mode (staff/guest is only
            moving the date/slot; the room stays locked). */}
        {mode !== "schedule" && (
        <div className="mb-4">
          <p className="text-xs font-semibold text-slate-700 mb-2">
            Room
            {availLoading && <span className="ml-2 text-slate-400 font-normal">· checking availability…</span>}
          </p>
          {roomsLoading ? (
            <p className="text-xs text-slate-400 py-4">Loading rooms…</p>
          ) : (
            <ul className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
              {displayRooms.map(r => {
                const isCurrent = Number(r.id) === Number(booking.roomId);
                const isPicked  = Number(r.id) === Number(targetRoomId);
                const disabled  = !r.available || !r.slotAllowed || !r.affordable;
                let reason = "";
                if (!r.slotAllowed)       reason = `not offered for ${slot}`;
                else if (!r.available)    reason = "fully booked";
                else if (!r.affordable)   reason = `over your original rate`;
                return (
                  <li key={r.id} className="relative">
                    <button type="button"
                      onClick={() => !disabled && setTargetRoomId(r.id)}
                      disabled={disabled}
                      className={`
                        w-full text-left px-3 py-2 rounded-md border transition-colors
                        ${isPicked ? "border-sky-500 bg-sky-50 ring-2 ring-sky-200" : "border-slate-200 bg-white"}
                        ${disabled ? "opacity-50 cursor-not-allowed" : "hover:border-sky-400 hover:bg-sky-50"}
                      `}>
                      <div className="flex items-center gap-3">
                        {/* Room thumbnail — gives the guest a visual
                            handle on which room they're picking. 48x48
                            keeps the card compact; fallback cottage.svg
                            covers rooms with no catalog image (and
                            images that 404). */}
                        <img
                          src={r.image || ROOM_IMAGE_FALLBACK}
                          alt=""
                          onError={e => { if (e.currentTarget.src !== window.location.origin + ROOM_IMAGE_FALLBACK) e.currentTarget.src = ROOM_IMAGE_FALLBACK; }}
                          className="w-12 h-12 rounded-md object-cover bg-slate-100 shrink-0" />
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-medium text-slate-900 truncate">
                            {r.name}
                            {isCurrent && <span className="ml-1.5 text-[10px] text-slate-500 font-normal">(current room)</span>}
                          </p>
                          <p className="text-[11px] text-slate-500">
                            {r.capacity_label || ""}
                            {reason && <span className="ml-1 text-rose-600">· {reason}</span>}
                          </p>
                        </div>
                        <div className="text-right shrink-0">
                          <p className="text-sm font-semibold text-slate-900">
                            {nights > 1 ? fmtMoney(r.subtotal) : fmtMoney(r.rate)}
                          </p>
                          <p className="text-[10px] text-slate-400">
                            {nights > 1 ? `${fmtMoney(r.rate)} × ${nights} nights` : `per ${slot}`}
                          </p>
                        </div>
                      </div>
                    </button>
                    {/* Eye button — opens a fullscreen lightbox of the
                        room photo. Sits outside the card <button> as a
                        sibling (HTML doesn't allow nested buttons).
                        Only rendered when the catalog has a real
                        image; the fallback cottage.svg thumbnail
                        isn't worth a dedicated preview. Positioned
                        over the thumbnail's top-right corner so it's
                        visually tied to the image. */}
                    {r.image && (
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); setLightboxRoom(r); }}
                        aria-label={`View ${r.name} photo`}
                        className="absolute left-14 top-2.5 w-6 h-6 inline-flex items-center justify-center rounded-full bg-white/95 ring-1 ring-slate-300 shadow-sm text-slate-700 hover:text-slate-900 hover:bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500">
                        <i className="fas fa-eye text-[10px]" aria-hidden="true"></i>
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {/* Upgrade hint — shown to guests only, and only when the
              current room list has at least one room they can't take
              because it's pricier than their original rate. Points
              them at the messages inbox so they don't dead-end on a
              greyed-out room card. */}
          {!staffMode && displayRooms.some(r => !r.affordable && r.rate > 0) && (
            <p className="mt-2 text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded px-2 py-1.5 flex items-start gap-1.5">
              <i className="fas fa-circle-info text-slate-400 mt-0.5" aria-hidden="true"></i>
              <span>
                Want to upgrade to a bigger room?
                <button type="button"
                  onClick={() => {
                    // Fires the open-chat event the guest ChatWidget
                    // listens to. Closes this modal so the chat bubble
                    // isn't buried behind the dialog backdrop; the
                    // booking stays intact for the guest to return to.
                    window.dispatchEvent(new CustomEvent('aplaya:open-chat'));
                    onClose?.();
                  }}
                  className="ml-1 font-semibold text-sky-700 hover:text-sky-900 underline underline-offset-2">
                  Message the resort
                </button>
                <span className="text-slate-400"> · we'll help settle the balance.</span>
              </span>
            </p>
          )}
        </div>
        )}

        {/* Unit picker — multi-unit target room only. Rendered above
            the Preview card so the chosen cottage shows in the
            preview immediately. 'Any available' = backend auto-pick. */}
        {targetRoom && Number(targetRoom.quantity ?? 1) > 1 && targetUnitAvail.length > 0 && (
          <div className="mb-3 rounded-lg border border-indigo-200 bg-indigo-50 p-3">
            <p className="text-xs font-semibold text-indigo-900 mb-1.5">
              <i className="fas fa-key mr-1" aria-hidden="true"></i>
              Pick a {targetRoom.category === 'cottage' ? 'cottage' : targetRoom.category === 'pavilion' ? 'pavilion' : 'unit'}
              <span className="ml-1 font-normal text-indigo-700/70">
                (or leave {staffMode ? 'auto' : 'to us'})
              </span>
            </p>
            <div className="flex flex-wrap gap-1.5">
              <button type="button"
                onClick={() => setTargetUnit(null)}
                className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${
                  targetUnit === null
                    ? 'border-indigo-500 bg-white text-indigo-800 font-semibold'
                    : 'border-indigo-200 bg-white/70 text-indigo-700 hover:border-indigo-400'
                }`}>Any available</button>
              {targetUnitAvail.map(u => {
                // The booking's CURRENT unit on its CURRENT room is
                // always considered free to the user — they already
                // have it reserved. Backend's except_booking_id scope
                // on takenUnitsInWindow ensures the server agrees.
                const isSelfSlot = Number(targetRoomId) === Number(booking?.roomId)
                  && Number(u.index) === Number(booking?.assignedUnit);
                const available = u.available || isSelfSlot;
                return (
                  <button key={u.index} type="button"
                    disabled={!available}
                    onClick={() => setTargetUnit(u.index)}
                    className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${
                      targetUnit === u.index
                        ? 'border-indigo-500 bg-white text-indigo-800 font-semibold'
                        : available
                          ? 'border-indigo-200 bg-white/70 text-indigo-700 hover:border-indigo-400'
                          : 'border-slate-200 bg-slate-50 text-slate-400 line-through cursor-not-allowed'
                    }`}>
                    {u.label}
                    {isSelfSlot && <span className="ml-1 text-[9px] text-indigo-500">current</span>}
                    {!available && !isSelfSlot && <span className="ml-1 text-[9px]">booked</span>}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Preview */}
        {targetRoom && (
          <div className="rounded-lg border border-slate-200 bg-white p-3 mb-3 text-xs">
            <p className="text-slate-500 font-semibold uppercase tracking-wide text-[10px] mb-2">Preview</p>
            <div className="flex items-center justify-between gap-2 mb-1">
              <span className="text-slate-600">New stay</span>
              <span className="font-medium text-slate-900">
                {targetRoom.name} · {date} · {slot}{nights > 1 ? ` · ${nights} nights` : ""}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 mb-1">
              <span className="text-slate-600">
                New room rate{nights > 1 ? ` (${fmtMoney(rateForSlot(targetRoom, slot))} × ${nights})` : ""}
              </span>
              <span className="font-medium text-slate-900">{fmtMoney(rateForSlot(targetRoom, slot) * nights)}</span>
            </div>
            {amenityTotal > 0 && (
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="text-slate-600">Add-ons (kept)</span>
                <span className="font-medium text-slate-900">{fmtMoney(amenityTotal)}</span>
              </div>
            )}
            {discount > 0 && (
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="text-slate-600">Promo discount</span>
                <span className="font-medium text-emerald-700">−{fmtMoney(discount)}</span>
              </div>
            )}
            <div className="flex items-center justify-between gap-2 pt-2 mt-2 border-t border-slate-200">
              <span className="text-slate-700 font-semibold">{staffMode ? "Guest has paid" : "You already paid"}</span>
              <span className="font-bold text-slate-900">{fmtMoney(paidAmount)}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-700 font-semibold">Balance</span>
              <span className={`font-bold ${(newTotal - paidAmount) > 0.01 ? "text-rose-700" : "text-emerald-700"}`}>
                {fmtMoney(Math.max(0, newTotal - paidAmount))}
              </span>
            </div>
            {/* D1 downgrade — only fires when paid exceeds the new raw
                total (fully-paid guest downgrading). Reservation-paid
                guests downgrading to a room that still costs more than
                their paid portion don't hit this case. */}
            {paidDelta < -0.01 && (
              <p className="mt-2 text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1.5">
                <i className="fas fa-info-circle mr-1" aria-hidden="true"></i>
                This change is cheaper by {fmtMoney(Math.abs(paidDelta))}.
                {staffMode
                  ? " The difference stays with the resort — no refund."
                  : " The difference stays with the resort (no refund), consistent with our booking policy."}
              </p>
            )}
            {/* Upgrade note — compares against original total so a
                same-rate shift doesn't erroneously flag as upgrade. */}
            {staffMode && delta > 0.01 && (
              <p className="mt-2 text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-2 py-1.5">
                <i className="fas fa-triangle-exclamation mr-1" aria-hidden="true"></i>
                Upgrade creates a <strong>{fmtMoney(delta)}</strong> balance over the original rate. Guest settles this at check-in.
              </p>
            )}
            {droppedFixtureNames.length > 0 && (
              <p className="mt-2 text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-2 py-1.5">
                <i className="fas fa-triangle-exclamation mr-1" aria-hidden="true"></i>
                The new room doesn't include: {droppedFixtureNames.join(", ")}. These will be removed from your booking.
              </p>
            )}
            {addedPackageNames.length > 0 && (
              <p className="mt-2 text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-2 py-1.5">
                <i className="fas fa-box mr-1" aria-hidden="true"></i>
                The new room includes: {addedPackageNames.join(", ")}. Already folded into the balance above.
              </p>
            )}
          </div>
        )}

        {error && (
          <div className="mb-3 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
            {error}
          </div>
        )}

        {/* Actions */}
        <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
          <button type="button" onClick={onClose} disabled={submitting}
            className="px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 rounded-md disabled:opacity-50">
            Cancel
          </button>
          <button type="button" onClick={() => setConfirmOpen(true)} disabled={!canSubmit || submitting}
            className="px-4 py-1.5 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-md disabled:opacity-50 disabled:cursor-not-allowed">
            {submitting
              ? <><i className="fas fa-spinner fa-spin mr-1" />Updating…</>
              : mode === "room"
                ? (staffMode ? "Transfer room" : "Change room")
                : mode === "schedule"
                  ? (staffMode ? "Reschedule" : "Change schedule")
                  : (staffMode ? "Reschedule" : "Confirm change")}
          </button>
        </div>
      </div>

      {/* Confirm-first summary dialog. Shows Current → New side-by-side
          so the guest/staff sees exactly what's about to change before
          the backend writes. Info variant (not danger) because the
          action is reversible via the Undo toast and the grace window. */}
      <ConfirmDialog
        open={confirmOpen && !!targetRoom}
        title={staffMode ? "Reschedule this booking?" : "Confirm your change"}
        variant="info"
        confirmLabel={submitting ? "Updating…" : (staffMode ? "Yes, reschedule" : "Yes, change it")}
        cancelLabel="Go back"
        onCancel={() => { if (!submitting) setConfirmOpen(false); }}
        onConfirm={async () => {
          await handleConfirm();
          setConfirmOpen(false);
        }}
        message={targetRoom ? (
          <div className="text-left space-y-3">
            <p className="text-sm text-slate-600">
              {staffMode
                ? "Review the change before applying — the room, date, and slot will be updated and the booking re-priced."
                : "Review your change before confirming. The booking will be updated with the new room and schedule below."}
            </p>
            <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs space-y-2">
              <div>
                <p className="text-[10px] uppercase tracking-wide text-slate-500 font-semibold mb-0.5">Current</p>
                <p className="text-slate-900">
                  <span className="font-medium">{currentRoomName}</span> · {currentDate} · {currentSlot}
                </p>
              </div>
              <div className="border-t border-slate-200 pt-2">
                <p className="text-[10px] uppercase tracking-wide text-sky-700 font-semibold mb-0.5">New</p>
                <p className="text-slate-900">
                  <span className="font-medium">{targetRoom.name}</span> · {date} · {slot}
                  {nights > 1 ? ` · ${nights} nights` : ""}
                </p>
                <p className="text-slate-600 mt-0.5">
                  New total: <span className="font-semibold text-slate-900">{fmtMoney(newTotal)}</span>
                  {(newTotal - paidAmount) > 0.01 && (
                    <span className="ml-1 text-rose-700">· {fmtMoney(newTotal - paidAmount)} balance at check-in</span>
                  )}
                </p>
              </div>
            </div>
            {droppedFixtureNames.length > 0 && (
              <p className="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-2 py-1.5">
                <i className="fas fa-triangle-exclamation mr-1" aria-hidden="true"></i>
                These extras won't carry over: {droppedFixtureNames.join(", ")}.
              </p>
            )}
          </div>
        ) : null} />

      {/* Fullscreen room-image lightbox. Portaled to body so it sits
          above the modal + its backdrop. Tap backdrop or close button
          to dismiss; Escape key also closes (handler attached above). */}
      {lightboxRoom && lightboxRoom.image && createPortal(
        <div
          ref={lightboxDialogRef}
          className="fixed inset-0 z-[10001] bg-black/85 flex items-center justify-center p-4"
          onClick={() => setLightboxRoom(null)}
          role="dialog"
          aria-modal="true"
          aria-label={`Photo of ${lightboxRoom.name}`}
          tabIndex={-1}
        >
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); setLightboxRoom(null); }}
            aria-label="Close photo preview"
            className="absolute top-4 right-4 w-11 h-11 inline-flex items-center justify-center rounded-full bg-white/20 hover:bg-white/30 text-white text-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          >
            <i className="fas fa-times" aria-hidden="true"></i>
          </button>
          <div className="max-w-3xl w-full" onClick={(e) => e.stopPropagation()}>
            <img
              src={lightboxRoom.image}
              alt={lightboxRoom.name}
              className="w-full max-h-[75vh] object-contain rounded-lg shadow-2xl"
            />
            <div className="mt-3 text-white">
              <p className="text-lg font-bold">{lightboxRoom.name}</p>
              {lightboxRoom.capacity_label && (
                <p className="text-sm text-white/80 mt-0.5 flex items-center gap-1.5">
                  <i className="fas fa-users text-xs" aria-hidden="true"></i>
                  {lightboxRoom.capacity_label}
                </p>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </Modal>
  );
}
