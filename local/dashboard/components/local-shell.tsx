import type {ReactNode as ComponentChildren} from "react";
import { useEffect, useLayoutEffect, useState } from "react";
import { api } from "../api";
import { buildHash, type LiveInfo, type Route } from "../state";
import { consoleStyles } from "./console-style";
import { CommandJump, DESTINATIONS, destination } from "./command-jump";
import { Icon } from "./icons";
import { useNarrow } from "./use-narrow";
import { UploadBanner } from "./upload-banner";
import { Sheet } from "../foundation/overlays/dialog";
import { Sidebar, NavItem, Breadcrumb, Topbar } from "../foundation/shell/navigation";
import { IconButton, Link } from "../foundation/controls/buttons";
import { KeyboardShortcut } from "../foundation/controls/labels";

const LIVE_TEXT = { connecting: "연결 중", live: "연결됨", paused: "일시 중지", offline: "연결 끊김", fixtures: "예시 기록" };
function Wordmark({ href }: { readonly href: string }) {
  return <a className="brand" href={href} aria-label="skillar 세션">
    <svg viewBox="0 0 500 100" role="img" aria-label="skillar" focusable="false"><title>skillar</title>
      <g transform="translate(-9.25 1.99)">
        <path className="brand__prompt" d="M0 31L19 50L0 69L7 76L33 50L7 24Z" transform="translate(16.5 0)" fill-rule="evenodd" />
        <path className="brand__ink" d="M47 35C36 27 5 27 4 46C3 60 16 62 29 65C43 68 40 79 27 80C18 81 10 78 3 73L0 83C10 91 34 94 46 82C55 71 49 57 34 54L21 51C7 47 24 35 43 44Z" transform="translate(70 0)" fill-rule="evenodd" />
        <path className="brand__ink" d="M3 8H15V54L39 31H55L28 57L57 89H41L15 61V89H3Z" transform="translate(131 0)" fill-rule="evenodd" />
        <path className="brand__ink" d="M14 31H38V77H56V89H14V77H26V43H14Z" transform="translate(192 0)" fill-rule="evenodd" />
        <circle className="brand__ink" cx="224" cy="13" r="7" />
        <path className="brand__ink" d="M14 8H38V77H56V89H14V77H26V20H14Z" transform="translate(256 0)" fill-rule="evenodd" />
        <path className="brand__ink" d="M14 8H38V77H56V89H14V77H26V20H14Z" transform="translate(320 0)" fill-rule="evenodd" />
        <path className="brand__ink" d="M45 89H34V83C23 95 0 90 0 71C0 53 22 49 34 55V50C34 35 13 37 5 44L2 33C22 23 46 28 46 50V89ZM34 65C22 57 11 63 11 72C11 83 27 84 34 74Z" transform="translate(391.5 0)" fill-rule="evenodd" />
        <path className="brand__ink" d="M3 31H15V41C23 29 35 27 44 31L41 43C27 39 15 48 15 62V89H3Z" transform="translate(458 0)" fill-rule="evenodd" />
      </g>
    </svg>
  </a>;
}

export function LocalShell({ route, navigate, live, embedded, automation, children }: {
  readonly route: Route; readonly navigate: (next: Route) => void; readonly live: LiveInfo;
  readonly embedded: boolean; readonly automation: ComponentChildren; readonly children: ComponentChildren;
}) {
  consoleStyles();
  const [open, setOpen] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const narrow = useNarrow();
  const close = () => setOpen(false);
  useEffect(() => { if (!narrow) setDrawer(false); }, [narrow]);
  useLayoutEffect(() => {
    if (embedded) return;
    const key = (event: KeyboardEvent) => {
      if (!event.isComposing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setDrawer(false);
        setOpen(value => !value);
      }
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [embedded]);
  if (embedded) return <>{children}</>;
  const active = route.view === "trace" ? "sessions" : route.view;
  const label = DESTINATIONS.find(item => item.view === active)?.label ?? "페이지를 찾을 수 없습니다";
  const source = api.mode === "fixtures" ? "예시 기록" : "이 기기";
  const sourceInfo = <div className="pe-source"><strong>{source}</strong>
    <span className={`live live--${live.state}`} role="status"><span className="live__dot" aria-hidden="true" />{LIVE_TEXT[live.state]}</span></div>;
  const links = () => <>{DESTINATIONS.map(item => <NavItem key={item.view}
    href={buildHash(destination(route, item.view))} label={item.label} current={active === item.view}
    icon={<Icon name={item.icon} />} />)}</>;
  const crumbs = [{ label: source, href: buildHash(destination(route, "sessions")) },
    { label, href: buildHash(destination(route, active)) },
    ...(route.sessionId ? [{ label: route.sessionId }] : [])];
  return <div className="pe-shell">
    <div id={narrow ? undefined : "app-navigation"} className="pe-sidebar">
    <Sidebar label="로컬 대시보드" header={<Wordmark href={buildHash(destination(route, "sessions"))} />}
      footer={<div className="pe-sidebar__foot">{sourceInfo}
        {automation}<Link href="https://skillar.sh" text="skillar.sh" icon="arrow-up-right" />
      </div>}>{links()}</Sidebar>
    </div>
    <div className="pe-body"><Topbar actions={<div className="pe-jump">
      <IconButton label="이동…" icon="search" variant="ghost" aria-haspopup="dialog" onClick={() => setOpen(true)} />
      <KeyboardShortcut keys={["Mod", "K"]} />
    </div>}>
      {narrow && <IconButton label="출처와 탐색 메뉴" icon="panelLeft" aria-haspopup="dialog"
        aria-expanded={drawer} aria-controls="pe-source-drawer" onClick={() => setDrawer(true)} />}
      <Breadcrumb items={crumbs} />
    </Topbar>
      <nav id={narrow ? "app-navigation" : undefined} className="pe-mobile-nav local-tabs lf-sidebar" aria-label="주요 화면">
        {DESTINATIONS.map(item => <NavItem key={item.view} href={buildHash(destination(route, item.view))}
          label={item.label} current={active === item.view} icon={<Icon name={item.icon} />} />)}
      </nav>
      <UploadBanner />
      {children}
    </div>
    {open && <CommandJump route={route} navigate={navigate} close={close} />}
    {narrow && drawer && <Sheet id="pe-source-drawer" open title="출처와 탐색" side="left" size="navigation" onClose={() => setDrawer(false)}>
      {sourceInfo}
      {automation}
      <Link href="https://skillar.sh" text="skillar.sh" icon="arrow-up-right" />
      <div onClick={event => {
        if (event.target instanceof Element && event.target.closest("a")) setDrawer(false);
      }}><Sidebar label="메뉴 화면">{links()}</Sidebar></div>
    </Sheet>}
  </div>;
}
