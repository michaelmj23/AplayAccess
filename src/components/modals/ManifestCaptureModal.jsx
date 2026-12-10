import { useEffect, useMemo, useState } from "react";
import Modal from "./Modal.jsx";
import { saveBookingManifest } from "../../lib/frontdeskApi.js";

/**
 * ManifestCaptureModal — captures the per-person guest manifest for a
 * booking. Addresses the "actual guest manifest" panel question: today
 * the system only knows "4 pax", not WHO those 4 people are. DOT
 * accreditation + BIR guestbook + incident response all need named
 * individuals on record.
 *
 * Scope-of-storage contract (enforced server-side too):
 *   - name + age bracket required
 *   - ID type + last-4 digits only (never full IDs)
 *   - minors require a named adult companion
 *   - resort retains these for 90 days post-checkout, then purges
 *
 * The modal seeds N empty rows to match booking.guests so the common
 * case is "fill N names and save". Add / remove rows handle over/under
 * actuals (one guest didn't show, an extra joined). Save does a PUT
 * which replaces the entire manifest in one transaction.
 */
const EMPTY_ROW = () => ({
  name: "",
  age_bracket: "adult",
  companion_name: "",
  id_type: "",
  id_last4: "",
});

const ID_TYPES = [
  { value: "",        label: "— None —" },
  { value: "passport", label: "Passport" },
  { value: "driver",   label: "Driver's License" },
  { value: "umid",     label: "UMID" },
  { value: "sss",      label: "SSS ID" },
  { value: "prc",      label: "PRC" },
  { value: "voter",    label: "Voter's ID" },
  { value: "student",  label: "Student ID" },
  { value: "other",    label: "Other" },
];

export default function ManifestCaptureModal({ open, booking, onClose, onSaved }) {
  const [rows, setRows] = useState([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  // Seed rows when the modal opens: either the existing manifest
  // (editing) or N blanks sized to guests (first-time capture).
  useEffect(() => {
    if (!open || !booking) return;
    const existing = Array.isArray(booking.manifest) ? booking.manifest : [];
    if (existing.length > 0) {
      setRows(existing.map((m) => ({
        name: m.name || "",
        age_bracket: m.ageBracket || "adult",
        companion_name: m.companionName || "",
        id_type: m.idType || "",
        id_last4: m.idLast4 || "",
      })));
    } else {
      const n = Math.max(1, Number(booking.guests || 1));
      setRows(Array.from({ length: n }, EMPTY_ROW));
    }
    setError(null);
  }, [open, booking]);

  const guestCount = Number(booking?.guests || 0);
  const minorCount = useMemo(
    () => rows.filter((r) => r.age_bracket === "minor").length,
    [rows]
  );
  const seniorCount = useMemo(
    () => rows.filter((r) => r.age_bracket === "senior").length,
    [rows]
  );

  const setRow = (i, key, value) => {
    setRows((prev) => prev.map((r, idx) => (idx === i ? { ...r, [key]: value } : r)));
  };
  const addRow = () => setRows((prev) => [...prev, EMPTY_ROW()]);
  const removeRow = (i) => setRows((prev) => prev.filter((_, idx) => idx !== i));

  const validateAndSave = async () => {
    setError(null);
    const cleaned = rows.map((r) => ({
      name: (r.name || "").trim(),
      age_bracket: r.age_bracket,
      companion_name: (r.companion_name || "").trim() || null,
      id_type: (r.id_type || "") || null,
      id_last4: (r.id_last4 || "").trim() || null,
    }));

    for (let i = 0; i < cleaned.length; i++) {
      const r = cleaned[i];
      if (!r.name) {
        setError(`Entry #${i + 1}: name is required.`);
        return;
      }
      if (r.age_bracket === "minor" && !r.companion_name) {
        setError(`Entry #${i + 1} (${r.name}) is a minor — enter an accompanying adult's name.`);
        return;
      }
      if (r.id_last4 && !/^\d{4}$/.test(r.id_last4)) {
        setError(`Entry #${i + 1} (${r.name}): ID digits must be exactly 4 numbers (the last 4 of the ID).`);
        return;
      }
    }

    setSaving(true);
    try {
      const res = await saveBookingManifest(booking.bookingId || booking.id, cleaned);
      onSaved?.(res?.data || null);
      onClose?.();
    } catch (e) {
      const msg = e?.response?.data?.message || e?.message || "Failed to save manifest.";
      setError(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} maxWidth="max-w-3xl" label="Guest manifest" zClass="z-[100000]">
      <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
        <div className="flex items-center gap-3">
          <div className="h-9 w-9 rounded-xl bg-indigo-50 text-indigo-700 flex items-center justify-center">
            <i className="fas fa-id-card" aria-hidden="true"></i>
          </div>
          <div>
            <h3 className="text-lg font-semibold text-slate-900">Guest manifest</h3>
            <p className="text-xs text-slate-500">
              Capture each person on-site. Required for DOT compliance and incident response.
            </p>
          </div>
        </div>
        <button onClick={onClose} aria-label="Close" type="button"
          className="h-11 w-11 rounded-lg hover:bg-slate-100 flex items-center justify-center text-slate-500 hover:text-slate-700 transition">
          <i className="fas fa-times" aria-hidden="true"></i>
        </button>
      </div>

      <div className="px-6 py-4 border-b border-slate-100 bg-slate-50 flex items-center justify-between gap-4">
        <div className="text-sm text-slate-700">
          <strong>{rows.length}</strong> entries
          {guestCount > 0 && (
            <>
              {" "}· booking is for <strong>{guestCount}</strong> pax
              {rows.length !== guestCount && (
                <span className={`ml-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                  rows.length > guestCount
                    ? "bg-amber-50 text-amber-700"
                    : "bg-slate-200 text-slate-700"
                }`}>
                  <i className="fas fa-exclamation-triangle text-[9px]" aria-hidden="true"></i>
                  {rows.length > guestCount ? "over count" : "under count"}
                </span>
              )}
            </>
          )}
          {(minorCount > 0 || seniorCount > 0) && (
            <span className="ml-2 text-xs text-slate-500">
              ({minorCount > 0 && <>{minorCount} minor{minorCount === 1 ? "" : "s"}</>}
              {minorCount > 0 && seniorCount > 0 && ", "}
              {seniorCount > 0 && <>{seniorCount} senior{seniorCount === 1 ? "" : "s"}</>})
            </span>
          )}
        </div>
        <button type="button" onClick={addRow}
          className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 text-xs font-medium transition">
          <i className="fas fa-plus text-[10px]" aria-hidden="true"></i>Add person
        </button>
      </div>

      <div className="px-6 py-4 max-h-[55vh] overflow-y-auto space-y-3">
        {rows.length === 0 && (
          <div className="text-center text-sm text-slate-500 py-8">
            No entries yet. Click “Add person” to begin.
          </div>
        )}
        {rows.map((r, i) => (
          <div key={i} className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
            <div className="flex items-start gap-2">
              <span className="h-7 min-w-7 px-2 rounded-full bg-slate-100 text-slate-600 text-xs font-semibold flex items-center justify-center shrink-0">
                {i + 1}
              </span>
              <div className="flex-1 grid grid-cols-1 sm:grid-cols-5 gap-2">
                <input
                  type="text"
                  value={r.name}
                  onChange={(e) => setRow(i, "name", e.target.value)}
                  placeholder="Full name *"
                  className="sm:col-span-3 h-10 px-3 rounded-lg border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                <select
                  value={r.age_bracket}
                  onChange={(e) => setRow(i, "age_bracket", e.target.value)}
                  className="sm:col-span-2 h-10 px-3 rounded-lg border border-slate-300 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="adult">Adult</option>
                  <option value="minor">Minor (under 18)</option>
                  <option value="senior">Senior (60+)</option>
                </select>
              </div>
              <button type="button" onClick={() => removeRow(i)} aria-label={`Remove entry ${i + 1}`}
                className="h-10 w-10 rounded-lg hover:bg-rose-50 text-rose-500 hover:text-rose-700 flex items-center justify-center transition shrink-0">
                <i className="fas fa-trash text-sm" aria-hidden="true"></i>
              </button>
            </div>

            {r.age_bracket === "minor" && (
              <div className="pl-9">
                <input
                  type="text"
                  value={r.companion_name}
                  onChange={(e) => setRow(i, "companion_name", e.target.value)}
                  placeholder="Accompanying adult's name *"
                  className="w-full h-10 px-3 rounded-lg border border-amber-300 bg-amber-50/50 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>
            )}

            <div className="pl-9 grid grid-cols-1 sm:grid-cols-5 gap-2">
              <select
                value={r.id_type}
                onChange={(e) => setRow(i, "id_type", e.target.value)}
                className="sm:col-span-3 h-10 px-3 rounded-lg border border-slate-200 text-xs bg-white text-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              >
                {ID_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </select>
              <input
                type="text"
                value={r.id_last4}
                onChange={(e) => setRow(i, "id_last4", e.target.value.replace(/\D/g, "").slice(0, 4))}
                placeholder="Last 4 of ID"
                maxLength={4}
                inputMode="numeric"
                className="sm:col-span-2 h-10 px-3 rounded-lg border border-slate-200 text-xs text-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>
          </div>
        ))}
      </div>

      <div className="px-6 py-3 border-t border-slate-200 bg-slate-50 text-[11px] text-slate-500">
        <i className="fas fa-shield-alt mr-1.5" aria-hidden="true"></i>
        We never store full ID numbers. Only name, age bracket, and the last 4 digits of the ID are kept — deleted 90 days after check-out.
      </div>

      {error && (
        <div className="px-6 py-2 bg-rose-50 border-t border-rose-200 text-sm text-rose-700">
          <i className="fas fa-exclamation-circle mr-1.5" aria-hidden="true"></i>{error}
        </div>
      )}

      <div className="flex items-center justify-end gap-2 px-6 py-4 border-t border-slate-200">
        <button type="button" onClick={onClose}
          className="h-11 px-4 rounded-xl border border-slate-300 text-slate-700 hover:bg-slate-50 text-sm font-medium transition">
          Cancel
        </button>
        <button type="button" onClick={validateAndSave} disabled={saving || rows.length === 0}
          className="h-11 px-4 rounded-xl bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 text-sm font-semibold transition inline-flex items-center gap-2">
          {saving && <i className="fas fa-spinner fa-spin text-xs" aria-hidden="true"></i>}
          {saving ? "Saving…" : "Save manifest"}
        </button>
      </div>
    </Modal>
  );
}
