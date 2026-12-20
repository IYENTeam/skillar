import type { SessionUser } from "../../lib/account";

export function updateProfileInitials(user?: SessionUser) {
  const avatar = document.querySelector(".dashboard-profile__initials");
  if (!avatar) return;
  const words = user?.name.trim().split(/\s+/).filter(Boolean) ?? [];
  const initials = words.length > 1 ? words.slice(0, 2).map(word => Array.from(word)[0]).join("")
    : Array.from(words[0] || user?.email || "").slice(0, 2).join("");
  avatar.textContent = initials.toUpperCase() || "—";
}
