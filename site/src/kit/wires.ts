import {createElement as h} from "react";
import { useCallback, useLayoutEffect, useState } from "react";
import type { RefObject } from "react";

export type Point = { readonly x: number; readonly y: number };
export type Wire = { readonly key: string; readonly from: Point; readonly to: Point; readonly hot?: boolean };
type Box = { readonly left: number; readonly right: number; readonly middle: number };

export const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
export const tokenMs = (name: string) => Number.parseFloat(getComputedStyle(document.body).getPropertyValue(name)) || 0;

export function curve({ from, to }: Wire): string {
  const middle = (from.x + to.x) / 2;
  return `M${from.x} ${from.y} C${middle} ${from.y},${middle} ${to.y},${to.x} ${to.y}`;
}

/** Measures the elements inside `stage` and keeps the lines attached when the layout changes. */
export function useWires(stage: RefObject<HTMLElement | null>, plan: (box: (element: Element) => Box, stage: HTMLElement) => readonly Wire[], deps: readonly unknown[]) {
  const [wires, setWires] = useState<readonly Wire[]>([]);
  const measure = useCallback(() => {
    const root = stage.current;
    if (!root) return;
    const origin = root.getBoundingClientRect();
    setWires(plan(element => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left - origin.left, right: rect.right - origin.left, middle: rect.top - origin.top + rect.height / 2 };
    }, root));
  }, deps);
  useLayoutEffect(() => {
    const root = stage.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    let live = true;
    void document.fonts?.ready.then(() => { if (live) measure(); });
    return () => { live = false; observer.disconnect(); };
  }, [measure]);
  return wires;
}

export function Wires({ wires, className = "k-wires" }: { readonly wires: readonly Wire[]; readonly className?: string }) {
  return h("svg", { className, "aria-hidden": true },
    [...wires].sort((a, b) => Number(a.hot ?? false) - Number(b.hot ?? false)).map(wire =>
      h("g", { key: wire.key, "data-wire": wire.key, className: wire.hot ? "is-hot" : undefined },
        h("path", { d: curve(wire), pathLength: 1 }),
        h("circle", { cx: wire.from.x, cy: wire.from.y, r: 5 }), h("circle", { cx: wire.to.x, cy: wire.to.y, r: 5 }))));
}
