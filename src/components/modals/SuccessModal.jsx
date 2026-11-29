// src/components/modals/SuccessModal.jsx
import { useState } from "react";
import Modal from "./Modal.jsx";
import { Link } from "react-router-dom";
import { downloadGuestReceipt } from "../../lib/bookingApi.js";
import ConfirmDialog from "../ui/ConfirmDialog.jsx";
import { useAuth } from "../../context/AuthContext.jsx";

/**
 * @param {{ open, onClose, booking, guestMode }} props
 * booking shape (optional):
 *   { roomType, checkIn, checkOut, guests, paymentMethod, totals, bookingData }
 * guestMode: true = guest booking (no account), show download receipt instead of dashboard link
 *
 * Note: parent pages pass guestMode based on the state at submit time
 * (successIsGuest). If the user signed in mid-flow via the account-exists
 * inline sign-in, the parent doesn't know — we shadow the prop here with
 * (guestModeProp && !user) so a signed-in user always sees the dashboard
 * CTA instead of the "download or lose it forever" guest copy.
 */
export default function SuccessModal({ open, onClose, booking = null, guestMode: guestModeProp = false }) {
  const { user } = useAuth();
  const guestMode = guestModeProp && !user;
  const [downloading, setDownloading]   = useState(false);
  const [downloadError, setDownloadError] = useState("");
  const [closeConfirm, setCloseConfirm] = useState(false);

  function handleClose() {
    if (guestMode) { setCloseConfirm(true); return; }
    onClose();
  }

  // Build a booking reference from the DB id if available
  const bookingId = booking?.bookingData?.id ?? null;
  const guestToken = booking?.guestToken ?? null;
  const ref = booking?.bookingData?.res_id
    ?? (bookingId ? "APL-" + String(bookingId) : null);

  async function handleDownloadReceipt() {
    if (!guestToken) return;
    setDownloading(true);
    setDownloadError("");
    try {
      const blob = await downloadGuestReceipt(guestToken);
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement("a");
      a.href     = url;
      a.download = `${ref}-booking-confirmation.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setDownloadError("Could not download confirmation. Please contact the resort.");
    } finally {
      setDownloading(false);
    }
  }

  return (
    <>
    <Modal open={open} onClose={handleClose} maxWidth="max-w-lg" labelledBy="success-modal-title">
      <div className="p-6">
        {/* Header */}
        <div className="flex items-start gap-4 mb-5">
          <div className="h-12 w-12 rounded-full bg-green-100 flex items-center justify-center shrink-0">
            <i className="fas fa-check text-green-600 text-xl" aria-hidden="true"></i>
          </div>
          <div>
            <h3 id="success-modal-title" className="text-lg font-semibold text-gray-900">Booking Successful!</h3>
            <p className="text-sm text-gray-600 mt-0.5">
              Thank you for choosing Aplaya Beach Resort.
            </p>
          </div>
        </div>

        {/* Booking summary card */}
        {booking && (
          <div className="bg-blue-50 rounded-lg p-4 mb-4 space-y-2 text-sm">
            {ref && (
              <div className="flex justify-between">
                <span className="text-gray-600">Booking Reference</span>
                <span className="font-bold text-blue-700">{ref}</span>
              </div>
            )}
            {Array.isArray(booking.roomNames) && booking.roomNames.length > 1 ? (
              <div className="flex justify-between items-start gap-3">
                <span className="text-gray-600 shrink-0">
                  Rooms <span className="text-xs text-gray-400">({booking.roomNames.length})</span>
                </span>
                <ul className="text-right font-medium text-gray-900 space-y-0.5 min-w-0">
                  {booking.roomNames.map((n, i) => (
                    <li key={i} className="truncate">{n}</li>
                  ))}
                </ul>
              </div>
            ) : (
              <div className="flex justify-between">
                <span className="text-gray-600">Room</span>
                <span className="font-medium text-gray-900">
                  {booking.roomType}
                  {booking.unitLabel && (
                    <span className="ml-1 text-indigo-700"> · {booking.unitLabel}</span>
                  )}
                </span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-gray-600">Check-in</span>
              <span className="font-medium text-gray-900">{booking.checkIn}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-600">Check-out</span>
              <span className="font-medium text-gray-900">{booking.checkOut}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-600">Guests</span>
              <span className="font-medium text-gray-900">{booking.guests}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-600">Payment</span>
              <span className="font-medium text-gray-900">{booking.paymentMethod}</span>
            </div>
            {booking.gcashRef && (
              <div className="flex justify-between items-center gap-3">
                <span className="text-gray-600 shrink-0">GCash Ref</span>
                <span className="font-mono text-xs font-semibold text-gray-900 tracking-tight break-all text-right">
                  {booking.gcashRef}
                </span>
              </div>
            )}
            {booking.totals && (
              <>
                <div className="border-t border-blue-200 pt-2 flex justify-between">
                  <span className="text-gray-600">Reservation Fee (Paid)</span>
                  <span className="font-semibold text-gray-900">
                    ₱{Number(booking.totals.reservationFee).toLocaleString()}
                  </span>
                </div>
                <div className="flex justify-between text-xs text-gray-500">
                  <span>Balance Due at Check-in</span>
                  <span>₱{Number(booking.totals.balanceDue).toLocaleString()}</span>
                </div>
              </>
            )}
          </div>
        )}

        {/* Guest mode notice */}
        {guestMode ? (
          <>
            <div className="bg-amber-50 border border-amber-200 rounded-lg px-3 py-2.5 mb-4 text-xs text-amber-800 flex items-start gap-2">
              <i className="fas fa-info-circle mt-0.5 shrink-0 text-amber-500"></i>
              <span>
                You booked as a guest. <strong>Download your booking confirmation now</strong> — this is the only way to retrieve your booking details without contacting the resort.
              </span>
            </div>

            {downloadError && (
              <p className="text-xs text-red-600 mb-3">
                <i className="fas fa-exclamation-circle mr-1"></i>{downloadError}
              </p>
            )}

            <div className="flex flex-col gap-2">
              <button
                onClick={handleDownloadReceipt}
                disabled={downloading || !guestToken}
                type="button"
                className="w-full inline-flex items-center justify-center gap-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-medium py-2.5 min-h-11 px-4 rounded-lg text-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2"
              >
                {downloading
                  ? <><i className="fas fa-spinner fa-spin" aria-hidden="true"></i> Downloading...</>
                  : <><i className="fas fa-file-pdf" aria-hidden="true"></i> Download Confirmation (PDF)</>}
              </button>
              <button
                onClick={handleClose}
                type="button"
                className="w-full bg-gray-100 hover:bg-gray-200 text-gray-700 font-medium py-2.5 min-h-11 px-4 rounded-lg text-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
              >
                <i className="fas fa-times mr-1" aria-hidden="true"></i>Close
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="text-xs text-gray-600 mb-4">
              You can view and manage your booking anytime from your dashboard.
            </p>
            <div className="flex gap-3">
              <Link
                to="/dashboard/bookings"
                onClick={handleClose}
                className="flex-1 text-center bg-blue-600 hover:bg-blue-700 text-white font-medium py-2.5 min-h-11 px-4 rounded-lg text-sm transition inline-flex items-center justify-center gap-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2"
              >
                <i className="fas fa-calendar-check" aria-hidden="true"></i>View My Bookings
              </Link>
              <button
                onClick={handleClose}
                type="button"
                className="flex-1 bg-gray-100 hover:bg-gray-200 text-gray-700 font-medium py-2.5 min-h-11 px-4 rounded-lg text-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
              >
                <i className="fas fa-times mr-1" aria-hidden="true"></i>Close
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>

    <ConfirmDialog
      open={closeConfirm}
      variant="warning"
      title="Close without downloading?"
      message="Once you close this window, you will not be able to retrieve your booking confirmation again. Make sure to download it before closing."
      confirmLabel="Close anyway"
      cancelLabel="Go back"
      onConfirm={() => { setCloseConfirm(false); onClose(); }}
      onCancel={() => setCloseConfirm(false)}
    />
    </>
  );
}
