import { useLayoutEffect, useRef } from "react";

/** Names the session while its trace is loading or could not be read. It shows no counts: 0 would mean an empty session. */
export function Header({ sessionId, embedded }: { readonly sessionId: string; readonly embedded: boolean }) {
  const Title = embedded ? "h2" : "h1";
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const node = heading.current;
    if (embedded && node && node.closest(".page") === document.activeElement) node.focus({ preventScroll: true });
  }, [embedded]);
  return (
    <header className="trace__head page-title">
      <Title ref={heading} tabIndex={embedded ? -1 : undefined} className="trace__title">{sessionId}</Title>
    </header>
  );
}
