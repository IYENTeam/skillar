import { listen } from "@tauri-apps/api/event";
import { getCurrent } from "@tauri-apps/plugin-deep-link";
import { daemonGet, sidecarInfo, skillarCli } from "./lib/bridge.ts";
import {
  agentsFromDoctor, daemonChecks, filterSessions, filterSkills, parseDeepLink, relativeTime, RUNTIMES,
  type DeepLink, type Doctor, type Session, type Skill,
} from "./lib/model.ts";

type Child = Node | string | null | undefined | false;

function h(tag: string, attrs: Record<string, string | boolean | ((e: Event) => void)> = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === "function") el.addEventListener(k, v);
    else if (v === true) el.setAttribute(k, "");
    else if (v !== false) el.setAttribute(k, v);
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const view = document.getElementById("view")!;
const banner = document.getElementById("banner")!;
let online = true;

function errorText(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
}

async function checkHealth(): Promise<void> {
  try {
    await daemonGet("/healthz");
    online = true;
    banner.hidden = true;
  } catch (e) {
    online = false;
    banner.hidden = false;
    banner.textContent = `Offline · local daemon unreachable (${errorText(e)}) · last checked ${new Date().toLocaleTimeString()}`;
  }
}

type Paint = (title: string, sub: string, ...body: Child[]) => void;

function page(title: string, sub: string, ...body: Child[]): void {
  view.replaceChildren(h("h1", {}, title), h("p", { class: "sub" }, sub), ...body.filter((c): c is Node | string => c !== null && c !== undefined && c !== false));
}

function failure(paint: Paint, title: string, e: unknown): void {
  paint(title, "Not available while the local daemon is unreachable.", h("p", { class: "muted mono" }, errorText(e)));
}

let skillsCache: Skill[] = [];
let sessionsCache: Session[] = [];

async function loadSkills(): Promise<Skill[]> {
  skillsCache = await daemonGet<Skill[]>("/api/skills");
  return skillsCache;
}

async function loadSessions(): Promise<Session[]> {
  sessionsCache = await daemonGet<Session[]>("/api/sessions");
  return sessionsCache;
}

async function catalog(_: URLSearchParams, paint: Paint): Promise<void> {
  let skills: Skill[];
  try { skills = await loadSkills(); } catch (e) { return failure(paint, "Catalog", e); }
  const body = h("tbody");
  const render = (q: string) => body.replaceChildren(...filterSkills(skills, q).map((s) =>
    h("tr", { class: "link", click: () => { location.hash = `#/skill?uri=${encodeURIComponent(s.uri)}`; } },
      h("td", {}, h("strong", {}, s.name)),
      h("td", { class: "muted" }, s.rootId),
      h("td", { class: "clip" }, s.description))));
  const search = h("input", { type: "search", placeholder: "Search skills", "aria-label": "Search skills",
    input: (e) => render((e.target as HTMLInputElement).value) });
  render("");
  paint("Catalog", `${skills.length} skills indexed by the local daemon`,
    h("div", { class: "toolbar" }, search),
    h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Root"), h("th", {}, "Description"))), body));
}

function installSheet(link: Extract<DeepLink, { kind: "install" }>): HTMLElement {
  const close = () => { sheet.remove(); };
  const sheet = h("div", { class: "sheet", role: "dialog", "aria-modal": "true", "aria-label": "Install skill" },
    h("div", { class: "card" },
      h("h2", { style: "margin-top:0" }, `Add ${link.skill} to your catalog`),
      h("dl", {},
        h("dt", {}, "Source"), h("dd", { class: "mono" }, `github.com/${link.owner}/${link.repo}`),
        h("dt", {}, "Skill"), h("dd", { class: "mono" }, link.skill),
        h("dt", {}, "Commit"), h("dd", { class: "mono" }, link.ref ?? "default branch head")),
      h("p", { class: "note" }, "Adding from a badge needs the daemon's GitHub fetch and upload path, which is not shipped yet. Use `skillar skills push` from a checkout of that repository for now."),
      h("div", { class: "toolbar", style: "justify-content:flex-end;margin:12px 0 0" },
        h("button", { click: close }, "Close"),
        h("button", { class: "primary", disabled: true, title: "Not available in this build" }, "Add to catalog"))));
  return sheet;
}

async function skillDetail(params: URLSearchParams, paint: Paint): Promise<void> {
  const uri = params.get("uri") ?? "";
  let skill: Skill | undefined;
  let sessions: Session[] = [];
  try {
    const [skills, all] = await Promise.all([skillsCache.length ? skillsCache : loadSkills(), loadSessions()]);
    skill = skills.find((s) => s.uri === uri);
    sessions = filterSessions(all, { skill: uri });
  } catch (e) { return failure(paint, "Skill", e); }
  if (!skill) return paint("Skill not found", uri);
  paint(skill.name, skill.description,
    h("dl", {}, h("dt", {}, "URI"), h("dd", { class: "mono" }, skill.uri), h("dt", {}, "Root"), h("dd", {}, skill.rootId),
      h("dt", {}, "Invocation"), h("dd", {}, skill.invocation ?? "automatic")),
    h("h2", {}, "SKILL.md (head)"),
    h("pre", { class: "body mono" }, skill.bodyHead ?? ""),
    h("h2", {}, `Sessions that read this skill (${sessions.length})`),
    sessionTable(sessions.slice(0, 50)));
}

function sessionTable(sessions: Session[]): HTMLElement {
  if (sessions.length === 0) return h("p", { class: "muted" }, "No sessions.");
  return h("table", {},
    h("thead", {}, h("tr", {}, h("th", {}, "Started"), h("th", {}, "Machine"), h("th", {}, "Agent"), h("th", {}, "State"), h("th", {}, "Skills read"), h("th", {}, "First prompt"))),
    h("tbody", {}, ...sessions.map((s) => h("tr", {},
      h("td", { title: new Date(s.startedAt).toLocaleString() }, relativeTime(s.startedAt)),
      h("td", {}, "This machine"),
      h("td", {}, s.runtime),
      h("td", {}, h("span", { class: "pill" }, s.state)),
      h("td", {}, String(s.skills.length)),
      h("td", { class: "clip muted" }, s.firstPrompt ?? "")))));
}

async function sessions(_: URLSearchParams, paint: Paint): Promise<void> {
  let all: Session[];
  try { all = await loadSessions(); } catch (e) { return failure(paint, "Sessions", e); }
  const holder = h("div");
  const state = { runtime: "", window: String(7 * 86400000) };
  const render = () => {
    const list = filterSessions(all, { ...(state.runtime ? { runtime: state.runtime } : {}), ...(state.window ? { sinceMs: Number(state.window) } : {}) });
    holder.replaceChildren(h("p", { class: "muted" }, `${list.length} sessions`), sessionTable(list.slice(0, 200)));
  };
  const runtime = h("select", { "aria-label": "Agent", change: (e) => { state.runtime = (e.target as HTMLSelectElement).value; render(); } },
    h("option", { value: "" }, "All agents"), ...RUNTIMES.map((r) => h("option", { value: r }, r)));
  const windowSel = h("select", { "aria-label": "Period", change: (e) => { state.window = (e.target as HTMLSelectElement).value; render(); } },
    h("option", { value: String(86400000) }, "Last 24 hours"), h("option", { value: String(7 * 86400000), selected: true }, "Last 7 days"),
    h("option", { value: String(30 * 86400000) }, "Last 30 days"), h("option", { value: "" }, "All time"));
  render();
  paint("Sessions", "Sessions recorded by this machine's daemon. Other machines appear here once the cloud exposes an account-wide read path to devices.",
    h("div", { class: "toolbar" }, runtime, windowSel), holder);
}

async function agents(_: URLSearchParams, paint: Paint): Promise<void> {
  let doctor: Doctor;
  try { doctor = await skillarCli<Doctor>("doctor"); } catch (e) { return failure(paint, "Agents", e); }
  const label = { connected: "Connected", needs_attention: "Needs attention", not_detected: "Not detected" } as const;
  const tone = { connected: "ok", needs_attention: "warn", not_detected: "" } as const;
  paint("Agents", "Agent runtimes on this machine, from `skillar doctor`. Connect or repair with `skillar init`.",
    h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Agent"), h("th", {}, "Status"), h("th", {}, "Problems"))),
      h("tbody", {}, ...agentsFromDoctor(doctor).map((a) => h("tr", {},
        h("td", {}, h("strong", {}, a.runtime)),
        h("td", {}, h("span", { class: `pill ${tone[a.status]}` }, label[a.status])),
        h("td", { class: "muted" }, a.problems.join(" · ") || "—"))))),
    h("p", { class: "note" }, "Connecting and disconnecting from the app, and other machines' agent state, are follow-ups."));
}

type SyncStatus = { connected?: boolean; deviceId?: string; progress?: { phase?: string; acknowledgedCut?: number; updatedAtMs?: number }; notice?: UploadNotice | null };
type UploadNotice =
  | { kind: "stopped"; reason: "expired" | "rejected"; lastUploadAtMs: number | null; lastUploadUnknown: boolean }
  | { kind: "held-back"; count: number | null; url: string };
type Health = { version: string; name: string };

async function settings(_: URLSearchParams, paint: Paint): Promise<void> {
  const [health, doctor, sync, sidecar] = await Promise.allSettled([
    daemonGet<Health>("/healthz"), skillarCli<Doctor>("doctor"), skillarCli<SyncStatus>("sync-status"), sidecarInfo(),
  ]);
  const row = (k: string, v: Child) => [h("dt", {}, k), h("dd", {}, v)];
  const daemon = h("div", { class: "card" }, h("h2", { style: "margin-top:0" }, "Daemon"),
    h("dl", {}, ...row("Status", health.status === "fulfilled" ? `running · ${health.value.name} ${health.value.version}` : "unreachable"),
      ...row("Sidecar", sidecar.status === "fulfilled" ? h("span", { class: "mono" }, `${sidecar.value.path}${sidecar.value.present ? "" : " (missing)"}`) : "—")),
    h("div", { class: "toolbar", style: "margin:12px 0 0" },
      h("button", { disabled: online, title: online ? "The daemon service is already running" : "Register the bundled daemon as a login service",
        click: async () => { await skillarCli("service-install"); await checkHealth(); route(); } }, "Install daemon service")));
  const s = sync.status === "fulfilled" ? sync.value : undefined;
  const cloud = h("div", { class: "card" }, h("h2", { style: "margin-top:0" }, "Cloud"),
    h("dl", {}, ...row("Device", s?.connected ? h("span", { class: "mono" }, `${(s.deviceId ?? "").slice(0, 12)}…`) : "not connected"),
      ...row("Upload", s?.progress?.phase ?? "—"),
      ...row("Acknowledged", s?.progress?.acknowledgedCut !== undefined ? String(s.progress.acknowledgedCut) : "—"),
      ...row("Updated", s?.progress?.updatedAtMs ? relativeTime(s.progress.updatedAtMs) : "—"),
      ...(s?.notice?.kind === "stopped" ? row("Last upload", lastUpload(s.notice)) : [])),
    h("p", { class: "note" }, "Retention and upload consent are managed on skillar.sh."));
  const checks = doctor.status === "fulfilled" ? daemonChecks(doctor.value) : [];
  paint("Settings", "This machine, its daemon and its cloud connection.",
    h("div", { class: "grid" }, daemon, cloud),
    h("h2", {}, "Health checks"),
    h("table", {}, h("tbody", {}, ...checks.map((c) => h("tr", {},
      h("td", {}, c.name), h("td", {}, h("span", { class: `pill ${c.status}` }, c.status)), h("td", { class: "muted" }, c.detail ?? ""))))));
}

const routes: Record<string, (p: URLSearchParams, paint: Paint) => Promise<void>> = { catalog, skill: skillDetail, agents, sessions, settings };

let routeSeq = 0;

const lastUpload = (n: Extract<UploadNotice, { kind: "stopped" }>) => n.lastUploadAtMs !== null
  ? new Date(n.lastUploadAtMs).toLocaleString("ko-KR", { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })
  : n.lastUploadUnknown ? "확인 안 됨" : "없음";

/** The top band of every screen while uploading needs the user. */
async function uploadBanner(): Promise<void> {
  if (document.querySelector(".upload-banner button:disabled")) return;
  const notice = (await skillarCli<SyncStatus>("sync-status").catch(() => undefined))?.notice;
  document.querySelector(".upload-banner")?.remove();
  if (!notice) return;
  const body = notice.kind === "stopped"
    ? h("div", {}, h("strong", {}, "올리기가 멈췄어요"),
        h("p", {}, `${notice.reason === "expired" ? "로그인이 만료됐어요." : "서버가 이 기기의 로그인을 거절했어요."} 마지막 업로드: ${lastUpload(notice)}`),
        h("p", {}, "터미널에서는 ", h("code", {}, "skillar sync connect")))
    : h("div", {}, h("strong", {}, "자동으로 올라가지 않은 기록이 있어요"),
        h("p", {}, notice.count === null
          ? "이전 버전에서 쌓인 기록 일부가 올라가지 않았을 수 있어요. 건수는 셀 수 없어요."
          : `동의가 바뀌기 전이나 이전 버전에서 쌓인 기록 ${notice.count}건은 올라가지 않았어요.`),
        h("p", {}, "올리려면 ", h("code", {}, "skillar sync prepare"), " 후 skillar.sh에서 과거 스냅샷을 포함해 동의를 저장하고 ", h("code", {}, "skillar sync backfill"), "을 실행하세요."));
  const button = notice.kind === "stopped"
    ? h("button", { click: async (event: Event) => {
        (event.target as HTMLButtonElement).disabled = true;
        await skillarCli("sync-reconnect").finally(() => { document.querySelector(".upload-banner")?.remove(); void route(); });
      } }, "다시 연결하기")
    : null;
  view.prepend(h("div", { class: "upload-banner" }, body, ...(button ? [button] : [])));
}

async function route(): Promise<void> {
  const mine = ++routeSeq;
  const paint: Paint = (...args) => { if (mine === routeSeq) page(...args); };
  const [path, query] = (location.hash.replace(/^#\/?/, "") || "catalog").split("?");
  const name = path && path in routes ? path : "catalog";
  for (const a of document.querySelectorAll<HTMLAnchorElement>(".sidebar a")) {
    if (a.dataset.route === (name === "skill" ? "catalog" : name)) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  await checkHealth();
  await routes[name]!(new URLSearchParams(query ?? ""), paint);
  await uploadBanner();
}

// The login can die while one screen stays open.
setInterval(() => void uploadBanner(), 5 * 60_000);

function openLinks(urls: string[] | null): void {
  for (const raw of urls ?? []) {
    const link = parseDeepLink(raw);
    if (!link) continue;
    if (link.kind === "install") {
      document.querySelector(".sheet")?.remove();
      document.body.append(installSheet(link));
      location.hash = "#/catalog";
    }
    else if (link.kind === "connected") location.hash = "#/settings";
    else location.hash = "#/catalog";
  }
}

window.addEventListener("hashchange", () => { void route(); });
void route();
void getCurrent().then(openLinks).catch((e) => console.warn("deep-link getCurrent failed", e));
void listen<string[]>("deep-link", (e) => openLinks(e.payload));
