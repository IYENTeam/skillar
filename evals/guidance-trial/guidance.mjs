/**
 * The two pieces of guidance that differ between the arms. Fixed before the first run.
 * rule: the text a lane starts with (given to pi as appended system prompt).
 * searchNote: added to the description of search_skills on the trial connection, by the relay.
 */
export const guidance = {
  old: {
    rule: "새로운 종류의 일이면 시작하기 전에 `search_skills`로 찾고, 맞는 것이 있으면 본문까지 읽어요.",
    searchNote: "",
  },
  new: {
    rule: "새로운 종류의 일이면 시작하기 전에 `search_skills`로 찾아요. 스킬이 여러 개 올 수 있어요. " +
      "제목과 설명을 보고 맞는 것을 고르고, 고른 스킬은 본문을 꼭 읽고 거기 적힌 대로 일해요. " +
      "끝나면 답의 마지막 줄에 `따른 스킬: <스킬 이름> — <따른 것>`을 적고, 맞는 것이 없으면 `따른 스킬: 없음`이라고 적어요.",
    searchNote: " Several skills may be returned. Choose by name and description, always read the chosen SKILL.md " +
      "and do the work as it says. When you finish, say which skill you followed and what you took from it, or that none fits.",
  },
};
export const arms = Object.keys(guidance);
