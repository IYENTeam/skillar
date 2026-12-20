export {};

const endpoint = "https://skillar.sh/mcp";
const jsonConfig = (entry: Record<string, string>) =>
  JSON.stringify({ mcpServers: { skillar: entry } }, null, 2);
const bridgeClients = [
  ["OmO", "oh-my-openagent", "omo"],
  ["Gajae Code", "gajae-code", 'gjc --mcp-config "$HOME/.gjc/agent/mcp.json"'],
] as const;
const clients = [
  {
    name: "Claude Code",
    instructions:
      "HTTP MCP를 지원하는 Claude Code에서 명령을 실행한 뒤 /mcp에서 skillar를 선택하고 브라우저 승인을 완료하세요. 이미 등록했다면 기존 주소와 등록 범위를 먼저 확인하세요.",
    config: `claude mcp add --transport http --scope user skillar ${endpoint}`,
  },
  {
    name: "Codex",
    instructions:
      "Bun, 대화형 터미널, 브라우저와 경로가 바뀌지 않는 Skillar 체크아웃이 필요해요. 저장소 루트에서 첫 두 명령을 실행하세요. 출력된 [mcp_servers.skillar] 섹션만 활성 프로필에 추가하거나 교체한 뒤 마지막 명령에서 승인하세요. 기존 Skillar 플러그인과 중복 등록하지 말고 Codex를 다시 시작하세요.",
    config:
      "(cd clients/hosted && bun install --frozen-lockfile)\nbun clients/codex/hosted-config.mjs\nenv -u SKILLAR_MCP_TOKEN bun clients/hosted/login.mjs codex",
  },
  {
    name: "Cursor",
    instructions:
      "HTTP MCP와 OAuth를 지원하는 Cursor에서 ~/.cursor/mcp.json의 mcpServers에 skillar 항목만 합치세요. MCP 설정에서 skillar의 로그인 요청을 따라 승인하세요.",
    config: jsonConfig({ url: endpoint }),
  },
  {
    name: "Gemini CLI",
    instructions:
      "HTTP MCP와 OAuth를 지원하는 Gemini CLI에서 ~/.gemini/settings.json의 mcpServers에 skillar 항목만 합치세요. 새 세션에서 /mcp auth skillar로 브라우저 승인을 진행하세요.",
    config: jsonConfig({ httpUrl: endpoint }),
  },
  ...bridgeClients.map(([name, directory, launch]) => ({
    name,
    instructions:
      "Bun 1.4.5 이상과 브라우저가 필요해요. Skillar 저장소 루트에서 실행하세요. 다른 프로필을 쓴다면 설치·로그인·실행이 같은 프로필을 가리켜야 해요. 공개 호스트에서 로그인과 리소스 읽기는 아직 확인하지 않았어요.",
    config: `export SKILLAR_MCP_URL=${endpoint}\nbun clients/${directory}/install.mjs --dry-run\nbun clients/${directory}/install.mjs\nbun clients/${directory}/login.mjs\n${launch}`,
  })),
];

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing public home element: ${id}`);
  return node as T;
}

const home = element("home");
const connect = element("connect");
const local = element("local");
const header = element("homeBar");
const menu = element("homeMenu");
const panel = element("homeMenuPanel");
const more = element("heroMore");
const methods = element("heroMethods");
const desktop = matchMedia("(min-width: 741px)");
let openedByHover = false;

function setMenu(open: boolean, returnFocus = false) {
  menu.setAttribute("aria-expanded", String(open));
  panel.hidden = !open;
  const modal = open && !desktop.matches;
  document.body.classList.toggle("menu-open", modal);
  for (const item of [
    element("content"),
    element("homeMark"),
    document.querySelector<HTMLElement>("footer"),
    document.querySelector<HTMLElement>(".skip"),
    document.querySelector<HTMLElement>(".nav-connect"),
  ]) {
    if (item) item.inert = modal;
  }
  if (returnFocus) menu.focus();
}

function setMethods(open: boolean) {
  more.setAttribute("aria-expanded", String(open));
  methods.hidden = !open;
}

more.addEventListener("click", () => setMethods(methods.hidden));
menu.addEventListener("pointerenter", () => {
  if (desktop.matches && panel.hidden) {
    openedByHover = true;
    setMenu(true);
  }
});
menu.addEventListener("click", () => {
  const open = panel.hidden || openedByHover;
  openedByHover = false;
  setMenu(open);
});
header.addEventListener("pointerleave", () => {
  if (openedByHover && !panel.contains(document.activeElement)) {
    openedByHover = false;
    setMenu(false);
  }
});
header.addEventListener("focusout", (event) => {
  if (
    !panel.hidden &&
    event.relatedTarget instanceof Node &&
    !header.contains(event.relatedTarget)
  ) {
    openedByHover = false;
    setMenu(false);
  }
});
document.addEventListener("pointerdown", (event) => {
  if (event.target instanceof Node && !header.contains(event.target)) {
    openedByHover = false;
    setMenu(false);
  }
});
panel.addEventListener("click", (event) => {
  if (event.target instanceof Element && event.target.closest("a")) {
    openedByHover = false;
    setMenu(false, true);
  }
});
desktop.addEventListener("change", () => {
  const restore = panel.contains(document.activeElement);
  openedByHover = false;
  setMenu(false, restore);
  setMethods(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !panel.hidden) {
    openedByHover = false;
    setMenu(false, header.contains(document.activeElement));
  } else if (
    event.key === "Escape" &&
    !methods.hidden &&
    home.contains(document.activeElement)
  ) {
    setMethods(false);
    more.focus();
  } else if (event.key === "Tab" && !desktop.matches && !panel.hidden) {
    const last = panel.querySelector<HTMLElement>("a:last-child");
    if (event.shiftKey && document.activeElement === menu) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      menu.focus();
    }
  }
});

const pause = element("demoPause");
const screen = element("processScreen");
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
function syncMotion() {
  pause.hidden = reduced.matches;
}
reduced.addEventListener("change", syncMotion);
syncMotion();
pause.addEventListener("click", () => {
  const paused = screen.classList.toggle("paused");
  pause.textContent = paused ? "재개" : "일시정지";
  pause.setAttribute(
    "aria-label",
    paused ? "애니메이션 재개" : "애니메이션 일시정지",
  );
});
const observer = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        entry.target.classList.add("in-view");
        observer.unobserve(entry.target);
      }
    }
  },
  { threshold: 0.12 },
);
observer.observe(screen);
const workflow = document.querySelector(".workflow-stage");
if (workflow) observer.observe(workflow);
const receiptPreview = document.querySelector(".catalog-board .receipt-card");
if (receiptPreview) observer.observe(receiptPreview);

const select = element<HTMLSelectElement>("client");
const copyStatus = element("copyStatus");
const connectedStatus = element("connectedStatus");
const config = element("configValue");
const help = element("connectHelp");
const connectStatus = element("connectStatus");
const firstRead = element("firstRead");
const readExample = element<HTMLDetailsElement>("readExample");
const heroClients = element("heroClients");
let copyAttempt = 0;
for (const { name } of clients) {
  select.add(new Option(name, name));
  const item = document.createElement("li");
  const link = document.createElement("a");
  link.href = "#connect";
  link.textContent = name;
  link.dataset["client"] = name;
  link.addEventListener("click", () => {
    select.value = name;
    updateSetup();
  });
  item.append(link);
  heroClients.append(item);
}
function toggleHelp(show: boolean) {
  help.setAttribute("aria-expanded", String(show));
  connectStatus.hidden = !show;
}
function updateSetup() {
  const client = clients.find(({ name }) => name === select.value);
  if (!client) return;
  element("prereq").textContent = client.instructions;
  config.textContent = client.config;
  ++copyAttempt;
  copyStatus.textContent = "";
  connectedStatus.textContent = "";
  firstRead.hidden = true;
  firstRead.querySelectorAll("details").forEach((details) => {
    details.open = false;
  });
  toggleHelp(false);
}
select.addEventListener("change", updateSetup);
updateSetup();
element("fallbackSetup").hidden = true;
element("clientSetup").hidden = false;
element("verifyActions").hidden = false;
element("copy").addEventListener("click", async () => {
  const attempt = ++copyAttempt;
  let message: string;
  try {
    await navigator.clipboard.writeText(config.textContent ?? "");
    message = "설정을 복사했어요. 사용 중인 도구에서 위 안내대로 적용하세요.";
  } catch {
    message = "자동으로 복사하지 못했어요. 위 설정을 선택해서 복사해 주세요.";
  }
  if (attempt === copyAttempt) copyStatus.textContent = message;
});
help.addEventListener("click", () => toggleHelp(connectStatus.hidden));
element("resetSetup").addEventListener("click", (event) => {
  event.preventDefault();
  select.focus();
});
element("connected").addEventListener("click", () => {
  toggleHelp(false);
  connectedStatus.textContent =
    "도구에서 연결을 확인했다고 표시했어요. 다음 단계에서 첫 스킬을 읽어 보세요.";
  firstRead.hidden = false;
  element("readTitle").focus();
});
readExample.addEventListener("toggle", () => {
  if (!readExample.open) return;
  const bounds = readExample.getBoundingClientRect();
  if (
    bounds.top < header.getBoundingClientRect().bottom ||
    bounds.bottom > innerHeight
  ) {
    readExample.scrollIntoView({ block: "center" });
  }
});

function updateHeader() {
  header.classList.toggle("scrolled", scrollY > 48);
}
addEventListener("scroll", updateHeader, { passive: true });
let currentSection: HTMLElement | undefined;
function render(moveFocus: boolean) {
  const hash = location.hash;
  const next = hash === "#connect" ? connect : hash === "#local" ? local : home;
  const changed = currentSection !== next;
  currentSection = next;
  for (const section of [home, connect, local])
    section.hidden = section !== next;
  element("homeNote").hidden = next !== home;
  if (changed || hash === "#home" || hash === "#processTitle") {
    const target = element(
      next === connect
        ? "connectTitle"
        : next === local
          ? "localTitle"
          : hash === "#processTitle"
            ? "processTitle"
            : "homeTitle",
    );
    if (hash === "#processTitle") target.scrollIntoView();
    else scrollTo(0, 0);
    if (moveFocus) target.focus({ preventScroll: true });
  }
  updateHeader();
}
render(false);
addEventListener("hashchange", () => render(true));
const startMotion = () => document.documentElement.classList.add("home-loaded");
if (document.readyState === "complete") startMotion();
else addEventListener("load", startMotion, { once: true });
