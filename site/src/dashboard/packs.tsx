import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { StateBox } from "../kit/parts";
import {
  privatePackDefinitionSchema, privatePackCreateSchema, privatePackUpdateSchema, privatePackStatusSchema, privatePackUri,
} from "../../../shared/dist/private-packs.js";
import type {
  PrivatePackDefinition, PrivatePackCreate, PrivatePackUpdate, PrivatePackReceipt, PrivatePackSearchResult,
} from "../../../shared/dist/private-packs.js";
import { DashboardRequestError, describeFailure, isUnauthorized } from "./api";
import { publishPrivatePack, readPrivatePacks, readPrivatePackStatus } from "./pack-api";

type Draft = { action: "create"; body: PrivatePackCreate } | { action: "update"; body: PrivatePackUpdate };

function publicationSummary(receipt: PrivatePackReceipt): string {
  switch (receipt.status) {
    case "accepted": return "접수됨. 게시가 아직 완료되지 않았습니다.";
    case "published": return `버전 ${receipt.revision} ${receipt.unchanged ? "변경 없음" : "게시됨"}. ${receipt.searchable ? "지금 검색할 수 있습니다." : "현재 검색할 수 없습니다."}`;
    case "failed": return "게시에 실패했습니다. 새 요청을 시작하기 전에 현재 팩 다이제스트와 고정된 구성 항목 버전을 확인하세요.";
  }
}

export function PrivatePacks({ signal: parentSignal, onUnauthorized, onTotal, library = false }: {
  readonly signal: AbortSignal; readonly onUnauthorized: () => void;
  readonly onTotal?: (total: number) => void;
  /** The library tab uses the approved layout; settings keep theirs until that screen moves. */
  readonly library?: boolean;
}) {
  const [definition, setDefinition] = useState<PrivatePackDefinition | null>(null);
  const [filename, setFilename] = useState("");
  const [action, setAction] = useState<"create" | "update">("create");
  const [base, setBase] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [receipt, setReceipt] = useState<PrivatePackReceipt | null>(null);
  const [lookupId, setLookupId] = useState("");
  const [lookupReceipt, setLookupReceipt] = useState<PrivatePackReceipt | null>(null);
  const [catalog, setCatalog] = useState<PrivatePackSearchResult | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [controller] = useState(() => new AbortController());
  const signal = controller.signal;
  const epoch = useRef(0);
  const authoring = useRef<HTMLElement>(null);
  useEffect(() => {
    const abort = () => controller.abort();
    if (parentSignal.aborted) abort();
    else parentSignal.addEventListener("abort", abort, { once: true });
    return () => {
      epoch.current++;
      controller.abort();
      parentSignal.removeEventListener("abort", abort);
    };
  }, [controller, parentSignal]);

  const run = async (task: () => Promise<void>) => {
    if (busy || signal.aborted) return;
    const current = epoch.current;
    setBusy(true);
    setFailure(null);
    try {
      await task();
    } catch (error) {
      if (current !== epoch.current || signal.aborted) return;
      if (isUnauthorized(error)) { onUnauthorized(); return; }
      setFailure(error instanceof DashboardRequestError && error.status === 404 ?
        "해당 비공개 팩이나 요청을 찾을 수 없습니다." : describeFailure(error, "비공개 팩 작업"));
    } finally {
      if (current === epoch.current && !signal.aborted) setBusy(false);
    }
  };
  const loadCatalog = () => run(async () => {
    setLoadFailed(false);
    try {
      const result = await readPrivatePacks(signal);
      if (!signal.aborted) { setCatalog(result); onTotal?.(result.totalMatches); }
    } catch (error) {
      if (!signal.aborted) setLoadFailed(true);
      throw error;
    }
  });
  useEffect(() => { void loadCatalog(); }, []);
  const publish = (request: Draft) => run(async () => {
    const result = await publishPrivatePack(request, signal);
    if (!signal.aborted) setReceipt(result);
  });
  const terminal = receipt !== null && receipt.status !== "accepted";

  const startUpdate = (digest: string) => {
    setAction("update"); setBase(digest);
    const form = authoring.current;
    if (form instanceof HTMLDetailsElement) form.open = true;
    form?.querySelector<HTMLInputElement>("input[type=file]")?.focus();
  };
  const submitDefinition = (event: React.FormEvent) => {
          event.preventDefault();
          if (definition === null || !acknowledged || busy || draft !== null) return;
          const requestId = crypto.randomUUID();
          const next: Draft = action === "create" ? {
            action, body: privatePackCreateSchema.parse({
              request_id: requestId, acknowledge_private_upload: true, definition,
            }),
          } : {
            action, body: privatePackUpdateSchema.parse({
              request_id: requestId, acknowledge_private_upload: true, definition,
              uri: privatePackUri(definition.name), expected_digest: base,
            }),
          };
          setDraft(next);
          setReceipt(null);
          setLookupReceipt(null);
          void publish(next);
        };
  const pickDefinition = (event: React.ChangeEvent<HTMLInputElement>) => {
              const file = event.currentTarget.files?.[0];
              setDefinition(null); setFilename(""); setFailure(null);
              if (file === undefined) return;
              const current = ++epoch.current;
              void (async () => {
                if (file.size > 256 * 1024) { setFailure("256 KiB보다 작은 팩 정의 파일을 선택하세요."); return; }
                try {
                  const parsed = privatePackDefinitionSchema.parse(JSON.parse(await file.text()));
                  if (current === epoch.current && !signal.aborted) { setDefinition(parsed); setFilename(file.name); }
                } catch {
                  if (current === epoch.current && !signal.aborted) setFailure("이 파일은 올바른 팩 정의가 아닙니다. 구성 항목, 단계, 고정 버전 URI를 확인하세요.");
                }
              })();
            };
  const lookUp = (event: React.FormEvent) => {
          event.preventDefault();
          if (busy) return;
          const parsed = privatePackStatusSchema.safeParse({ request_id: lookupId.trim() });
          if (!parsed.success) { setFailure("올바른 게시 요청 ID를 입력하세요."); return; }
          setLookupReceipt(null);
          void run(async () => {
            const result = await readPrivatePackStatus(parsed.data, signal);
            if (!signal.aborted) setLookupReceipt(result);
          });
        };
  const checkStatus = () => void run(async () => {
    if (draft === null) return;
    const result = await readPrivatePackStatus({ request_id: draft.body.request_id }, signal);
    if (!signal.aborted) setReceipt(result);
  });
  const startOver = () => { setDraft(null); setReceipt(null); setAcknowledged(false); setFailure(null); };
  if (library) {
    const refresh = <button className="k-ctl" type="button" disabled={busy} onClick={() => void loadCatalog()}>팩 새로 고침</button>;
    const headingActions = document.getElementById("skill-heading-actions");
    return <section className="private-packs" aria-labelledby="private-packs-title">
      <h2 id="private-packs-title" className="sr-only">비공개 팩</h2>
      {headingActions ? createPortal(refresh, headingActions) : refresh}
      <p className="k-note">팩은 명시적으로 게시하고 고정한 비공개 스킬 버전을 모아 놓은 것입니다. 로컬 스킬 파일을 업로드하거나 실행 권한을 부여하지는 않습니다.
        {catalog !== null && ` 게시된 팩 ${catalog.totalMatches}개. 최대 5개까지 표시합니다.`}</p>
      {busy && catalog !== null && <p className="k-note" role="status">비공개 팩 요청을 처리하는 중…</p>}
      {failure !== null && !loadFailed && <p className="k-error" role="alert">{failure}</p>}
      <div className="k-pair">
        <div className="k-stack">
          {catalog === null && !loadFailed && <StateBox busy>비공개 팩을 불러오는 중…</StateBox>}
          {loadFailed && <StateBox live="alert" action={<button className="k-ctl" type="button" disabled={busy} onClick={() => void loadCatalog()}>다시 시도</button>}>비공개 팩 목록을 불러오지 못했습니다.{failure !== null && ` ${failure}`}</StateBox>}
          {catalog?.packs.length === 0 && <StateBox>게시된 비공개 팩이 아직 없습니다.</StateBox>}
          {catalog?.packs.map(pack => <section className="k-box k-pad" key={pack.uri} aria-label={pack.display_name}>
            <h2>{pack.display_name}</h2>
            <dl className="k-kv"><dt>팩 URI</dt><dd><code>{pack.uri}</code></dd><dt>다이제스트</dt><dd><code title={pack.digest}>{pack.digest.slice(0, 8)}…</code></dd></dl>
            {draft === null ? <div className="k-acts"><button className="k-ctl" type="button" disabled={busy} onClick={() => startUpdate(pack.digest)}>이 버전으로 바꾸기</button></div>
              : <p className="k-note">{terminal ? "업데이트를 시작하려면 먼저 아래에서 '새 팩 요청'을 선택하세요." : "업데이트를 시작하려면 먼저 아래의 현재 게시 요청을 마무리하세요."}</p>}
          </section>)}
        </div>
        <div className="k-stack">
          <section className="k-box k-pad" ref={node => { authoring.current = node; }} aria-labelledby="pack-publish-title">
            <h2 id="pack-publish-title">비공개 팩 게시</h2>
            <p className="k-note">scope, investigate, verify 구성 항목이 들어 있는 팩 정의 JSON 파일을 선택하세요. 각 스킬 버전은 <a className="private-packs__library" href="/skills/">비공개 라이브러리</a>에 이미 고정되어 있어야 합니다. 게시를 확인하기 전까지 파일은 이 브라우저에만 남습니다.</p>
            <form onSubmit={submitDefinition}>
              <div className="private-packs__fields">
                <label className="k-field">작업<span className="k-select"><select value={action} disabled={busy || draft !== null}
                  onChange={event => setAction(event.currentTarget.value === "update" ? "update" : "create")}>
                  <option value="create">팩 만들기</option><option value="update">팩 업데이트</option></select></span></label>
                <div className="k-field"><span id="pack-definition-label">정의 JSON</span>
                  <label className="private-packs__file"><input className="sr-only" type="file" accept=".json,application/json" aria-labelledby="pack-definition-label"
                    disabled={busy || draft !== null} onChange={pickDefinition} /><span className="k-ctl">파일 선택</span><span>{filename || "선택한 파일 없음"}</span></label></div>
              </div>
              {action === "update" && <label className="k-field">현재 다이제스트<input type="text" value={base}
                disabled={busy || draft !== null} required pattern="[a-f0-9]{64}" spellCheck={false} onInput={event => setBase(event.currentTarget.value)} /></label>}
              {definition !== null && <p className="k-note">{filename}: {definition.display_name}, 고정된 구성 항목 참조 {definition.members.length}개.</p>}
              <label className="k-check"><input type="checkbox" checked={acknowledged} disabled={busy || draft !== null}
                onChange={event => setAcknowledged(event.currentTarget.checked)} /><span><b>이 팩 정의를 내 비공개 계정에 게시하겠습니다.</b></span></label>
              {draft !== null ? <p className="k-note">{terminal ? "이 요청은 완료되었습니다. 다시 편집하려면 아래에서 '새 팩 요청'을 선택하세요." :
                "이 요청의 내용은 고정되어 있습니다. 아래에서 상태를 확인하거나 같은 요청을 다시 시도하세요."}</p> :
                (definition === null || !acknowledged) && <p className="k-note">올바른 정의를 선택하고 게시를 확인하면 이 작업을 할 수 있습니다.</p>}
              <div className="k-acts"><button className="k-primary" type="submit" disabled={busy || draft !== null || definition === null || !acknowledged}>비공개 팩 게시</button></div>
            </form>
          </section>
          <section className="k-box k-pad" aria-labelledby="pack-request-title">
            <h2 id="pack-request-title">게시 요청</h2>
            {draft !== null ? <>
              <p className="k-note" aria-live="polite">요청 <code>{draft.body.request_id}</code><br />{receipt === null ? "게시가 확인되지 않았습니다. 같은 요청을 다시 시도하거나 상태를 확인하세요." : publicationSummary(receipt)}</p>
              <div className="k-acts">
                <button className="k-ctl" type="button" disabled={busy} onClick={checkStatus}>상태 확인</button>
                {!terminal && <button className="k-ctl" type="button" disabled={busy} onClick={() => void publish(draft)}>같은 요청 다시 시도</button>}
                {terminal && <button className="k-ctl" type="button" disabled={busy} onClick={startOver}>새 팩 요청</button>}
              </div></> : <>
              <form onSubmit={lookUp}>
                <label className="k-field">게시 요청 ID<input type="text" value={lookupId} required maxLength={36} spellCheck={false} autoComplete="off" disabled={busy}
                  onInput={event => { setLookupId(event.currentTarget.value); setLookupReceipt(null); }} /></label>
                <div className="k-acts"><button className="k-ctl" type="submit" disabled={busy}>게시 요청 확인</button></div>
              </form>
              {lookupReceipt !== null && <div aria-live="polite">
                <dl className="k-kv"><dt>게시 요청</dt><dd><code>{lookupReceipt.request_id}</code></dd><dt>팩 URI</dt><dd><code>{lookupReceipt.uri}</code></dd><dt>다이제스트</dt><dd><code title={lookupReceipt.digest}>{lookupReceipt.digest.slice(0, 8)}…</code></dd></dl>
                <p className="k-note">{publicationSummary(lookupReceipt)}</p>
              </div>}</>}
          </section>
        </div>
      </div>
    </section>;
  }
  return (
    <section className="panel private-packs" aria-labelledby="private-packs-title">
      <div className="panel__head">
        <h2 id="private-packs-title">비공개 팩</h2>
        <button className="button secondary" type="button" disabled={busy} onClick={() => void loadCatalog()}>팩 새로 고침</button>
      </div>
      <p className="note">팩은 명시적으로 게시하고 고정한 비공개 스킬 버전을 모아 놓은 것입니다. 로컬 스킬 파일을 업로드하거나 실행 권한을 부여하지는 않습니다.</p>
      {catalog === null && !loadFailed && <p className="note" role="status">비공개 팩을 불러오는 중…</p>}
      {loadFailed && (
        <div className="status-block">
          <p>비공개 팩 목록을 불러오지 못했습니다.</p>
          <button className="button secondary" type="button" disabled={busy} onClick={() => void loadCatalog()}>다시 시도</button>
        </div>
      )}
      {catalog !== null && (
        <div className="status-block">
          <p>게시된 팩 {catalog.totalMatches}개. 최대 5개까지 표시합니다.</p>
          {catalog.packs.map(pack => <div className="source" key={pack.uri}>
            <h3>{pack.display_name}</h3>
            <dl className="account-status source__facts">
              <div><dt>팩 URI</dt><dd><code>{pack.uri}</code></dd></div>
              <div><dt>다이제스트</dt><dd><code title={pack.digest}>{pack.digest.slice(0, 8)}…</code></dd></div>
            </dl>
            {draft === null ?
              <button className="button secondary" type="button" disabled={busy}
                onClick={() => startUpdate(pack.digest)}>이 버전으로 바꾸기</button> :
              <p className="note">{terminal ? "업데이트를 시작하려면 먼저 아래에서 '새 팩 요청'을 선택하세요." :
                "업데이트를 시작하려면 먼저 아래의 현재 게시 요청을 마무리하세요."}</p>}
          </div>)}
        </div>
      )}
      <details className="consent" ref={node => { authoring.current = node; }}>
        <summary>비공개 팩 게시</summary>
        <p className="note">scope, investigate, verify 구성 항목이 들어 있는 팩 정의 JSON 파일을 선택하세요. 각 스킬 버전은 <a href="/skills/">비공개 라이브러리</a>에 이미 고정되어 있어야 합니다. 게시를 확인하기 전까지 파일은 이 브라우저에만 남습니다.</p>
        <form className="command-form" onSubmit={submitDefinition}>
          <div className="command-form__fields">
            <label className="field-label">작업<select className="text-field" value={action} disabled={busy || draft !== null}
              onChange={event => setAction(event.currentTarget.value === "update" ? "update" : "create")}>
              <option value="create">팩 만들기</option><option value="update">팩 업데이트</option>
            </select></label>
            <label className="field-label">정의 JSON<input className="text-field" type="file" accept=".json,application/json"
              disabled={busy || draft !== null} onChange={pickDefinition} /></label>
            {action === "update" && <label className="field-label">현재 다이제스트<input className="text-field" value={base}
              disabled={busy || draft !== null} required pattern="[a-f0-9]{64}"
              spellCheck={false} onInput={event => setBase(event.currentTarget.value)} /></label>}
          </div>
          {definition !== null && <p className="note">{filename}: {definition.display_name}, 고정된 구성 항목 참조 {definition.members.length}개.</p>}
          <label className="choice"><input type="checkbox" checked={acknowledged} disabled={busy || draft !== null}
            onChange={event => setAcknowledged(event.currentTarget.checked)} /><span>이 팩 정의를 내 비공개 계정에 게시하겠습니다.</span></label>
          {draft !== null ? <p className="note">{terminal ? "이 요청은 완료되었습니다. 다시 편집하려면 아래에서 '새 팩 요청'을 선택하세요." :
            "이 요청의 내용은 고정되어 있습니다. 아래에서 상태를 확인하거나 같은 요청을 다시 시도하세요."}</p> :
            (definition === null || !acknowledged) && <p className="note">올바른 정의를 선택하고 게시를 확인하면 이 작업을 할 수 있습니다.</p>}
          <button className="button primary" type="submit" disabled={busy || draft !== null || definition === null || !acknowledged}>비공개 팩 게시</button>
        </form>
      </details>
      {draft !== null && (
        <div className="status-block" aria-live="polite">
          <p>요청 <code>{draft.body.request_id}</code></p>
          {receipt === null ? <p>게시가 확인되지 않았습니다. 같은 요청을 다시 시도하거나 상태를 확인하세요.</p> :
            <p>{publicationSummary(receipt)}</p>}
          <div className="panel__head">
            <button className="button secondary" type="button" disabled={busy} onClick={checkStatus}>상태 확인</button>
            {!terminal && <button className="button secondary" type="button" disabled={busy}
              onClick={() => void publish(draft)}>같은 요청 다시 시도</button>}
            {terminal && <button className="button secondary" type="button" disabled={busy} onClick={startOver}>새 팩 요청</button>}
          </div>
        </div>
      )}
      {draft === null && (
        <form className="command-lookup" onSubmit={lookUp}>
          <label className="field-label">게시 요청 ID<input className="text-field" value={lookupId}
            required maxLength={36} spellCheck={false} autoComplete="off" disabled={busy}
            onInput={event => { setLookupId(event.currentTarget.value); setLookupReceipt(null); }} /></label>
          <button className="button secondary" type="submit" disabled={busy}>게시 요청 확인</button>
        </form>
      )}
      {draft === null && lookupReceipt !== null && (
        <div className="status-block" aria-live="polite">
          <dl className="account-status source__facts">
            <div><dt>게시 요청</dt><dd><code>{lookupReceipt.request_id}</code></dd></div>
            <div><dt>팩 URI</dt><dd><code>{lookupReceipt.uri}</code></dd></div>
            <div><dt>다이제스트</dt><dd><code title={lookupReceipt.digest}>{lookupReceipt.digest.slice(0, 8)}…</code></dd></div>
          </dl>
          <p>{publicationSummary(lookupReceipt)}</p>
        </div>
      )}
      {busy && <p className="note" role="status">비공개 팩 요청을 처리하는 중…</p>}
      {failure !== null && <p className="note" role="alert">{failure}</p>}
    </section>
  );
}
