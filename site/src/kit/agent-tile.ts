import {createElement as h} from "react";
import type { ReactNode } from "react";
import type { Agent } from "../agents.ts";

/** The same swappable picture and name as the landing tiles; tools without a picture show letters. */
export function AgentTile({ agent }: { readonly agent: Agent }) {
  return h("span", { className: "k-tile", "data-agent-kind": agent.kind ?? undefined, "aria-hidden": true },
    agent.icon !== null ? h("img", { src: agent.icon, alt: "", draggable: false })
      : agent.kind !== null ? h("b", { className: "k-tile__word" }, agent.name)
        : h("b", { className: "k-tile__letter" }, agent.id === "unknown" ? "?" : [...agent.name][0]?.toUpperCase()));
}

/** Tile and name; opens the setup guide with this tool chosen when there is one. */
export function AgentLink({ agent, className = "k-agent", children }: {
  readonly agent: Agent; readonly className?: string; readonly children?: ReactNode;
}) {
  const body = [h(AgentTile, { key: "tile", agent }), h("span", { key: "name", className: "k-agent__name" }, agent.name), children];
  return agent.href === null ? h("div", { className, "data-agent": agent.id }, body)
    : h("a", { className, "data-agent": agent.id, href: agent.href, "aria-label": `${agent.name} 연결 안내` }, body);
}
