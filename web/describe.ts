// 把刷書結果拆成卡片與清單要顯示的欄位：書名、變化前後的標籤、說明。用語見 CONTEXT.md。

import type { Outcome } from "../core/client.ts";
import { actionOf, type State } from "../core/sync.ts";

export type Tone = "ok" | "same" | "error";

export interface Parts {
  tone: Tone;
  /** 異動的動作（借閱、歸還、換人借閱、調動、復原）；不是異動時為空字串。 */
  action: string;
  label: string;
  /** 書名；找不到條碼時是條碼。 */
  title: string;
  from: string;
  to: string;
  note: string;
}

const DONE: Record<string, string> = { 借閱: "已借閱", 歸還: "已歸還", 換人借閱: "已換人借閱", 調動: "已調動", 復原: "已復原" };

/** 借閱人在所選班級時只寫姓名，跨班時加上班級。 */
export function stateLabel(s: State, cls: string): string {
  if (!s.borrower) return `位置：${s.location || "（空白）"}`;
  return `借閱人：${s.loanClass === cls ? s.borrower : `${s.loanClass} ${s.borrower}`}`;
}

function who(s: State, cls: string): string {
  return s.loanClass === cls ? s.borrower : `${s.loanClass} ${s.borrower}`;
}

export function partsOf(o: Outcome, cls: string): Parts {
  const blank = { action: "", from: "", to: "", note: "" };
  switch (o.kind) {
    case "change": {
      const action = actionOf(o.change);
      const { from, to } = o.change;
      return { ...blank, tone: "ok", action, label: DONE[action], title: o.title, from: stateLabel(from, cls), to: stateLabel(to, cls) };
    }
    case "here":
      return {
        ...blank,
        tone: "same",
        label: "沒有異動",
        title: o.title,
        note: o.state.borrower ? `已由${who(o.state, cls)}借閱。` : `已在${o.state.location}。`,
      };
    case "unknown":
      return { ...blank, tone: "error", label: "找不到條碼", title: o.code, note: "請確認條碼是否正確，或請管理者於 Books 分頁新增此冊。" };
    case "changed-since":
      return {
        ...blank,
        tone: "error",
        label: "無法復原",
        title: o.title,
        note: `這一冊已經是${stateLabel(o.state, cls)}，不是當初刷成的狀態。`,
      };
  }
}
