import { db } from "./firebase.js";
import {
  doc,
  onSnapshot,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const API_BASE = "https://festival-ticket-api.shu-wd0225.workers.dev";

const QR_SECRET = "HSFS2027_QR_SECRET_KEY";
const ADMIN_PASSWORD = "327923";
const TOTAL_ID_LENGTH = 40;
const SLOTS_PER_DAY1 = 16;
const SLOTS_PER_DAY2 = 24;

const DEBOUNCE_MS = 900;
const BANNER_MS = 3500;

const STORAGE_KEYS = {
  role: "tm_current_role",
  adminTab: "tm_admin_tab",
  adminUnlocked: "tm_admin_unlocked",
  adminEverEntered: "tm_admin_ever_entered",
  guidePausedSlot: "tm_guide_paused_slot",
  guideDayView: "tm_guide_day_view",
};

let currentRole = null;
let adminUnlocked = false;
let adminEverEntered = false;
let currentAdminTab = "manage";
let slotDayView = "day1";
let latestSlotsMap = {};
let pausedGuidingSlotCode = null;
let guideBusy = false;
let operationBusy = false;

let passcodeInput = "";
let passcodeChecking = false;

let lastScanId = "";
let lastScanAt = 0;
let scanBusy = false;

let html5QrCode = null;
let cameraRunning = false;
let cameraWanted = false;
let scannerTransitionPromise = Promise.resolve();

let receptionItems = [];
let receptionSlotCode = null;
let receptionSlotCache = null;

let scannedEntryTickets = [];
let currentGroupDoc = null;

// 管理者「管理」状態
let inspectedTicket = null;
let inspectedGroup = null;
let adminManageMode = null; // "merge" | "revert" | null
let revertScope = "single"; // "single" | "group"
let mergeTargetGroup = null;

// 管理者「招待券」状態
let inviteItems = [];
let inviteSlotCode = "D3_DAY3";

let activeToastTimer = null;
let activeToastRemoveTimer = null;
let unsubscribeEntrySignal = null;

const scanAudio = new Audio("./scansound.mp3");
scanAudio.preload = "auto";

const confirmAudio = new Audio("./ninsho.mp3");
confirmAudio.preload = "auto";

const errorAudio = new Audio("./error.mp3");
errorAudio.preload = "auto";

const ALL_SOUNDS = [scanAudio, confirmAudio, errorAudio];

function isEntrySignalGo(data) {
  if (!data || typeof data !== "object") return false;
  return data.state === "go" || data.isGo === true;
}

function setEntryLampState(isOk) {
  const lamp = document.getElementById("entry-go-lamp");
  if (!lamp) return;
  lamp.classList.toggle("is-go", Boolean(isOk));
  lamp.classList.toggle("is-wait", !isOk);
  lamp.textContent = isOk ? "入場OK" : "入場待機";
}

function stopEntrySignalListener() {
  if (typeof unsubscribeEntrySignal === "function") {
    unsubscribeEntrySignal();
    unsubscribeEntrySignal = null;
  }
}

function startEntrySignalListener() {
  stopEntrySignalListener();
  if (currentRole !== "entry") return;

  setEntryLampState(false);
  const signalRef = doc(db, "operations", "entry_signal");
  unsubscribeEntrySignal = onSnapshot(
    signalRef,
    (snap) => {
      if (currentRole !== "entry") return;
      const isGo = snap.exists() ? isEntrySignalGo(snap.data()) : false;
      setEntryLampState(isGo);
    },
    (err) => {
      console.error("entry_signal 監視エラー:", err);
      if (currentRole === "entry") {
        setEntryLampState(false);
      }
    }
  );
}

async function refreshEntryLampFromSlots() {
  if (currentRole !== "entry") return;
  startEntrySignalListener();
}

function removeLegacyBannerElement() {
  const legacyBanner = document.getElementById("banner");
  if (legacyBanner && legacyBanner.parentNode) {
    legacyBanner.parentNode.removeChild(legacyBanner);
  }
}

function clearActiveToastTimers() {
  if (activeToastTimer !== null) {
    clearTimeout(activeToastTimer);
    activeToastTimer = null;
  }
  if (activeToastRemoveTimer !== null) {
    clearTimeout(activeToastRemoveTimer);
    activeToastRemoveTimer = null;
  }
}

function ensureToastHost() {
  removeLegacyBannerElement();
  let container = document.getElementById("toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "toast-container";
    document.body.appendChild(container);
  }
  return container;
}

function setBanner(type = "idle", text = "通知なし") {
  removeLegacyBannerElement();
  clearActiveToastTimers();

  const existingContainer = document.getElementById("toast-container");
  if (existingContainer) {
    existingContainer.innerHTML = "";
  }

  if (type === "idle" || !text || text === "通知なし") {
    return;
  }

  const container = ensureToastHost();
  const toast = document.createElement("div");
  toast.className = `toast-item toast-${type}`;
  toast.textContent = text;
  toast.style.opacity = "0";
  toast.style.transform = "translateY(8px)";

  container.appendChild(toast);

  requestAnimationFrame(() => {
    toast.style.opacity = "1";
    toast.style.transform = "translateY(0)";
  });

  activeToastTimer = setTimeout(() => {
    toast.style.opacity = "0";
    toast.style.transform = "translateY(6px)";
    activeToastRemoveTimer = setTimeout(() => {
      toast.remove();
    }, 220);
  }, BANNER_MS);
}

function showErrorBanner(err, fallback = "エラーが発生しました。") {
  playErrorSound();
  const msg = err && err.message ? err.message : String(err || fallback);
  setBanner("err", msg);
}

function showEntryOutOfSlotModal({ subjectText, targetLabel, guidingLabel }) {
  return new Promise((resolve) => {
    const existing = document.getElementById("entry-slot-warning-modal");
    if (existing) existing.remove();

    const backdrop = document.createElement("div");
    backdrop.id = "entry-slot-warning-modal";
    backdrop.style.cssText = [
      "position:fixed",
      "inset:0",
      "z-index:9999",
      "display:flex",
      "align-items:center",
      "justify-content:center",
      "padding:20px",
      "background:rgba(11, 15, 23, 0.78)",
      "backdrop-filter:blur(4px)",
    ].join(";");

    const dialog = document.createElement("div");
    dialog.style.cssText = [
      "width:100%",
      "max-width:360px",
      "background:#121824",
      "color:#f8fafc",
      "border-radius:14px",
      "padding:18px",
      "box-shadow:0 16px 40px rgba(0, 0, 0, 0.55)",
      "border:1px solid rgba(245, 158, 11, 0.45)",
      "font-family:inherit",
    ].join(";");

    const badge = document.createElement("div");
    badge.textContent = "案内時間対象外";
    badge.style.cssText = [
      "display:inline-block",
      "padding:3px 10px",
      "border-radius:999px",
      "background:rgba(245, 158, 11, 0.2)",
      "color:#fbbf24",
      "border:1px solid rgba(245, 158, 11, 0.45)",
      "font-weight:800",
      "font-size:0.78rem",
      "margin-bottom:10px",
    ].join(";");

    const title = document.createElement("h3");
    title.textContent = `${subjectText}案内時間対象外です。入場を許可しますか？`;
    title.style.cssText = [
      "margin:0 0 12px 0",
      "font-size:1.05rem",
      "line-height:1.45",
      "font-weight:800",
      "color:#f8fafc",
    ].join(";");

    const infoBox = document.createElement("div");
    infoBox.style.cssText = [
      "background:#0b0f17",
      "border:1px solid rgba(148, 163, 184, 0.14)",
      "border-radius:10px",
      "padding:10px 12px",
      "font-size:0.9rem",
      "line-height:1.6",
      "color:#94a3b8",
      "margin-bottom:16px",
    ].join(";");
    infoBox.innerHTML = `
      <div><strong style="color:#f8fafc;">対象枠:</strong> ${targetLabel}</div>
      <div><strong style="color:#f8fafc;">現在案内中:</strong> ${guidingLabel}</div>
    `;

    const actions = document.createElement("div");
    actions.style.cssText = [
      "display:flex",
      "gap:8px",
      "justify-content:flex-end",
    ].join(";");

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "キャンセル";
    cancelBtn.style.cssText = [
      "flex:1",
      "padding:11px 12px",
      "border-radius:10px",
      "border:1px solid rgba(148, 163, 184, 0.14)",
      "background:#121824",
      "color:#f8fafc",
      "font-size:0.92rem",
      "font-weight:700",
      "cursor:pointer",
    ].join(";");

    const allowBtn = document.createElement("button");
    allowBtn.type = "button";
    allowBtn.textContent = "入場を許可する";
    allowBtn.style.cssText = [
      "flex:1.25",
      "padding:11px 12px",
      "border-radius:10px",
      "border:none",
      "background:linear-gradient(135deg, #d97706, #f59e0b)",
      "color:#ffffff",
      "font-size:0.92rem",
      "font-weight:700",
      "cursor:pointer",
    ].join(";");

    const closeWith = (result) => {
      backdrop.remove();
      resolve(result);
    };

    cancelBtn.addEventListener("click", () => closeWith(false));
    allowBtn.addEventListener("click", () => closeWith(true));
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) closeWith(false);
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(allowBtn);
    dialog.appendChild(badge);
    dialog.appendChild(title);
    dialog.appendChild(infoBox);
    dialog.appendChild(actions);
    backdrop.appendChild(dialog);
    document.body.appendChild(backdrop);
  });
}

async function apiGet(pathWithQuery) {
  const sep = pathWithQuery.includes("?") ? "&" : "?";
  const res = await fetch(`${API_BASE}${pathWithQuery}${sep}_t=${Date.now()}`, {
    method: "GET",
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `通信エラー (HTTP ${res.status})`);
  }
  return data;
}

async function apiPost(path, payload) {
  const res = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `通信エラー (HTTP ${res.status})`);
  }
  return data;
}

function unlockAudio() {
  for (const audio of ALL_SOUNDS) {
    if (!audio) continue;
    try {
      audio.muted = true;
      const p = audio.play();
      if (p && typeof p.then === "function") {
        p.then(() => {
          audio.pause();
          audio.currentTime = 0;
          audio.muted = false;
        }).catch(() => {
          audio.muted = false;
        });
      } else {
        audio.muted = false;
      }
    } catch (_) {}
  }
}

function playSound(targetAudio) {
  for (const audio of ALL_SOUNDS) {
    if (!audio) continue;
    try {
      audio.pause();
      audio.currentTime = 0;
    } catch (_) {}
  }

  if (!targetAudio) return;
  try {
    targetAudio.muted = false;
    targetAudio.currentTime = 0;
    const p = targetAudio.play();
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch (_) {}
}

function playScanSound() {
  playSound(scanAudio);
}

function playConfirmSound() {
  playSound(confirmAudio);
}

function playErrorSound() {
  playSound(errorAudio);
}

function lockViewportZoom() {
  try {
    for (const evtName of ["gesturestart", "gesturechange", "gestureend"]) {
      document.addEventListener(evtName, (e) => e.preventDefault(), { passive: false });
    }
    let lastTouchEnd = 0;
    document.addEventListener(
      "touchend",
      (e) => {
        const now = Date.now();
        if (now - lastTouchEnd <= 300) e.preventDefault();
        lastTouchEnd = now;
      },
      { passive: false }
    );
    document.addEventListener(
      "wheel",
      (e) => {
        if (e.ctrlKey) e.preventDefault();
      },
      { passive: false }
    );
    window.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && ["+", "-", "=", "0"].includes(e.key)) {
        e.preventDefault();
      }
    });
  } catch (_) {}
}

function syncSlotDayViewButtons() {
  const d1Btn = document.getElementById("btn-slot-d1");
  const d2Btn = document.getElementById("btn-slot-d2");
  if (d1Btn) d1Btn.classList.toggle("active", slotDayView === "day1");
  if (d2Btn) d2Btn.classList.toggle("active", slotDayView === "day2");
}

function saveSessionState() {
  try {
    const safeRole =
      currentRole && ["reception", "entry", "guide_control", "reentry", "admin"].includes(currentRole)
        ? currentRole
        : "";
    const safeTab = ["manage", "operation", "stats", "invite"].includes(currentAdminTab)
      ? currentAdminTab
      : "manage";
    const safeUnlocked = adminUnlocked ? "1" : "0";
    const safeDayView = slotDayView === "day2" ? "day2" : "day1";

    if (safeRole) sessionStorage.setItem(STORAGE_KEYS.role, safeRole);
    else sessionStorage.removeItem(STORAGE_KEYS.role);
    sessionStorage.setItem(STORAGE_KEYS.adminTab, safeTab);
    sessionStorage.setItem(STORAGE_KEYS.adminUnlocked, safeUnlocked);
    sessionStorage.setItem(STORAGE_KEYS.guideDayView, safeDayView);
    if (pausedGuidingSlotCode) {
      sessionStorage.setItem(STORAGE_KEYS.guidePausedSlot, pausedGuidingSlotCode);
    } else {
      sessionStorage.removeItem(STORAGE_KEYS.guidePausedSlot);
    }
  } catch (_) {
    try {
      sessionStorage.clear();
    } catch (__) {}
  }
}

function loadAdminEverEntered() {
  try {
    return localStorage.getItem(STORAGE_KEYS.adminEverEntered) === "1";
  } catch (_) {
    return false;
  }
}

function saveAdminEverEntered() {
  adminEverEntered = true;
  try {
    localStorage.setItem(STORAGE_KEYS.adminEverEntered, "1");
  } catch (_) {}
}

function showSection(sectionId) {
  ["view-role", "view-guide", "view-work", "view-admin"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.classList.toggle("active", id === sectionId);
  });
}

function restoreSessionState() {
  adminEverEntered = loadAdminEverEntered();
  try {
    const savedRole = sessionStorage.getItem(STORAGE_KEYS.role);
    const savedTab = sessionStorage.getItem(STORAGE_KEYS.adminTab);
    const savedUnlocked = sessionStorage.getItem(STORAGE_KEYS.adminUnlocked) === "1";
    const savedPaused = sessionStorage.getItem(STORAGE_KEYS.guidePausedSlot);
    const savedDayView = sessionStorage.getItem(STORAGE_KEYS.guideDayView);

    if (savedTab && ["manage", "operation", "stats", "invite"].includes(savedTab)) {
      currentAdminTab = savedTab;
    }
    adminUnlocked = savedUnlocked;
    pausedGuidingSlotCode = savedPaused || null;
    if (savedDayView === "day1" || savedDayView === "day2") {
      slotDayView = savedDayView;
    }
    syncSlotDayViewButtons();

    if (savedRole && ["reception", "entry", "guide_control", "reentry", "admin"].includes(savedRole)) {
      currentRole = savedRole;
      document.getElementById("btn-back-role").classList.remove("hidden");

      if (savedRole === "admin") {
        stopEntrySignalListener();
        showSection("view-admin");
        syncAdminLockView();
        if (adminUnlocked) switchAdminTab(currentAdminTab);
      } else if (savedRole === "guide_control") {
        stopEntrySignalListener();
        showSection("view-guide");
        syncSlotDayViewButtons();
        updateAdvanceGuidingButton();
        fetchAndRenderSlotsOnce().catch((err) => showErrorBanner(err, "時間枠の取得に失敗しました。"));
        updateScannerAndBottomPanels();
      } else {
        showSection("view-work");
        renderWorkPanel();
        updateScannerAndBottomPanels();
        if (savedRole === "entry") {
          refreshEntryLampFromSlots();
        } else {
          stopEntrySignalListener();
        }
      }
      return true;
    }
  } catch (_) {}
  stopEntrySignalListener();
  return false;
}

const STATUS_JP = {
  invalid: "受付前",
  active: "受付済み",
  entered: "入場済み",
  re_entry_allowed: "再入場許可",
  re_entered: "再入場済み",
  used: "使用済み",
};

function formatStatusJp(status) {
  if (!status) return "不明";
  return STATUS_JP[status] || status;
}

function formatCompactStampToJp(stamp10) {
  if (!/^\d{10}$/.test(stamp10)) return stamp10;
  const m = Number(stamp10.slice(0, 2));
  const d = Number(stamp10.slice(2, 4));
  const h = stamp10.slice(4, 6);
  const min = stamp10.slice(6, 8);
  const sec = stamp10.slice(8, 10);
  return `${m}月${d}日${h}時${min}分${sec}秒`;
}

function parseHistoryEntries(historyStr) {
  if (!historyStr || typeof historyStr !== "string") return [];
  return historyStr
    .split(":")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const match = part.match(/^([a-z_]+?)(\d{10})$/);
      if (!match) return { label: part, timeText: "" };
      const [, rawKey, stamp] = match;
      const normalizedKey =
        rawKey === "re_enrty_allowed"
          ? "re_entry_allowed"
          : rawKey === "re_enrty"
          ? "re_entered"
          : rawKey;
      return {
        label: formatStatusJp(normalizedKey),
        timeText: formatCompactStampToJp(stamp),
      };
    });
}

async function hmacSha256Hex(message) {
  if (!window.crypto || !window.crypto.subtle) {
    throw new Error("暗号化API（crypto.subtle）が利用できません。");
  }
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(QR_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function makeQrId40(num) {
  const prefix = String(num).padStart(4, "0");
  const needSuffixLen = TOTAL_ID_LENGTH - prefix.length;
  const h1 = await hmacSha256Hex(`v1:${prefix}`);
  const h2 = await hmacSha256Hex(`v2:${prefix}`);
  return `${prefix}${(h1 + h2).slice(0, needSuffixLen)}`;
}

export async function verifyAndGetQrDocId(qrId) {
  if (typeof qrId !== "string" || qrId.length !== TOTAL_ID_LENGTH) {
    throw new Error(`${TOTAL_ID_LENGTH}文字のQRコードではありません。`);
  }
  const prefix = qrId.slice(0, 4);
  if (!/^\d{4}$/.test(prefix)) {
    throw new Error("QRコードの番号が正しくありません。");
  }
  const expected = await makeQrId40(Number(prefix));
  if (expected !== qrId) {
    throw new Error("QRコードの署名が一致しません。");
  }
  return qrId;
}

function buildSlotDefinitions() {
  const day1 = [];
  for (let i = 0; i < SLOTS_PER_DAY1; i++) {
    const startMin = 12 * 60 + i * 15;
    const endMin = startMin + 15;
    const sh = String(Math.floor(startMin / 60)).padStart(2, "0");
    const sm = String(startMin % 60).padStart(2, "0");
    const eh = String(Math.floor(endMin / 60)).padStart(2, "0");
    const em = String(endMin % 60).padStart(2, "0");
    day1.push({
      slotCode: `D1_${sh}${sm}`,
      dayNumber: 1,
      label: `1日目 ${sh}:${sm}〜${eh}:${em}`,
    });
  }

  const day2 = [];
  for (let i = 0; i < SLOTS_PER_DAY2; i++) {
    const startMin = 9 * 60 + 30 + i * 15;
    const endMin = startMin + 15;
    const sh = String(Math.floor(startMin / 60)).padStart(2, "0");
    const sm = String(startMin % 60).padStart(2, "0");
    const eh = String(Math.floor(endMin / 60)).padStart(2, "0");
    const em = String(endMin % 60).padStart(2, "0");
    day2.push({
      slotCode: `D2_${sh}${sm}`,
      dayNumber: 2,
      label: `2日目 ${sh}:${sm}〜${eh}:${em}`,
    });
  }

  return { day1, day2 };
}

const { day1: DAY1_SLOTS, day2: DAY2_SLOTS } = buildSlotDefinitions();
const ALL_SLOTS_ORDERED = [...DAY1_SLOTS, ...DAY2_SLOTS];

const SLOT_LABEL_MAP = new Map([
  ...DAY1_SLOTS.map((s) => [s.slotCode, s.label]),
  ...DAY2_SLOTS.map((s) => [s.slotCode, s.label]),
  ["D3_DAY3", "3日目"],
]);

function formatSlotLabel(slotCode, fallbackLabel = "") {
  if (fallbackLabel && !/^(D1_|D2_|D3_)/.test(fallbackLabel)) {
    return fallbackLabel;
  }
  if (slotCode && SLOT_LABEL_MAP.has(slotCode)) {
    return SLOT_LABEL_MAP.get(slotCode);
  }
  const m12 = typeof slotCode === "string" && slotCode.match(/^D([12])_(\d{2})(\d{2})$/);
  if (m12) {
    const day = m12[1];
    const startMin = Number(m12[2]) * 60 + Number(m12[3]);
    const endMin = startMin + 15;
    const sh = String(Math.floor(startMin / 60)).padStart(2, "0");
    const sm = String(startMin % 60).padStart(2, "0");
    const eh = String(Math.floor(endMin / 60)).padStart(2, "0");
    const em = String(endMin % 60).padStart(2, "0");
    return `${day}日目 ${sh}:${sm}〜${eh}:${em}`;
  }
  if (slotCode === "D3_DAY3") return "3日目";
  return fallbackLabel || slotCode || "-";
}

function getItemTicketType(item) {
  if (!item) return "";
  return String(
    item.ticketType ?? item.ticket_type ?? item.groupType ?? item.group_type ?? ""
  );
}

function isDay3Invitation(item) {
  if (!item) return false;
  const slot = String(item.slotCode ?? item.slot_code ?? "");
  const tType = getItemTicketType(item);
  return slot === "D3_DAY3" || tType === "invitation_day3";
}

function isInvitationItem(item) {
  if (!item) return false;
  if (isDay3Invitation(item)) return true;
  return getItemTicketType(item) === "invitation";
}

function getInvitationGuestName(item) {
  if (!item || !isInvitationItem(item)) return "";
  return typeof item.name === "string" ? item.name.trim() : "";
}

function formatGuestHonorific(name) {
  const clean = String(name || "").trim();
  if (!clean) return "";
  return `${clean} 様`;
}

function formatEntryOrReentryLine(ticketId, data) {
  const no = data.ticketNo || ticketId.slice(0, 4);
  const statusJp = formatStatusJp(data.status);
  const honorific = formatGuestHonorific(getInvitationGuestName(data));
  if (honorific) {
    return `${no} ${honorific} [${statusJp}]`;
  }
  return `${no} [${statusJp}]`;
}

function getGroupPeopleCount(groupInfo, fallbackTickets = []) {
  if (groupInfo) {
    const rawCount = Number(groupInfo.peopleCount ?? groupInfo.people_count ?? 0);
    if (Number.isFinite(rawCount) && rawCount > 0) return rawCount;
    if (Array.isArray(groupInfo.ticketIds) && groupInfo.ticketIds.length > 0) {
      return groupInfo.ticketIds.length;
    }
  }
  if (Array.isArray(fallbackTickets) && fallbackTickets.length > 0) {
    return fallbackTickets.length;
  }
  return 0;
}

function getTargetSlotDefs(dayView) {
  if (dayView === "day1") {
    return [...DAY1_SLOTS, DAY2_SLOTS[0], DAY2_SLOTS[1]];
  }
  return DAY2_SLOTS;
}

function getSameDaySlotList(slotCode) {
  if (typeof slotCode === "string" && slotCode.startsWith("D2_")) {
    return DAY2_SLOTS;
  }
  return DAY1_SLOTS;
}

function getNextGuidingSlotCode(slotsMap = latestSlotsMap, dayView = slotDayView) {
  const defs = getTargetSlotDefs(dayView);
  if (!defs.length) return null;

  const activeCode = findActiveGuidingSlotCode(slotsMap);
  const anchorCode = activeCode || findPausedGuidingSlotCode(slotsMap) || pausedGuidingSlotCode;

  if (!anchorCode) {
    return defs[0].slotCode;
  }

  const viewIdx = defs.findIndex((d) => d.slotCode === anchorCode);
  if (viewIdx !== -1) {
    return viewIdx + 1 < defs.length ? defs[viewIdx + 1].slotCode : null;
  }

  const globalIdx = ALL_SLOTS_ORDERED.findIndex((d) => d.slotCode === anchorCode);
  if (globalIdx !== -1 && globalIdx + 1 < ALL_SLOTS_ORDERED.length) {
    const candidate = ALL_SLOTS_ORDERED[globalIdx + 1].slotCode;
    return defs.some((d) => d.slotCode === candidate) ? candidate : null;
  }

  return null;
}

function updateAdvanceGuidingButton() {
  const btn = document.getElementById("btn-advance-guiding");
  if (!btn) return;
  const nextCode = getNextGuidingSlotCode(latestSlotsMap, slotDayView);
  btn.disabled = guideBusy || !nextCode;
}

function getEffectiveGroupCap(slotData) {
  const raw = slotData?.groupCap ?? slotData?.group_cap;
  if (raw === null || raw === undefined || raw === "") return 0;
  const num = Number(raw);
  return Number.isFinite(num) ? Math.max(0, Math.floor(num)) : 0;
}

function isSlotReceptionEnded(slotData, dayNumber = null, slotsMap = latestSlotsMap) {
  if (!slotData) return true;
  if (Boolean(slotData.forceEnded ?? slotData.force_ended)) return true;

  if (dayNumber === 1 || dayNumber === 2) {
    const recOpen = isReceptionOpenForDay(dayNumber, slotsMap);
    const groupCap = getEffectiveGroupCap(slotData);
    if (!recOpen && groupCap <= 0) return true;
  }

  const groupCap = getEffectiveGroupCap(slotData);
  const currentGroups = Number(slotData.groupCount ?? slotData.group_count ?? 0);
  if (groupCap > 0 && currentGroups >= groupCap) return true;

  return false;
}

function isSlotClosed(slotData, slotCode = "") {
  if (!slotData) return true;
  if (Boolean(slotData.forceEnded ?? slotData.force_ended)) return true;

  const dayNum =
    typeof slotCode === "string" && slotCode.startsWith("D2_")
      ? 2
      : typeof slotCode === "string" && slotCode.startsWith("D1_")
      ? 1
      : null;
  if (dayNum && isSlotReceptionEnded(slotData, dayNum, latestSlotsMap)) {
    return true;
  }

  const groupCap = getEffectiveGroupCap(slotData);
  const currentGroups = Number(slotData.groupCount ?? slotData.group_count ?? 0);
  if (currentGroups >= groupCap) return true;

  return false;
}

function isSlotFinishedForReception(slotCode, slotsMap = latestSlotsMap) {
  if (!slotCode) return false;
  const dayMatch = typeof slotCode === "string" && slotCode.match(/^D([12])_/);
  if (dayMatch) {
    const dayNum = Number(dayMatch[1]);
    if (isGuideEndedForDay(dayNum, slotsMap)) {
      return true;
    }
  }
  const phase = getGuidePhaseForSlot(slotCode, slotsMap);
  return phase.label === "案内終了";
}

function isReceptionOpenForDay(dayNumber, slotsMap = latestSlotsMap) {
  const code = Number(dayNumber) === 2 ? "D2_RECEPTION" : "D1_RECEPTION";
  const marker = slotsMap?.[code];
  if (!marker || typeof marker !== "object") return false;
  const raw =
    marker.isReceptionOpen ??
    marker.is_reception_open ??
    marker.receptionOpen ??
    marker.reception_open ??
    marker.isGuiding ??
    marker.is_guiding ??
    0;
  if (typeof raw === "boolean") return raw;
  return Number(raw) === 1;
}

function isGuideEndedForDay(dayNumber, slotsMap = latestSlotsMap) {
  const code = Number(dayNumber) === 2 ? "D2_ENDED" : "D1_ENDED";
  const marker = slotsMap?.[code];
  if (!marker || typeof marker !== "object") return false;
  const raw =
    marker.isEnded ??
    marker.is_ended ??
    marker.isGuiding ??
    marker.is_guiding ??
    0;
  if (typeof raw === "boolean") return raw;
  return Number(raw) === 1;
}

function renderOperationPanel(slotsMap = latestSlotsMap) {
  for (const day of [1, 2]) {
    const recOpen = isReceptionOpenForDay(day, slotsMap);
    const guideEnded = isGuideEndedForDay(day, slotsMap);

    const recBadge = document.getElementById(`badge-op-rec-d${day}`);
    const recStartBtn = document.getElementById(`btn-rec-start-d${day}`);
    const recEndBtn = document.getElementById(`btn-rec-end-d${day}`);

    if (recBadge) {
      recBadge.textContent = recOpen ? "受付中" : "受付終了";
      recBadge.className = recOpen ? "guide-badge is-active" : "guide-badge is-ended";
    }
    if (recStartBtn) recStartBtn.disabled = operationBusy || recOpen;
    if (recEndBtn) recEndBtn.disabled = operationBusy || !recOpen;

    const guideBadge = document.getElementById(`badge-op-guide-d${day}`);
    const guideStartBtn = document.getElementById(`btn-guide-start-d${day}`);
    const guideEndBtn = document.getElementById(`btn-guide-end-d${day}`);

    if (guideBadge) {
      guideBadge.textContent = guideEnded ? "終了中" : "案内中・未終了";
      guideBadge.className = guideEnded ? "guide-badge is-ended" : "guide-badge is-active";
    }
    if (guideStartBtn) guideStartBtn.disabled = operationBusy || !guideEnded;
    if (guideEndBtn) guideEndBtn.disabled = operationBusy || guideEnded;
  }
}

async function refreshOperationState() {
  const res = await apiGet("/api/admin/slots");
  latestSlotsMap = res.slots || {};
  renderOperationPanel(latestSlotsMap);
}

async function updateDayReception(dayNumber, receptionOpen) {
  if (operationBusy) return;
  operationBusy = true;
  renderOperationPanel(latestSlotsMap);

  const day = Number(dayNumber) === 2 ? 2 : 1;
  try {
    const res = await apiPost("/api/admin/operation/toggle", {
      dayNumber: day,
      receptionOpen: Boolean(receptionOpen),
    });
    if (res && res.slots) {
      latestSlotsMap = res.slots;
    } else {
      const fresh = await apiGet("/api/admin/slots");
      latestSlotsMap = fresh.slots || latestSlotsMap;
    }
    renderOperationPanel(latestSlotsMap);
    playConfirmSound();
    setBanner(
      "ok",
      receptionOpen
        ? `${day}日目の受付を開始しました`
        : `${day}日目の受付を終了しました`
    );
  } finally {
    operationBusy = false;
    renderOperationPanel(latestSlotsMap);
  }
}

async function updateDayGuideEnded(dayNumber, guideEnded) {
  if (operationBusy) return;
  operationBusy = true;
  renderOperationPanel(latestSlotsMap);

  const day = Number(dayNumber) === 2 ? 2 : 1;
  try {
    const res = await apiPost("/api/admin/operation/toggle", {
      dayNumber: day,
      guideEnded: Boolean(guideEnded),
    });
    if (res && res.slots) {
      latestSlotsMap = res.slots;
    } else {
      const fresh = await apiGet("/api/admin/slots");
      latestSlotsMap = fresh.slots || latestSlotsMap;
    }
    renderOperationPanel(latestSlotsMap);
    playConfirmSound();
    setBanner(
      "ok",
      guideEnded
        ? `${day}日目の案内を終了しました`
        : `${day}日目の案内を開始（終了解除）しました`
    );
  } finally {
    operationBusy = false;
    renderOperationPanel(latestSlotsMap);
  }
}

function runScannerTransition(task) {
  const next = scannerTransitionPromise.then(task, task);
  scannerTransitionPromise = next.catch(() => {});
  return next;
}

function releaseWorkMemory() {
  receptionItems.length = 0;
  receptionSlotCode = null;
  receptionSlotCache = null;

  scannedEntryTickets.length = 0;
  currentGroupDoc = null;

  inviteItems.length = 0;

  lastScanId = "";
  lastScanAt = 0;
  scanBusy = false;

  renderWorkPanel();
  renderInviteUI();
}

function releaseAdminManageMemory() {
  inspectedTicket = null;
  inspectedGroup = null;
  adminManageMode = null;
  revertScope = "single";
  mergeTargetGroup = null;

  const detailEl = document.getElementById("admin-ticket-detail");
  const historyEl = document.getElementById("admin-history-list");
  if (detailEl) detailEl.innerHTML = "";
  if (historyEl) historyEl.innerHTML = "";

  syncAdminManageView();
}

function releaseSubscriptions() {
  const slotListEl = document.getElementById("admin-slot-list");
  if (slotListEl) slotListEl.innerHTML = "";
}

async function stopHtml5QrInternal() {
  if (!html5QrCode) {
    cameraRunning = false;
    return;
  }
  if (cameraRunning) {
    try {
      await html5QrCode.stop();
    } catch (_) {}
    cameraRunning = false;
  }
}

async function ensureHtml5Qr() {
  return runScannerTransition(async () => {
    const statusEl = document.getElementById("cam-status");

    if (!cameraWanted) {
      await stopHtml5QrInternal();
      return;
    }

    if (!window.Html5Qrcode) {
      if (statusEl) statusEl.textContent = "読取ライブラリ未読込";
      showErrorBanner(new Error("html5-qrcode ライブラリが読み込まれていません。"));
      return;
    }

    if (!html5QrCode) {
      html5QrCode = new window.Html5Qrcode("qr-reader");
    }

    if (cameraRunning) {
      return;
    }

    try {
      if (statusEl) statusEl.textContent = "起動中...";
      await html5QrCode.start(
        { facingMode: "environment" },
        {
          fps: 12,
          qrbox: { width: 210, height: 210 },
        },
        (decodedText) => {
          handleScan(decodedText);
        },
        () => {}
      );
      cameraRunning = true;
      if (statusEl) statusEl.textContent = "読取中";
    } catch (err) {
      console.error(err);
      cameraRunning = false;
      if (statusEl) statusEl.textContent = "カメラ未許可";
      showErrorBanner(err, "カメラを起動できませんでした。");
    }
  });
}

async function releaseScannerMemory() {
  cameraWanted = false;
  return runScannerTransition(async () => {
    if (html5QrCode) {
      try {
        if (cameraRunning) await html5QrCode.stop();
      } catch (_) {}
      cameraRunning = false;
      try {
        await html5QrCode.clear();
      } catch (_) {}
      html5QrCode = null;
    }
    cameraRunning = false;

    const readerEl = document.getElementById("qr-reader");
    if (readerEl) readerEl.innerHTML = "";
  });
}

function bindSlideConfirm(trackId, thumbId, labelId, onComplete) {
  const track = document.getElementById(trackId);
  const thumb = document.getElementById(thumbId);
  const label = document.getElementById(labelId);
  if (!track || !thumb || !label) return;

  let dragging = false;
  let startX = 0;

  const resetThumb = () => {
    thumb.style.transform = "translateX(0px)";
    label.style.opacity = "1";
  };

  const maxOffset = () => Math.max(0, track.clientWidth - thumb.clientWidth - 8);

  thumb.addEventListener("pointerdown", (e) => {
    dragging = true;
    startX = e.clientX;
    try {
      thumb.setPointerCapture(e.pointerId);
    } catch (_) {}
  });

  thumb.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const max = maxOffset();
    if (max <= 0) return;
    const dx = Math.max(0, Math.min(max, e.clientX - startX));
    thumb.style.transform = `translateX(${dx}px)`;
    label.style.opacity = String(Math.max(0.15, 1 - dx / max));
  });

  const finishDrag = async (e) => {
    if (!dragging) return;
    dragging = false;
    try {
      thumb.releasePointerCapture(e.pointerId);
    } catch (_) {}
    const max = maxOffset();
    const dx = Math.max(0, Math.min(max, (e.clientX ?? startX) - startX));
    if (max > 0 && dx >= max * 0.88) {
      thumb.style.transform = `translateX(${max}px)`;
      try {
        await onComplete();
      } catch (err) {
        showErrorBanner(err, "確定処理に失敗しました。");
      } finally {
        resetThumb();
      }
    } else {
      resetThumb();
    }
  };

  thumb.addEventListener("pointerup", finishDrag);
  thumb.addEventListener("pointercancel", resetThumb);
}

function shouldShowAdminManageCamera() {
  if (!inspectedTicket) return true;
  if (adminManageMode === "merge" && !mergeTargetGroup) return true;
  return false;
}

async function updateScannerAndBottomPanels() {
  const sec = document.getElementById("scanner-section");
  const entryLamp = document.getElementById("entry-go-lamp");
  const adminQrPanel = document.getElementById("admin-qr-panel");
  const adminQrManage = document.getElementById("admin-qr-manage");
  const adminQrInvite = document.getElementById("admin-qr-invite");

  const isAdminActive = currentRole === "admin" && adminUnlocked;

  const needCam =
    currentRole === "reception" ||
    currentRole === "entry" ||
    currentRole === "reentry" ||
    (isAdminActive &&
      ((currentAdminTab === "manage" && shouldShowAdminManageCamera()) ||
        currentAdminTab === "invite"));

  cameraWanted = needCam;

  if (entryLamp) {
    entryLamp.classList.toggle("hidden", currentRole !== "entry");
  }

  if (needCam) {
    sec.classList.remove("hidden");
    await ensureHtml5Qr();
  } else {
    sec.classList.add("hidden");
    await releaseScannerMemory();
  }

  if (isAdminActive && (currentAdminTab === "manage" || currentAdminTab === "invite")) {
    adminQrPanel.classList.remove("hidden");
    if (currentAdminTab === "manage") {
      adminQrManage.classList.remove("hidden");
      adminQrInvite.classList.add("hidden");
    } else {
      adminQrManage.classList.add("hidden");
      adminQrInvite.classList.remove("hidden");
    }
  } else {
    adminQrPanel.classList.add("hidden");
  }
}

function stopAllListeners() {
  stopEntrySignalListener();
  releaseSubscriptions();
}

function renderHistoryList(historyStr) {
  const ul = document.getElementById("admin-history-list");
  ul.innerHTML = "";
  const entries = parseHistoryEntries(historyStr);
  entries.forEach((entry) => {
    const li = document.createElement("li");
    li.className = "history-row";
    const lbl = document.createElement("span");
    lbl.className = "history-label";
    lbl.textContent = entry.label;
    const tm = document.createElement("span");
    tm.className = "history-time";
    tm.textContent = entry.timeText;
    li.appendChild(lbl);
    li.appendChild(tm);
    ul.appendChild(li);
  });
}

function renderTicketDetailList(ticketId = "", data = null, groupInfo = null) {
  const detailEl = document.getElementById("admin-ticket-detail");
  if (!detailEl) return;

  detailEl.innerHTML = "";
  const ul = document.createElement("ul");
  ul.className = "detail-bullet-list";

  if (!data) {
    const li = document.createElement("li");
    li.textContent = "QRコードを読み込んでください。";
    ul.appendChild(li);
    detailEl.appendChild(ul);
    return;
  }

  const slotText = formatSlotLabel(data.slotCode, data.slotLabel);
  const ticketNumText = data.ticketNo || (ticketId ? ticketId.slice(0, 4) : "-");
  const rows = [
    `チケット番号: ${ticketNumText}`,
    `状態: ${formatStatusJp(data.status)}`,
    `時間枠: ${slotText}`,
  ];

  if (isInvitationItem(data)) {
    const honorific = formatGuestHonorific(getInvitationGuestName(data));
    if (honorific) {
      rows.push(`名前: ${honorific}`);
    }
  }

  if (getItemTicketType(data) === "normal") {
    const peopleCount = getGroupPeopleCount(groupInfo);
    if (peopleCount > 0) {
      rows.push(`グループ人数: ${peopleCount}人`);
    } else if (!data.groupDocId) {
      rows.push("グループ人数: 未登録（受付前）");
    }
  }

  rows.push(`グループ番号: ${data.groupDocId || "なし"}`);

  rows.forEach((text) => {
    const li = document.createElement("li");
    li.textContent = text;
    ul.appendChild(li);
  });

  detailEl.appendChild(ul);
}

function syncAdminManageView() {
  const revertBox = document.getElementById("revert-scope-box");
  const btnRevertGroup = document.getElementById("btn-revert-group");
  const btnRevertSingle = document.getElementById("btn-revert-single");
  const mergeInfo = document.getElementById("admin-merge-info");
  const slideWrap = document.getElementById("admin-slide-wrap");
  const slideLabel = document.getElementById("admin-slide-label");

  if (!inspectedTicket) {
    revertBox.classList.add("hidden");
    mergeInfo.textContent = "";
    slideWrap.classList.add("hidden");
    return;
  }

  if (adminManageMode === "merge") {
    revertBox.classList.add("hidden");
    slideWrap.classList.remove("hidden");

    if (mergeTargetGroup) {
      const slotText = formatSlotLabel(mergeTargetGroup.slotCode, mergeTargetGroup.slotLabel);
      mergeInfo.textContent = `組込先グループ: ${mergeTargetGroup.id}（現在${mergeTargetGroup.peopleCount}人 / ${slotText}）`;
      slideLabel.textContent = "スライドしてグループ組込";
    } else {
      mergeInfo.textContent = "組み込みモード（3人以下かつ受付済みのグループQRを読込）";
      slideLabel.textContent = "対象グループ読込後にスライド";
    }
  } else if (adminManageMode === "revert") {
    mergeInfo.textContent = "";
    revertBox.classList.remove("hidden");
    slideWrap.classList.remove("hidden");

    const hasGroup = Boolean(inspectedTicket.data.groupDocId);
    btnRevertGroup.classList.toggle("hidden", !hasGroup);
    if (!hasGroup) revertScope = "single";
    btnRevertSingle.classList.toggle("active", revertScope === "single");
    btnRevertGroup.classList.toggle("active", revertScope === "group");

    slideLabel.textContent =
      revertScope === "group" && hasGroup
        ? "スライドしてグループ全員を受付前に戻す"
        : "スライドしてこのチケットを受付前に戻す";
  }
}

function resetAdminManageState() {
  releaseAdminManageMemory();
  renderTicketDetailList("", null, null);
  updateScannerAndBottomPanels();
}

function renderPasscodeDots() {
  const dots = document.querySelectorAll("#passcode-dots .pass-dot");
  dots.forEach((dot, idx) => {
    dot.classList.toggle("filled", idx < passcodeInput.length);
  });
}

function triggerPasscodeShake() {
  const dotsWrap = document.getElementById("passcode-dots");
  if (!dotsWrap) return;
  dotsWrap.classList.remove("shake");
  void dotsWrap.offsetWidth;
  dotsWrap.classList.add("shake");
}

function syncAdminLockView() {
  const lockBox = document.getElementById("admin-lock-box");
  const mainBox = document.getElementById("admin-main-box");
  const historyNote = document.getElementById("admin-pass-history-note");

  if (historyNote) {
    historyNote.textContent = adminEverEntered
      ? "過去にパスコードを入力した履歴があります"
      : "パスコードを入力してください";
  }

  if (adminUnlocked) {
    lockBox.classList.add("hidden");
    mainBox.classList.remove("hidden");
  } else {
    lockBox.classList.remove("hidden");
    mainBox.classList.add("hidden");
    passcodeInput = "";
    passcodeChecking = false;
    renderPasscodeDots();
  }
  updateScannerAndBottomPanels();
}

function handleKeypadDigit(digit) {
  if (adminUnlocked) return;
  if (passcodeChecking) {
    passcodeChecking = false;
    passcodeInput = "";
  }

  unlockAudio();
  if (passcodeInput.length >= ADMIN_PASSWORD.length) {
    passcodeInput = "";
  }

  passcodeInput += String(digit);
  renderPasscodeDots();

  if (passcodeInput.length === ADMIN_PASSWORD.length) {
    saveAdminEverEntered();

    if (passcodeInput === ADMIN_PASSWORD) {
      adminUnlocked = true;
      passcodeInput = "";
      passcodeChecking = false;
      saveSessionState();
      syncAdminLockView();
      switchAdminTab(currentAdminTab);
      setBanner("ok", "管理者モードを解除しました");
    } else {
      passcodeChecking = true;
      triggerPasscodeShake();
      showErrorBanner(new Error("パスコードが間違っています。"));
      setTimeout(() => {
        passcodeInput = "";
        passcodeChecking = false;
        renderPasscodeDots();
      }, 250);
    }
  }
}

function handleKeypadBackspace() {
  if (adminUnlocked) return;
  if (passcodeChecking) {
    passcodeChecking = false;
    passcodeInput = "";
    renderPasscodeDots();
    return;
  }
  if (passcodeInput.length === 0) return;
  passcodeInput = passcodeInput.slice(0, -1);
  renderPasscodeDots();
}

async function showRoleMenu() {
  currentRole = null;
  stopEntrySignalListener();
  saveSessionState();
  await releaseScannerMemory();
  stopAllListeners();
  releaseWorkMemory();
  releaseAdminManageMemory();

  document.getElementById("btn-back-role").classList.add("hidden");
  document.getElementById("scanner-section").classList.add("hidden");
  document.getElementById("entry-go-lamp")?.classList.add("hidden");
  document.getElementById("admin-qr-panel").classList.add("hidden");
  showSection("view-role");
}

function selectRole(role) {
  unlockAudio();
  currentRole = role;
  stopAllListeners();
  releaseWorkMemory();
  releaseAdminManageMemory();
  saveSessionState();

  document.getElementById("btn-back-role").classList.remove("hidden");

  if (role === "admin") {
    showSection("view-admin");
    syncAdminLockView();
    if (adminUnlocked) switchAdminTab(currentAdminTab);
  } else if (role === "guide_control") {
    showSection("view-guide");
    syncSlotDayViewButtons();
    updateAdvanceGuidingButton();
    fetchAndRenderSlotsOnce().catch((err) => showErrorBanner(err, "時間枠の取得に失敗しました。"));
    updateScannerAndBottomPanels();
  } else {
    showSection("view-work");
    renderWorkPanel();
    updateScannerAndBottomPanels();
    if (role === "entry") {
      refreshEntryLampFromSlots();
    }
  }
}

function switchAdminTab(tab) {
  if (!adminUnlocked) return;
  currentAdminTab = tab;
  saveSessionState();
  releaseSubscriptions();
  releaseWorkMemory();
  releaseAdminManageMemory();
  renderTicketDetailList("", null, null);

  document.querySelectorAll("[data-admin-tab]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.adminTab === tab);
  });
  document.querySelectorAll(".admin-pane").forEach((pane) => {
    pane.classList.add("hidden");
  });

  if (tab === "manage") {
    document.getElementById("admin-tab-manage").classList.remove("hidden");
  } else if (tab === "operation") {
    document.getElementById("admin-tab-operation").classList.remove("hidden");
    renderOperationPanel(latestSlotsMap);
    refreshOperationState().catch((err) =>
      showErrorBanner(err, "運営状況の取得に失敗しました。")
    );
  } else if (tab === "stats") {
    document.getElementById("admin-tab-stats").classList.remove("hidden");
    fetchAndRenderStatsOnce().catch((err) => showErrorBanner(err, "集計の取得に失敗しました。"));
  } else if (tab === "invite") {
    populateInviteSlotSelect();
    renderInviteUI();
  }

  updateScannerAndBottomPanels();
}

function getMissingGroupMemberIds() {
  if (!currentGroupDoc) return [];
  const memberIds = Array.isArray(currentGroupDoc.ticketIds) ? currentGroupDoc.ticketIds : [];
  const scannedSet = new Set(scannedEntryTickets.map((x) => x.ticketId));
  return memberIds.filter((id) => !scannedSet.has(id));
}

function renderLostPanel() {
  const lostPanel = document.getElementById("lost-panel");
  const checksEl = document.getElementById("lost-member-checks");
  if (!lostPanel) return;

  if (checksEl) {
    checksEl.innerHTML = "";
    checksEl.classList.add("hidden");
  }
  const titleEl = lostPanel.querySelector(".lost-title");
  if (titleEl) titleEl.classList.add("hidden");

  if (!currentGroupDoc || !["entry", "reentry"].includes(currentRole)) {
    lostPanel.classList.add("hidden");
    return;
  }

  const memberIds = Array.isArray(currentGroupDoc.ticketIds) ? currentGroupDoc.ticketIds : [];
  const missingIds = getMissingGroupMemberIds();
  const needed = Number(currentGroupDoc.peopleCount || memberIds.length || 1);
  const notAllScanned = scannedEntryTickets.length < needed || missingIds.length > 0;

  if (notAllScanned && scannedEntryTickets.length > 0) {
    lostPanel.classList.remove("hidden");
  } else {
    lostPanel.classList.add("hidden");
  }
}

function renderWorkPanel() {
  const titleEl = document.getElementById("work-title");
  const metaEl = document.getElementById("work-meta");
  const listEl = document.getElementById("work-list");

  listEl.innerHTML = "";

  if (currentRole === "reception") {
    titleEl.textContent = "受付（最大4人）";
    const slotText = receptionSlotCode ? formatSlotLabel(receptionSlotCode) : "未選択";
    metaEl.textContent = `枠: ${slotText} / グループ人数: ${receptionItems.length}人`;
    receptionItems.forEach((item) => {
      const li = document.createElement("li");
      li.textContent = `${item.data.ticketNo || item.ticketId.slice(0, 4)} (${formatSlotLabel(item.data.slotCode, item.data.slotLabel)})`;
      listEl.appendChild(li);
    });
    renderLostPanel();
  } else if (currentRole === "entry") {
    const hasNormal = scannedEntryTickets.some((t) => getItemTicketType(t.data) === "normal");
    const groupCount = getGroupPeopleCount(currentGroupDoc, scannedEntryTickets);
    titleEl.textContent = "入場確定";
    if (hasNormal && groupCount > 0) {
      metaEl.textContent = currentGroupDoc
        ? `${formatSlotLabel(currentGroupDoc.slotCode, currentGroupDoc.slotLabel)} / グループ人数: ${groupCount}人`
        : `グループ人数: ${groupCount}人`;
    } else {
      metaEl.textContent = currentGroupDoc
        ? `${formatSlotLabel(currentGroupDoc.slotCode, currentGroupDoc.slotLabel)} ${groupCount}人`
        : `${scannedEntryTickets.length}枚`;
    }
    scannedEntryTickets.forEach((t) => {
      const li = document.createElement("li");
      li.textContent = formatEntryOrReentryLine(t.ticketId, t.data);
      listEl.appendChild(li);
    });
    renderLostPanel();
  } else if (currentRole === "reentry") {
    const hasNormal = scannedEntryTickets.some((t) => getItemTicketType(t.data) === "normal");
    const groupCount = getGroupPeopleCount(currentGroupDoc, scannedEntryTickets);
    titleEl.textContent = "再入場許可";
    if (hasNormal && groupCount > 0) {
      metaEl.textContent = currentGroupDoc
        ? `${formatSlotLabel(currentGroupDoc.slotCode, currentGroupDoc.slotLabel)} / グループ人数: ${groupCount}人`
        : `グループ人数: ${groupCount}人`;
    } else {
      metaEl.textContent = currentGroupDoc
        ? `${formatSlotLabel(currentGroupDoc.slotCode, currentGroupDoc.slotLabel)} ${groupCount}人`
        : `${scannedEntryTickets.length}枚`;
    }
    scannedEntryTickets.forEach((t) => {
      const li = document.createElement("li");
      li.textContent = formatEntryOrReentryLine(t.ticketId, t.data);
      listEl.appendChild(li);
    });
    renderLostPanel();
  }
}

async function handleScan(rawQr) {
  const qr = (rawQr || "").trim();
  const now = Date.now();
  if (!qr || scanBusy) return;

  if (qr === lastScanId && now - lastScanAt < DEBOUNCE_MS) return;
  lastScanId = qr;
  lastScanAt = now;

  if (!currentRole) {
    showErrorBanner(new Error("先に担当ロールを選択してください。"));
    return;
  }
  if (currentRole === "admin" && !adminUnlocked) {
    showErrorBanner(new Error("先に管理者パスコードを入力して解除してください。"));
    return;
  }

  scanBusy = true;
  try {
    const docId = await verifyAndGetQrDocId(qr);
    const info = await apiGet(`/api/ticket?qr=${encodeURIComponent(docId)}`);
    if (!info || !info.ticket) {
      throw new Error("チケットデータが取得できませんでした。");
    }
    const ticketData = info.ticket;

    if (currentRole === "reception") {
      await onReceptionScan(docId, ticketData, info.slot || null, info.slots || null);
      playScanSound();
    } else if (currentRole === "entry") {
      await onEntryScan(docId, ticketData, info.group || null);
    } else if (currentRole === "reentry") {
      await onReentryScan(docId, ticketData, info.group || null);
      playScanSound();
    } else if (currentRole === "admin") {
      if (currentAdminTab === "manage") {
        await onAdminManageScan(docId, ticketData, info.group || null);
        playScanSound();
      } else if (currentAdminTab === "invite") {
        await onAdminInviteScan(docId, ticketData);
        playScanSound();
      }
    }
  } catch (err) {
    showErrorBanner(err, "読み取りエラーが発生しました。");
  } finally {
    scanBusy = false;
  }
}

// ① 受付
async function onReceptionScan(ticketId, data, slotInfo, inlineSlotsMap = null) {
  if (data.ticketType !== "normal") {
    throw new Error("この機能は一般チケットのみ対象です。");
  }
  if (data.status !== "invalid") {
    throw new Error(`このチケットは${formatStatusJp(data.status)}のため受付できません。`);
  }
  if (!data.slotCode) {
    throw new Error("このチケットには時間枠が設定されていません。");
  }
  if (receptionItems.length >= 4) {
    throw new Error("一度に受付できるのは最大4人までです。");
  }
  if (receptionItems.some((x) => x.ticketId === ticketId)) return;

  if (receptionSlotCode && receptionSlotCode !== data.slotCode) {
    throw new Error(
      `別の時間枠（${formatSlotLabel(data.slotCode, data.slotLabel)}）のチケットは追加できません。`
    );
  }

  let slotsMap = inlineSlotsMap || latestSlotsMap;
  if (!slotsMap || Object.keys(slotsMap).length === 0) {
    const slotRes = await apiGet("/api/admin/slots");
    slotsMap = slotRes.slots || {};
    latestSlotsMap = slotsMap;
  }

  if (isSlotFinishedForReception(data.slotCode, slotsMap)) {
    throw new Error(
      `終了している時間（${formatSlotLabel(data.slotCode, data.slotLabel)}）のため受付できません。`
    );
  }

  if (!receptionSlotCache || receptionSlotCode !== data.slotCode) {
    receptionSlotCache = slotInfo || slotsMap?.[data.slotCode] || null;
  }

  if (isSlotClosed(receptionSlotCache, data.slotCode)) {
    throw new Error("グループ上限に達しているか、受付終了の時間枠のため登録できません。");
  }

  if (!receptionSlotCode) receptionSlotCode = data.slotCode;
  receptionItems.push({ ticketId, data });
  renderWorkPanel();
  setBanner("ok", `${receptionItems.length}人目を追加しました（グループ人数: ${receptionItems.length}人）`);
}

async function commitReception() {
  if (receptionItems.length === 0 || !receptionSlotCode) {
    throw new Error("受付対象のチケットがありません。");
  }

  const slotRes = await apiGet("/api/admin/slots");
  latestSlotsMap = slotRes.slots || latestSlotsMap;
  if (isSlotFinishedForReception(receptionSlotCode, latestSlotsMap)) {
    throw new Error(
      `終了している時間枠（${formatSlotLabel(receptionSlotCode)}）のため受付できません。`
    );
  }

  const addCount = receptionItems.length;
  const payload = {
    slotCode: receptionSlotCode,
    ticketIds: receptionItems.map((x) => x.ticketId),
  };

  await apiPost("/api/reception/commit", payload);
  playConfirmSound();
  releaseWorkMemory();
  setBanner("ok", `受付完了（グループ人数: ${addCount}人）`);
}

async function getCurrentGuidingSlotCodeFromApi() {
  const res = await apiGet("/api/admin/slots");
  latestSlotsMap = res.slots || latestSlotsMap;
  return findActiveGuidingSlotCode(latestSlotsMap);
}

// 案内中の時間枠と完全一致のみ許可する判定
function isTicketAllowedForGuidingSlot(ticketSlotCode, activeGuidingCode) {
  if (!activeGuidingCode || !ticketSlotCode) return false;
  return ticketSlotCode === activeGuidingCode;
}

// ② 入場
async function onEntryScan(ticketId, data, groupInfo) {
  if (!["active", "re_entry_allowed"].includes(data.status)) {
    throw new Error(`このチケットは${formatStatusJp(data.status)}のため入場できません。`);
  }
  if (scannedEntryTickets.some((x) => x.ticketId === ticketId)) return;

  const isFirstTicket = scannedEntryTickets.length === 0;
  const isSlotExempt = data.status === "re_entry_allowed" || isInvitationItem(data);
  let allowedOutOfSlot = false;

  if (isFirstTicket && !isSlotExempt) {
    const activeGuidingCode = await getCurrentGuidingSlotCodeFromApi();
    if (!isTicketAllowedForGuidingSlot(data.slotCode, activeGuidingCode)) {
      playScanSound();
      const targetLabel = data.slotCode
        ? formatSlotLabel(data.slotCode, data.slotLabel)
        : "時間枠未設定";
      const guidingLabel = activeGuidingCode ? formatSlotLabel(activeGuidingCode) : "なし";
      const subjectText = data.groupDocId ? "このグループは" : "このチケットは";
      const allowed = await showEntryOutOfSlotModal({
        subjectText,
        targetLabel,
        guidingLabel,
      });
      if (!allowed) {
        return;
      }
      allowedOutOfSlot = true;
    }
  }

  if (data.groupDocId) {
    if (currentGroupDoc && currentGroupDoc.id !== data.groupDocId) {
      throw new Error("別のグループのチケットです。先にクリアしてください。");
    }
    if (!currentGroupDoc) {
      if (!groupInfo) throw new Error("所属グループが見つかりません。");
      currentGroupDoc = groupInfo;
    }
  } else if (currentGroupDoc) {
    throw new Error("同じグループのチケットを続けて読み込んでください。");
  }

  scannedEntryTickets.push({ ticketId, data });
  renderWorkPanel();

  if (!allowedOutOfSlot) {
    playScanSound();
  }

  if (allowedOutOfSlot) {
    setBanner("ok", "案内時間対象外入場");
    return;
  }

  if (isInvitationItem(data)) {
    const honorific = formatGuestHonorific(getInvitationGuestName(data));
    setBanner("ok", honorific ? `読み込みました（${honorific}）` : "読み込みました");
  } else if (getItemTicketType(data) === "normal") {
    const groupCount = getGroupPeopleCount(currentGroupDoc, scannedEntryTickets);
    setBanner(
      "ok",
      groupCount > 0
        ? `読み込みました（グループ人数: ${groupCount}人）`
        : "読み込みました"
    );
  } else {
    setBanner("ok", "読み込みました");
  }
}

async function commitEntry({ forceLost = false } = {}) {
  if (scannedEntryTickets.length === 0) {
    throw new Error("入場対象のチケットがありません。");
  }

  await apiPost("/api/entry/commit", {
    ticketIds: scannedEntryTickets.map((x) => x.ticketId),
    groupDocId: currentGroupDoc?.id || null,
    forceLost,
  });

  playConfirmSound();
  releaseWorkMemory();
  setBanner("ok", forceLost ? "紛失対応で入場完了" : "入場完了");
}

// ③ 再入場許可
async function onReentryScan(ticketId, data, groupInfo) {
  if (!["entered", "re_entered", "used"].includes(data.status)) {
    throw new Error(`このチケットは${formatStatusJp(data.status)}のため再入場許可の対象外です。`);
  }
  if (scannedEntryTickets.some((x) => x.ticketId === ticketId)) return;

  if (data.groupDocId) {
    if (currentGroupDoc && currentGroupDoc.id !== data.groupDocId) {
      throw new Error("別のグループのチケットです。先にクリアしてください。");
    }
    if (!currentGroupDoc) {
      if (!groupInfo) throw new Error("所属グループが見つかりません。");
      currentGroupDoc = groupInfo;
    }
  }

  scannedEntryTickets.push({ ticketId, data });
  renderWorkPanel();

  if (isInvitationItem(data)) {
    const honorific = formatGuestHonorific(getInvitationGuestName(data));
    setBanner("ok", honorific ? `読み込みました（${honorific}）` : "読み込みました");
  } else if (getItemTicketType(data) === "normal") {
    const groupCount = getGroupPeopleCount(currentGroupDoc, scannedEntryTickets);
    setBanner(
      "ok",
      groupCount > 0
        ? `読み込みました（グループ人数: ${groupCount}人）`
        : "読み込みました"
    );
  } else {
    setBanner("ok", "読み込みました");
  }
}

function validateMergeTargetGroup(gData, srcTicketData) {
  if (isDay3Invitation(srcTicketData)) {
    throw new Error("3日目の招待券はグループに組み込めません。");
  }
  const dstSlot = gData.slotCode || "";
  if (isDay3Invitation(gData)) {
    throw new Error("3日目の招待券はグループを作らないため、組み込み先に指定できません。");
  }

  const srcIsInvite = isInvitationItem(srcTicketData);
  const dstIsInvite = isInvitationItem(gData);

  if (srcIsInvite && !dstIsInvite) {
    throw new Error("招待券は一般チケットのグループに組み込めません。");
  }
  if (!srcIsInvite && dstIsInvite) {
    throw new Error("1・2日目の招待券グループに組み込めるのは招待券のみです。");
  }

  const cnt = Number(gData.peopleCount || 0);
  if (cnt < 1 || cnt > 3) {
    throw new Error("3人以下のグループにのみ組み込めます。");
  }
  const srcSlot = srcTicketData.slotCode || "";
  if (!dstIsInvite && srcSlot && dstSlot && srcSlot !== dstSlot) {
    throw new Error(
      `時間枠が一致しません（対象チケット: ${formatSlotLabel(srcSlot)} / グループ: ${formatSlotLabel(dstSlot)}）。`
    );
  }
}

// 管理者 - 管理
async function onAdminManageScan(ticketId, data, groupInfo) {
  if (inspectedTicket && adminManageMode === "merge") {
    const srcData = inspectedTicket.data;
    const baseSlot = srcData.slotCode || "";
    const scannedSlot = data.slotCode || "";

    if (data.groupDocId) {
      if (data.status !== "active") {
        throw new Error(
          `受付済みのグループにのみ組み込めます（現在の状態: ${formatStatusJp(data.status)}）。`
        );
      }
      if (!groupInfo) {
        throw new Error("組込先グループ情報が取得できませんでした。");
      }
      validateMergeTargetGroup(groupInfo, srcData);
      mergeTargetGroup = groupInfo;
      syncAdminManageView();
      updateScannerAndBottomPanels();
      setBanner("ok", "組込先グループを選択しました");
      return;
    } else if (!mergeTargetGroup) {
      if (baseSlot && scannedSlot && baseSlot !== scannedSlot) {
        throw new Error(
          `別の時間枠のチケットです（元: ${formatSlotLabel(baseSlot)} / 読取: ${formatSlotLabel(scannedSlot)}）。`
        );
      }
    }
  }

  releaseAdminManageMemory();
  inspectedTicket = { ticketId, data };
  inspectedGroup = groupInfo || null;
  mergeTargetGroup = null;
  revertScope = "single";
  adminManageMode = data.status === "invalid" ? "merge" : "revert";

  renderTicketDetailList(ticketId, data, inspectedGroup);
  renderHistoryList(data.history || "");
  syncAdminManageView();
  updateScannerAndBottomPanels();

  if (isInvitationItem(data)) {
    const honorific = formatGuestHonorific(getInvitationGuestName(data));
    setBanner("ok", honorific ? `招待券を読み込みました（名前: ${honorific}）` : "招待券を読み込みました");
  } else if (getItemTicketType(data) === "normal") {
    const peopleCount = getGroupPeopleCount(inspectedGroup);
    setBanner(
      "ok",
      peopleCount > 0
        ? `一般券を読み込みました（グループ人数: ${peopleCount}人）`
        : "一般券を読み込みました"
    );
  } else {
    setBanner(
      "ok",
      adminManageMode === "merge"
        ? "組み込みモード（3人以下かつ受付済みのグループQRを読込）"
        : "受付前に戻すモード"
    );
  }
}

async function revertTicketToInvalid() {
  if (!inspectedTicket) {
    throw new Error("先にチケットのQRコードを読み込んでください。");
  }
  const { ticketId, data } = inspectedTicket;
  if (data.status === "invalid") {
    throw new Error("このチケットはすでに受付前です。");
  }

  const doWholeGroup = revertScope === "group" && Boolean(data.groupDocId);
  await apiPost("/api/admin/revert", {
    ticketId,
    scope: doWholeGroup ? "group" : "single",
  });

  playConfirmSound();
  resetAdminManageState();
  setBanner("ok", doWholeGroup ? "グループ全員を受付前に戻しました" : "このチケットを受付前に戻しました");
}

async function mergeIntoSelectedGroup() {
  if (!inspectedTicket || inspectedTicket.data.status !== "invalid") {
    throw new Error("先に受付前のチケットのQRコードを読み込んでください。");
  }
  if (!mergeTargetGroup) {
    throw new Error("組み込み先の3人以下かつ受付済みのグループQRコードを読み込んでください。");
  }

  validateMergeTargetGroup(mergeTargetGroup, inspectedTicket.data);
  await apiPost("/api/admin/merge", {
    ticketId: inspectedTicket.ticketId,
    targetGroupId: mergeTargetGroup.id,
  });

  playConfirmSound();
  resetAdminManageState();
  setBanner("ok", "グループに組み込みました");
}

// 案内状況（案内中より前の時間帯を「案内終了」扱い・整列案内は直後の1枠のみ）
function findActiveGuidingSlotCode(slotsMap) {
  for (const item of ALL_SLOTS_ORDERED) {
    const s = slotsMap[item.slotCode] || {};
    if (Boolean(s?.isGuiding ?? s?.is_guiding)) {
      return item.slotCode;
    }
  }
  return null;
}

function findPausedGuidingSlotCode(slotsMap) {
  for (const item of ALL_SLOTS_ORDERED) {
    const s = slotsMap[item.slotCode] || {};
    if (Boolean(s?.isPaused ?? s?.is_paused)) {
      return item.slotCode;
    }
  }
  return null;
}

function getGuidePhaseForSlot(code, slotsMap) {
  const activeCode = findActiveGuidingSlotCode(slotsMap);
  const pausedCode = findPausedGuidingSlotCode(slotsMap) || pausedGuidingSlotCode;
  const anchorCode = activeCode || pausedCode;

  if (!anchorCode) {
    return { label: "案内前", badgeClass: "" };
  }

  if (code === activeCode) {
    return { label: "案内中", badgeClass: "is-guiding" };
  }

  if (!activeCode && code === pausedCode) {
    return { label: "案内一時停止", badgeClass: "is-paused" };
  }

  const sameDayList = getSameDaySlotList(anchorCode);
  const anchorIdx = sameDayList.findIndex((d) => d.slotCode === anchorCode);
  const targetIdx = sameDayList.findIndex((d) => d.slotCode === code);

  if (anchorIdx !== -1 && targetIdx !== -1) {
    if (targetIdx < anchorIdx) {
      return { label: "案内終了", badgeClass: "is-ended" };
    }
    if (targetIdx === anchorIdx + 1) {
      return { label: "整列案内", badgeClass: "is-lineup" };
    }
    return { label: "案内前", badgeClass: "" };
  }

  const globalAnchorIdx = ALL_SLOTS_ORDERED.findIndex((d) => d.slotCode === anchorCode);
  const globalTargetIdx = ALL_SLOTS_ORDERED.findIndex((d) => d.slotCode === code);
  if (globalAnchorIdx !== -1 && globalTargetIdx !== -1 && globalTargetIdx < globalAnchorIdx) {
    return { label: "案内終了", badgeClass: "is-ended" };
  }
  return { label: "案内前", badgeClass: "" };
}

function updateGuideSummaryText() {
  const headingEl = document.getElementById("guide-status-heading");
  const activeCode = findActiveGuidingSlotCode(latestSlotsMap);
  const pausedCode = findPausedGuidingSlotCode(latestSlotsMap) || pausedGuidingSlotCode;

  if (!headingEl) return;

  if (activeCode) {
    headingEl.textContent = `案内状況(案内中 ${formatSlotLabel(activeCode)})`;
    return;
  }

  if (pausedCode) {
    headingEl.textContent = `案内状況(案内一時停止 ${formatSlotLabel(pausedCode)})`;
    return;
  }

  headingEl.textContent = "案内状況(案内中 なし)";
}

async function fetchAndRenderSlotsOnce() {
  const res = await apiGet("/api/admin/slots");
  latestSlotsMap = res.slots || {};
  renderOperationPanel(latestSlotsMap);
  const activeCode = findActiveGuidingSlotCode(latestSlotsMap);
  const pausedCode = findPausedGuidingSlotCode(latestSlotsMap);

  if (activeCode) {
    pausedGuidingSlotCode = null;
  } else if (pausedCode) {
    pausedGuidingSlotCode = pausedCode;
  } else {
    pausedGuidingSlotCode = null;
  }
  saveSessionState();
  renderSlotControlList(latestSlotsMap);
}

function renderSlotControlList(slotsMap) {
  const ul = document.getElementById("admin-slot-list");
  ul.innerHTML = "";
  const defs = getTargetSlotDefs(slotDayView);
  const activeGuidingCode = findActiveGuidingSlotCode(slotsMap);
  const pausedCode = findPausedGuidingSlotCode(slotsMap) || pausedGuidingSlotCode;

  for (const def of defs) {
    const code = def.slotCode;
    const s = slotsMap[code] || {};
    const groupCount = Number(s.groupCount ?? s.group_count ?? 0);
    const groupCap = getEffectiveGroupCap(s);
    const isFull = groupCap > 0 && groupCount >= groupCap;
    const receptionEnded = isSlotReceptionEnded(s, def.dayNumber, slotsMap);
    const stateLabel = receptionEnded ? "受付終了" : isFull ? "満枠" : "通常";

    const isGuiding = code === activeGuidingCode;
    const isPaused = !activeGuidingCode && code === pausedCode;
    const { label: guideLabel, badgeClass: guideBadgeCls } = getGuidePhaseForSlot(code, slotsMap);

    const btnText = isGuiding
      ? "案内中"
      : isPaused
      ? "案内一時停止"
      : "案内中にする";

    const li = document.createElement("li");
    li.className = "slot-row-item";
    li.innerHTML = `
      <div class="row-between">
        <strong>${formatSlotLabel(code, s.label || def.label)}</strong>
        <span class="muted">現在 ${groupCount} / 上限 ${groupCap}（${stateLabel}）</span>
      </div>
      <div class="guide-row-sub">
        <span class="guide-badge ${guideBadgeCls}">${guideLabel}</span>
        <button
          type="button"
          class="${isGuiding ? "btn-primary" : isPaused ? "btn-warn" : "btn-ghost"} btn-sm"
          data-set-guiding="${code}"
        >
          ${btnText}
        </button>
      </div>
      <div class="slot-controls">
        <div class="step-group">
          <button type="button" class="btn-sub btn-sm" data-step-down="${code}" aria-label="減らす">↓</button>
          <input type="number" class="input input-sm" min="${groupCount}" value="${groupCap}" data-group-input="${code}" />
          <button type="button" class="btn-sub btn-sm" data-step-up="${code}" aria-label="増やす">↑</button>
          <button type="button" class="btn-primary btn-sm" data-save-group="${code}">保存</button>
        </div>
      </div>
    `;
    ul.appendChild(li);
  }

  updateGuideSummaryText();
  updateAdvanceGuidingButton();
}

async function setSingleGuidingSlot(targetCode) {
  if (guideBusy) return;
  guideBusy = true;
  updateAdvanceGuidingButton();

  try {
    const freshRes = await apiGet("/api/admin/slots");
    latestSlotsMap = freshRes.slots || latestSlotsMap;
    const currentActiveCode = findActiveGuidingSlotCode(latestSlotsMap);

    if (currentActiveCode === targetCode) {
      await apiPost("/api/admin/slots/update", {
        slotCode: targetCode,
        isGuiding: false,
        isPaused: true,
      });
      pausedGuidingSlotCode = targetCode;
      saveSessionState();
      await fetchAndRenderSlotsOnce();
      playConfirmSound();
      setBanner("ok", `${formatSlotLabel(targetCode)} を「案内一時停止」にしました`);
      return;
    }

    await apiPost("/api/admin/slots/update", {
      slotCode: targetCode,
      isGuiding: true,
      isPaused: false,
    });
    pausedGuidingSlotCode = null;
    saveSessionState();
    await fetchAndRenderSlotsOnce();
    playConfirmSound();
    setBanner("ok", `${formatSlotLabel(targetCode)} を「案内中」にしました`);
  } finally {
    guideBusy = false;
    updateAdvanceGuidingButton();
  }
}

async function advanceGuidingSlot() {
  if (guideBusy) return;
  guideBusy = true;
  updateAdvanceGuidingButton();

  try {
    const freshRes = await apiGet("/api/admin/slots");
    latestSlotsMap = freshRes.slots || latestSlotsMap;
    const nextCode = getNextGuidingSlotCode(latestSlotsMap, slotDayView);
    if (!nextCode) {
      setBanner("ok", "これ以上進める時間枠がありません");
      return;
    }

    await apiPost("/api/admin/slots/update", {
      slotCode: nextCode,
      isGuiding: true,
      isPaused: false,
    });
    pausedGuidingSlotCode = null;
    saveSessionState();
    await fetchAndRenderSlotsOnce();
    playConfirmSound();
    setBanner("ok", `${formatSlotLabel(nextCode)} を「案内中」にしました`);
  } finally {
    guideBusy = false;
    updateAdvanceGuidingButton();
  }
}

async function clearAllGuidingSlots() {
  if (guideBusy) return;
  guideBusy = true;
  updateAdvanceGuidingButton();

  try {
    const freshRes = await apiGet("/api/admin/slots");
    latestSlotsMap = freshRes.slots || latestSlotsMap;

    for (const item of ALL_SLOTS_ORDERED) {
      const s = latestSlotsMap[item.slotCode] || {};
      const prevGuiding = Boolean(s?.isGuiding ?? s?.is_guiding);
      const prevPaused = Boolean(s?.isPaused ?? s?.is_paused);
      if (prevGuiding || prevPaused) {
        await apiPost("/api/admin/slots/update", {
          slotCode: item.slotCode,
          isGuiding: false,
          isPaused: false,
        });
      }
    }

    pausedGuidingSlotCode = null;
    saveSessionState();
    await fetchAndRenderSlotsOnce();
    playConfirmSound();
    setBanner("ok", "「案内中」を解除しました");
  } finally {
    guideBusy = false;
    updateAdvanceGuidingButton();
  }
}

function stepGroupCountInput(code, delta) {
  const input = document.querySelector(`input[data-group-input="${code}"]`);
  if (!input) return;
  const minVal = Math.max(0, Number(input.min || 0));
  const current = Math.max(minVal, Number(input.value || minVal));
  input.value = String(Math.max(minVal, current + delta));
}

async function saveSlotGroupCount(code) {
  const input = document.querySelector(`input[data-group-input="${code}"]`);
  if (!input) {
    throw new Error(`入力欄が見つかりません (${code})`);
  }
  const raw = input.value;
  const nextCap = Number(raw);
  if (raw === "" || Number.isNaN(nextCap) || nextCap < 0) {
    throw new Error("0以上の数値を入力してください。");
  }
  const rounded = Math.floor(nextCap);

  await apiPost("/api/admin/slots/update", { slotCode: code, groupCap: rounded });
  await fetchAndRenderSlotsOnce();
  playConfirmSound();
  setBanner("ok", `${formatSlotLabel(code)} グループ上限 ${rounded} 保存`);
}

// 管理者 - 集計
async function fetchAndRenderStatsOnce() {
  const res = await apiGet("/api/admin/stats");
  document.getElementById("stat-used").textContent = String(res.enteredPeople ?? 0);
  document.getElementById("stat-groups").textContent = String(res.enteredGroups ?? 0);
}

// 管理者 - 招待券
function layoutInviteControls() {
  const select = document.getElementById("invite-slot-select");
  if (select) {
    select.classList.add("invite-select");
  }
  const infoEl = document.getElementById("admin-invite-info");
  if (infoEl) {
    infoEl.classList.add("invite-status-text");
  }
}

function populateInviteSlotSelect() {
  const select = document.getElementById("invite-slot-select");
  if (!select) return;

  const options = [
    { slotCode: "D3_DAY3", label: "3日目（何枚でも）" },
    ...DAY1_SLOTS,
    ...DAY2_SLOTS,
  ];

  const prevValue = inviteSlotCode || select.value || "D3_DAY3";
  select.innerHTML = "";
  for (const s of options) {
    const opt = document.createElement("option");
    opt.value = s.slotCode;
    opt.textContent = s.label;
    select.appendChild(opt);
  }

  const exists = options.some((o) => o.slotCode === prevValue);
  const nextValue = exists ? prevValue : "D3_DAY3";
  inviteSlotCode = nextValue;
  select.value = nextValue;
  layoutInviteControls();
}

function renderInviteUI() {
  const el = document.getElementById("admin-invite-info");
  const listEl = document.getElementById("admin-invite-list");
  const select = document.getElementById("invite-slot-select");
  if (listEl) listEl.innerHTML = "";
  if (!el) return;

  const activeSlot = select?.value || inviteSlotCode || "D3_DAY3";
  inviteSlotCode = activeSlot;

  if (inviteItems.length === 0) {
    el.textContent = `対象: ${formatSlotLabel(activeSlot)} / 招待券QRを読み込んでください`;
    layoutInviteControls();
    return;
  }

  if (activeSlot === "D3_DAY3") {
    el.textContent = `3日目招待券: ${inviteItems.length}枚（何枚でも可）`;
  } else {
    el.textContent = `${formatSlotLabel(activeSlot)}: ${inviteItems.length} / 4人`;
  }

  if (listEl) {
    inviteItems.forEach((item, idx) => {
      const li = document.createElement("li");
      const no = item.data.ticketNo || item.ticketId.slice(0, 4);
      const honorific = formatGuestHonorific(getInvitationGuestName(item.data));
      li.textContent = honorific
        ? `${idx + 1}. ${no} ${honorific}`
        : `${idx + 1}. ${no}`;
      listEl.appendChild(li);
    });
  }
  layoutInviteControls();
}

async function onAdminInviteScan(ticketId, data) {
  if (!isInvitationItem(data)) {
    throw new Error("このチケットは招待券ではありません。");
  }
  if (data.status !== "invalid") {
    throw new Error(`この招待券はすでに${formatStatusJp(data.status)}です。`);
  }
  if (inviteItems.some((x) => x.ticketId === ticketId)) return;

  const select = document.getElementById("invite-slot-select");
  const selectedSlot = select?.value || inviteSlotCode || "D3_DAY3";
  inviteSlotCode = selectedSlot;

  const honorific = formatGuestHonorific(getInvitationGuestName(data));
  const nameSuffix = honorific ? `（${honorific}）` : "";

  if (selectedSlot === "D3_DAY3") {
    inviteItems.push({ ticketId, data });
    renderInviteUI();
    setBanner("ok", `3日目招待券を${inviteItems.length}枚目追加しました${nameSuffix}`);
    return;
  }

  if (inviteItems.length >= 4) {
    throw new Error("1・2日目の招待券は最大4人までです。");
  }

  inviteItems.push({ ticketId, data });
  renderInviteUI();
  setBanner(
    "ok",
    `${formatSlotLabel(selectedSlot)} に${inviteItems.length}人目を追加しました${nameSuffix}`
  );
}

async function commitInvite() {
  if (inviteItems.length === 0) {
    throw new Error("登録対象の招待券がありません。");
  }
  const count = inviteItems.length;
  const select = document.getElementById("invite-slot-select");
  const targetSlotCode = select?.value || inviteSlotCode || "D3_DAY3";
  const isDay3 = targetSlotCode === "D3_DAY3";

  await apiPost("/api/invite/commit", {
    slotCode: targetSlotCode,
    ticketIds: inviteItems.map((x) => x.ticketId),
  });

  playConfirmSound();
  releaseWorkMemory();
  setBanner(
    "ok",
    isDay3
      ? `3日目招待券を${count}枚登録しました`
      : `${formatSlotLabel(targetSlotCode)} で招待券を${count}人登録しました`
  );
}

window.addEventListener("error", (e) => {
  showErrorBanner(e.error || e.message, "スクリプトエラーが発生しました。");
});

window.addEventListener("unhandledrejection", (e) => {
  showErrorBanner(e.reason, "非同期エラーが発生しました。");
});

// イベント
document.getElementById("btn-reload-page").addEventListener("click", async () => {
  try {
    saveSessionState();
    stopAllListeners();
    releaseWorkMemory();
    releaseAdminManageMemory();
    await releaseScannerMemory();
    window.location.reload();
  } catch (err) {
    showErrorBanner(err, "更新に失敗しました。");
  }
});

document.getElementById("btn-back-role").addEventListener("click", () => {
  showRoleMenu().catch((err) => showErrorBanner(err, "戻る処理に失敗しました。"));
});

function bindFastKeypadButton(btn, onPress) {
  let pressed = false;
  let ignoreNextClick = false;

  const release = () => {
    if (!pressed) return;
    pressed = false;
    btn.classList.remove("is-pressed");
  };

  btn.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    pressed = true;
    ignoreNextClick = true;
    btn.classList.add("is-pressed");
    onPress();
    setTimeout(() => {
      ignoreNextClick = false;
    }, 350);
  });

  btn.addEventListener("pointerup", release);
  btn.addEventListener("pointercancel", release);
  btn.addEventListener("pointerleave", release);
  btn.addEventListener("lostpointercapture", release);

  btn.addEventListener("click", (e) => {
    e.preventDefault();
    if (ignoreNextClick) {
      ignoreNextClick = false;
      return;
    }
    onPress();
  });
}

document.querySelectorAll("[data-keypad]").forEach((btn) => {
  const digit = btn.dataset.keypad;
  bindFastKeypadButton(btn, () => handleKeypadDigit(digit));
});

const backspaceBtn = document.getElementById("btn-keypad-backspace");
if (backspaceBtn) {
  bindFastKeypadButton(backspaceBtn, handleKeypadBackspace);
}

window.addEventListener("keydown", (e) => {
  if (currentRole !== "admin" || adminUnlocked) return;
  if (/^[0-9]$/.test(e.key)) {
    handleKeypadDigit(e.key);
  } else if (e.key === "Backspace") {
    handleKeypadBackspace();
  }
});

document.querySelectorAll(".role-btn").forEach((btn) => {
  btn.addEventListener("click", () => selectRole(btn.dataset.role));
});

// 運営状況タブ：受付開始/終了・案内開始/終了
document.getElementById("btn-refresh-operation").addEventListener("click", () => {
  refreshOperationState()
    .then(() => setBanner("ok", "運営状況を更新しました"))
    .catch((err) => showErrorBanner(err, "運営状況の更新に失敗しました。"));
});

document.getElementById("btn-rec-start-d1").addEventListener("click", async () => {
  try {
    await updateDayReception(1, true);
  } catch (err) {
    showErrorBanner(err, "1日目の受付開始に失敗しました。");
  }
});

document.getElementById("btn-rec-end-d1").addEventListener("click", async () => {
  try {
    await updateDayReception(1, false);
  } catch (err) {
    showErrorBanner(err, "1日目の受付終了に失敗しました。");
  }
});

document.getElementById("btn-guide-start-d1").addEventListener("click", async () => {
  try {
    await updateDayGuideEnded(1, false);
  } catch (err) {
    showErrorBanner(err, "1日目の案内開始（終了解除）に失敗しました。");
  }
});

document.getElementById("btn-guide-end-d1").addEventListener("click", async () => {
  try {
    await updateDayGuideEnded(1, true);
  } catch (err) {
    showErrorBanner(err, "1日目の案内終了に失敗しました。");
  }
});

document.getElementById("btn-rec-start-d2").addEventListener("click", async () => {
  try {
    await updateDayReception(2, true);
  } catch (err) {
    showErrorBanner(err, "2日目の受付開始に失敗しました。");
  }
});

document.getElementById("btn-rec-end-d2").addEventListener("click", async () => {
  try {
    await updateDayReception(2, false);
  } catch (err) {
    showErrorBanner(err, "2日目の受付終了に失敗しました。");
  }
});

document.getElementById("btn-guide-start-d2").addEventListener("click", async () => {
  try {
    await updateDayGuideEnded(2, false);
  } catch (err) {
    showErrorBanner(err, "2日目の案内開始（終了解除）に失敗しました。");
  }
});

document.getElementById("btn-guide-end-d2").addEventListener("click", async () => {
  try {
    await updateDayGuideEnded(2, true);
  } catch (err) {
    showErrorBanner(err, "2日目の案内終了に失敗しました。");
  }
});

document.getElementById("btn-clear-work").addEventListener("click", () => {
  releaseWorkMemory();
  setBanner("idle", "通知なし");
});

bindSlideConfirm("slide-track", "slide-thumb", "slide-label", async () => {
  if (currentRole === "reception") await commitReception();
  else if (currentRole === "entry") await commitEntry({ forceLost: false });
  else if (currentRole === "reentry") await commitReentry({ forceLost: false });
  else throw new Error("現在のロールでは確定できません。");
});

bindSlideConfirm("lost-slide-track", "lost-slide-thumb", "lost-slide-label", async () => {
  if (currentRole === "entry") await commitEntry({ forceLost: true });
  else if (currentRole === "reentry") await commitReentry({ forceLost: true });
  else throw new Error("現在のロールでは紛失対応できません。");
});

bindSlideConfirm("admin-slide-track", "admin-slide-thumb", "admin-slide-label", async () => {
  if (adminManageMode === "merge") await mergeIntoSelectedGroup();
  else if (adminManageMode === "revert") await revertTicketToInvalid();
  else throw new Error("管理者操作モードが選択されていません。");
});

bindSlideConfirm("invite-slide-track", "invite-slide-thumb", "invite-slide-label", async () => {
  await commitInvite();
});

document.getElementById("invite-slot-select").addEventListener("change", (e) => {
  const nextSlot = e.target.value || "D3_DAY3";
  receptionItems.length = 0;
  receptionSlotCode = null;
  receptionSlotCache = null;
  scannedEntryTickets.length = 0;
  currentGroupDoc = null;
  inviteItems.length = 0;
  inviteSlotCode = nextSlot;
  renderInviteUI();
});

document.getElementById("btn-clear-invite").addEventListener("click", () => {
  releaseWorkMemory();
  setBanner("idle", "通知なし");
});

document.getElementById("btn-revert-single").addEventListener("click", () => {
  revertScope = "single";
  syncAdminManageView();
});

document.getElementById("btn-revert-group").addEventListener("click", () => {
  revertScope = "group";
  syncAdminManageView();
});

document.querySelectorAll("[data-admin-tab]").forEach((btn) => {
  btn.addEventListener("click", () => switchAdminTab(btn.dataset.adminTab));
});

document.getElementById("btn-cancel-manage").addEventListener("click", () => {
  resetAdminManageState();
  setBanner("idle", "通知なし");
});

document.getElementById("btn-slot-d1").addEventListener("click", () => {
  slotDayView = "day1";
  syncSlotDayViewButtons();
  saveSessionState();
  updateAdvanceGuidingButton();
  fetchAndRenderSlotsOnce().catch((err) => showErrorBanner(err, "時間枠の取得に失敗しました。"));
});

document.getElementById("btn-slot-d2").addEventListener("click", () => {
  slotDayView = "day2";
  syncSlotDayViewButtons();
  saveSessionState();
  updateAdvanceGuidingButton();
  fetchAndRenderSlotsOnce().catch((err) => showErrorBanner(err, "時間枠の取得に失敗しました。"));
});

document.getElementById("btn-advance-guiding").addEventListener("click", async () => {
  try {
    await advanceGuidingSlot();
  } catch (err) {
    showErrorBanner(err, "案内中の進行に失敗しました。");
  }
});

document.getElementById("btn-clear-guiding").addEventListener("click", async () => {
  try {
    await clearAllGuidingSlots();
  } catch (err) {
    showErrorBanner(err, "案内中の解除に失敗しました。");
  }
});

document.getElementById("admin-slot-list").addEventListener("click", async (e) => {
  try {
    const guideBtn = e.target.closest("[data-set-guiding]");
    if (guideBtn) {
      await setSingleGuidingSlot(guideBtn.dataset.setGuiding);
      return;
    }
    const downBtn = e.target.closest("[data-step-down]");
    if (downBtn) {
      stepGroupCountInput(downBtn.dataset.stepDown, -1);
      return;
    }
    const upBtn = e.target.closest("[data-step-up]");
    if (upBtn) {
      stepGroupCountInput(upBtn.dataset.stepUp, 1);
      return;
    }
    const saveBtn = e.target.closest("[data-save-group]");
    if (saveBtn) {
      await saveSlotGroupCount(saveBtn.dataset.saveGroup);
    }
  } catch (err) {
    showErrorBanner(err, "設定の保存に失敗しました。");
  }
});

document.getElementById("btn-refresh-stats").addEventListener("click", () => {
  fetchAndRenderStatsOnce()
    .then(() => setBanner("ok", "集計を更新しました"))
    .catch((err) => showErrorBanner(err, "集計の更新に失敗しました。"));
});

removeLegacyBannerElement();
layoutInviteControls();
lockViewportZoom();
restoreSessionState();