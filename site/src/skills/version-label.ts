import {createElement as h} from "react";
import type { PrivateSkillDetail } from "../../../shared/dist/private-skills.js";
import { shortKstDate } from "../time.ts";

/** The current version counts by its head revision, retained versions by the order they were created. */
export function versionName(detail: PrivateSkillDetail, digest: string): string {
  if (digest === detail.skill.head.digest) return `${detail.skill.head.revision}번째 버전`;
  const versions = [...detail.versions].sort((a, b) => a.createdAt - b.createdAt || a.digest.localeCompare(b.digest));
  const index = versions.findIndex(version => version.digest === digest);
  return index < 0 ? digest.slice(0, 8) : `${index + 1}번째 버전`;
}

export function versionLabel(detail: PrivateSkillDetail, digest: string, compact = false): string {
  const version = detail.versions.find(version => version.digest === digest);
  if (version === undefined) return digest.slice(0, 8);
  const current = digest === detail.skill.head.digest;
  const number = versionName(detail, digest);
  if (compact) return `${current ? "현재 " : ""}${number} · ${digest.slice(0, 8)}${version.pinned ? " · 고정" : ""}`;
  return `${number} · ${shortKstDate(version.createdAt)}${current ? " · 현재" : ""}${version.pinned ? " · 고정" : ""}`;
}

export function DigestField({ digest, open }: { readonly digest: string; readonly open?: boolean }) {
  return h("details", { className: "k-technical", open }, h("summary", null, "전체 식별자 복사"),
    h("label", { className: "k-field" }, "전체 digest · 선택 후 복사",
      h("input", { className: "version__digest", type: "text", readOnly: true,
        "data-digest-copy": "", value: digest, onFocus: event => event.currentTarget.select() })));
}
