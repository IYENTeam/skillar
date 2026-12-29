import { knownAgent } from "./agents.ts";
import type { AgentId } from "./landing/data.js";

/* The tiles beside the sign-in card read the same swappable picture and name as the landing. */
for (const column of Array.from(document.querySelectorAll<HTMLElement>("[data-tools]"))) {
  for (const id of (column.dataset["tools"] ?? "").split(" ")) {
    const agent = knownAgent(id as AgentId);
    const tile = document.createElement("span");
    tile.className = "k-tile";
    tile.dataset["agentKind"] = id;
    if (agent.icon === null) tile.textContent = agent.name;
    else tile.append(Object.assign(new Image(), { src: agent.icon, alt: "" }));
    column.append(tile);
  }
}
