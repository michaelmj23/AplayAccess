import { Link } from "react-router-dom";
import { Helmet } from "react-helmet-async";
import { useEffect, useState } from "react";
import { api } from "../lib/api";

/**
 * Terms & Conditions — Aplaya Beach Resort.
 *
 * Booking rules drawn from what's already enforced in code:
 *   - Per-slot reservation fee pct read live from Setting::pricing()
 *   - Entrance fee per pax, collected at the gate, not online
 *   - No refund on downgrade (BookingController::transferRoom policy)
 *   - Receipts are "Booking Confirmations," not BIR Official Receipts
 *   - Auto-cancel of Pending bookings unpaid for 30 minutes
 *
 * Placeholders to fill before going live:
 *   April 24, 2026   — revision date
 *
 * Cavite is hard-coded as the governing venue per the resort's
 * physical location. Owner should confirm.
 */
export default function Terms() {
  // Pull live pricing so the "reservation fee" copy matches whatever
  // the owner set in /owner/settings. Falls through to a neutral
  // "varies by slot" phrase when the fetch hasn't landed or slots
  // disagree — keeps the Terms page honest instead of hardcoding 20%.
  const [pricing, setPricing] = useState(null);
  useEffect(() => {
    let cancelled = false;
    api.get('/api/pricing')
      .then(r => { if (!cancelled) setPricing(r?.data?.data ?? r?.data ?? null); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);
  const reservationFeeLabel = (() => {
    if (!pricing) return 'a reservation fee shown at checkout';
    const legacy = Number(pricing.reservation_fee_pct ?? NaN);
    const day    = Number(pricing.reservation_fee_pct_day   ?? legacy);
    const night  = Number(pricing.reservation_fee_pct_night ?? legacy);
    const h24    = Number(pricing.reservation_fee_pct_24hr  ?? legacy);
    const vals = [day, night, h24].filter(v => Number.isFinite(v));
    if (vals.length === 0) return 'a reservation fee shown at checkout';
    const allEqual = vals.every(v => v === vals[0]);
    if (allEqual) return <><strong>{vals[0]}% reservation fee</strong></>;
    return <>a <strong>reservation fee that varies by slot type</strong> (Day {day}%, Night {night}%, 24-hour {h24}%)</>;
  })();
  return (
    <div className="pt-16 bg-sky-50 min-h-screen">
      <Helmet>
        <title>Terms & Conditions — Aplaya Beach Resort</title>
        <meta name="description" content="Booking, payment, cancellation, and conduct rules for using the Aplaya Beach Resort booking system." />
      </Helmet>

      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-12 md:py-16">
        <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-8 md:p-10 space-y-6 text-slate-700 leading-relaxed">
          <header>
            <p className="text-xs uppercase tracking-[0.2em] text-sky-600 font-semibold mb-2">Legal</p>
            <h1 className="text-3xl md:text-4xl font-bold text-slate-900 mb-3">Terms &amp; Conditions</h1>
            <p className="text-sm text-slate-500">
              <strong>Last updated:</strong> April 24, 2026
            </p>
          </header>

          <section className="space-y-3">
            <p>
              By using the Aplaya Beach Resort website or booking system ("the Service"), you
              agree to these Terms. If you do not agree, please do not use the Service.
            </p>
            <p>
              These Terms work alongside our <Link to="/privacy" className="text-sky-600 hover:underline font-medium">Privacy Policy</Link>,
              which explains how we handle your personal data.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-bold text-slate-900 mt-4 mb-2">1. Accounts</h2>
            <ul className="list-disc pl-6 space-y-1">
              <li>You must be 18 years or older to create an account.</li>
              <li>Provide accurate contact information. You are responsible for keeping your login credentials private.</li>
              <li>One account per person. Sharing, selling, or transferring accounts is not allowed.</li>
              <li>We may suspend or delete accounts that abuse the service, send spam, or attempt to bypass security.</li>
            </ul>
          </section>

          <section>
            <h2 className="text-xl font-bold text-slate-900 mt-4 mb-2">2. Bookings</h2>
            <ul className="list-disc pl-6 space-y-1">
              <li>Room and cottage rates are shown on the <Link to="/rooms" className="text-sky-600 hover:underline">Rooms</Link> page at the time of booking and apply to the booking type you select (Day, Night, or 24-hour).</li>
              <li>Rates shown include any add-ons attached to the room as a package. Optional add-ons (videoke, extra pillows, etc.) are charged separately.</li>
              <li>An <strong>entrance fee per guest</strong> is collected at the resort gate at check-in — it is <strong>not</strong> included in the online amount.</li>
              <li>Bookings are confirmed only after payment (or the required reservation deposit) is received.</li>
              <li>A guest may only hold <strong>one active pending booking</strong> at a time. Finish payment on the current one before starting another.</li>
            </ul>
          </section>

          <section>
            <h2 className="text-xl font-bold text-slate-900 mt-4 mb-2">3. Payment</h2>
            <ul className="list-disc pl-6 space-y-1">
              <li>We accept <strong>GCash</strong> for online bookings, and cash at the resort counter for walk-ins or balance settlement.</li>
              <li>You may pay in full online or pay {reservationFeeLabel} to secure the booking; the balance is due at the resort counter on arrival. The exact amount is shown on the checkout screen.</li>
              <li>Pending bookings not paid within <strong>30 minutes</strong> are automatically cancelled to free up the room for other guests.</li>
              <li>Applicable promo codes are validated at checkout. Expired or invalid codes are silently ignored — the regular rate applies.</li>
            </ul>
          </section>

          <section id="cancellation-forfeiture">
            <h2 className="text-xl font-bold text-slate-900 mt-4 mb-2">4. Cancellation, no-show &amp; forfeiture</h2>
            <ul className="list-disc pl-6 space-y-1">
              <li>You may cancel a Pending or Confirmed booking from the <em>My Bookings</em> page any time before check-in.</li>
              <li><strong>No-show forfeiture (online bookings).</strong> If you do not arrive and check in on the booked day, your booking is marked <em>No-Show</em> and <strong>100% of what you paid is forfeited</strong> — this applies whether you paid the reservation deposit only or the full room total. No refund is issued.</li>
              <li><strong>Reservation deposits are non-refundable</strong> on cancel — they secure the room against the opportunity cost of holding it for you.</li>
              <li>Payments already made for a room that was not yet occupied may be forfeited unless otherwise agreed at the resort's discretion.</li>
              <li><strong>No refund on room downgrade.</strong> If you transfer to a cheaper room after paying, the price difference is not refunded — the resort absorbs the credit internally.</li>
              <li><strong>Upgrade payment.</strong> If you transfer to a more expensive room, the price difference is collected at the resort counter.</li>
              <li>Walk-in / counter bookings paid in cash at the resort follow the counter's own refund practice and are handled directly by staff; this forfeiture clause governs online-paid reservations.</li>
            </ul>
          </section>

          <section>
            <h2 className="text-xl font-bold text-slate-900 mt-4 mb-2">5. Check-in &amp; conduct</h2>
            <ul className="list-disc pl-6 space-y-1">
              <li>Check-in times follow the booking type: Day (7 AM – 5 PM), Night (6 PM – 6 AM), 24-hour (arrive any time on the booked day, check-out 6 AM the next morning).</li>
              <li>Present a valid ID and the booking's reservation number at the gate. The resort may refuse entry for identification mismatches.</li>
              <li>Guest headcount may be verified at the gate. Additional entrance fees apply for any unregistered guests.</li>
              <li>Treat resort staff and other guests respectfully. We reserve the right to end a stay without refund for harassment, intoxication that threatens safety, property damage, or illegal activity on premises.</li>
            </ul>
          </section>

          <section>
            <h2 className="text-xl font-bold text-slate-900 mt-4 mb-2">6. Receipts</h2>
            <p>
              The PDF we generate (labeled <em>Booking Confirmation</em>) is a system-generated
              summary of your booking. It is <strong>not</strong> a BIR Official Receipt. Actual
              Official Receipts are issued manually at the resort counter from a BIR-registered
              booklet upon request.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-bold text-slate-900 mt-4 mb-2">7. Reviews &amp; messages</h2>
            <ul className="list-disc pl-6 space-y-1">
              <li>Reviews you submit are visible to other guests and resort staff. Keep them honest and relevant to your stay.</li>
              <li>The in-app chat is monitored by resort staff during business hours. Do not share passwords, card numbers, or sensitive information through it.</li>
              <li>We may remove content that is abusive, misleading, contains personal data of other guests, or violates the law.</li>
              <li>Users who repeatedly send abusive or spam messages may have their messaging privileges restricted.</li>
            </ul>
          </section>

          <section>
            <h2 className="text-xl font-bold text-slate-900 mt-4 mb-2">8. Availability &amp; disclaimers</h2>
            <ul className="list-disc pl-6 space-y-1">
              <li>We aim to keep the booking system available but do not guarantee uninterrupted service. Maintenance windows and outages can happen.</li>
              <li>Prices, room photos, and amenities on the site are maintained to be accurate but may be updated at any time; the rate confirmed at the point of booking is the rate we honor.</li>
              <li>To the extent permitted by law, Aplaya Beach Resort is not liable for indirect, incidental, or consequential damages arising from use of the Service.</li>
            </ul>
          </section>

          <section>
            <h2 className="text-xl font-bold text-slate-900 mt-4 mb-2">9. Governing law</h2>
            <p>
              These Terms are governed by the laws of the Republic of the Philippines. Any
              disputes will be resolved in the appropriate courts of Cavite, where the resort
              is located.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-bold text-slate-900 mt-4 mb-2">10. Changes</h2>
            <p>
              We may update these Terms over time. Material changes will be announced. Continued
              use of the Service after a change means you accept the new Terms.
            </p>
          </section>

          <footer className="pt-6 mt-6 border-t border-slate-100 text-sm text-slate-500 flex flex-wrap items-center gap-3 justify-between">
            <span>See also our <Link to="/privacy" className="text-sky-600 hover:underline font-medium">Privacy Policy</Link>.</span>
            <Link to="/" className="text-sky-600 hover:underline font-medium">← Back to home</Link>
          </footer>
        </div>
      </div>
    </div>
  );
}
