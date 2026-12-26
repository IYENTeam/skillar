import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function resolveStateHome(env) {
  const home = env.HOME || homedir();
  const preferred = join(home, ".skillar"), legacy = join(home, ".gisool");
  if (["config.json", "token", "skillar.db", "gisool.db"].some(file => existsSync(join(preferred, file)))) return preferred;
  return existsSync(legacy) ? legacy : preferred;
}


const RUNTIME = "gajae";
const MARKER = "<skillar-discovery>";
const readText = url => { try { return readFileSync(url, "utf8"); } catch { return ""; } };

// GJC runs a copy of this module from a temporary directory without its sibling files,
// so fall back to where the installer put them (same rules as `skillar init`).
function installedDir(env) {
  const home = env.HOME || homedir();
  const agentDir = env.GJC_CODING_AGENT_DIR?.trim() || env.PI_CODING_AGENT_DIR?.trim()
    || join(home, env.GJC_CONFIG_DIR?.trim() || env.PI_CONFIG_DIR?.trim() || ".gjc", "agent");
  const legacy = join(resolve(agentDir), "extensions", "gisool");
  return existsSync(legacy) ? legacy : join(resolve(agentDir), "extensions", "skillar");
}
const beside = new URL(".", import.meta.url);
const dir = existsSync(new URL("discovery.md", beside)) ? beside : pathToFileURL(`${installedDir(process.env)}/`);

const guidance = readText(new URL("discovery.md", dir)).trim();
let configured = {};
try { configured = JSON.parse(readText(new URL("config.json", dir))); } catch {}
const port = (process.env.SKILLAR_PORT ?? process.env.GISOOL_PORT) || configured.port || 8799;
const url = `http://127.0.0.1:${port}/ingest/hook/${RUNTIME}`;
// Read once at module load; never on the agent path.
const token = readText(join((process.env.SKILLAR_HOME || process.env.GISOOL_HOME) || resolveStateHome(process.env), "token")).trim();

function forward(event, ctx) {
  const prompt = typeof event.prompt === "string" ? event.prompt : null;
  const body = {
    event: "before_agent_start",
    prompt,
    sessionId: ctx?.sessionManager?.getSessionId?.(),
    cwd: ctx?.cwd ?? process.cwd(),
  };
  if (prompt === null) body.promptUnavailable = true;
  // Fire-and-forget: the agent path never waits on skillar.
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(2000),
  }).catch(() => {});
}

export default function skillar(pi) {
  // GJC passes systemPrompt as a string array and accepts only { message, systemPrompt } as a result.
  pi.on("before_agent_start", (event, ctx) => {
    if (!event || event.preview === true) return;
    try { forward(event, ctx); } catch {}
    const parts = event.systemPrompt;
    if (!guidance || !Array.isArray(parts) || parts.some(part => part.includes(MARKER) || part.includes("<gisool-discovery>"))) return;
    return { systemPrompt: [...parts, `${MARKER}\n${guidance}\n</skillar-discovery>`] };
  }, { previewSafe: true });
}
