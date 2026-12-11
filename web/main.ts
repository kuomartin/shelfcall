// 掃描頁：選定班級後連續刷書，放置模式把書放到班級（借閱中的書就是還書），借閱模式借給選定的學生。
// 條碼一律先進輸入框（手動、條碼槍、相機），卡片預覽刷下去的結果，按確認或 Enter 才刷。
// 書目快取本機判定、先回應再背景同步、離線禁止刷書。整頁一個畫面高，清單在自己的框裡捲動。

import type { ApiRequest, ApiResponse, BootstrapResult, SyncResult } from "../core/api.ts";
import { SCHOOL, type Roster } from "../core/books.ts";
import { connectivity, loansByStudent, Shelf, SyncClient, type Connectivity, type Outcome } from "../core/client.ts";
import { loan, place, type Change, type State } from "../core/sync.ts";
import { coverCrop } from "./crop.ts";
import { partsOf, type Parts } from "./describe.ts";
import { beep } from "./sound.ts";

const BUSY_INTERVAL_MS = 3_000;
const IDLE_INTERVAL_MS = 10_000;
const ENQUEUE_DELAY_MS = 500;
/** 輸入框裡是預覽中的條碼、且閒置超過這麼久時，下一次輸入視為新的條碼，先清空：條碼槍刷下一本不會接在上一個後面。 */
const REPLACE_IDLE_MS = 1_500;
/** 相機偵測用的 canvas 寬度上限；橫條裁切後再縮小，解碼較快。 */
const DETECT_MAX_WIDTH = 1280;
const RECENT_LIMIT = 50;

const params = new URLSearchParams(location.hash.slice(1));
const deployId = params.get("id");
const endpoint = deployId ? `https://script.google.com/macros/s/${deployId}/exec` : "";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const ui = {
  app: $("app"),
  cls: $<HTMLSelectElement>("cls"),
  placeMode: $<HTMLButtonElement>("place-mode"),
  lendMode: $<HTMLButtonElement>("lend-mode"),
  status: $("status"),
  pending: $("pending"),
  theme: $<HTMLButtonElement>("theme"),
  target: $("target"),
  form: $<HTMLFormElement>("form"),
  input: $<HTMLInputElement>("input"),
  camera: $<HTMLButtonElement>("camera"),
  cameraBox: $("camera-box"),
  video: $<HTMLVideoElement>("video"),
  card: $("card"),
  mini: $<HTMLButtonElement>("mini"),
  scrim: $<HTMLButtonElement>("scrim"),
  lists: $("lists"),
  listsClose: $<HTMLButtonElement>("lists-close"),
  tabRecent: $<HTMLButtonElement>("tab-recent"),
  tabLoans: $<HTMLButtonElement>("tab-loans"),
  recent: $<HTMLOListElement>("recent"),
  loansTitle: $("loans-title"),
  loansSum: $("loans-sum"),
  loans: $("loans"),
  picker: $<HTMLDialogElement>("picker"),
  pickerSub: $("picker-sub"),
  pickerClose: $<HTMLButtonElement>("picker-close"),
  students: $("students"),
};

/** 建立元素：attrs 直接當屬性設定，children 依序附加。 */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...children);
  return e;
}

const ICONS = {
  arrow: ["M5 12h14", "M13 6l6 6-6 6"],
  down: ["M6 9l6 6 6-6"],
  up: ["M6 15l6-6 6 6"],
  undo: ["M9 14L4 9l5-5", "M4 9h11a5 5 0 0 1 0 10h-3"],
  barcode: ["M4 5v14M8 5v14M11 5v14M15 5v14M18 5v14M21 5v14"],
  ok: ["M12 2a10 10 0 1 0 0 20a10 10 0 1 0 0-20", "M8 12.5l2.5 2.5L16 9.5"],
  same: ["M12 2a10 10 0 1 0 0 20a10 10 0 1 0 0-20", "M8 12h8"],
  error: ["M12 2a10 10 0 1 0 0 20a10 10 0 1 0 0-20", "M12 7v6M12 16.5v.5"],
  offline: ["M2 2l20 20", "M8.5 16.4a5 5 0 0 1 7 0", "M5 12.9a10 10 0 0 1 5.2-2.8", "M19 12.9a10 10 0 0 0-2.3-1.6", "M12 20h.01"],
} as const;

function icon(name: keyof typeof ICONS, size = 18): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({ width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) {
    svg.setAttribute(k, String(v));
  }
  for (const d of ICONS[name]) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

function load(key: string): string | null {
  try {
    return localStorage.getItem(`shelfcall.${key}`);
  } catch {
    return null;
  }
}

function store(key: string, value: string): void {
  try {
    localStorage.setItem(`shelfcall.${key}`, value);
  } catch {
    // 無痕模式等情況存不了，只影響下次開頁。
  }
}

type Theme = "auto" | "light" | "dark";
const THEMES: Theme[] = ["auto", "light", "dark"];
const THEME_LABEL: Record<Theme, string> = { auto: "外觀：自動", light: "外觀：淺色", dark: "外觀：深色" };

function applyTheme(theme: Theme): void {
  if (theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  ui.theme.dataset.choice = theme;
  ui.theme.title = `${THEME_LABEL[theme]}（點選切換）`;
  ui.theme.setAttribute("aria-label", ui.theme.title);
}

let theme: Theme = THEMES.includes(load("theme") as Theme) ? (load("theme") as Theme) : "auto";
applyTheme(theme);
ui.theme.addEventListener("click", () => {
  theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
  applyTheme(theme);
  store("theme", theme);
});

/** crypto.randomUUID 只在安全來源（HTTPS、localhost）提供；用區網 IP 開頁時改用 getRandomValues 組出同樣格式的 v4 UUID。 */
function uuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function deviceId(): string {
  const id = load("deviceId") ?? `dev-${uuid().slice(0, 8)}`;
  store("deviceId", id);
  return id;
}

async function call<T>(body: ApiRequest): Promise<T> {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as ApiResponse<T>;
  if (!json.ok) throw new Error(json.error);
  return json.data;
}

/** 最近刷過的一筆。cls 是刷書當下所選的班級，決定借閱人要不要寫班級；undone 表示已經被復原過。 */
interface Recent {
  at: number;
  cls: string;
  outcome: Outcome;
  undone?: boolean;
}

/** 卡片上沒有預覽時顯示的內容：最後一次刷書的結果，或一段訊息（載入中、錯誤）。 */
type Last = { kind: "result"; parts: Parts } | { kind: "message"; tone: "info" | "error"; title: string; note: string };

const client = new SyncClient(deviceId());
const shelf = new Shelf();
let catalogVersion: string | null = null;
let roster: Roster = {};
type Mode = "place" | "lend";
let mode: Mode = load("mode") === "lend" ? "lend" : "place";
/** 借閱模式選定的學生；換班或重新整理就清掉，免得把書記到上一位名下。 */
let student: string | null = null;
const recent: Recent[] = [];
let last: Last | null = null;
let previewed = false;
let tab: "recent" | "loans" = "recent";
let lastSuccessAt: number | null = null;
let lastFailureAt: number | null = null;
let lastError = "";
let inFlightSince: number | null = null;
let shownConnectivity: Connectivity | null = null;
let refocusWhenOnline = false;
/** 班級選單是從輸入框切過去的：換班後把焦點還給輸入框，條碼槍才接得上。 */
let clsFromInput = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function state(): Connectivity {
  return connectivity({ now: Date.now(), online: navigator.onLine, lastSuccessAt, lastFailureAt, inFlightSince });
}

function offline(): boolean {
  return catalogVersion !== null && state() === "offline";
}

function message(tone: "info" | "error", title: string, note = ""): void {
  last = { kind: "message", tone, title, note };
  renderCard();
}

/** 狀態每秒更新；連線狀態變了才重畫卡片與輸入框，免得每秒重建確認鈕。 */
function renderStatus(): void {
  const s = state();
  ui.status.className = `status ${s}`;
  ui.status.textContent = { ok: "已同步", delayed: "同步延遲", offline: "離線" }[s];
  ui.status.title = s === "offline" && lastError ? lastError : "";
  const n = client.pending().length;
  ui.pending.textContent = n ? `未送出 ${n} 筆` : "";
  if (s === shownConnectivity) return;
  shownConnectivity = s;
  const off = offline();
  // 停用輸入框會讓它失去焦點；離線前焦點在輸入框（條碼槍、鍵盤），恢復時還回去。
  if (off && document.activeElement === ui.input) refocusWhenOnline = true;
  ui.app.classList.toggle("offline", off);
  ui.input.disabled = off;
  ui.camera.disabled = off;
  ui.input.placeholder = off ? "離線中，暫停刷入" : "刷入或輸入條碼";
  if (off) stopCamera();
  renderCard();
  if (!off && refocusWhenOnline) {
    refocusWhenOnline = false;
    ui.input.focus();
  }
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString("zh-TW", { hour12: false });
}

function shortDate(at: number): string {
  if (!at) return "—";
  const d = new Date(at);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function flow(from: string, to: string): HTMLElement {
  return el("div", { class: "flow" }, el("span", { class: "chip" }, from), icon("arrow"), el("span", { class: "chip" }, to));
}

/** 輸入框裡的條碼按下確認會發生什麼。只預覽，不改任何狀態；找不到條碼時不預覽，確認時才報錯。 */
function previewOutcome(): Outcome | null {
  const code = ui.input.value.trim();
  const t = target();
  if (!code || catalogVersion === null || typeof t === "string") return null;
  const outcome = shelf.scan(code, t, client.pending(), { scanId: "", at: 0 });
  return outcome.kind === "unknown" ? null : outcome;
}

function renderCard(): void {
  const card = ui.card;
  const outcome = offline() ? null : previewOutcome();
  previewed = outcome !== null;
  if (offline()) {
    card.className = "card tone-error";
    card.replaceChildren(
      el("div", { class: "head" }, icon("offline", 22), "離線，暫停刷入"),
      el("div", { class: "title" }, "目前無法連線到試算表"),
      el("div", { class: "note" }, `恢復連線後即可繼續刷入${client.pending().length ? `，尚未送出的 ${client.pending().length} 筆會自動補送` : ""}。請勿關閉此頁。`),
    );
    if (lastError) card.append(el("div", { class: "note" }, `錯誤：${lastError}`));
  } else if (outcome) {
    const p = partsOf(outcome, ui.cls.value);
    const here = outcome.kind !== "change";
    const confirm = el("button", { type: "submit", form: "form", class: "confirm" }, el("b", {}, "確認"), el("small", {}, "或按 Enter"));
    const cancel = el("button", { type: "button", class: "ghost" }, "取消");
    cancel.addEventListener("click", () => {
      ui.input.value = "";
      renderCard();
    });
    card.className = here ? "card preview same" : "card preview";
    card.replaceChildren(
      el(
        "div",
        {},
        el("div", { class: "head" }, el("span", { class: "kicker" }, here ? "確認後不會變動" : `確認後・${p.action}`), el("span", { class: "code" }, `條碼 ${ui.input.value.trim()}`)),
        el("div", { class: "title" }, p.title),
        here ? el("div", { class: "note" }, p.note) : flow(p.from, p.to),
      ),
      el("div", { class: "actions" }, confirm, cancel),
    );
  } else if (last?.kind === "result") {
    const p = last.parts;
    card.className = `card tone-${p.tone}`;
    card.replaceChildren(el("div", { class: "head" }, icon(p.tone, 22), p.label), el("div", { class: "title" }, p.title));
    if (p.from) card.append(flow(p.from, p.to));
    card.append(el("div", { class: "note" }, p.note || "如有誤刷，可在「最近刷過」復原。"));
  } else if (last?.kind === "message" && last.tone === "error") {
    card.className = "card tone-error";
    card.replaceChildren(el("div", { class: "head" }, icon("error", 22), last.title));
    if (last.note) card.append(el("div", { class: "note" }, last.note));
  } else {
    card.className = "card info";
    const title = last?.kind === "message" ? last.title : "等待刷入";
    const note = last?.kind === "message" ? last.note : "條碼會先停在輸入框，按「確認」後才會記錄。";
    card.replaceChildren(el("div", { class: "head" }, icon("barcode", 28), el("div", {}, el("div", { class: "title" }, title), el("div", { class: "note" }, note))));
  }
}

function renderRecent(): void {
  ui.recent.replaceChildren(
    ...recent.map((r) => {
      const p = partsOf(r.outcome, r.cls);
      const muted = r.undone || r.outcome.kind === "here";
      const detail = p.from
        ? el("div", { class: "s" }, el("span", {}, p.from), icon("arrow", 14), el("span", {}, r.undone ? `${p.to}・已復原` : p.to))
        : el("div", { class: "s" }, el("span", {}, p.note));
      const title = r.outcome.kind === "unknown" ? `找不到條碼 ${p.title}` : r.outcome.kind === "changed-since" ? `${p.title}・無法復原` : p.title;
      const li = el("li", { class: p.tone === "error" ? "error" : muted ? "muted" : "" }, el("time", {}, clock(r.at)), el("div", {}, el("div", { class: "t" }, title), detail));
      if (r.outcome.kind === "change" && !r.undone) {
        const button = el("button", { type: "button", class: "ghost" }, icon("undo", 14), "復原");
        button.addEventListener("click", () => undo(r));
        li.append(button);
      }
      return li;
    }),
  );
  if (!recent.length) ui.recent.append(el("li", { class: "empty" }, "還沒有刷書紀錄。"));
  const first = recent[0];
  const p = first && partsOf(first.outcome, first.cls);
  ui.mini.replaceChildren(
    el("b", {}, "最近"),
    el("span", {}, p ? `${p.title}・${p.to || p.label}` : "還沒有刷書紀錄"),
    el("i", {}, "展開"),
    icon("up", 16),
  );
}

/** 所選班級借閱中的書，依學生分組；選學校時不顯示。 */
function renderLoans(): void {
  const cls = ui.cls.value;
  const show = Boolean(cls) && cls !== SCHOOL;
  ui.app.classList.toggle("no-loans", !show);
  if (!show) return;
  const loans = shelf.openLoans(cls, client.pending());
  const groups = loansByStudent(loans, roster[cls] ?? []);
  ui.loansTitle.textContent = `${cls}借閱中`;
  ui.loansSum.textContent = `${loans.length} 本・${groups.length} 位學生`;
  ui.tabLoans.textContent = `借閱中 ${loans.length}`;
  ui.loans.replaceChildren(
    ...groups.map((g) =>
      el(
        "div",
        {},
        el("div", { class: "who" }, el("span", {}, g.student), el("span", { class: "chip" }, `${g.loans.length} 本`)),
        el("ul", {}, ...g.loans.map((l) => el("li", {}, el("span", {}, l.title), el("span", {}, shortDate(l.at))))),
      ),
    ),
  );
  if (!groups.length) ui.loans.append(el("p", { class: "empty" }, "這一班目前沒有借閱中的書。"));
}

function renderTabs(): void {
  ui.lists.className = `lists show-${ui.app.classList.contains("no-loans") ? "recent" : tab}`;
  ui.tabRecent.setAttribute("aria-pressed", String(tab === "recent"));
  ui.tabLoans.setAttribute("aria-pressed", String(tab === "loans"));
}

/** 接下來刷的書會變成什麼狀態；借閱模式還沒選定學生時是錯誤訊息。 */
function target(): State | string {
  const cls = ui.cls.value;
  if (mode === "place") return place(cls);
  if (cls === SCHOOL) return "借閱要先選班級";
  if (!student) return "請先選擇借閱人";
  return loan(cls, student);
}

function renderTarget(): void {
  const cls = ui.cls.value;
  const lendable = cls !== SCHOOL;
  if (!lendable && mode === "lend") mode = "place";
  ui.lendMode.disabled = !lendable;
  ui.placeMode.setAttribute("aria-pressed", String(mode === "place"));
  ui.lendMode.setAttribute("aria-pressed", String(mode === "lend"));
  if (mode === "place") {
    ui.target.replaceChildren(el("div", { class: "target" }, el("b", {}, "放置位置"), el("span", {}, el("strong", {}, cls), el("small", {}, "借閱中的書刷入後即歸還"))));
  } else {
    const button = el(
      "button",
      { type: "button", class: student ? "target" : "target missing", "aria-haspopup": "dialog" },
      el("b", {}, "借閱人"),
      el("span", {}, el("strong", {}, student ?? "尚未選擇"), el("small", {}, student ? `${cls}・之後刷入的書皆登記為此學生借閱` : "點選這裡選擇借閱人")),
      el("i", {}, student ? "更換" : "選擇", icon("down", 16)),
    );
    button.addEventListener("click", openPicker);
    ui.target.replaceChildren(button);
  }
  renderCard();
}

/** 選擇借閱人的視窗：本班名單，每位學生附上借閱中的本數。 */
function openPicker(): void {
  const cls = ui.cls.value;
  const names = roster[cls] ?? [];
  const counts = new Map(loansByStudent(shelf.openLoans(cls, client.pending()), names).map((g) => [g.student, g.loans.length]));
  ui.pickerSub.textContent = names.length ? `${cls}・${names.length} 位學生・數字為借閱中本數` : cls;
  ui.students.replaceChildren(
    ...names.map((name) => {
      const n = counts.get(name) ?? 0;
      const button = el("button", { type: "button", "aria-pressed": String(name === student) }, el("span", {}, name));
      if (n) button.append(el("small", {}, `${n} 本`));
      button.addEventListener("click", () => {
        student = name;
        ui.picker.close();
        renderTarget();
      });
      return button;
    }),
  );
  if (!names.length) ui.students.append(el("p", {}, "學生分頁沒有這一班的名單，請管理者新增。"));
  if (!ui.picker.open) ui.picker.showModal();
}

function render(): void {
  renderStatus();
  renderRecent();
  renderLoans();
  renderTabs();
  renderCard();
}

function applyBootstrap(data: BootstrapResult): void {
  shelf.load(data.catalog, client.entries());
  catalogVersion = data.catalog.version;
  roster = data.roster;
  const previous = ui.cls.value || load("class") || SCHOOL;
  ui.cls.replaceChildren(...data.classes.map((c) => new Option(c, c)));
  ui.cls.value = data.classes.includes(previous) ? previous : SCHOOL;
  if (student && !roster[ui.cls.value]?.includes(student)) student = null;
  renderTarget();
}

async function refreshBootstrap(): Promise<void> {
  applyBootstrap(await call<BootstrapResult>({ action: "bootstrap" }));
}

/** 有待送異動或離線時用短間隔：離線時要盡快恢復，不能等閒置間隔。 */
function schedule(delay?: number): void {
  clearTimeout(timer);
  const busy = client.pending().length > 0 || state() === "offline";
  timer = setTimeout(syncOnce, delay ?? (busy ? BUSY_INTERVAL_MS : IDLE_INTERVAL_MS));
}

async function syncOnce(): Promise<void> {
  if (inFlightSince !== null) return;
  inFlightSince = Date.now();
  renderStatus();
  try {
    const res = await call<SyncResult>({ action: "sync", ...client.request() });
    client.receive(res);
    shelf.apply(res.entries);
    lastSuccessAt = Date.now();
    lastError = "";
    if (res.catalogVersion !== catalogVersion) await refreshBootstrap();
  } catch (err) {
    lastFailureAt = Date.now();
    lastError = err instanceof Error ? err.message : String(err);
  } finally {
    inFlightSince = null;
    render();
    schedule();
  }
}

/** 記下結果、出聲、送進佇列。 */
function record(outcome: Outcome, at: number): void {
  recent.unshift({ at, cls: ui.cls.value, outcome });
  recent.length = Math.min(recent.length, RECENT_LIMIT);
  last = { kind: "result", parts: partsOf(outcome, ui.cls.value) };
  beep(outcome.kind === "change" ? "move" : outcome.kind === "here" ? "here" : "error");
  if (outcome.kind === "change") {
    client.enqueue(outcome.change);
    if (inFlightSince === null) schedule(ENQUEUE_DELAY_MS);
  }
  render();
}

function blockedOffline(): boolean {
  if (state() !== "offline") return false;
  beep("error");
  if (inFlightSince === null) schedule(0);
  renderStatus();
  return true;
}

function next(): { scanId: string; at: number } {
  return { scanId: uuid(), at: Date.now() };
}

function scan(raw: string): void {
  const code = raw.trim();
  if (!code || catalogVersion === null || blockedOffline()) return;
  const t = target();
  if (typeof t === "string") {
    message("error", t);
    beep("error");
    if (mode === "lend" && !student) openPicker();
    return;
  }
  const n = next();
  record(shelf.scan(code, t, client.pending(), n), n.at);
}

function undo(r: Recent): void {
  if (r.outcome.kind !== "change" || blockedOffline()) return;
  const original: Change = r.outcome.change;
  const n = next();
  const outcome = shelf.undo(original, client.pending(), n);
  if (outcome.kind === "change") r.undone = true;
  record(outcome, n.at);
}

let lastInputAt = 0;

/**
 * 按鈕不搶焦點：焦點在輸入框時（條碼槍、鍵盤）留在輸入框，不在時（相機、觸控）也不跳過去，免得螢幕鍵盤蓋住畫面。
 * 只擋滑鼠與觸控按下時的聚焦，Tab 鍵照常可以移到按鈕上。
 */
document.addEventListener("mousedown", (ev) => {
  if ((ev.target as Element).closest("button")) ev.preventDefault();
});

/** 確認：按卡片上的確認鈕，或在輸入框按 Enter。重新判定，不沿用預覽：預覽之後其他入口可能已經改過這一冊。 */
ui.form.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const value = ui.input.value;
  ui.input.value = "";
  scan(value);
  renderCard();
});
ui.input.addEventListener("beforeinput", (ev) => {
  if (ev.inputType.startsWith("insert") && previewed && Date.now() - lastInputAt > REPLACE_IDLE_MS) ui.input.value = "";
});
ui.input.addEventListener("input", () => {
  lastInputAt = Date.now();
  renderCard();
});
ui.cls.addEventListener("change", () => {
  store("class", ui.cls.value);
  student = null;
  renderTarget();
  renderLoans();
  renderTabs();
  if (clsFromInput) ui.input.focus();
  if (mode === "lend") openPicker();
});
ui.cls.addEventListener("focus", (ev) => {
  clsFromInput = ev.relatedTarget === ui.input;
});

function setMode(next: Mode): void {
  mode = next;
  store("mode", mode);
  renderTarget();
  if (mode === "lend" && !student) openPicker();
}
ui.placeMode.addEventListener("click", () => setMode("place"));
ui.lendMode.addEventListener("click", () => setMode("lend"));

ui.pickerClose.addEventListener("click", () => ui.picker.close());
ui.picker.addEventListener("click", (ev) => {
  if (ev.target === ui.picker) ui.picker.close();
});

function setTab(next: "recent" | "loans"): void {
  tab = next;
  renderTabs();
}
ui.tabRecent.addEventListener("click", () => setTab("recent"));
ui.tabLoans.addEventListener("click", () => setTab("loans"));
ui.mini.addEventListener("click", () => ui.app.classList.add("lists-open"));
ui.scrim.addEventListener("click", () => ui.app.classList.remove("lists-open"));
ui.listsClose.addEventListener("click", () => ui.app.classList.remove("lists-open"));

interface Detector {
  detect(source: HTMLCanvasElement): Promise<{ rawValue: string }[]>;
}
declare const BarcodeDetector:
  | { new (options: { formats: string[] }): Detector; getSupportedFormats(): Promise<string[]> }
  | undefined;

type Detect = (canvas: HTMLCanvasElement) => Promise<string | null>;

/** 內建的 BarcodeDetector 支援全部所需格式才用；否則載入 ponyfill。 */
async function createDetector(): Promise<Detect> {
  const { FORMATS, WASM_FILE, createPonyfill } = await import("./barcode.ts");
  let detector: Detector;
  const supported = typeof BarcodeDetector === "undefined" ? [] : await BarcodeDetector.getSupportedFormats();
  if (typeof BarcodeDetector !== "undefined" && FORMATS.every((f) => supported.includes(f))) {
    detector = new BarcodeDetector({ formats: [...FORMATS] });
  } else {
    detector = createPonyfill(new URL(WASM_FILE, document.baseURI).href);
  }
  return async (canvas) => (await detector.detect(canvas).catch(() => []))[0]?.rawValue ?? null;
}

/**
 * 把畫面上看得到的那一塊（video 以 object-fit: cover 填滿相機框）畫到 canvas。
 * 只對這一塊偵測：畫面外的條碼不會被讀到，預覽的書就是鏡頭對著的那本。
 */
function capture(canvas: HTMLCanvasElement): boolean {
  const { videoWidth: vw, videoHeight: vh } = ui.video;
  const box = ui.cameraBox.getBoundingClientRect();
  if (!vw || !vh || !box.width || !box.height) return false;
  const crop = coverCrop(vw, vh, box.width / box.height);
  const scale = Math.min(1, DETECT_MAX_WIDTH / crop.width);
  canvas.width = Math.round(crop.width * scale);
  canvas.height = Math.round(crop.height * scale);
  canvas.getContext("2d")!.drawImage(ui.video, crop.x, crop.y, crop.width, crop.height, 0, 0, canvas.width, canvas.height);
  return true;
}

/** 偵測到的條碼填進輸入框，等確認；不移動焦點，手機上才不會跳出鍵盤蓋住相機。 */
function fill(code: string): void {
  if (ui.input.value.trim() === code) return;
  ui.input.value = code;
  lastInputAt = Date.now();
  renderCard();
}

function setCameraOn(on: boolean): void {
  ui.cameraBox.hidden = !on;
  ui.app.classList.toggle("cam", on);
  if (!on) ui.app.classList.remove("lists-open");
  ui.camera.querySelector("span")!.textContent = on ? "關閉相機" : "相機";
}

async function startCamera(): Promise<void> {
  const detect = await createDetector();
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
  ui.video.srcObject = stream;
  setCameraOn(true);
  await ui.video.play();
  const canvas = document.createElement("canvas");
  const loop = async () => {
    if (!ui.video.srcObject) return;
    const value = capture(canvas) ? await detect(canvas) : null;
    if (value) fill(value.trim());
    setTimeout(loop, 250);
  };
  void loop();
}

function stopCamera(): void {
  (ui.video.srcObject as MediaStream | null)?.getTracks().forEach((t) => t.stop());
  ui.video.srcObject = null;
  setCameraOn(false);
}

ui.camera.hidden = !navigator.mediaDevices?.getUserMedia;
ui.camera.addEventListener("click", () => {
  if (ui.video.srcObject) stopCamera();
  else startCamera().catch((err) => message("error", "無法開啟相機", err instanceof Error ? err.message : String(err)));
});

async function main(): Promise<void> {
  renderTarget();
  renderRecent();
  renderTabs();
  if (!endpoint) {
    message("error", "連結缺少部署 ID", "請向管理者取得正確的工作人員連結。");
    return;
  }
  setInterval(renderStatus, 1_000);
  try {
    message("info", "載入書目中…");
    await refreshBootstrap();
    lastSuccessAt = Date.now();
    message("info", `已載入 ${shelf.size} 冊`, "選好班級就可以開始刷書。");
  } catch (err) {
    lastFailureAt = Date.now();
    lastError = err instanceof Error ? err.message : String(err);
    message("error", "載入失敗", lastError);
  }
  render();
  schedule(0);
  ui.input.focus();
}

void main();
