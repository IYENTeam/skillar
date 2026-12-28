import { updateProfileInitials } from "../dashboard/profile-initials";
import {createElement as h} from "react";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PrivateSkillCatalog, PrivateSkillId, PrivateSkillSummary } from "../../../shared/dist/private-skills.js";
import type { SessionUser } from "../../lib/account.ts";
import { classifyFailure, describeFailure, isUnauthorized, readCatalog, readSession } from "./api.ts";
import type { SessionState } from "./api.ts";
import { LibraryPanel, visibleSkills } from "./library.ts";
import { absenceUnknown, useLibraryActivity } from "./activity-filters.ts";
import { sortByUpdated } from "./model.ts";
import { StateBox } from "../kit/parts.ts";
import { PublishPanel } from "./publish.ts";
import { SkillPanel } from "./skill.ts";
import { SkillsHeading } from "./heading.ts";
import { readPrivatePacks } from "../dashboard/pack-api";
import { PrivatePacks } from "../dashboard/packs.tsx";
import { readSkillsView, skillsViewUrl } from "./view-state.ts";
import type { SkillsView } from "./view-state.ts";

type Phase = SessionState | { readonly kind: "checking" } | { readonly kind: "expired" };
type CatalogState = {
  readonly status: "loading" | "ready" | "failed" | "unavailable";
  readonly catalog: PrivateSkillCatalog | null;
  readonly message: string;
};

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function SignedOut({ phase }: { readonly phase: Exclude<Phase, { kind: "signed-in" | "checking" }> }) {
  if (phase.kind === "signed-out") {
    // 현재 경로·탭·해시를 보존해 로그인 뒤 같은 뷰로 돌아온다.
    location.replace(`/login/?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`);
    return null;
  }
  const text = phase.kind === "expired" ? "로그인이 만료되어 이 화면에서 스킬 정보를 지웠습니다. 계속하려면 다시 로그인하세요." :
    phase.kind === "unreachable" ? "계정 서비스에 연결하지 못했습니다. 연결을 확인하고 새로고침하세요." :
    "계정 서비스의 응답을 확인할 수 없습니다. 나중에 다시 시도하세요.";
  return h(StateBox, { action: h("a", { className: "k-primary", href: "/auth/google" }, "Google로 계속 ", h("span", { "aria-hidden": "true" }, "\u2192")) }, text);
}

function AccountLine({ user }: { readonly user: SessionUser }) {
  return h("div", { className: "dash-account" },
    h("div", { className: "account-user" }, h("div", null,
      h("p", { className: "note" }, "로그인 계정"),
      h("p", { className: "account-name" }, user.name === "" ? user.email : user.name),
      user.name !== "" && h("p", { className: "account-email" }, user.email))),
    h("form", { method: "post", action: "/auth/logout" },
      h("button", { className: "button secondary", type: "submit" }, "로그아웃")));
}

export function SkillsApp({ signal }: { readonly signal: AbortSignal }) {
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  const [catalog, setCatalog] = useState<CatalogState>({ status: "loading", catalog: null, message: "" });
  const [tick, setTick] = useState(0);
  const [view, setView] = useState(() => readSkillsView(location.href));
  const selected = view.selected;
  const [resolved, setResolved] = useState<PrivateSkillSummary | null>(null);
  const [notice, setNotice] = useState("");
  const [publishOpen, setPublishOpen] = useState(false);
  const dirty = useRef(false);
  const viewRef = useRef(view);
  viewRef.current = view;
  const returnFocus = useRef<HTMLElement | null>(null);
  const wasFull = useRef(view.full);
  const onDirtyChange = useCallback((next: boolean) => { dirty.current = next; }, []);
  const onResolved = useCallback((skill: PrivateSkillSummary) => setResolved(skill), []);
  useLayoutEffect(() => {
    if (selected === null && returnFocus.current) {
      (returnFocus.current.isConnected ? returnFocus.current : document.getElementById("library-title"))?.focus();
    }
  }, [selected]);
  useLayoutEffect(() => {
    if (view.full && !wasFull.current) {
      const title = document.getElementById("skills-page-title");
      if (title) { title.tabIndex = -1; title.focus(); }
    }
    wasFull.current = view.full;
  }, [view.full]);

  const expire = useCallback(() => {
    setPhase({ kind: "expired" });
    setCatalog({ status: "loading", catalog: null, message: "" });
  }, []);
  const reload = useCallback(() => setTick(current => current + 1), []);
  const activity = useLibraryActivity(
    catalog.catalog === null ? [] : catalog.catalog.skills,
    phase.kind === "signed-in" && catalog.status === "ready", signal, expire, view.period,
  );

  const [packTotal, setPackTotal] = useState<number | null>(null);
  useEffect(() => {
    if (phase.kind !== "signed-in" || signal.aborted) return;
    const request = new AbortController();
    const abort = () => request.abort();
    signal.addEventListener("abort", abort, { once: true });
    void readPrivatePacks(request.signal).then(result => {
      if (!request.signal.aborted) setPackTotal(result.totalMatches);
    }).catch(() => {});
    return () => { signal.removeEventListener("abort", abort); abort(); };
  }, [phase.kind, signal]);
  const wasAdding = useRef(false);
  useLayoutEffect(() => {
    if (publishOpen !== wasAdding.current) document.getElementById(publishOpen ? "publish-title" : "library-title")?.focus();
    wasAdding.current = publishOpen;
  }, [publishOpen]);
  useEffect(() => { updateProfileInitials(phase.kind === "signed-in" ? phase.user : undefined); }, [phase]);
  useEffect(() => {
    readSession(signal).then(setPhase, (error: unknown) => {
      if (!isAbort(error)) setPhase({ kind: "unexpected" });
    });
  }, [signal]);

  useEffect(() => {
    const restore = () => {
      const next = readSkillsView(location.href);
      if (next.selected !== viewRef.current.selected && dirty.current &&
          !confirm("저장하지 않은 수정 내용이 사라집니다. 다른 화면으로 이동할까요?")) {
        history.replaceState(null, "", skillsViewUrl(viewRef.current));
        return;
      }
      setView(next);
    };
    addEventListener("hashchange", restore);
    addEventListener("popstate", restore);
    return () => { removeEventListener("hashchange", restore); removeEventListener("popstate", restore); };
  }, []);

  useEffect(() => {
    if (phase.kind !== "signed-in") return;
    let active = true;
    setCatalog(current => ({ status: "loading", catalog: current.catalog, message: "" }));
    readCatalog(signal).then(next => {
      if (active) setCatalog({ status: "ready", catalog: next, message: "" });
    }, (error: unknown) => {
      if (!active || isAbort(error)) return;
      if (isUnauthorized(error)) {
        expire();
        return;
      }
      if (classifyFailure(error) === "gone") setCatalog({ status: "unavailable", catalog: null, message: "" });
      else setCatalog(current => ({ status: "failed", catalog: current.catalog, message: describeFailure(error, "스킬 불러오기") }));
    });
    return () => { active = false; };
  }, [phase.kind, tick, signal]);

  const navigate = (next: SkillsView, replace = false) => {
    if (next.selected !== selected && dirty.current && !confirm("저장하지 않은 수정 내용이 사라집니다. 다른 화면으로 이동할까요?")) return false;
    history[replace ? "replaceState" : "pushState"](null, "", skillsViewUrl(next));
    setView(next);
    return true;
  };
  const open = (skillId: PrivateSkillId, target?: HTMLElement) => {
    setNotice("");
    if (navigate({ ...view, selected: skillId, full: true, digest: "", tab: "reads" })) {
      setPublishOpen(false);
      returnFocus.current = target ?? document.getElementById(`skill-row-${skillId}`);
    }
  };
  const back = () => navigate({ ...view, selected: null, full: false, digest: "", tab: "document" });
  const deleted = (name: string) => {
    setNotice(`삭제했습니다: ${name === "" ? "스킬" : name}.`);
    dirty.current = false;
    back();
    reload();
  };

  if (phase.kind === "checking") return h("div", null, h(SkillsHeading, { name: "스킬" }),
    h(StateBox, { busy: true }, "계정 확인 중\u2026"));
  if (phase.kind !== "signed-in") return h("div", null, h(SkillsHeading, { name: "스킬" }), h(SignedOut, { phase }));
  if (catalog.status === "unavailable") {
    return h("div", null,
      h(AccountLine, { user: phase.user }),
      h(SkillsHeading, { name: "스킬" }),
      h(StateBox, null, "이 배포에서는 아직 비공개 스킬을 이용할 수 없습니다. 업로드한 내용이나 이 화면에서 저장한 내용은 없습니다."));
  }
  const skills = catalog.catalog === null ? [] : sortByUpdated(catalog.catalog);
  const summary = selected === null ? null : skills.find(skill => skill.skillId === selected) ?? null;
  const libraryStatus = catalog.status === "ready" ? "ready" : catalog.status === "failed" ? "failed" : "loading";
  const activityMap = activity.kind === "ready" ? activity.bySkill : undefined;
  const visible = visibleSkills(skills, view, activityMap, Date.now(), absenceUnknown(activity));
  const index = visible.findIndex(skill => skill.skillId === selected);
  const adjacent = (offset: number) => {
    const skill = visible[index + offset];
    if (skill) open(skill.skillId);
  };
  const showPacks = selected === null && view.tab === "packs";
  const listView = { ...view, tab: "document" };
  const packsView = { ...view, tab: "packs" };
  const libraryLink = (name: string, count: number | string, next: SkillsView, current: boolean) => h("a", {
    href: skillsViewUrl(next), className: "library-tab",
    "aria-current": current ? "page" : undefined,
  }, name, " ", h("b", null, count));
  const tabs = selected === null ? h("nav", { className: "library-tabs", "aria-label": "스킬 보관함" },
    libraryLink("내 스킬", libraryStatus === "ready" ? skills.length : "—", listView, !showPacks),
    libraryLink("비공개 팩", packTotal ?? "—", packsView, showPacks)) : null;
  const adding = publishOpen && selected === null && !showPacks;
  const headingActions = document.getElementById("skill-heading-actions");
  const startAdding = () => setPublishOpen(true);
  const addSkill = !showPacks && selected === null && !adding ? h("button", { type: "button", className: "k-primary", onClick: startAdding }, "+ 스킬 추가") : null;
  return h("div", null,
    h(AccountLine, { user: phase.user }),
    h(SkillsHeading, { name: !view.full ? "스킬 보관함" : resolved !== null && resolved.skillId === selected ? resolved.name
      : summary?.name ?? (selected === null ? "스킬" : "스킬을 확인하는 중") }),
    headingActions ? createPortal(addSkill, headingActions) : addSkill,
    !showPacks && h("div", { id: "skill-publish-tools", hidden: !adding },
      h(PublishPanel, { signal, onPublished: reload, onOpen: open, onUnauthorized: expire, onClose: () => setPublishOpen(false) })),
    showPacks && h("div", { className: "library-toolbar" }, tabs),
    showPacks && h(PrivatePacks, { library: true, signal, onUnauthorized: expire, onTotal: setPackTotal }),
    !showPacks && h("div", { hidden: adding || view.full && selected !== null, className: selected !== null ? "skills-list-workspace skills-list-workspace--peek" : "skills-list-workspace" },
      h(LibraryPanel, { skills, status: libraryStatus, message: catalog.message, notice, selectedId: selected, signal,
        onReload: reload, onOpen: open, onUnauthorized: expire, view, onViewChange: next => navigate(next, true),
        activity, tabs, onAdd: startAdding })),
    selected !== null && h(SkillPanel, { key: selected, skillId: selected, summary, signal,
        focusHeading: 0,
        onChanged: reload, onDeleted: deleted, onBack: back, onUnauthorized: expire, onDirtyChange, onResolved,
        view, onViewChange: next => navigate(next, true), returnFocus: returnFocus.current,
        onFullPage: () => navigate({ ...view, full: true }), fullPageHref: skillsViewUrl({ ...view, full: true }),
        ...(index > 0 ? { onPrevious: () => adjacent(-1) } : {}),
        ...(index >= 0 && index < visible.length - 1 ? { onNext: () => adjacent(1) } : {}) }));
}
