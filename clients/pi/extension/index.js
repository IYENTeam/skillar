import { readFileSync } from "node:fs";

const guidance = readFileSync(new URL("./discovery.md", import.meta.url), "utf8").trim();
const marker = "<skillar-discovery>";

// pi's built-in MCP does not put a server's instructions in the model request.
export default function skillar(pi) {
  pi.on("before_agent_start", event => {
    if (event.systemPrompt.includes(marker)) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${marker}\n${guidance}\n</skillar-discovery>` };
  });
}
