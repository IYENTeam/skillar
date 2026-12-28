import {createElement as h} from "react";
import { useEffect, useRef } from "react";
import type { ReactNode } from "react";

const PATHS = {
  doc: ["M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z", "M14 3v5h5M9 13h6M9 17h6"],
  right: ["m9 6 6 6-6 6"], left: ["m15 6-6 6 6 6"], close: ["M6 6l12 12M18 6 6 18"], filter: ["M4 7h16M7 12h10M10 17h4"],
  upload: ["M12 15V4m0 0L7.5 8.5M12 4l4.5 4.5M4 15v5h16v-5"], search: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z", "m20 20-4-4"], pin: ["M12 17v5", "M9 10.8V4h6v6.8l3 3.2v3H6v-3z"],
} as const;

export function KitIcon({ name, size = 16 }: { readonly name: keyof typeof PATHS; readonly size?: number }) {
  return h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8,
    strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true, focusable: "false" },
    PATHS[name].map(d => h("path", { key: d, d })));
}

/** One box for loading, empty and failed content; loading keeps gray bars in the same place. */
export function StateBox({ children, busy = false, action, live = "status" }: {
  readonly children?: ReactNode; readonly busy?: boolean; readonly action?: ReactNode; readonly live?: "status" | "alert";
}) {
  return h("div", { className: "k-box k-state", "aria-busy": busy || undefined },
    h("div", { className: "k-state__text", role: live, "aria-live": live === "status" ? "polite" : undefined }, children),
    action, busy && h("i", { className: "k-skel", "aria-hidden": true }), busy && h("i", { className: "k-skel", "aria-hidden": true }));
}

/** A disclosure that behaves as a popup: Escape, an outside press or a chosen item closes it. */
export function Popup({ label, className, trigger, children, closeOnChoose = false }: {
  readonly label: string; readonly className: string; readonly trigger: ReactNode; readonly children?: ReactNode; readonly closeOnChoose?: boolean;
}) {
  const root = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const outside = (event: Event) => {
      const node = root.current;
      if (node?.open && event.target instanceof Node && !node.contains(event.target)) node.open = false;
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("focusin", outside); };
  }, []);
  return h("details", { ref: root, className,
    onKeyDown: (event: React.KeyboardEvent<HTMLDetailsElement>) => {
      if (event.key !== "Escape" || !event.currentTarget.open) return;
      event.preventDefault(); event.stopPropagation();
      event.currentTarget.open = false;
      event.currentTarget.querySelector("summary")?.focus();
    } },
    h("summary", { className: "k-ctl k-icon", "aria-label": label, title: label }, trigger),
    h("div", { className: "k-box k-pop", onClick: closeOnChoose ? (event: React.MouseEvent<HTMLElement>) => {
      if (event.target instanceof Element && event.target.closest("button,a") && root.current) root.current.open = false;
    } : undefined }, children));
}

export const Help = ({ label, children }: { readonly label: string; readonly children: ReactNode }) =>
  h(Popup, { label, className: "k-help", trigger: "?", children: h("p", null, children) });
