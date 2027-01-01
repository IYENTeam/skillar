import { useState } from "react";
import { formatSeconds } from "./status";

/** The top of a device card whose upload stopped because its login expired. Reconnecting happens on that computer. */
export function UploadStopped({ lastUploadAtMs }: { readonly lastUploadAtMs: number | null }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="device__stopped" role="status">
      <strong>올리기가 멈췄어요</strong>
      <p>로그인이 만료됐어요. 마지막 업로드: <b>{lastUploadAtMs === null ? "없음" : formatSeconds(Math.floor(lastUploadAtMs / 1000))}</b></p>
      <button className="button" type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}>다시 연결하기</button>
      {open && <div>
        <p><strong>이 기기가 있는 컴퓨터에서 이어 주세요</strong></p>
        <p>터미널에 아래 명령을 넣으면 브라우저에 승인 화면이 열려요.</p>
        <code>skillar sync connect</code>
        <p>그 컴퓨터의 로컬 앱에 있는 ‘다시 연결하기’를 눌러도 돼요.</p>
      </div>}
    </div>
  );
}
