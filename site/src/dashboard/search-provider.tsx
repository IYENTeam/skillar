import { Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

const endpoint = "/api/skills/search-provider";
type ProviderStatus = { configured: false } | { configured: true; model?: string };
type Lookup = { kind: "loading" | "failed" } | { kind: "loaded"; status: ProviderStatus };

async function updateProvider(method: "GET" | "POST" | "DELETE", signal: AbortSignal, payload?: object): Promise<ProviderStatus> {
  const response = await fetch(endpoint, { method, signal, credentials: "same-origin", cache: "no-store",
    ...(payload ? { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) } : {}) });
  if (!response.ok) throw new Error("search_provider_request_failed");
  const value: unknown = await response.json();
  if (value && typeof value === "object" && "configured" in value) {
    if (value.configured === false && method !== "POST") return { configured: false };
    if (value.configured === true && method !== "DELETE") {
      if (!("model" in value)) return { configured: true };
      if (typeof value.model === "string" && value.model.length > 0) return { configured: true, model: value.model };
    }
  }
  throw new Error("invalid_search_provider_response");
}

export function SearchProviderSettings({ signal }: { readonly signal: AbortSignal }) {
  const [lookup, setLookup] = useState<Lookup>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string } | null>(null);
  const pending = useRef(false);
  useEffect(() => {
    let active = true;
    void updateProvider("GET", signal).then(status => {
      if (active && !signal.aborted) setLookup({ kind: "loaded", status });
    }, () => {
      if (active && !signal.aborted) setLookup({ kind: "failed" });
    });
    return () => { active = false; };
  }, [signal, attempt]);
  const change = async (method: "POST" | "DELETE", form: HTMLFormElement) => {
    if (lookup.kind !== "loaded" || pending.current) return;
    pending.current = true;
    setSaving(true);
    setFeedback(null);
    try {
      const data = method === "POST" ? new FormData(form) : undefined;
      const payload = data && { SKILLAR_SEARCH_BASE_URL: data.get("base-url"),
        SKILLAR_SEARCH_MODEL: data.get("model"), SKILLAR_SEARCH_API_KEY: data.get("api-key") };
      if (method === "POST") {
        const keyField = form.elements.namedItem("api-key");
        if (keyField instanceof HTMLInputElement) keyField.value = "";
      }
      const status = await updateProvider(method, signal, payload);
      if (signal.aborted) return;
      form.reset();
      setLookup({ kind: "loaded", status });
      setFeedback({ error: false, text: method === "POST" ? "검색 프로바이더를 저장했습니다." : "검색 프로바이더를 삭제했습니다." });
    } catch {
      if (!signal.aborted) setFeedback({ error: true, text: method === "POST"
        ? "저장하지 못했습니다. HTTPS 주소, 모델 이름, API 키를 확인해 주세요."
        : "설정을 삭제하지 못했습니다. 다시 시도해 주세요." });
    } finally { pending.current = false; setSaving(false); }
  };
  const status = lookup.kind === "loaded" ? lookup.status : null;
  return <section id="search-provider" className="panel snapshot search-provider" aria-labelledby="search-provider-title">
    <h2 id="search-provider-title">검색 프로바이더</h2>
    <p className="note">이 계정의 검색어와 검색 후보의 메타데이터가 지정한 OpenAI 호환 프로바이더에 전달됩니다. 저장한 API 키는 다시 표시하지 않습니다.</p>
    {lookup.kind === "loading" && <p className="note" role="status">저장된 설정을 확인하는 중입니다.</p>}
    {lookup.kind === "failed" && <div>
      <p className="note" role="alert">저장된 설정을 읽지 못했습니다.</p>
      <button className="button secondary" type="button" onClick={() => {
        setLookup({ kind: "loading" });
        setAttempt(value => value + 1);
      }}>설정 다시 읽기</button>
    </div>}
    {status?.configured && status.model !== undefined && <dl className="search-provider__model">
      <dt>현재 저장된 모델</dt>
      <dd>{status.model}</dd>
    </dl>}
    {status?.configured && status.model === undefined && <p className="note" role="status">
      검색 프로바이더가 설정되어 있습니다. 현재 저장된 모델명은 표시할 수 없습니다.
    </p>}
    {status?.configured === false && <p className="note" role="status">검색 프로바이더가 설정되지 않았습니다.</p>}
    {status && <form autoComplete="off" onSubmit={event => { event.preventDefault(); void change("POST", event.currentTarget); }}>
      <fieldset className="consent__group" disabled={saving}>
        <legend>{status.configured ? "설정 바꾸기" : "설정 입력"}</legend>
        <label className="field-label">OpenAI 호환 Base URL<input className="text-field" name="base-url" type="url" required maxLength={2048} placeholder="https://provider.example/v1" /></label>
        <label className="field-label">모델 이름<input className="text-field" name="model" required maxLength={256} /></label>
        <label className="field-label">API 키<input className="text-field" name="api-key" type="password" autoComplete="new-password" required maxLength={4096} /></label>
        <div className="search-provider__actions">
          <button className="button primary" type="submit">저장</button>
          {status.configured && <button className="button search-provider__delete" type="button" onClick={event => {
            if (event.currentTarget.form) void change("DELETE", event.currentTarget.form);
          }}><Trash2 size={16} aria-hidden="true" />설정 삭제</button>}
        </div>
      </fieldset>
    </form>}
    {feedback && <p className="note" role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
    <a href="/skills/">스킬 검색으로 이동</a>
  </section>;
}
