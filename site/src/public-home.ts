import { sessionResponseSchema } from "../lib/account";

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
const accountLink = element<HTMLAnchorElement>("homeAccount");

async function updateAccountLink() {
  let signedIn = false;
  try {
    const response = await fetch("/auth/session", {
      credentials: "same-origin",
      cache: "no-store",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) {
      const session = sessionResponseSchema.safeParse(await response.json());
      signedIn = session.success && session.data.user !== null;
    }
  } catch {
    // Keep sign-in reachable when the session lookup fails.
  }
  accountLink.href = signedIn ? "/dashboard/" : "/login/";
  accountLink.textContent = signedIn ? "대시보드" : "로그인";
}

void updateAccountLink();
addEventListener("pageshow", (event) => {
  if (event.persisted) void updateAccountLink();
});
const select = element<HTMLSelectElement>("client");
const copyStatus = element("copyStatus");
const connectedStatus = element("connectedStatus");
const config = element("configValue");
const help = element("connectHelp");
const connectStatus = element("connectStatus");
const firstRead = element("firstRead");
const readExample = element<HTMLDetailsElement>("readExample");
let copyAttempt = 0;
for (const { name } of clients) select.add(new Option(name, name));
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
async function copyText(source: HTMLElement, copied: string, failed: string) {
  try {
    await navigator.clipboard.writeText(source.textContent ?? "");
    return copied;
  } catch {
    return failed;
  }
}
element("copy").addEventListener("click", async () => {
  const attempt = ++copyAttempt;
  const message = await copyText(
    config,
    "설정을 복사했어요. 사용 중인 도구에서 위 안내대로 적용하세요.",
    "자동으로 복사하지 못했어요. 위 설정을 선택해서 복사해 주세요.",
  );
  if (attempt === copyAttempt) copyStatus.textContent = message;
});
element("copyTask").addEventListener("click", async () => {
  element("copyTaskStatus").textContent = await copyText(
    element("firstTask"),
    "요청을 복사했어요. 에이전트에 붙여 넣으세요.",
    "자동으로 복사하지 못했어요. 위 문장을 선택해서 복사해 주세요.",
  );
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

let currentSection: HTMLElement | undefined;
function render(moveFocus: boolean) {
  const hash = location.hash;
  const next = hash === "#connect" ? connect : hash === "#local" ? local : home;
  const changed = currentSection !== next;
  currentSection = next;
  if (next !== home) home.classList.remove("play-hero-motion");
  for (const section of [home, connect, local]) section.hidden = section !== next;
  element("backToTop").hidden = next !== home;
  element("guideFooterLinks").hidden = next === home;
  const homeAnchor = ["proofTitle", "processTitle"].find((id) => hash === `#${id}`);
  if (changed || hash === "#home" || hash === "#homeBar" || homeAnchor) {
    const target = element(
      next === connect ? "connectTitle" : next === local ? "localTitle" :
      homeAnchor ?? "homeTitle",
    );
    if (homeAnchor) target.scrollIntoView();
    else scrollTo(0, 0);
    if (moveFocus) target.focus({ preventScroll: true });
  }
}
render(false);
addEventListener("hashchange", () => render(true));

function startHomeMotion() {
  const preference = matchMedia("(prefers-reduced-motion: reduce)");
  if (preference.matches) return;

  if (!home.hidden) {
    home.classList.add("play-hero-motion");
    home.querySelector('[data-hero-tile="accent"]')?.addEventListener("animationend", () => {
      home.classList.remove("play-hero-motion");
    }, { once: true });
  }
  if (!("IntersectionObserver" in window) || !Element.prototype.animate) return;

  const icons = Array.from(home.querySelectorAll(".step-icon, .step-tiles"));
  const active = new Set<Animation>();
  const revealThreshold = 0.25;
  const observer = new IntersectionObserver((entries) => {
    if (preference.matches) return;
    for (const { target, intersectionRatio } of entries) {
      if (intersectionRatio < revealThreshold) continue;
      observer.unobserve(target);
      target.classList.remove("pending-step-motion");

      const animation = target.animate(
        [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }],
        { duration: 390, delay: icons.indexOf(target) * 120, easing: "ease-out", fill: "backwards" },
      );
      active.add(animation);
      void animation.finished.then(() => active.delete(animation), () => active.delete(animation));
    }
  }, { threshold: revealThreshold });

  for (const icon of icons) {
    icon.classList.add("pending-step-motion");
    observer.observe(icon);
  }

  preference.addEventListener("change", ({ matches }) => {
    if (!matches) return;
    observer.disconnect();
    for (const animation of active) animation.cancel();
    for (const icon of icons) icon.classList.remove("pending-step-motion");
    home.classList.remove("play-hero-motion");
  });
}
startHomeMotion();
