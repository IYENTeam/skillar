import { useEffect, useState } from "react";
import { api } from "../api";
import type { CloudNotice } from "../../src/sync/cloud-notice-types";

const when = (ms: number) => new Date(ms).toLocaleString("ko-KR", { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

/** The top band of every local screen while uploading needs the user. */
export function UploadBanner() {
  const [notice, setNotice] = useState<CloudNotice | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (api.mode !== "http") return;
    const read = () => { fetch("/api/cloud/notice", { credentials: "same-origin" })
      .then(async res => { if (res.ok) setNotice((await res.json() as { notice: CloudNotice | null }).notice); })
      .catch(() => { /* the daemon being away is already shown by the live indicator */ }); };
    read();
    const timer = setInterval(read, 60_000);
    return () => clearInterval(timer);
  }, []);
  const reconnect = async () => {
    setFailed(false);
    const res = await fetch("/api/cloud/reconnect", {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}",
    }).catch(() => null);
    if (res?.ok) setUrl((await res.json() as { url: string }).url);
    else setFailed(true);
  };
  if (notice === null) return null;
  if (notice.kind === "held-back") return <div className="upload-banner" role="status">
    <div><strong>자동으로 올라가지 않은 기록이 있어요</strong>
      <p>{notice.count === null ? "이전 버전에서 쌓인 기록 일부가 올라가지 않았을 수 있어요. 건수는 셀 수 없어요."
        : `동의가 바뀌기 전이나 이전 버전에서 쌓인 기록 ${notice.count}건은 올라가지 않았어요.`}</p>
      <p>올리려면 <code>skillar sync prepare</code>를 실행하고, 웹에서 과거 스냅샷을 포함해 동의를 저장한 뒤 <code>skillar sync backfill</code>을 실행하세요.</p></div>
    <a href={notice.url} target="_blank" rel="noreferrer">동의 확인하기</a>
  </div>;
  return <div className="upload-banner" role="alert">
    <div><strong>올리기가 멈췄어요</strong>
      <p>{notice.reason === "expired" ? "로그인이 만료됐어요." : "서버가 이 기기의 로그인을 거절했어요."}{" "}
        마지막 업로드: <b>{notice.lastUploadAtMs !== null ? when(notice.lastUploadAtMs) : notice.lastUploadUnknown ? "확인 안 됨" : "없음"}</b></p>
      <p>터미널에서는 <code>skillar sync connect</code></p>
      {url !== null && <p>브라우저가 안 열리면 <a href={url} target="_blank" rel="noreferrer">승인 화면 열기</a></p>}
      {failed && <p>연결을 시작하지 못했어요. 터미널에서 다시 해 주세요.</p>}</div>
    <button type="button" onClick={() => { void reconnect(); }}>다시 연결하기</button>
  </div>;
}
