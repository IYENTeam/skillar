import assert from "node:assert/strict";
import test from "node:test";
import { act, byTag, choose, FakeEvent, h, loadViews, mount } from "./helpers/t10-dom.mjs";

const { DataTable } = await loadViews('export { DataTable } from "./site/src/ui/table.ts";');
const { LibraryPanel } = await loadViews('export { LibraryPanel } from "./site/src/skills/library.ts";');
const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
const columns = [{ id: "id", label: "이름", value: row => row.id }];
const tableProps = { caption: "현재 범위", columns, rows, rowId: row => row.id };
const libraryProps = { skills: [], notice: "", message: "", selectedId: null,
  signal: new AbortController().signal, onReload() {}, onOpen() {}, onUnauthorized() {} };

test("hosted cold library load shows a busy box instead of an empty library", async t => {
  // Given a library with no previously received rows.
  const { container, show } = await mount(t, LibraryPanel, { ...libraryProps, status: "ready" });
  assert.match(container.textContent, /아직 게시한 비공개 스킬이 없습니다/);
  // When the catalog read is pending.
  await show({ ...libraryProps, status: "loading" });
  // Then the list area is busy, not an empty-result status.
  assert.equal(container.querySelectorAll(".k-state")[0].getAttribute("aria-busy"), "true");
  assert.doesNotMatch(container.textContent, /아직 게시한 비공개 스킬이 없습니다|조건에 맞는 항목이 없습니다/);
});

test("hosted failed cold library read offers a retry and does not expose an empty library", async t => {
  // Given a mounted library without a received catalog.
  const { container, show } = await mount(t, LibraryPanel, { ...libraryProps, status: "loading" });
  // When its first read fails.
  await show({ ...libraryProps, status: "failed", message: "fixture-unavailable" });
  // Then only the failure is shown until there are confirmed rows.
  assert.match(container.textContent, /fixture-unavailable/);
  assert.equal(byTag(container, "button").some(node => node.textContent === "다시 시도"), true);
  assert.doesNotMatch(container.textContent, /아직 게시한 비공개 스킬이 없습니다|조건에 맞는 항목이 없습니다/);
});

test("select all adds only the current page while preserving other selected rows", async t => {
  // Given
  let selected;
  const { container } = await mount(t, DataTable, { ...tableProps,
    selection: { ids: ["outside", "a"], onChange: ids => { selected = ids; } },
    page: { index: 0, size: 2, total: rows.length, onChange() {} },
  });
  const checkbox = byTag(byTag(container, "thead")[0], "input")[0];
  // When
  await choose(checkbox);
  // Then
  assert.deepEqual(selected, ["outside", "a", "b"]);
});

test("out of range page restores the last received page after filtering", async t => {
  // Given
  const { container } = await mount(t, DataTable, { ...tableProps,
    page: { index: 9, size: 2, total: rows.length, onChange() {} },
  });
  // When
  const rendered = byTag(container, "tbody")[0].children;
  // Then
  assert.deepEqual(rendered.map(row => row.id), ["c"]);
});

test("nested row controls activate without also opening the row", async t => {
  // Given
  let opens = 0, actions = 0;
  const { container } = await mount(t, DataTable, { ...tableProps, controls: false,
    onRowOpen: () => { opens++; },
    columns: [{ ...columns[0], render: () => h("button", { onClick: () => { actions++; } }, "선택") }],
  });
  const button = byTag(byTag(container, "tbody")[0], "button")[0];
  // When
  await act(() => button.click());
  // Then
  assert.deepEqual({ opens, actions }, { opens: 0, actions: 1 });
});

test("cold table load announces busy without announcing an empty result", async t => {
  // Given
  const { container, show } = await mount(t, DataTable, { ...tableProps, rows: [] });
  // When
  await show({ ...tableProps, rows: [], busy: true });
  // Then
  assert.equal(byTag(container, "section")[0].getAttribute("aria-busy"), "true");
  assert.equal(byTag(container, "tbody")[0].children.every(row => row.getAttribute("aria-hidden") === "true"), true);
  assert.equal(byTag(container, "p").some(node => (node.getAttribute("class") ?? "").includes("ui-empty")), false);
});

test("empty results span all visible columns including selection", async t => {
  // Given
  const { container, show } = await mount(t, DataTable, { ...tableProps, selection: { ids: [], onChange() {} } });
  // When
  await show({ ...tableProps, rows: [], selection: { ids: [], onChange() {} } });
  // Then
  const cell = byTag(byTag(container, "tbody")[0], "td")[0];
  assert.equal(cell.getAttribute("colspan"), "2");
  assert.equal(cell.getAttribute("role"), "status");
});
