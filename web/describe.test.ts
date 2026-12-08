import { test } from "node:test";
import assert from "node:assert/strict";
import { loan, place, type Change } from "../core/sync.ts";
import { partsOf } from "./describe.ts";

const change = (from: Change["from"], to: Change["to"], undo = false) => ({
  kind: "change" as const,
  title: "蝴蝶",
  change: { scanId: "s", code: "100", from, to, at: 1, undo },
});

test("a loan in this class names the student without the class", () => {
  assert.deepEqual(partsOf(change(place("海洋"), loan("海洋", "小明")), "海洋"), {
    tone: "ok",
    action: "借閱",
    label: "已借閱",
    title: "蝴蝶",
    from: "位置：海洋",
    to: "借閱人：小明",
    note: "",
  });
});

test("a loan held by another class names that class", () => {
  const parts = partsOf(change(loan("森林", "小華"), loan("海洋", "小明")), "海洋");
  assert.equal(parts.action, "換人借閱");
  assert.equal(parts.from, "借閱人：森林 小華");
});

test("returns and undos are labelled by their action", () => {
  assert.equal(partsOf(change(loan("海洋", "小明"), place("海洋")), "海洋").label, "已歸還");
  assert.equal(partsOf(change(place("學校"), place("海洋"), true), "海洋").label, "已復原");
  assert.equal(partsOf(change(place("學校"), place("海洋")), "海洋").label, "已調動");
});

test("a copy already in place, an unknown code and a refused undo explain themselves", () => {
  assert.deepEqual(partsOf({ kind: "here", code: "100", title: "蝴蝶", state: loan("海洋", "小明") }, "海洋"), {
    tone: "same",
    action: "",
    label: "沒有異動",
    title: "蝴蝶",
    from: "",
    to: "",
    note: "已由小明借閱。",
  });
  assert.equal(partsOf({ kind: "here", code: "100", title: "蝴蝶", state: place("海洋") }, "海洋").note, "已在海洋。");
  const unknown = partsOf({ kind: "unknown", code: "009" }, "海洋");
  assert.equal(unknown.tone, "error");
  assert.equal(unknown.title, "009");
  const refused = partsOf({ kind: "changed-since", code: "100", title: "蝴蝶", state: place("學校") }, "海洋");
  assert.equal(refused.label, "無法復原");
  assert.equal(refused.note, "這一冊已經是位置：學校，不是當初刷成的狀態。");
});
