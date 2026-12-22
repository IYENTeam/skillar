import type { CountingKind } from "../../../shared/dist/activity-counting.js";

const choices = [
  { kind: "search", label: "스킬 검색 집계", detail: "검색 시각과 검색어 글자 수를 보냅니다. 집계용 기록에는 검색어 원문을 보내지 않습니다." },
  { kind: "load", label: "스킬 읽기 집계", detail: "스킬을 읽은 시각을 보냅니다. 집계용 기록에는 스킬 이름이나 파일 경로를 보내지 않습니다." },
] as const;

export function CountingChoices({ value, onChange, disabled }: {
  readonly value: readonly CountingKind[];
  readonly onChange: (value: readonly CountingKind[]) => void;
  readonly disabled: boolean;
}) {
  return (
    <fieldset className="consent__group" disabled={disabled}>
      <legend>개요·세션 활동 건수</legend>
      <p className="note">선택한 활동의 종류와 이 기기의 기록 출처에서만 쓰는 임의 세션 연결값을 보냅니다. 원본 세션 ID와 동의 전에 한 활동은 집계용으로 보내지 않습니다.</p>
      {choices.map(({ kind, label, detail }) => (
        <label className="choice" key={kind}>
          <input type="checkbox" checked={value.includes(kind)} onChange={event =>
            onChange(event.currentTarget.checked ? [...value, kind] : value.filter(selected => selected !== kind))} />
          <span><strong>{label}</strong><span className="choice__detail">{detail}</span></span>
        </label>
      ))}
    </fieldset>
  );
}
