import type { SessionUser } from "../../lib/account";

export function updateProfileInitials(user?: SessionUser) {
  const avatar = document.querySelector(".dashboard-profile__initials");
  if (!avatar) return;
  const [initial = ""] = user?.name.trim() || user?.email || "";
  avatar.textContent = initial.toUpperCase() || "—";
}
