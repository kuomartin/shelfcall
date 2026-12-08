// 掃描頁：選定班級後連續刷書，放置模式把書放到班級（借閱中的書就是還書），借閱模式借給點選的學生。
// 條碼一律先進輸入框（手動、條碼槍、相機），畫面預覽刷下去的結果，按確認或 Enter 才刷。
// 書目快取本機判定、先回應再背景同步、離線禁止刷書。

import type { ApiRequest, ApiResponse, BootstrapResult, SyncResult } from "../core/api.ts";
import { SCHOOL, type Roster } from "../core/books.ts";
import { connectivity, Shelf, SyncClient, type Connectivity, type Outcome } from "../core/client.ts";
import { actionOf, describeState, loan, place, type Change, type State } from "../core/sync.ts";
import { coverCrop } from "./crop.ts";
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
  cls: $<HTMLSelectElement>("cls"),
  placeMode: $<HTMLButtonElement>("place-mode"),
  lendMode: $<HTMLButtonElement>("lend-mode"),
  students: $("students"),
  target: $("target"),
  status: $("status"),
  pending: $("pending"),
  form: $<HTMLFormElement>("form"),
  input: $<HTMLInputElement>("input"),
  camera: $<HTMLButtonElement>("camera"),
  cameraBox: $("camera-box"),
  video: $<HTMLVideoElement>("video"),
  preview: $("preview"),
  result: $("result"),
  recent: $<HTMLOListElement>("recent"),
  loansTitle: $("loans-title"),
  loans: $<HTMLOListElement>("loans"),
  theme: $<HTMLButtonElement>("theme"),
};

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
  ui.theme.textContent = THEME_LABEL[theme];
}

let theme: Theme = THEMES.includes(load("theme") as Theme) ? (load("theme") as Theme) : "auto";
applyTheme(theme);
ui.theme.addEventListener("click", () => {
  theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
  applyTheme(theme);
  store("theme", theme);
});

function deviceId(): string {
  const id = load("deviceId") ?? `dev-${crypto.randomUUID().slice(0, 8)}`;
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

/** 最近刷過的一筆。change 帶著異動，可以復原；undone 表示已經被復原過。 */
interface Recent {
  at: number;
  outcome: Outcome;
  undone?: boolean;
}

const client = new SyncClient(deviceId());
const shelf = new Shelf();
let catalogVersion: string | null = null;
let roster: Roster = {};
type Mode = "place" | "lend";
let mode: Mode = load("mode") === "lend" ? "lend" : "place";
/** 借閱模式點選的學生；換班或重新整理就清掉，免得把書記到上一位名下。 */
let student: string | null = null;
const recent: Recent[] = [];
let lastSuccessAt: number | null = null;
let lastFailureAt: number | null = null;
let lastError = "";
let inFlightSince: number | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

function state(): Connectivity {
  return connectivity({ now: Date.now(), online: navigator.onLine, lastSuccessAt, lastFailureAt, inFlightSince });
}

function showResult(kind: "ok" | "error" | "info" | "warn", text: string): void {
  ui.result.className = `result ${kind}`;
  ui.result.textContent = text;
}

function renderStatus(): void {
  const s = state();
  const label = { ok: "同步正常", delayed: "同步延遲，照常刷書", offline: "離線，禁止刷書" }[s];
  ui.status.className = `status ${s}`;
  ui.status.textContent = s === "offline" && lastError ? `${label}（${lastError}）` : label;
  const n = client.pending().length;
  ui.pending.textContent = n ? `未送出 ${n} 筆` : "";
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString("zh-TW", { hour12: false });
}

function describe(o: Outcome): string {
  switch (o.kind) {
    case "change": {
      const { from, to } = o.change;
      switch (actionOf(o.change)) {
        case "借閱":
          return `${o.title}　借給 ${describeState(to)}`;
        case "歸還":
          return `${o.title}　${describeState(from)} 還書 → ${to.location}`;
        case "換人借閱":
          return `${o.title}　${describeState(from)} 還書，借給 ${describeState(to)}`;
        case "復原":
          return `${o.title}　復原：${describeState(from)} → ${describeState(to)}`;
        default:
          return `${o.title}　${describeState(from)} → ${describeState(to)}`;
      }
    }
    case "here":
      return o.state.borrower ? `${o.title}　${describeState(o.state)} 已借閱` : `${o.title}　已在${o.state.location}`;
    case "unknown":
      return `找不到條碼 ${o.code}`;
    case "changed-since":
      return `${o.title}　已變成${describeState(o.state)}，無法復原`;
  }
}

function renderRecent(): void {
  ui.recent.replaceChildren(
    ...recent.map((r) => {
      const li = document.createElement("li");
      const kind = r.outcome.kind === "changed-since" ? "refused" : r.outcome.kind;
      li.className = r.undone ? `${kind} undone` : kind;
      const span = document.createElement("span");
      span.textContent = `${clock(r.at)}　${describe(r.outcome)}${r.undone ? "（已復原）" : ""}`;
      li.append(span);
      if (r.outcome.kind === "change" && !r.undone) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "復原";
        button.addEventListener("click", () => undo(r));
        li.append(button);
      }
      return li;
    }),
  );
}

function shortDate(at: number): string {
  if (!at) return "";
  const d = new Date(at);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** 輸入框裡的條碼按下確認會發生什麼。只預覽，不改任何狀態；找不到條碼時不顯示，確認時才報錯。 */
function renderPreview(): void {
  const code = ui.input.value.trim();
  const t = target();
  const outcome =
    code && catalogVersion !== null && typeof t !== "string" ? shelf.scan(code, t, client.pending(), { scanId: "", at: 0 }) : null;
  if (!outcome || outcome.kind === "unknown") {
    ui.preview.hidden = true;
    return;
  }
  ui.preview.hidden = false;
  ui.preview.className = `preview ${outcome.kind}`;
  ui.preview.textContent = outcome.kind === "change" ? `確認後：${describe(outcome)}` : `${describe(outcome)}，不會變動`;
}

function previewing(): boolean {
  return !ui.preview.hidden;
}

/** 本班借閱中的書；選學校時不顯示。 */
function renderLoans(): void {
  const cls = ui.cls.value;
  const show = Boolean(cls) && cls !== SCHOOL;
  ui.loansTitle.hidden = !show;
  ui.loans.hidden = !show;
  if (!show) return;
  const loans = shelf.openLoans(cls, client.pending());
  ui.loansTitle.textContent = `${cls}借閱中 ${loans.length} 本`;
  ui.loans.replaceChildren(
    ...loans.map((l) => {
      const li = document.createElement("li");
      const span = document.createElement("span");
      span.textContent = `${shortDate(l.at) || "—"}　${l.borrower}　${l.title}`;
      li.append(span);
      return li;
    }),
  );
}

/** 接下來刷的書會變成什麼狀態；借閱模式還沒點選學生時是錯誤訊息。 */
function target(): State | string {
  const cls = ui.cls.value;
  if (mode === "place") return place(cls);
  if (cls === SCHOOL) return "借閱要先選班級";
  if (!student) return "先點選借書的學生";
  return loan(cls, student);
}

function renderTarget(): void {
  const cls = ui.cls.value;
  const lendable = cls !== SCHOOL;
  if (!lendable && mode === "lend") mode = "place";
  ui.lendMode.disabled = !lendable;
  ui.placeMode.setAttribute("aria-pressed", String(mode === "place"));
  ui.lendMode.setAttribute("aria-pressed", String(mode === "lend"));
  ui.students.hidden = mode !== "lend";
  const names = roster[cls] ?? [];
  if (mode === "lend") {
    if (!names.length) {
      const p = document.createElement("p");
      p.textContent = "學生分頁沒有這一班的名單，請管理者新增。";
      ui.students.replaceChildren(p);
    } else {
      ui.students.replaceChildren(
        ...names.map((name) => {
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = name;
          button.setAttribute("aria-pressed", String(name === student));
          button.addEventListener("click", () => {
            student = name;
            renderTarget();
            ui.input.focus();
          });
          return button;
        }),
      );
    }
  }
  const t = target();
  ui.target.className = typeof t === "string" ? "target missing" : `target ${mode}`;
  ui.target.textContent = typeof t === "string" ? t : mode === "lend" ? `借給：${student}` : `放到：${cls}（借閱中的書會還書）`;
  renderPreview();
}

function render(): void {
  renderStatus();
  renderRecent();
  renderLoans();
  renderPreview();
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
  recent.unshift({ at, outcome });
  recent.length = Math.min(recent.length, RECENT_LIMIT);
  const kind = outcome.kind === "change" ? "ok" : outcome.kind === "here" ? "warn" : "error";
  showResult(kind, describe(outcome));
  beep(outcome.kind === "change" ? "move" : outcome.kind === "here" ? "here" : "error");
  if (outcome.kind === "change") {
    client.enqueue(outcome.change);
    if (inFlightSince === null) schedule(ENQUEUE_DELAY_MS);
  }
  render();
}

function blockedOffline(): boolean {
  if (state() !== "offline") return false;
  showResult("error", "離線中，禁止刷書。請確認網路後再試。");
  beep("error");
  if (inFlightSince === null) schedule(0);
  return true;
}

function next(): { scanId: string; at: number } {
  return { scanId: crypto.randomUUID(), at: Date.now() };
}

function scan(raw: string): void {
  const code = raw.trim();
  if (!code || catalogVersion === null || blockedOffline()) return;
  const t = target();
  if (typeof t === "string") {
    showResult("error", t);
    beep("error");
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

/** 確認：按確認鈕，或在輸入框按 Enter。重新判定，不沿用預覽：預覽之後其他入口可能已經改過這一冊。 */
ui.form.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const value = ui.input.value;
  ui.input.value = "";
  scan(value);
  renderPreview();
});
ui.input.addEventListener("beforeinput", (ev) => {
  if (ev.inputType.startsWith("insert") && previewing() && Date.now() - lastInputAt > REPLACE_IDLE_MS) ui.input.value = "";
});
ui.input.addEventListener("input", () => {
  lastInputAt = Date.now();
  renderPreview();
});
ui.cls.addEventListener("change", () => {
  store("class", ui.cls.value);
  student = null;
  renderTarget();
  renderLoans();
  ui.input.focus();
});

function setMode(next: Mode): void {
  mode = next;
  store("mode", mode);
  renderTarget();
  ui.input.focus();
}
ui.placeMode.addEventListener("click", () => setMode("place"));
ui.lendMode.addEventListener("click", () => setMode("lend"));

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
  renderPreview();
}

async function startCamera(): Promise<void> {
  const detect = await createDetector();
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
  ui.video.srcObject = stream;
  ui.cameraBox.hidden = false;
  ui.camera.textContent = "關閉相機";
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
  ui.cameraBox.hidden = true;
  ui.camera.textContent = "相機";
}

ui.camera.hidden = !navigator.mediaDevices?.getUserMedia;
ui.camera.addEventListener("click", () => {
  if (ui.video.srcObject) stopCamera();
  else startCamera().catch((err) => showResult("error", `無法開啟相機：${err instanceof Error ? err.message : err}`));
});

async function main(): Promise<void> {
  if (!endpoint) {
    showResult("error", "連結缺少部署 ID，請向管理者取得正確的工作人員連結。");
    return;
  }
  setInterval(renderStatus, 1_000);
  try {
    showResult("info", "載入書目中…");
    await refreshBootstrap();
    lastSuccessAt = Date.now();
    showResult("info", `已載入 ${shelf.size} 冊。選好班級就可以開始刷書。`);
  } catch (err) {
    lastFailureAt = Date.now();
    lastError = err instanceof Error ? err.message : String(err);
    showResult("error", `載入失敗：${lastError}`);
  }
  render();
  schedule(0);
  ui.input.focus();
}

void main();
