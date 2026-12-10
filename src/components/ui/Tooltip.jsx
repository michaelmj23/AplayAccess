/**
 * Tooltip — CSS-only hover tooltip shown above (or below) its child.
 *
 * Native `title=` tooltips are slow (~500ms delay) and render in an
 * uncustomizable OS font, which makes icon-only action buttons feel
 * mysterious until a user guesses right. This wraps any trigger in a
 * `group` container and shows a small dark pill with the label on
 * hover or keyboard focus — no JS state, no delay.
 *
 * Usage:
 *   <Tooltip label="Copy email">
 *     <button ...><i className="fas fa-envelope" /></button>
 *   </Tooltip>
 *
 * Only one child is expected. The wrapper is `inline-flex` so button
 * sizing stays identical to an unwrapped button.
 */
export default function Tooltip({ label, placement = "top", children, className = "" }) {
  if (!label) return children;

  const pos =
    placement === "bottom"
      ? "top-full mt-1"
      : placement === "left"
      ? "right-full mr-2 top-1/2 -translate-y-1/2"
      : placement === "right"
      ? "left-full ml-2 top-1/2 -translate-y-1/2"
      : "bottom-full mb-1"; // top (default)

  const align =
    placement === "top" || placement === "bottom"
      ? "left-1/2 -translate-x-1/2"
      : "";

  return (
    <span className={`relative inline-flex group ${className}`}>
      {children}
      <span
        role="tooltip"
        className={`pointer-events-none absolute ${pos} ${align} whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-xs font-medium text-white opacity-0 shadow-lg ring-1 ring-black/5 transition-opacity duration-100 group-hover:opacity-100 group-focus-within:opacity-100 z-30`}
      >
        {label}
      </span>
    </span>
  );
}
