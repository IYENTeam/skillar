import "@astryxdesign/core/reset.css";
import "./astryx-source.css";
import "../../../local/dashboard/design/skillar-theme/dist/theme.css";
import "../../../local/dashboard/styles.css";
import { render } from "../react-mount";
import "./embed.css";
import "../main";
import {} from "react";
import { Dashboard } from "./app";
import { primeProfiles } from "./api";
import { primeCatalog } from "../skills/api";
import { kstActivityWindow } from "../../../local/dashboard/time";

const root = document.getElementById("dashboard-app");
if (root === null) throw new Error("The dashboard page has no #dashboard-app element.");
const mount = root;
const target = ["#search-provider", "#dashboard-management"].includes(location.hash) ? location.hash : null;
if (target) {
  const scrollToSettings = () => {
    const section = mount.querySelector(target);
    if (!section) return;
    observer.disconnect();
    section.scrollIntoView();
  };
  const observer = new MutationObserver(scrollToSettings);
  observer.observe(mount, { childList: true, subtree: true });
}
let controller: AbortController | null = null;

function boot(): void {
  controller?.abort();
  controller = new AbortController();
  const settings = new URLSearchParams(location.search).get("view") === "settings" ||
    ["#search-provider", "#dashboard-management"].includes(location.hash);
  // Settings is reached from the profile menu, not from a tab.
  if (settings) document.querySelector(".dashboard-tabs [aria-current]")?.removeAttribute("aria-current");
  primeProfiles(controller.signal, settings ? undefined : kstActivityWindow(Date.now(), 7), settings);
  if (!settings) primeCatalog(controller.signal);
  render(<Dashboard signal={controller.signal} overviewOnly={!settings} />, mount);
}

function clear(): void {
  controller?.abort();
  controller = null;
  render(null, mount);
}

addEventListener("pagehide", clear);
addEventListener("pageshow", event => {
  if (event.persisted) boot();
});
boot();
