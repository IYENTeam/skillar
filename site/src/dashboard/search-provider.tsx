import { useEffect, useRef, useState } from "react";

const endpoint = "/api/skills/search-provider";

async function updateProvider(method: "GET" | "POST" | "DELETE", signal: AbortSignal, payload?: object): Promise<boolean> {
  const response = await fetch(endpoint, { method, signal, credentials: "same-origin", cache: "no-store",
    ...(payload ? { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) } : {}) });
  if (!response.ok) throw new Error("search_provider_request_failed");
  const value: unknown = await response.json();
  if (!value || typeof value !== "object" || !("configured" in value) || typeof value.configured !== "boolean") {
    throw new Error("invalid_search_provider_response");
  }
  return value.configured;
}

export function SearchProviderSettings({ signal }: { readonly signal: AbortSignal }) {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    let active = true;
    void updateProvider("GET", signal).then(value => { if (active) setConfigured(value); }, () => {
      if (active && !signal.aborted) { setFailed(true); setMessage("저장된 설정 상태를 읽지 못했습니다."); }
    });
    return () => { active = false; };
  }, [signal]);
  const change = async (method: "POST" | "DELETE", form?: HTMLFormElement) => {
    if (pending.current) return;
    pending.current = true;
    setSaving(true);
    setFailed(false);
    setMessage("");
    try {
      const data = form && new FormData(form);
      const payload = data && { SKILLAR_SEARCH_BASE_URL: data.get("base-url"),
        SKILLAR_SEARCH_MODEL: data.get("model"), SKILLAR_SEARCH_API_KEY: data.get("api-key") };
      form?.reset();
      setConfigured(await updateProvider(method, signal, payload));
      setMessage(method === "POST" ? "검색 프로바이더를 저장했습니다." : "검색 프로바이더를 삭제했습니다.");
    } catch {
      if (!signal.aborted) {
        setFailed(true);
        setMessage(method === "POST" ? "저장하지 못했습니다. HTTPS 주소, 모델 이름, API 키를 확인해 주세요." : "설정을 삭제하지 못했습니다. 다시 시도해 주세요.");
      }
    } finally { pending.current = false; setSaving(false); }
  };
  return <section id="search-provider" className="panel snapshot" aria-labelledby="search-provider-title">
    <h2 id="search-provider-title">검색 프로바이더</h2>
    <p className="note">이 계정의 검색어와 검색 후보의 메타데이터가 지정한 OpenAI 호환 프로바이더에 전달됩니다. 저장한 API 키는 다시 표시하지 않습니다.</p>
    <p className="note" role="status">{configured === true ? "설정됨" : configured === false ? "미설정" : "설정 상태 미확인"}</p>
    <form autoComplete="off" onSubmit={event => { event.preventDefault(); void change("POST", event.currentTarget); }}>
      <fieldset className="consent__group" disabled={saving || (configured === null && !failed)}>
        <legend>{configured ? "설정 바꾸기" : "설정 입력"}</legend>
        <label className="field-label">OpenAI 호환 Base URL<input className="text-field" name="base-url" type="url" required maxLength={2048} placeholder="https://provider.example/v1" /></label>
        <label className="field-label">모델 이름<input className="text-field" name="model" required maxLength={256} /></label>
        <label className="field-label">API 키<input className="text-field" name="api-key" type="password" autoComplete="new-password" required maxLength={4096} /></label>
        <button className="button" type="submit">저장</button>
        {configured === true && <button className="button secondary" type="button" onClick={() => { void change("DELETE"); }}>설정 삭제</button>}
      </fieldset>
    </form>
    <p className="note" role={failed ? "alert" : "status"}>{message}</p>
    <a href="/skills/">스킬 검색으로 이동</a>
  </section>;
}
