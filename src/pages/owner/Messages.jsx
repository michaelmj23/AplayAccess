import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { Helmet } from "react-helmet-async";
import { getAdminMessages, replyAdminMessage, markAdminMessageRead, deleteAdminMessage, toggleMessagingBlock, getActiveGuestsForMessaging, composeAdminMessage, getAutoReplies, createAutoReply, updateAutoReply, deleteAutoReply } from "../../lib/adminApi";
import Modal from "../../components/modals/Modal.jsx";
import Avatar from "../../components/ui/Avatar.jsx";
import ConfirmDialog from "../../components/ui/ConfirmDialog.jsx";
import Toast, { useToast } from "../../components/ui/Toast";
import Tooltip from "../../components/ui/Tooltip.jsx";
import useDebounce from "../../hooks/useDebounce.js";
import { fmtDateTime } from "../../lib/format";
import { useNotifications } from "../../context/NotificationContext.jsx";
import { useAuth } from "../../context/AuthContext.jsx";

// ─── helpers ──────────────────────────────────────────────────────────────────
// Local alias: the original "fmtDate" here included time — it was really fmtDateTime
const fmtDate = fmtDateTime;

function timeAgo(str) {
  if (!str) return "";
  const diff = Date.now() - new Date(str.replace(" ", "T")).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1)  return "Just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function initials(name = "") {
  return name.split(" ").map(w => w[0]).join("").toUpperCase().slice(0, 2) || "?";
}

// Linkify public-route paths (/rooms, /resort, /gallery…) in auto-reply
// and manual message bodies so staff can click to open the referenced
// page in a new tab instead of copy-pasting from the chat bubble.
// Mirrors the regex in src/components/ChatWidget.jsx BotText.
const ROUTE_RE = /(\/(?:rooms|resort|gallery|dashboard|announcements)(?:\/[a-z-]*)?\b)/g;
function renderBodyWithLinks(body) {
  if (!body) return body;
  const parts = String(body).split(ROUTE_RE);
  return parts.map((part, i) =>
    /^\/(?:rooms|resort|gallery|dashboard|announcements)/.test(part)
      ? <a key={i} href={part} target="_blank" rel="noopener noreferrer" className="underline font-semibold hover:opacity-80">{part}</a>
      : <span key={i}>{part}</span>
  );
}

const MATCH_TYPES = [
  { value: "contains",    label: "Contains",    desc: "Keyword appears anywhere" },
  { value: "exact",       label: "Exact",       desc: "Message is exactly the keyword" },
  { value: "starts_with", label: "Starts with", desc: "Message begins with keyword" },
];

const BLANK_RULE = { keyword: "", response: "", match_type: "contains", is_active: true, priority: 0 };

// ─── Thread Skeleton ──────────────────────────────────────────────────────────
function ThreadSkeleton() {
  return Array.from({ length: 6 }).map((_, i) => (
    <div key={i} className="px-4 py-3.5 border-b border-slate-100 flex items-start gap-3 animate-pulse">
      <div className="w-10 h-10 rounded-full bg-slate-200 shrink-0"></div>
      <div className="flex-1 space-y-2">
        <div className="flex items-center justify-between">
          <div className="h-3.5 bg-slate-200 rounded w-24"></div>
          <div className="h-3 bg-slate-200 rounded w-10"></div>
        </div>
        <div className="h-3 bg-slate-200 rounded w-3/4"></div>
        <div className="h-2.5 bg-slate-200 rounded w-1/2"></div>
      </div>
    </div>
  ));
}

// ─── Thread List Item ──────────────────────────────────────────────────────────
function ThreadItem({ thread, active, onClick }) {
  const lastReply    = thread.replies?.at(-1);
  const preview      = lastReply?.body ?? thread.body;
  const unread       = !thread.is_read;
  const hasResortRep = thread.replies?.some(r => r.sender_type === "resort");

  return (
    <button
      onClick={onClick}
      className={`w-full text-left px-4 py-3.5 border-b border-slate-100 transition-colors flex items-start gap-3
        ${active ? "bg-sky-50 border-l-4 border-l-sky-500" : "hover:bg-slate-50 border-l-4 border-l-transparent"}`}
    >
      <Avatar
        src={thread.sender_avatar}
        name={thread.sender}
        className="shrink-0 h-10 w-10"
        fallbackClassName={`text-sm font-bold ${
          unread ? "bg-sky-600 text-white" : "bg-slate-200 text-slate-600"
        }`}
      />

      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2 mb-0.5">
          <span className={`text-sm truncate ${unread ? "font-bold text-slate-900" : "font-medium text-slate-700"}`}>
            {thread.sender}
          </span>
          <span className="text-[11px] text-slate-400 shrink-0">{timeAgo(thread.created_at)}</span>
        </div>

        <p className={`text-xs truncate mb-1 ${unread ? "font-semibold text-slate-800" : "text-slate-500"}`}>
          {thread.subject}
        </p>

        <p className="text-[11px] text-slate-400 truncate">{preview}</p>

        <div className="flex items-center gap-2 mt-1">
          {unread && (
            <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-sky-700 bg-sky-100 px-1.5 py-0.5 rounded-full">
              <span className="w-1.5 h-1.5 rounded-full bg-sky-500 inline-block"></span>New
            </span>
          )}
          {hasResortRep ? (
            <span className="text-[10px] text-emerald-600 bg-emerald-50 px-1.5 py-0.5 rounded-full font-medium">
              <i className="fas fa-check mr-0.5" aria-hidden="true"></i>Replied
            </span>
          ) : (
            <span className="text-[10px] text-amber-600 bg-amber-50 px-1.5 py-0.5 rounded-full font-medium">
              <i className="fas fa-clock mr-0.5" aria-hidden="true"></i>Needs reply
            </span>
          )}
          {thread.sender_messaging_blocked && (
            <span className="text-[10px] text-rose-700 bg-rose-50 px-1.5 py-0.5 rounded-full font-medium">
              <i className="fas fa-ban mr-0.5" aria-hidden="true"></i>Restricted
            </span>
          )}
        </div>
      </div>
    </button>
  );
}

// ─── Message Bubble ────────────────────────────────────────────────────────────
function Bubble({ msg, isStaff }) {
  // sender_avatar may be present on either side now. Falls back to the
  // sender's initials in a colored circle when no avatar URL exists
  // (auto-reply rules, legacy rows, guests who never set one).
  return (
    <div className={`flex items-end gap-2 ${isStaff ? "justify-end" : "justify-start"}`}>
      {!isStaff && (
        <Avatar
          src={msg.sender_avatar}
          name={msg.sender}
          className="shrink-0 h-7 w-7"
          fallbackClassName="bg-slate-300 text-slate-700 text-[10px] font-bold"
        />
      )}
      <div className={`max-w-[72%] ${isStaff ? "items-end" : "items-start"} flex flex-col gap-1`}>
        <div className={`px-4 py-2.5 rounded-2xl text-sm leading-relaxed shadow-sm
          ${isStaff
            ? "bg-sky-600 text-white rounded-br-sm"
            : "bg-white text-slate-800 border border-slate-200 rounded-bl-sm"}`}>
          {renderBodyWithLinks(msg.body)}
        </div>
        <span className="text-[10px] text-slate-400 px-1">
          {isStaff ? `${msg.sender} · ` : ""}{fmtDate(msg.created_at)}
        </span>
      </div>
      {isStaff && (
        <Avatar
          src={msg.sender_avatar}
          name={msg.sender}
          className="shrink-0 h-7 w-7"
          fallbackClassName="bg-sky-100 text-sky-700 text-[10px] font-bold"
        />
      )}
    </div>
  );
}

// ─── Auto-Reply Rules Panel ───────────────────────────────────────────────────
function AutoReplyPanel({ open, onClose, showToast }) {
  const [rules, setRules]       = useState([]);
  const [loading, setLoading]   = useState(true);
  const [editing, setEditing]   = useState(null);   // null = list view, object = edit/create
  const [saving, setSaving]     = useState(false);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const undoRef = useRef(null);

  const loadRules = useCallback(() => {
    setLoading(true);
    getAutoReplies()
      .then(r => setRules(r.data.data ?? r.data))
      .catch(() => showToast("Failed to load auto-reply rules.", "error"))
      .finally(() => setLoading(false));
  }, [showToast]);

  useEffect(() => { if (open) loadRules(); }, [open, loadRules]);
  useEffect(() => () => { if (undoRef.current) clearTimeout(undoRef.current.timer); }, []);

  // Save flow: form submit → requestSaveRule (validates + opens
  // confirm) → user confirms → saveRule (does the API call). Auto-
  // reply rules fire on every inbound message — confirm gates the
  // commit per the page-wide policy on mutating actions.
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);

  // Reset the save confirmation flag whenever edit mode exits. Without
  // this, a stale `saveConfirmOpen: true` leaked from the Edit view
  // (e.g. click Save Changes → the confirm appears → click Cancel on
  // the Edit modal instead of the confirm) would be picked up by the
  // list view's own ConfirmDialog on the next render and open with
  // an empty/wrong keyword.
  useEffect(() => {
    if (!editing) setSaveConfirmOpen(false);
  }, [editing]);

  function requestSaveRule(e) {
    e.preventDefault();
    if (!editing.keyword?.trim() || !editing.response?.trim()) {
      showToast("Keyword and response are required.", "error");
      return;
    }
    setSaveConfirmOpen(true);
  }

  async function saveRule() {
    setSaveConfirmOpen(false);
    setSaving(true);
    const payload = {
      keyword:    editing.keyword.trim(),
      response:   editing.response.trim(),
      match_type: editing.match_type || "contains",
      is_active:  Boolean(editing.is_active),
      priority:   Number(editing.priority) || 0,
    };
    try {
      if (editing.id) {
        await updateAutoReply(editing.id, payload);
        showToast("Rule updated.", "success");
      } else {
        await createAutoReply(payload);
        showToast("Rule created.", "success");
      }
      setEditing(null);
      loadRules();
    } catch (err) {
      showToast(err?.response?.data?.message || "Failed to save rule.", "error");
    } finally {
      setSaving(false);
    }
  }

  function handleDelete(rule) {
    if (undoRef.current) { clearTimeout(undoRef.current.timer); undoRef.current = null; }

    setRules(prev => prev.filter(r => r.id !== rule.id));
    setDeleteTarget(null);

    const timer = setTimeout(async () => {
      try { await deleteAutoReply(rule.id); }
      catch { setRules(prev => [...prev, rule]); showToast("Failed to delete rule.", "error"); }
      undoRef.current = null;
    }, 6000);

    undoRef.current = { timer, rule };
    showToast(`"${rule.keyword}" deleted.`, "success", {
      label: "Undo",
      onClick: () => { clearTimeout(timer); undoRef.current = null; setRules(prev => [...prev, rule]); },
    });
  }

  async function toggleActive(rule) {
    try {
      await updateAutoReply(rule.id, { is_active: !rule.is_active });
      setRules(prev => prev.map(r => r.id === rule.id ? { ...r, is_active: !r.is_active } : r));
      showToast(`"${rule.keyword}" ${rule.is_active ? "disabled" : "enabled"}.`, "success");
    } catch {
      showToast("Failed to update rule.", "error");
    }
  }

  // ── Edit/Create form ──
  if (editing) {
    return (
      <Modal open={open} onClose={() => setEditing(null)} maxWidth="max-w-lg" label={editing && editing.id ? 'Edit auto-reply rule' : 'Create auto-reply rule'}>
        <form onSubmit={requestSaveRule}>
          <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="h-10 w-10 rounded-xl bg-violet-100 flex items-center justify-center">
                <i className="fas fa-robot text-violet-600 text-lg" aria-hidden="true"></i>
              </div>
              <div>
                <h2 className="text-lg font-bold text-slate-900">{editing.id ? "Edit Rule" : "New Auto-Reply Rule"}</h2>
                <p className="text-xs text-slate-400">{editing.id ? "Update keyword trigger and response" : "Define a keyword and automated response"}</p>
              </div>
            </div>
            <button type="button" onClick={() => setEditing(null)}
              className="h-11 w-11 rounded-lg hover:bg-slate-100 flex items-center justify-center text-slate-400 hover:text-slate-600 transition">
              <i className="fas fa-times" aria-hidden="true"></i>
            </button>
          </div>

          <div className="p-6 space-y-5 max-h-[70vh] overflow-y-auto">
            {/* Keyword */}
            <div className="rounded-xl border border-slate-200 bg-slate-50/50 overflow-hidden">
              <div className="px-4 py-2.5 border-b border-slate-200 bg-white">
                <h3 className="text-sm font-semibold text-slate-800 flex items-center gap-2">
                  <span className="h-5 w-5 rounded-md bg-sky-100 flex items-center justify-center">
                    <i className="fas fa-key text-sky-500 text-[10px]" aria-hidden="true"></i>
                  </span>Trigger
                </h3>
              </div>
              <div className="p-4 space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">Keyword <span className="text-red-400">*</span></label>
                  <input required placeholder="e.g. price, check-in, wifi" value={editing.keyword}
                    onChange={e => setEditing(prev => ({ ...prev, keyword: e.target.value }))}
                    aria-label="Keyword"
                    className="w-full px-3.5 py-2.5 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-400 focus:border-violet-400 text-sm placeholder:text-slate-300 transition" />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-2 uppercase tracking-wide">Match Type</label>
                  <div className="grid grid-cols-3 gap-2">
                    {MATCH_TYPES.map(mt => {
                      const isActive = editing.match_type === mt.value;
                      return (
                        <button key={mt.value} type="button" onClick={() => setEditing(prev => ({ ...prev, match_type: mt.value }))}
                          className={`flex flex-col items-center gap-1 p-3 border rounded-lg transition-all ${
                            isActive ? "bg-violet-50 border-violet-300 ring-1 ring-violet-200" : "bg-white border-slate-200 hover:border-slate-300"
                          }`}>
                          <span className={`text-xs font-semibold ${isActive ? "text-violet-700" : "text-slate-700"}`}>{mt.label}</span>
                          <span className="text-[10px] text-slate-400">{mt.desc}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">Priority</label>
                  <input type="number" min={0} max={100} value={editing.priority}
                    onChange={e => setEditing(prev => ({ ...prev, priority: e.target.value }))}
                    aria-label="Priority"
                    className="w-24 px-3.5 py-2.5 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-400 text-sm transition" />
                  <p className="text-[10px] text-slate-400 mt-1">Higher priority rules are checked first.</p>
                </div>
              </div>
            </div>

            {/* Response */}
            <div className="rounded-xl border border-slate-200 bg-slate-50/50 overflow-hidden">
              <div className="px-4 py-2.5 border-b border-slate-200 bg-white">
                <h3 className="text-sm font-semibold text-slate-800 flex items-center gap-2">
                  <span className="h-5 w-5 rounded-md bg-emerald-100 flex items-center justify-center">
                    <i className="fas fa-reply text-emerald-500 text-[10px]" aria-hidden="true"></i>
                  </span>Auto-Reply Message
                </h3>
              </div>
              <div className="p-4">
                <textarea required rows={4} placeholder="The automated response sent to the guest..."
                  value={editing.response}
                  onChange={e => setEditing(prev => ({ ...prev, response: e.target.value }))}
                  aria-label="Response template"
                  className="w-full px-3.5 py-2.5 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-400 focus:border-violet-400 text-sm placeholder:text-slate-300 transition resize-none" />
                <p className={`text-[10px] mt-1 ${editing.response.length > 1800 ? "text-rose-500" : "text-slate-400"}`}>
                  {editing.response.length}/2000
                </p>
              </div>
            </div>

            {/* Active toggle */}
            <div className="rounded-xl border border-slate-200 bg-slate-50/50 overflow-hidden">
              <div className="p-4">
                <div onClick={() => setEditing(prev => ({ ...prev, is_active: !prev.is_active }))}
                  role="button" tabIndex={0}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setEditing(prev => ({ ...prev, is_active: !prev.is_active })); } }}
                  className="flex items-center justify-between cursor-pointer select-none p-3 bg-white rounded-lg border border-slate-200 hover:border-slate-300 transition">
                  <div className="flex items-center gap-3">
                    <div className={`h-8 w-8 rounded-lg flex items-center justify-center ${editing.is_active ? "bg-emerald-100" : "bg-slate-100"}`}>
                      <i className={`fas ${editing.is_active ? "fa-check-circle text-emerald-500" : "fa-pause-circle text-slate-400"}`} aria-hidden="true"></i>
                    </div>
                    <div>
                      <p className="text-sm font-medium text-slate-700">{editing.is_active ? "Active" : "Inactive"}</p>
                      <p className="text-xs text-slate-400">{editing.is_active ? "This rule will trigger on matching messages" : "This rule is disabled"}</p>
                    </div>
                  </div>
                  <div className={`relative w-11 h-6 rounded-full transition-colors ${editing.is_active ? "bg-success-ring" : "bg-slate-300"}`}>
                    <div className={`absolute top-1 w-4 h-4 bg-white rounded-full shadow transition-all ${editing.is_active ? "left-6" : "left-1"}`} />
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="px-6 py-4 border-t border-slate-200 flex justify-end gap-3">
            <button type="button" onClick={() => setEditing(null)}
              className="px-5 py-2.5 text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50 text-sm font-medium transition">Cancel</button>
            <button type="submit" disabled={saving}
              className="px-5 py-2.5 bg-violet-600 hover:bg-violet-700 text-white rounded-lg text-sm font-semibold disabled:opacity-60 shadow-sm transition">
              {saving ? <><i className="fas fa-spinner fa-spin mr-2" aria-hidden="true"></i>Saving...</> : <><i className="fas fa-check mr-2" aria-hidden="true"></i>{editing.id ? "Save Changes" : "Create Rule"}</>}
            </button>
          </div>
        </form>

        {/* Save confirmation must live inside the edit-mode return
            too — the list-view copy at the bottom of the component
            never mounts while `editing` is truthy, so without this
            the Save Changes click set saveConfirmOpen=true and
            nothing was there to react to it. */}
        <ConfirmDialog
          open={saveConfirmOpen}
          title={editing?.id ? "Save rule changes?" : "Create auto-reply rule?"}
          message={editing?.id
            ? <>Save changes to the rule for <strong>"{editing?.keyword}"</strong>? It fires on every matching inbound message.</>
            : <>Create an auto-reply for messages matching <strong>"{editing?.keyword}"</strong>? It starts firing immediately on inbound messages.</>}
          confirmLabel={editing?.id ? "Save changes" : "Create rule"}
          variant="info"
          onConfirm={saveRule}
          onCancel={() => setSaveConfirmOpen(false)}
        />
      </Modal>
    );
  }

  // ── Rules list view ──
  return (
    <Modal open={open} onClose={onClose} maxWidth="max-w-2xl" label="Auto-reply rules">
      <div>
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-xl bg-violet-100 flex items-center justify-center">
              <i className="fas fa-robot text-violet-600 text-lg" aria-hidden="true"></i>
            </div>
            <div>
              <h2 className="text-lg font-bold text-slate-900">Auto-Reply Rules</h2>
              <p className="text-xs text-slate-400">Keyword-triggered automated responses for guest messages</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={() => setEditing({ ...BLANK_RULE })}
              className="inline-flex items-center gap-1.5 px-4 py-2 bg-violet-600 hover:bg-violet-700 text-white text-sm font-medium rounded-lg transition">
              <i className="fas fa-plus text-xs" aria-hidden="true"></i>New Rule
            </button>
            <button onClick={onClose}
              className="h-11 w-11 rounded-lg hover:bg-slate-100 flex items-center justify-center text-slate-400 hover:text-slate-600 transition">
              <i className="fas fa-times" aria-hidden="true"></i>
            </button>
          </div>
        </div>

        <div className="max-h-[65vh] overflow-y-auto">
          {loading ? (
            <div className="p-10 text-center text-slate-400">
              <i className="fas fa-spinner fa-spin mr-2" aria-hidden="true"></i>Loading rules…
            </div>
          ) : rules.length === 0 ? (
            <div className="px-6 py-14 text-center">
              <div className="inline-flex items-center justify-center h-14 w-14 rounded-2xl bg-violet-100 mb-4">
                <i className="fas fa-robot text-violet-400 text-2xl" aria-hidden="true"></i>
              </div>
              <p className="text-slate-600 font-semibold">No auto-reply rules yet</p>
              <p className="text-sm text-slate-400 mt-1 mb-5">Create rules to automatically respond to common guest questions.</p>
              <button onClick={() => setEditing({ ...BLANK_RULE })}
                className="inline-flex items-center gap-2 px-5 py-2.5 bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold rounded-xl shadow-sm transition">
                <i className="fas fa-plus text-xs" aria-hidden="true"></i>Create First Rule
              </button>
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {rules.map(rule => (
                <div key={rule.id} className="px-6 py-4 hover:bg-slate-50/50 transition-colors">
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1.5">
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-violet-100 text-violet-700 text-xs font-bold">
                          <i className="fas fa-key text-[9px]" aria-hidden="true"></i>{rule.keyword}
                        </span>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                          rule.match_type === "exact" ? "bg-info-bg text-info-fg" :
                          rule.match_type === "starts_with" ? "bg-warning-bg text-warning-fg" :
                          "bg-slate-100 text-slate-600"
                        }`}>
                          {rule.match_type === "contains" ? "Contains" : rule.match_type === "exact" ? "Exact" : "Starts with"}
                        </span>
                        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                          rule.is_active ? "bg-success-bg text-success-fg" : "bg-slate-100 text-slate-500"
                        }`}>
                          <span className={`h-1.5 w-1.5 rounded-full ${rule.is_active ? "bg-success-ring" : "bg-slate-400"}`}></span>
                          {rule.is_active ? "Active" : "Inactive"}
                        </span>
                        {rule.priority > 0 && (
                          <span className="text-[10px] text-slate-400 font-medium">P{rule.priority}</span>
                        )}
                      </div>
                      <p className="text-sm text-slate-600 line-clamp-2">{rule.response}</p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Tooltip label="Edit">
                        <button type="button" onClick={() => setEditing({ ...rule })} aria-label={`Edit rule for "${rule.keyword}"`}
                          className="h-11 w-11 rounded-lg hover:bg-sky-50 flex items-center justify-center text-sky-700 hover:text-sky-800 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 focus-visible:ring-offset-2">
                          <i className="fas fa-pen text-sm" aria-hidden="true"></i>
                        </button>
                      </Tooltip>
                      <Tooltip label={rule.is_active ? "Disable" : "Enable"}>
                        <button type="button" onClick={() => toggleActive(rule)} aria-label={rule.is_active ? `Disable rule for "${rule.keyword}"` : `Enable rule for "${rule.keyword}"`}
                          className={`h-11 w-11 rounded-lg flex items-center justify-center transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 ${
                            rule.is_active ? "hover:bg-amber-50 text-amber-600 hover:text-amber-800 focus-visible:ring-amber-500" : "hover:bg-emerald-50 text-emerald-600 hover:text-emerald-800 focus-visible:ring-emerald-500"
                          }`}>
                          <i className={`fas ${rule.is_active ? "fa-toggle-off" : "fa-toggle-on"} text-sm`} aria-hidden="true"></i>
                        </button>
                      </Tooltip>
                      <Tooltip label="Delete">
                        <button type="button" onClick={() => setDeleteTarget(rule)} aria-label={`Delete rule for "${rule.keyword}"`}
                          className="h-11 w-11 rounded-lg hover:bg-rose-50 flex items-center justify-center text-rose-600 hover:text-rose-800 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 focus-visible:ring-offset-2">
                          <i className="fas fa-trash text-sm" aria-hidden="true"></i>
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {rules.length > 0 && (
          <div className="px-6 py-3 border-t border-slate-200 bg-slate-50">
            <p className="text-[11px] text-slate-400 flex items-center gap-1.5">
              <i className="fas fa-info-circle" aria-hidden="true"></i>
              Rules are checked by priority (highest first). First matching rule triggers the auto-reply.
            </p>
          </div>
        )}
      </div>

      {/* Save Rule confirmation */}
      <ConfirmDialog
        open={saveConfirmOpen}
        title={editing?.id ? "Save rule changes?" : "Create auto-reply rule?"}
        message={editing?.id
          ? <>Save changes to the rule for <strong>"{editing?.keyword}"</strong>? It fires on every matching inbound message.</>
          : <>Create an auto-reply for messages matching <strong>"{editing?.keyword}"</strong>? It starts firing immediately on inbound messages.</>}
        confirmLabel={editing?.id ? "Save changes" : "Create rule"}
        variant="info"
        onConfirm={saveRule}
        onCancel={() => setSaveConfirmOpen(false)}
      />

      <ConfirmDialog
        open={!!deleteTarget}
        title="Delete Rule"
        message={<>Delete auto-reply rule for <strong>"{deleteTarget?.keyword}"</strong>? You can undo within 6 seconds.</>}
        confirmLabel="Delete"
        variant="danger"
        onConfirm={() => handleDelete(deleteTarget)}
        onCancel={() => setDeleteTarget(null)}
      />
    </Modal>
  );
}

// ─── Main Component ──────────────────────────────────────────────────────────
export default function AdminMessages() {
  const { user } = useAuth();
  // Front desk can read + reply but cannot delete a thread or
  // restrict a guest's messaging access. Those are policy actions
  // gated to admin + owner via the admin_or_owner middleware on
  // the backend; the frontend hides the buttons too so front-desk
  // staff don't see disabled affordances.
  const canModerate = user?.role === 'admin' || user?.role === 'owner';
  const { refresh: refreshNotifications } = useNotifications();
  const [toast, showToast, clearToast, toastType, toastAction] = useToast(6000);

  const [threads,     setThreads]     = useState([]);
  const [loading,     setLoading]     = useState(true);
  const [loadError,   setLoadError]   = useState(false);
  const [activeId,    setActiveId]    = useState(null);
  const [reply,       setReply]       = useState("");
  const [sending,     setSending]     = useState(false);
  const [searchTerm,  setSearchTerm]  = useState("");
  const debouncedSearch = useDebounce(searchTerm, 300);
  const [filterRead,  setFilterRead]  = useState("all");
  const [scrollTick,  setScrollTick]  = useState(0);
  const [rulesOpen,   setRulesOpen]   = useState(false);
  const [deleteTarget, setDeleteTarget] = useState(null);
  // blockTarget: { senderId, senderName, currentlyBlocked } | null — drives
  // the confirmation dialog that fires toggleMessagingBlock. Separate
  // from deleteTarget so the two dialogs can't ever render at once.
  const [blockTarget, setBlockTarget]   = useState(null);
  const [blockReason, setBlockReason]   = useState("");
  const [blockSaving, setBlockSaving]   = useState(false);

  // Compose-new-message modal state. activeGuests is lazy-loaded
  // when the modal opens — no point fetching that list on every
  // Messages page visit if staff rarely compose.
  const [composeOpen,     setComposeOpen]     = useState(false);
  const [activeGuests,    setActiveGuests]    = useState([]);
  const [guestsLoading,   setGuestsLoading]   = useState(false);
  const [composeGuestId,  setComposeGuestId]  = useState("");
  const [composeSubject,  setComposeSubject]  = useState("");
  const [composeBody,     setComposeBody]     = useState("");
  const [composeSending,  setComposeSending]  = useState(false);
  const [composeSearch,   setComposeSearch]   = useState("");
  const bottomRef = useRef(null);
  const searchRef = useRef(null);
  const undoTimerRef = useRef(null);
  const undoItemRef  = useRef(null);

  // ── load ─────────────────────────────────────────────────────────────────────
  const load = useCallback(() => {
    setLoading(true);
    setLoadError(false);
    getAdminMessages()
      .then(r => {
        const data = r.data.data;
        setThreads(data);
        if (data.length > 0 && !activeId) setActiveId(data[0].id);
      })
      .catch(() => { setLoadError(true); showToast("Failed to load messages.", "error"); })
      .finally(() => setLoading(false));
  }, [showToast]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load(); }, [load]);

  // Poll every 10s
  useEffect(() => {
    const id = setInterval(() => {
      getAdminMessages()
        .then(r => setThreads(r.data.data))
        .catch(() => {});
    }, 20_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [activeId, scrollTick]);

  // ── cleanup: flush pending thread delete on unmount ─────────────────────────
  useEffect(() => () => {
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      if (undoItemRef.current) {
        deleteAdminMessage(undoItemRef.current.id).catch(() => {});
      }
      undoTimerRef.current = null;
      undoItemRef.current  = null;
    }
  }, []);

  // ── delete thread (undo pattern) ────────────────────────────────────────────
  function handleDeleteThread(thread) {
    // Flush any prior pending delete immediately
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      if (undoItemRef.current) {
        deleteAdminMessage(undoItemRef.current.id).catch(() => {});
      }
      undoTimerRef.current = null;
      undoItemRef.current  = null;
    }

    // Optimistic removal
    setThreads(prev => prev.filter(t => t.id !== thread.id));
    setDeleteTarget(null);
    if (activeId === thread.id) setActiveId(null);

    // Store ref for unmount flush
    undoItemRef.current = thread;

    // Start 6s timer then call API
    undoTimerRef.current = setTimeout(async () => {
      try {
        await deleteAdminMessage(thread.id);
      } catch {
        // Restore on failure
        load();
        showToast("Failed to delete thread.", "error");
      }
      undoTimerRef.current = null;
      undoItemRef.current  = null;
    }, 6000);

    showToast(`Thread "${thread.subject}" deleted.`, "success", {
      label: "Undo",
      onClick: () => {
        clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
        undoItemRef.current  = null;
        load(); // Restore from server
      },
    });
  }

  // ── derived ───────────────────────────────────────────────────────────────────
  const filtered = useMemo(() => {
    let list = threads;
    if (filterRead === "unread")  list = list.filter(t => !t.is_read);
    if (filterRead === "replied") list = list.filter(t => t.replies?.some(r => r.sender_type === "resort"));
    if (filterRead === "pending") list = list.filter(t => !t.replies?.some(r => r.sender_type === "resort"));
    if (debouncedSearch.trim()) {
      const q = debouncedSearch.toLowerCase();
      list = list.filter(t =>
        t.subject.toLowerCase().includes(q) ||
        t.sender.toLowerCase().includes(q) ||
        t.sender_email.toLowerCase().includes(q)
      );
    }
    return list;
  }, [threads, filterRead, debouncedSearch]);

  const active = useMemo(() => threads.find(t => t.id === activeId) ?? null, [threads, activeId]);

  const stats = useMemo(() => ({
    total:   threads.length,
    unread:  threads.filter(t => !t.is_read).length,
    pending: threads.filter(t => !t.replies?.some(r => r.sender_type === "resort")).length,
  }), [threads]);

  // ── open thread ───────────────────────────────────────────────────────────────
  function openThread(id) {
    setActiveId(id);
    setReply("");
    const thread = threads.find(t => t.id === id);
    if (thread?.is_read === false) {
      setThreads(prev => prev.map(t => t.id === id ? { ...t, is_read: true } : t));
      markAdminMessageRead(id).then(() => refreshNotifications?.()).catch(() => {});
    }
  }

  // ── send reply ────────────────────────────────────────────────────────────────
  async function sendReply() {
    const body = reply.trim();
    if (!body || !active || sending) return;
    setSending(true);
    try {
      const res = await replyAdminMessage(active.id, body);
      const newReply = res.data;
      setThreads(prev => prev.map(t =>
        t.id !== active.id ? t : {
          ...t,
          is_read: true,
          replies: [...(t.replies ?? []), newReply],
        }
      ));
      setReply("");
      setScrollTick((t) => t + 1);
      showToast("Reply sent.", "success");
    } catch {
      showToast("Failed to send reply. Please try again.", "error");
    } finally {
      setSending(false);
    }
  }

  // ── compose new message to a currently-booked guest ─────────────────────────
  // Fetches the eligible recipient list on modal open (lazy — no need
  // to hammer the endpoint on every Messages page visit). The send
  // handler refreshes the threads list so the just-sent thread
  // becomes visible; the backend may have appended to an existing
  // thread or created a fresh one, and the UI need not care which.
  function openCompose() {
    setComposeGuestId("");
    setComposeSubject("");
    setComposeBody("");
    setComposeSearch("");
    setComposeOpen(true);
    // Load recipients if we haven't yet, or re-load to reflect any
    // bookings that just confirmed / checked in since the last open.
    setGuestsLoading(true);
    getActiveGuestsForMessaging()
      .then(r => setActiveGuests(r.data?.data ?? []))
      .catch(() => showToast("Failed to load active guests.", "error"))
      .finally(() => setGuestsLoading(false));
  }

  function closeCompose() {
    const dirty = composeGuestId || composeSubject.trim() || composeBody.trim();
    if (dirty && !confirm("Discard this message?")) return;
    setComposeOpen(false);
  }

  async function handleCompose() {
    if (composeSending) return;
    if (!composeGuestId)    { showToast("Pick a guest first.", "error"); return; }
    if (!composeSubject.trim()) { showToast("Subject is required.", "error"); return; }
    if (!composeBody.trim()) { showToast("Message body is required.", "error"); return; }
    setComposeSending(true);
    try {
      await composeAdminMessage({
        user_id: Number(composeGuestId),
        subject: composeSubject.trim(),
        body:    composeBody.trim(),
      });
      // Pull the fresh threads list so the new / updated thread
      // appears in the sidebar. Try to auto-select the just-updated
      // thread so staff land in context.
      const refreshed = await getAdminMessages();
      const all = refreshed.data?.data ?? refreshed.data ?? [];
      setThreads(all);
      const justTouched = all.find(t => t.sender_id === Number(composeGuestId));
      if (justTouched) setActiveId(justTouched.id);
      setComposeOpen(false);
      showToast("Message sent.", "success");
    } catch (err) {
      showToast(err?.response?.data?.message || "Failed to send. Please try again.", "error");
    } finally {
      setComposeSending(false);
    }
  }

  // ── toggle messaging block (restrict / restore) ──────────────────────────────
  // Flips the sender's messaging_blocked_at on the backend then
  // mirrors the new state onto every thread from the same sender in
  // local state, so the badge + button label flip across all of the
  // sender's threads (not just the active one) without a full refetch.
  async function handleToggleBlock() {
    if (!blockTarget) return;
    setBlockSaving(true);
    const { senderId, currentlyBlocked } = blockTarget;
    const nextBlocked = !currentlyBlocked;
    try {
      const res = await toggleMessagingBlock(senderId, nextBlocked, blockReason.trim() || null);
      const flaggedAt = res.data?.user?.messaging_blocked_at ?? null;
      setThreads(prev => prev.map(t =>
        t.sender_id === senderId
          ? { ...t, sender_messaging_blocked: nextBlocked, sender_messaging_blocked_at: flaggedAt }
          : t
      ));
      showToast(
        nextBlocked
          ? `Messaging restricted for ${blockTarget.senderName}.`
          : `Messaging restored for ${blockTarget.senderName}.`,
        "success"
      );
      setBlockTarget(null);
      setBlockReason("");
    } catch (err) {
      showToast(err?.response?.data?.message || "Failed to update messaging access.", "error");
    } finally {
      setBlockSaving(false);
    }
  }

  const allMessages = active
    ? [{ id: active.id, body: active.body, sender_type: "guest",  created_at: active.created_at, sender: active.sender },
       ...(active.replies ?? [])]
    : [];

  return (
    <div className="p-4 md:p-5 space-y-3 h-full flex flex-col">
      <Helmet><title>Messages — Aplaya Beach Resort</title></Helmet>
      <Toast message={toast} type={toastType} onClose={clearToast} action={toastAction} />

      {/* Auto-Reply Rules Panel */}
      <AutoReplyPanel open={rulesOpen} onClose={() => setRulesOpen(false)} showToast={showToast} />

      {/* Delete thread confirmation */}
      <ConfirmDialog
        open={!!deleteTarget && !deleteTarget.keyword}
        title="Delete Thread"
        message={<>Delete the thread <strong>"{deleteTarget?.subject}"</strong> and all its replies? You can undo within 6 seconds.</>}
        confirmLabel="Delete"
        variant="danger"
        onConfirm={() => handleDeleteThread(deleteTarget)}
        onCancel={() => setDeleteTarget(null)}
      />

      {/* Compose-new-message modal. Staff pick a currently-booked
          guest, type subject + body, and send. Backend auto-routes
          the message into the guest's existing thread (or creates one
          if they have none). If the picked guest already has a thread
          visible in the sidebar, the subject field is hidden — it's
          ignored by the backend in that case. */}
      <Modal open={composeOpen} onClose={closeCompose} maxWidth="max-w-lg" label="New message">
        <div className="p-6">
          <div className="flex items-start justify-between mb-4">
            <div className="flex items-start gap-3">
              <div className="h-10 w-10 rounded-full bg-sky-100 flex items-center justify-center shrink-0">
                <i className="fas fa-paper-plane text-sky-600" aria-hidden="true"></i>
              </div>
              <div>
                <h3 className="text-lg font-bold text-slate-900">New Message</h3>
                <p className="text-sm text-slate-500 mt-0.5">Send a message to a currently-booked guest.</p>
              </div>
            </div>
            <button onClick={closeCompose} disabled={composeSending}
              className="text-slate-400 hover:text-slate-600 disabled:opacity-60" aria-label="Close">
              <i className="fas fa-times" aria-hidden="true"></i>
            </button>
          </div>

          {/* Guest picker — plain select with search. Filters by name
              and email on the client so staff can find a specific
              guest fast even with a long list. */}
          <div className="mb-4">
            <label className="block text-xs font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
              Recipient <span className="text-red-400">*</span>
            </label>
            {guestsLoading ? (
              <p className="text-xs text-slate-400 py-2">
                <i className="fas fa-spinner fa-spin mr-2" aria-hidden="true"></i>Loading guests…
              </p>
            ) : activeGuests.length === 0 ? (
              <p className="text-xs text-slate-500 py-2 rounded-lg bg-slate-50 border border-slate-200 px-3">
                <i className="fas fa-info-circle mr-1 text-slate-400" aria-hidden="true"></i>
                No guests currently have active bookings.
              </p>
            ) : (
              <>
                <input
                  type="text"
                  value={composeSearch}
                  onChange={e => setComposeSearch(e.target.value)}
                  placeholder="Search by name or email…"
                  className="w-full px-3 py-2 mb-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-400"
                />
                <div className="max-h-56 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100 bg-white">
                  {activeGuests
                    .filter(g => {
                      if (!composeSearch.trim()) return true;
                      const q = composeSearch.toLowerCase();
                      return (
                        (g.name  || "").toLowerCase().includes(q) ||
                        (g.email || "").toLowerCase().includes(q)
                      );
                    })
                    .map(g => {
                      const selected = String(composeGuestId) === String(g.id);
                      return (
                        <button
                          type="button"
                          key={g.id}
                          onClick={() => setComposeGuestId(String(g.id))}
                          className={`w-full text-left px-3 py-2.5 flex items-start gap-3 transition ${
                            selected ? "bg-sky-50" : "hover:bg-slate-50"
                          }`}
                        >
                          <div className={`h-8 w-8 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                            selected ? "bg-sky-600 text-white" : "bg-slate-200 text-slate-600"
                          }`}>
                            {(g.name || "?").split(" ").map(n => n[0]).join("").slice(0, 2).toUpperCase()}
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium text-slate-900 truncate">{g.name}</p>
                            <p className="text-[11px] text-slate-500 truncate">{g.email}</p>
                            {g.booking_summary && (
                              <p className="text-[11px] text-slate-400 truncate mt-0.5">
                                <i className="fas fa-bed mr-1 text-[9px]" aria-hidden="true"></i>
                                {g.booking_summary.room_name} · {g.booking_summary.status} · {g.booking_summary.check_in}
                              </p>
                            )}
                          </div>
                          {selected && <i className="fas fa-check text-sky-600 mt-2 text-xs" aria-hidden="true"></i>}
                        </button>
                      );
                    })}
                </div>
              </>
            )}
          </div>

          {/* Subject — still required (backend validation). If the
              recipient already has a thread, this is used only for
              staff context; the backend will ignore it when appending. */}
          <div className="mb-4">
            <label className="block text-xs font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
              Subject <span className="text-red-400">*</span>
            </label>
            <input
              type="text"
              value={composeSubject}
              onChange={e => setComposeSubject(e.target.value)}
              maxLength={255}
              placeholder="e.g. Arrival details, Special request follow-up"
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-400"
            />
          </div>

          <div className="mb-5">
            <label className="block text-xs font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
              Message <span className="text-red-400">*</span>
            </label>
            <textarea
              value={composeBody}
              onChange={e => setComposeBody(e.target.value)}
              rows={5}
              maxLength={5000}
              placeholder="Write your message to the guest…"
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-400 resize-none"
            />
            <p className={`text-[11px] mt-1 ${composeBody.length > 4500 ? "text-rose-500" : "text-slate-400"}`}>
              {composeBody.length}/5000
            </p>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={closeCompose}
              disabled={composeSending}
              className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-60 rounded-lg"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleCompose}
              disabled={composeSending || !composeGuestId || !composeSubject.trim() || !composeBody.trim()}
              className="px-4 py-2 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 disabled:opacity-60 rounded-lg"
            >
              {composeSending
                ? <><i className="fas fa-spinner fa-spin mr-1.5" aria-hidden="true"></i>Sending…</>
                : <><i className="fas fa-paper-plane mr-1.5" aria-hidden="true"></i>Send Message</>}
            </button>
          </div>
        </div>
      </Modal>

      {/* Messaging-restrict confirmation. Uses Modal (not ConfirmDialog)
          so staff can optionally type a reason that lands in the
          ActivityLog — useful evidence if a block is ever disputed. */}
      <Modal open={!!blockTarget} onClose={() => !blockSaving && (setBlockTarget(null), setBlockReason(""))} maxWidth="max-w-md" label={blockTarget ? `Block messaging — ${blockTarget.name}` : 'Block messaging'}>
        {blockTarget && (
          <div className="p-6">
            <div className="flex items-start gap-3 mb-4">
              <div className={`h-10 w-10 rounded-full ${blockTarget.currentlyBlocked ? 'bg-emerald-100' : 'bg-amber-100'} flex items-center justify-center shrink-0`}>
                <i className={`fas ${blockTarget.currentlyBlocked ? 'fa-unlock text-emerald-600' : 'fa-ban text-amber-600'}`} aria-hidden="true"></i>
              </div>
              <div>
                <h3 className="text-lg font-bold text-slate-900">
                  {blockTarget.currentlyBlocked ? 'Restore messaging access?' : 'Restrict messaging access?'}
                </h3>
                <p className="text-sm text-slate-500 mt-1">
                  {blockTarget.currentlyBlocked
                    ? <>Re-enable <strong>{blockTarget.senderName}</strong> to send new messages and replies.</>
                    : <><strong>{blockTarget.senderName}</strong> won't be able to start new threads or reply to existing ones. They can still log in, book, and view past messages.</>
                  }
                </p>
              </div>
            </div>
            {!blockTarget.currentlyBlocked && (
              <div className="mb-4">
                <label className="block text-xs font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
                  Reason <span className="text-slate-400 font-normal normal-case">(optional — logged)</span>
                </label>
                <textarea
                  value={blockReason}
                  onChange={e => setBlockReason(e.target.value)}
                  rows={2}
                  maxLength={500}
                  placeholder="e.g. repeated spam, abusive language toward staff"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400 resize-none"
                />
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => { setBlockTarget(null); setBlockReason(""); }}
                disabled={blockSaving}
                className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-60 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleToggleBlock}
                disabled={blockSaving}
                className={`px-4 py-2 text-sm font-semibold text-white rounded-lg disabled:opacity-60 ${
                  blockTarget.currentlyBlocked
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-amber-600 hover:bg-amber-700'
                }`}
              >
                {blockSaving
                  ? <><i className="fas fa-spinner fa-spin mr-1.5" aria-hidden="true"></i>Saving…</>
                  : blockTarget.currentlyBlocked ? 'Restore access' : 'Restrict messaging'}
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Slim toolbar — OwnerShell's top bar already renders "Messages"
          as the page title, so a second title here was pure duplication.
          Dropped the h1 + icon bubble + card background; kept only the
          inline stats + action buttons as a flat horizontal strip. Saves
          another ~50-60px above the thread panel. */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {!loading && (
          <div className="flex items-center gap-4 text-xs text-slate-500">
            <span className="tabular-nums"><span className="font-semibold text-slate-700">{stats.total}</span> total</span>
            <span className="tabular-nums">
              <span className={`font-semibold ${stats.unread > 0 ? 'text-amber-600' : 'text-slate-700'}`}>{stats.unread}</span> unread
            </span>
            <span className="tabular-nums">
              <span className={`font-semibold ${stats.pending > 0 ? 'text-rose-600' : 'text-slate-700'}`}>{stats.pending}</span> need reply
            </span>
          </div>
        )}
        <div className="flex items-center gap-2 ml-auto">
          <button onClick={openCompose}
            className="inline-flex items-center gap-2 bg-sky-600 hover:bg-sky-700 text-white px-3.5 py-1.5 rounded-lg text-sm font-semibold transition">
            <i className="fas fa-plus text-xs" aria-hidden="true"></i>
            Compose
          </button>
          <button onClick={() => setRulesOpen(true)}
            className="inline-flex items-center gap-2 bg-violet-50 border border-violet-200 text-violet-700 px-3.5 py-1.5 rounded-lg text-sm font-semibold hover:bg-violet-100 transition">
            <i className="fas fa-robot text-xs" aria-hidden="true"></i>
            Auto-Replies
          </button>
        </div>
      </div>

      {/* Main panel — flex-1 + min-h-0 alone carries the height now.
          Previously had a hard `minHeight: 520px` inline style that
          fought the flex parent on shorter viewports: the panel
          demanded 520px even when main only had ~400px available,
          forcing the owner shell's overflow-auto wrapper to scroll.
          On a laptop-height viewport the page felt "too tall". */}
      <div className="flex-1 rounded-2xl border border-slate-200 bg-white shadow-sm overflow-hidden flex min-h-0">

        {/* Thread list — full-width when no thread is open OR when
            viewport is narrower than lg; fixed 320px sidebar on lg+
            alongside the conversation panel. Master-detail extends
            through tablets (md range) too because at ~1000px with
            the OwnerShell sidebar open, side-by-side only left
            ~400px for the conversation — header buttons stacked
            vertically and bubbles squeezed. lg breakpoint (1024px)
            is the first viewport where both panels comfortably fit
            after sidebar + padding. */}
        <div className={`${active ? 'hidden lg:flex' : 'flex'} w-full lg:w-80 shrink-0 flex-col border-r border-slate-200`}>
          <div className="p-3 border-b border-slate-100 space-y-2">
            <div className="relative">
              <i className="fas fa-search absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-xs" aria-hidden="true"></i>
              <input
                ref={searchRef}
                type="text"
                placeholder="Search guests or subjects…"
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                className="w-full pl-8 pr-8 py-1.5 text-sm border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-400 bg-slate-50 placeholder:text-slate-400 transition"
              />
              {searchTerm && (
                <button onClick={() => { setSearchTerm(""); searchRef.current?.focus(); }}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 transition">
                  <i className="fas fa-times-circle text-xs" aria-hidden="true"></i>
                </button>
              )}
            </div>
            <div className="flex gap-1">
              {[
                { key: "all",     label: "All"     },
                { key: "unread",  label: "Unread"  },
                { key: "pending", label: "Pending" },
                { key: "replied", label: "Replied" },
              ].map(f => (
                <button
                  key={f.key}
                  onClick={() => setFilterRead(f.key)}
                  className={`flex-1 text-[11px] font-semibold py-1.5 rounded-lg transition ${
                    filterRead === f.key
                      ? "bg-info-bg text-info-fg ring-1 ring-sky-200"
                      : "bg-slate-50 text-slate-500 hover:bg-slate-100"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto">
            {loading ? (
              <ThreadSkeleton />
            ) : loadError && threads.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-48 text-center px-4 gap-3">
                <div className="h-12 w-12 rounded-2xl bg-rose-100 flex items-center justify-center">
                  <i className="fas fa-exclamation-triangle text-rose-400" aria-hidden="true"></i>
                </div>
                <p className="text-sm text-slate-600 font-medium">Failed to load</p>
                <button onClick={load}
                  className="text-xs font-semibold text-sky-600 hover:text-sky-700 flex items-center gap-1.5">
                  <i className="fas fa-redo text-[10px]" aria-hidden="true"></i>Retry
                </button>
              </div>
            ) : filtered.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-48 text-center px-4 gap-3">
                <div className="h-12 w-12 rounded-2xl bg-slate-100 flex items-center justify-center">
                  <i className="fas fa-inbox text-slate-300 text-lg" aria-hidden="true"></i>
                </div>
                <div>
                  <p className="text-sm text-slate-500 font-medium">
                    {debouncedSearch ? "No matches" : filterRead !== "all" ? `No ${filterRead} messages` : "No messages yet"}
                  </p>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    {debouncedSearch ? "Try a different search term." : "Messages from guests will appear here."}
                  </p>
                </div>
                {(debouncedSearch || filterRead !== "all") && (
                  <button onClick={() => { setSearchTerm(""); setFilterRead("all"); }}
                    className="text-xs text-sky-600 hover:text-sky-700 font-medium">
                    <i className="fas fa-times mr-1" aria-hidden="true"></i>Clear filters
                  </button>
                )}
              </div>
            ) : (
              filtered.map(thread => (
                <ThreadItem
                  key={thread.id}
                  thread={thread}
                  active={thread.id === activeId}
                  onClick={() => openThread(thread.id)}
                />
              ))
            )}
          </div>
        </div>

        {/* Conversation panel — hidden when no thread open below lg
            (the thread list takes the whole width); takes over the
            whole width below lg when a thread is selected. Desktop
            (lg+) stays as flex-1 alongside the 320px thread list. */}
        <div className={`${active ? 'flex' : 'hidden lg:flex'} flex-1 flex-col min-w-0`}>
          {!active ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center px-6 gap-4">
              <div className="h-20 w-20 rounded-2xl bg-slate-100 flex items-center justify-center">
                <i className="fas fa-comments text-slate-300 text-3xl" aria-hidden="true"></i>
              </div>
              <div>
                <p className="text-slate-600 font-semibold">No conversation selected</p>
                <p className="text-sm text-slate-400 mt-1">Choose a thread from the left to view the conversation.</p>
              </div>
            </div>
          ) : (
            <>
              <div className="px-4 md:px-6 py-3 md:py-4 border-b border-slate-200 bg-slate-50 flex flex-wrap items-start justify-between gap-3 md:gap-4">
                {/* Back button — clearing activeId returns the
                    panel-toggle classes above to "show thread list,
                    hide conversation". Hidden on lg+ where both panels
                    are visible side-by-side. Active through the md
                    range (tablet) since side-by-side now starts at lg. */}
                <button
                  type="button"
                  onClick={() => setActiveId(null)}
                  aria-label="Back to threads"
                  className="lg:hidden h-11 w-11 -ml-2 shrink-0 flex items-center justify-center rounded-lg text-slate-600 hover:bg-slate-200/60 hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400 focus-visible:ring-offset-2"
                >
                  <i className="fas fa-arrow-left" aria-hidden="true"></i>
                </button>
                <div className="min-w-0 flex-1">
                  <h3 className="font-semibold text-slate-900 truncate">{active.subject}</h3>
                  <p className="text-xs text-slate-500 mt-0.5 flex items-center gap-2 flex-wrap">
                    <span><i className="fas fa-user mr-1 text-slate-400" aria-hidden="true"></i>{active.sender}</span>
                    <span className="text-slate-300">·</span>
                    <span><i className="fas fa-envelope mr-1 text-slate-400" aria-hidden="true"></i>{active.sender_email}</span>
                    <span className="text-slate-300">·</span>
                    <span><i className="fas fa-clock mr-1 text-slate-400" aria-hidden="true"></i>{fmtDate(active.created_at)}</span>
                    {active.sender_messaging_blocked && (
                      <>
                        <span className="text-slate-300">·</span>
                        <span className="inline-flex items-center gap-1 text-rose-700 font-medium">
                          <i className="fas fa-ban" aria-hidden="true"></i>
                          Messaging restricted{active.sender_messaging_blocked_at ? ` · ${active.sender_messaging_blocked_at}` : ''}
                        </span>
                      </>
                    )}
                  </p>
                </div>
                <div className="shrink-0 flex items-center gap-2">
                  {active.replies?.some(r => r.sender_type === "resort") ? (
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 bg-emerald-100 px-2.5 py-1 rounded-full">
                      <i className="fas fa-check-circle" aria-hidden="true"></i>Replied
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 bg-amber-100 px-2.5 py-1 rounded-full">
                      <i className="fas fa-clock" aria-hidden="true"></i>Awaiting reply
                    </span>
                  )}
                  {/* Restrict-messaging toggle — label + color flip based
                      on the sender's current state. Opens a confirm
                      dialog so staff can optionally attach a reason
                      that lands in the activity log. Hidden for front
                      desk: messaging restriction is a policy action
                      (admin + owner only). */}
                  {canModerate && active.sender_id && (
                    <button
                      onClick={() => {
                        setBlockReason("");
                        setBlockTarget({
                          senderId: active.sender_id,
                          senderName: active.sender,
                          currentlyBlocked: !!active.sender_messaging_blocked,
                        });
                      }}
                      title={active.sender_messaging_blocked
                        ? 'Restore this guest\u0027s messaging access'
                        : 'Restrict this guest from sending new messages'}
                      type="button"
                      className={`inline-flex items-center justify-center min-h-11 px-3 py-2 rounded-lg gap-1.5 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 ${
                        active.sender_messaging_blocked
                          ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 focus-visible:ring-emerald-500'
                          : 'bg-amber-50 text-amber-700 hover:bg-amber-100 focus-visible:ring-amber-500'
                      }`}
                    >
                      <i className={`fas ${active.sender_messaging_blocked ? 'fa-unlock' : 'fa-ban'} text-[11px]`} aria-hidden="true"></i>
                      {active.sender_messaging_blocked ? 'Restore' : 'Restrict'}
                    </button>
                  )}
                  {/* Thread delete — admin + owner only, same rationale
                      as restrict above. Front desk reads + replies
                      only. */}
                  {canModerate && (
                    <Tooltip label="Delete thread">
                      <button type="button" onClick={() => setDeleteTarget(active)} aria-label="Delete thread"
                        className="h-11 w-11 rounded-lg hover:bg-rose-50 flex items-center justify-center text-rose-600 hover:text-rose-800 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 focus-visible:ring-offset-2">
                        <i className="fas fa-trash text-sm" aria-hidden="true"></i>
                      </button>
                    </Tooltip>
                  )}
                </div>
              </div>

              <div className="flex-1 overflow-y-auto px-6 py-5 space-y-4 bg-slate-50">
                {allMessages.map((msg, i) => (
                  <Bubble
                    key={msg.id ?? i}
                    msg={msg}
                    isStaff={msg.sender_type === "resort"}
                  />
                ))}
                <div ref={bottomRef} />
              </div>

              <div className="px-5 py-4 border-t border-slate-200 bg-white">
                <div className="flex items-end gap-3">
                  <div className="flex-1 border border-slate-300 rounded-xl overflow-hidden focus-within:ring-2 focus-within:ring-sky-400 transition-shadow bg-white">
                    <textarea
                      rows={2}
                      value={reply}
                      onChange={e => setReply(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendReply(); }
                      }}
                      placeholder="Type your reply to the guest… (Enter to send, Shift+Enter for new line)"
                      className="w-full px-4 py-3 text-sm text-slate-800 resize-none focus:outline-none focus:ring-2 focus:ring-brand/50"
                    />
                    <div className="flex items-center justify-between px-3 pb-2">
                      <span className="text-[11px] text-slate-400">Replying as Aplaya Beach Resort</span>
                      <span className={`text-[11px] ${reply.length > 1800 ? "text-rose-500" : "text-slate-400"}`}>
                        {reply.length}/2000
                      </span>
                    </div>
                  </div>
                  <button
                    onClick={sendReply}
                    disabled={!reply.trim() || sending || reply.length > 2000}
                    className="shrink-0 inline-flex items-center gap-2 bg-sky-600 hover:bg-sky-700
                      disabled:opacity-50 disabled:cursor-not-allowed text-white px-5 py-3 rounded-xl
                      text-sm font-medium transition-colors shadow-sm"
                  >
                    {sending
                      ? <><i className="fas fa-spinner fa-spin" aria-hidden="true"></i> Sending…</>
                      : <><i className="fas fa-paper-plane" aria-hidden="true"></i> Send</>}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
