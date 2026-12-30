import assert from "node:assert/strict";
import test from "node:test";
import { useState } from "react";
import { createPrivateSkillPackage } from "../../shared/dist/private-skill-package.js";
import { routes } from "../src/skills/api.ts";
import { emptyDraft } from "../src/skills/model.ts";
import { act, all, byTag, choose, buttonNamed, FakeEvent, h, input, mount, render, submit, waitFor, loadViews } from "./helpers/t10-dom.mjs";
const { SkillPanel, DraftEditor, PublishPanel } = await loadViews(`
  export { SkillPanel } from "./site/src/skills/skill.ts";
  export { DraftEditor } from "./site/src/skills/editor.ts";
  export { PublishPanel } from "./site/src/skills/publish.ts";
`);

const skillId = "11223344-1122-4122-8122-112233445566";
const document = "---\nname: fixture\ndescription: fixture\n---\noriginal";
const bytes = text => new TextEncoder().encode(text);
const pkg = await createPrivateSkillPackage([{ path: "SKILL.md", mediaType: "text/markdown", bytes: bytes(document) }]);
const head = { digest: pkg.manifestDigest, revision: 1 };
const detail = { skill: { skillId, name: "fixture", description: "fixture", head, updatedAt: 1800000000000 },
  versions: [{ digest: head.digest, createdAt: 1800000000000, pinned: false }] };
const exported = { skillId, version: detail.versions[0], package: pkg };
const signal = new AbortController().signal;

async function skill(t, overrides = {}) {
  t.mock.method(globalThis, "fetch", async url => {
    if (overrides.fetch) return overrides.fetch(url);
    return Response.json(url === routes.skill(skillId) ? detail : exported);
  });
  return mount(t, SkillPanel, {
    skillId, summary: null, signal, focusHeading: 0, onChanged() {}, onDeleted() {}, onBack() {}, onUnauthorized() {},
    ...overrides,
  });
}

function Editor({ busy = false }) {
  const [draft, setDraft] = useState(() => ({ ...emptyDraft(skillId), document }));
  return h(DraftEditor, { draft, idPrefix: "test", busy, notes: [], onChange: next => setDraft(next) });
}

function pick(node, ...files) {
  node.files = files;
  node.value = files.length ? `C:\\fakepath\\${files.map(entry => entry.name).join(",")}` : "";
  // React delegates change handling; dispatch the native event and resolve once the reads
  // the component started have settled plus one macrotask for its continuation.
  const reads = files.map(entry => entry.arrayBuffer());
  act(() => { node.dispatchEvent(new FakeEvent("change")); });
  return Promise.allSettled(reads).then(() => new Promise(resolve => setTimeout(resolve, 0)));
}
function file(name, buffer) {
  return { name, webkitRelativePath: "", size: 1, type: "text/plain", arrayBuffer: () => buffer };
}

for (const stage of ["detail", "export"]) {
  test(`CV-028 retries initial ${stage} failure`, async t => {
    // Given
    let reads = 0;
    const { dom, container } = await skill(t, { fetch: async url => {
      const target = stage === "detail" ? routes.skill(skillId) : routes.version(skillId, head.digest);
      if (url === target && ++reads === 1) return Response.json({ error: "unavailable" }, { status: 503 });
      return Response.json(url === routes.skill(skillId) ? detail : exported);
    } });
    await waitFor(dom, () => all(container, node => node.getAttribute("role") === "status" && node.textContent.includes("실패")).length > 0 ||
      container.textContent.includes("다시"), "read failure");
    // When
    const retry = buttonNamed(container, "다시 시도")[0];
    assert.ok(retry);
    await act(() => retry.click());
    await waitFor(dom, () => byTag(container, "textarea")[0], "recovered editor");
    // Then
    assert.equal(reads, 2);
  });
}

test("CV-029 cancelling in-app navigation retains dirty skill content", async t => {
  // Given
  let left = 0;
  const confirms = [];
  globalThis.confirm ??= () => false;
  t.mock.method(globalThis, "confirm", message => { confirms.push(message); return false; });
  const { dom, container } = await skill(t, { onBack: () => left++ });
  await waitFor(dom, () => byTag(container, "textarea")[0], "editor");
  await input(byTag(container, "textarea")[0], document + "\nunsaved");
  // When
  await act(() => buttonNamed(container, "← 스킬 보관함")[0].click());
  // Then
  assert.equal(left, 0);
  assert.equal(confirms.length, 1);
  assert.equal(byTag(container, "textarea")[0].value, document + "\nunsaved");
});

test("CV-029 beforeunload protection follows dirty state and is removed on unmount", async t => {
  // Given
  const previous = globalThis.window;
  globalThis.window = new EventTarget();
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  const { dom, container } = await skill(t);
  await waitFor(dom, () => byTag(container, "textarea")[0], "editor");
  await input(byTag(container, "textarea")[0], document + "\nunsaved");
  const leaving = new Event("beforeunload", { cancelable: true });
  // When
  window.dispatchEvent(leaving);
  // Then
  assert.equal(leaving.defaultPrevented, true);
  await act(() => render(null, container));
  const after = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(after);
  assert.equal(after.defaultPrevented, false);
});

test("CV-030 undo restores the unpublished document after file replacement", async t => {
  // Given
  const { container } = await mount(t, Editor, {});
  const node = byTag(container, "input").find(node => node.type === "file");
  // When
  await act(async () => { await pick(node, file("SKILL.md", Promise.resolve(bytes("replacement").buffer))); });
  const undo = buttonNamed(container, "되돌리기")[0];
  assert.ok(undo);
  await act(() => undo.click());
  // Then
  assert.equal(byTag(container, "textarea")[0].value, document);
});

test("CV-031 package generation locks publishing before any asynchronous digest completes", async t => {
  // Given
  const held = Promise.withResolvers();
  const original = crypto.subtle.digest.bind(crypto.subtle);
  t.mock.method(crypto.subtle, "digest", async (...args) => { await held.promise; return original(...args); });
  const { container } = await mount(t, PublishPanel, { signal, onPublished() {}, onOpen() {}, onUnauthorized() {} });
  await input(byTag(container, "textarea")[0], document);
  const checkbox = byTag(container, "input").find(node => node.type === "checkbox");
  const { FakeEvent } = await import("./helpers/fake-dom.mjs");
  await choose(checkbox);
  // When
  await submit(byTag(container, "form")[0]);
  // Then
  assert.equal(buttonNamed(container, "스킬 게시")[0].disabled, true);
  assert.equal(byTag(container, "textarea")[0].disabled, true);
  held.resolve();
});

test("CV-032 out-of-order file reads discard stale generations and merge into the latest draft", async t => {
  // Given
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const { container } = await mount(t, Editor, {});
  const node = byTag(container, "input").find(node => node.type === "file");
  let firstRead, secondRead;
  await act(() => {
    firstRead = pick(node, file("old.txt", first.promise));
    secondRead = pick(node, file("new.txt", second.promise));
  });
  await input(byTag(container, "textarea")[0], document + "\nlatest");
  // When
  await act(async () => { second.resolve(bytes("new").buffer); await secondRead; first.resolve(bytes("old").buffer); await firstRead; });
  // Then
  assert.equal(byTag(container, "textarea")[0].value, document + "\nlatest");
  assert.equal(container.textContent.includes("old.txt"), false);
  assert.equal(container.textContent.includes("new.txt"), true);
});

test("CV-032 read failure keeps the draft and permits reselecting the same file", async t => {
  // Given
  const { container } = await mount(t, Editor, {});
  const node = byTag(container, "input").find(node => node.type === "file");
  node.value = "same-file";
  // When
  await act(async () => { await pick(node, file("notes.txt", Promise.reject(new DOMException("unreadable", "NotReadableError")))); });
  // Then
  assert.equal(byTag(container, "textarea")[0].value, document);
  assert.equal(node.value, "");
  assert.equal(all(container, node => node.getAttribute("role") === "alert").length, 1);
});

for (const completesWhileBusy of [false, true]) {
  test(`CV-032 pending selection survives unrelated busy action when read completes ${completesWhileBusy ? "during" : "after"} it`, async t => {
    // Given
    const held = Promise.withResolvers();
    const { container, show } = await mount(t, Editor, { busy: false });
    const node = byTag(container, "input").find(node => node.type === "file");
    let reading;
    await act(() => { reading = pick(node, file("pending-notes.txt", held.promise)); });
    // When
    await show({ busy: true });
    if (completesWhileBusy) {
      await act(async () => { held.resolve(bytes("notes").buffer); await reading; });
      assert.equal(container.textContent.includes("pending-notes.txt"), false);
    }
    await show({ busy: false });
    if (!completesWhileBusy) await act(async () => { held.resolve(bytes("notes").buffer); await reading; });
    // Then
    assert.equal(container.textContent.includes("pending-notes.txt"), true);
    assert.equal(byTag(container, "textarea")[0].value, document);
  });
}

for (const folderFirst of [true, false]) {
  for (const latestCompletesFirst of [true, false]) {
    for (const busy of [false, true]) {
      test(`CV-032 ${folderFirst ? "folder-then-file" : "file-then-folder"}, ${latestCompletesFirst ? "latest-first" : "older-first"} completion, ${busy ? "busy" : "idle"} applies only the latest selection`, async t => {
        // Given
        const older = Promise.withResolvers(), latest = Promise.withResolvers();
        const { container, show } = await mount(t, Editor, { busy: false });
        const nodes = byTag(container, "input").filter(node => node.type === "file");
        let olderRead, latestRead;
        await act(() => {
          olderRead = pick(nodes[folderFirst ? 0 : 1],
            file("SKILL.md", older.promise), file("older-notes.txt", older.promise));
          latestRead = pick(nodes[folderFirst ? 1 : 0],
            file("SKILL.md", latest.promise), file("latest-notes.txt", latest.promise));
        });
        if (busy) await show({ busy: true });
        // When
        const completions = [
          [older, olderRead, document + "\nolder"],
          [latest, latestRead, document + "\nlatest"],
        ];
        for (const [pending, reading, content] of latestCompletesFirst ? completions.toReversed() : completions) {
          await act(async () => { pending.resolve(bytes(content).buffer); await reading; });
        }
        if (busy) await show({ busy: false });
        // Then
        assert.equal(byTag(container, "textarea")[0].value, document + "\nlatest");
        assert.equal(container.textContent.includes("older-notes.txt"), false);
        assert.equal(container.textContent.includes("latest-notes.txt"), true);
      });
    }
  }
}

test("IYEN-226 the folder input carries webkitdirectory into the DOM and the file input does not", async t => {
  const { container } = await mount(t, Editor, {});
  const [folder, files] = all(container, node => node.getAttribute?.("type") === "file");
  assert.equal(folder.getAttribute("webkitdirectory"), "");
  assert.equal(files.getAttribute("webkitdirectory"), null);
});
