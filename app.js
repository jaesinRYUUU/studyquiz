/* ==========================================================================
   StudyQuiz Hub — Unified Local Hub & Offline Mobile PWA (Google Drive Sync)
   ========================================================================== */

(() => {
  "use strict";

  const STAGE_NAMES = {
    1: "1단계 기초 암기",
    2: "2단계 임상 증례",
    3: "3단계 서술·단답",
  };

  const TYPE_LABELS = {
    ox: "O/X",
    mcq_basic: "개념 객관식",
    cloze: "빈칸 채우기",
    clinical_mcq: "임상 증례 5지선다",
    short_answer: "단답형",
    essay: "서술형",
  };

  const STAGE_EXPORT_LABELS = {
    1: "1단계 - 기초 암기 및 개념 확인",
    2: "2단계 - 임상 증례형 (국시·임상 적용)",
    3: "3단계 - 서술 및 단답형 (백지 인출)",
  };

  const SRS_INTERVALS = [0, 1, 3, 7, 14, 30];
  const MAX_SAVED_SESSIONS = 5;
  const CLOUD_CFG_KEY = "sq_cloud_cfg_v1";
  const OBS_CFG_KEY = "sq_obsidian_cfg_v1";
  const UNIT_VIEW_KEY = "sq_unit_view_v1";

  function loadObsidianPrefs() {
    try {
      const parsed = JSON.parse(localStorage.getItem(OBS_CFG_KEY) || "null");
      if (parsed && typeof parsed === "object") {
        return {
          vaultRef: String(parsed.vaultRef || parsed.vaultName || "대학교"),
          vaultNorm: parsed.vaultNorm === "NFC" ? "NFC" : parsed.vaultNorm === "RAW" ? "RAW" : "NFD",
          fileNorm: parsed.fileNorm === "NFD" ? "NFD" : "NFC",
          includeExt: Boolean(parsed.includeExt),
        };
      }
    } catch (_) {}
    // Default matches macOS iCloud Obsidian vault: folder name is NFD, note paths inside are NFC, without .md
    return { vaultRef: "대학교", vaultNorm: "NFD", fileNorm: "NFC", includeExt: false };
  }

  function saveObsidianPrefs(prefs) {
    state.obsPrefs = prefs;
    try { localStorage.setItem(OBS_CFG_KEY, JSON.stringify(prefs)); } catch (_) {}
  }

  function buildObsidianUriWith(sourceNote, opts) {
    if (!sourceNote) return "#";
    let cleanPath = String(sourceNote).trim().replace(/^\/+/, "");
    if (opts.includeExt) {
      if (!cleanPath.toLowerCase().endsWith(".md")) cleanPath += ".md";
    } else if (cleanPath.toLowerCase().endsWith(".md")) {
      cleanPath = cleanPath.slice(0, -3);
    }
    const fNorm = opts.fileNorm === "NFD" ? "NFD" : "NFC";
    const encodedFile = encodeURIComponent(cleanPath.normalize(fNorm));

    if (opts.omitVault) {
      return `obsidian://open?file=${encodedFile}`;
    }

    let encodedVault;
    if (opts.vaultNorm === "RAW") {
      // Exact percent-encoded vault value extracted from iPhone Obsidian's own "Copy Obsidian URL"
      encodedVault = String(opts.vaultRef || "").trim();
    } else {
      const vNorm = opts.vaultNorm === "NFC" ? "NFC" : "NFD";
      encodedVault = encodeURIComponent(String(opts.vaultRef || "대학교").trim().normalize(vNorm));
    }
    return `obsidian://open?vault=${encodedVault}&file=${encodedFile}`;
  }

  function detectObsidianPrefsFromSampleUrl(sampleUrl) {
    const raw = String(sampleUrl || "").trim();
    const qIdx = raw.indexOf("?");
    if (!raw.startsWith("obsidian://") || qIdx === -1) {
      throw new Error("obsidian://open?vault=... 형식의 URL을 붙여넣어 주세요.");
    }
    const query = raw.slice(qIdx + 1);
    let rawVault = "";
    let rawFile = "";
    for (const part of query.split("&")) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      const k = part.slice(0, eq).toLowerCase();
      const v = part.slice(eq + 1);
      if (k === "vault") rawVault = v;
      if (k === "file") rawFile = v;
    }
    if (!rawVault) throw new Error("URL에 vault= 값이 없습니다. Obsidian 노트 우측 상단 ⋯ → 'Obsidian URL 복사'로 복사해 주세요.");
    let decodedFile = "";
    try { decodedFile = decodeURIComponent(rawFile); } catch (_) { decodedFile = rawFile; }
    const includeExt = /\.md($|#)/i.test(decodedFile);
    const fileNorm = decodedFile && decodedFile !== decodedFile.normalize("NFC") && decodedFile === decodedFile.normalize("NFD")
      ? "NFD"
      : "NFC";
    return {
      vaultRef: rawVault, // Keep exact raw percent-encoded bytes from iPhone Obsidian!
      vaultNorm: "RAW",
      fileNorm,
      includeExt,
    };
  }

  const isMobileDevice =
    /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  const isStandalonePwa =
    Boolean(window.navigator.standalone) ||
    window.matchMedia?.("(display-mode: standalone)")?.matches;

  const state = {
    runtimeMode: "local", // "local" | "cloud"
    cloudCfg: null,       // { apiUrl, token }
    localCloudInfo: null, // from local /api/cloud/status
    online: navigator.onLine,
    syncBusy: false,
    lastSyncAt: null,
    outboxCount: 0,
    cachedSetIds: new Set(),
    cachedMediaCount: 0,
    mediaUrlCache: {},    // filename -> data_url (cloud mode)
    offlineDownload: null, // { active, label, done, total }
    connectTab: "code",   // "code" | "manual"

    view: "dashboard", // dashboard | review | wrong | sync | quiz | summary
    vaultName: "대학교",
    vaultId: "",
    obsPrefs: null,
    sets: [],          // summaries
    setCache: {},      // set_id -> full set JSON
    progress: { version: 1, items: {}, sessions: { active: null, history: [] }, settings: {} },
    filterSubject: "ALL",
    searchQuery: "",
    unitViewMode: localStorage.getItem(UNIT_VIEW_KEY) || "compact", // "compact" | "detail"
    expandedUnitIds: new Set(),
    sessionsCollapsed: false,
    selectedSetIds: new Set(),
    composer: {
      stages: new Set([1, 2, 3]),
      status: "all",       // all | unseen | wrong | due | bookmarked
      section: "ALL",
      limit: 20,           // 10 | 15 | 20 | 30 | 0 (all)
      shuffle: false,
      mode: "study",       // study | exam
    },
    quiz: null,            // active session state
    timerHandle: null,
    navOpen: false,
    bankFilterSubject: "ALL",
    bankFilterStage: "ALL",
  };

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const ICONS = {
    check: `<svg class="btn-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`,
    x: `<svg class="btn-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
    chevronRight: `<svg class="btn-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>`,
    bookmark: `<svg class="btn-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>`,
    bookmarkFilled: `<svg class="btn-ico" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>`,
    external: `<svg class="btn-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`,
  };

  /* ---------- Utilities ---------- */
  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function normalizeText(str) {
    return String(str ?? "")
      .toLowerCase()
      .normalize("NFKC")
      .replace(/[\s\-_/().,·~:;'"`!?[\]{}]+/g, "")
      .trim();
  }

  function nowKstIso(dateObj = new Date()) {
    const kst = new Date(dateObj.getTime() + 9 * 3600 * 1000);
    return kst.toISOString().slice(0, 19) + "+09:00";
  }

  function makeOpId() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    return "op_" + Date.now() + "_" + Math.random().toString(36).slice(2, 10);
  }

  function makeSessionId() {
    return "sess_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6);
  }

  function countAnsweredInSession(answersObj) {
    if (!answersObj || typeof answersObj !== "object") return 0;
    let cnt = 0;
    for (const a of Object.values(answersObj)) {
      if (a && (a.result || (a.userAnswer !== undefined && a.userAnswer !== ""))) cnt++;
    }
    return cnt;
  }

  function mergeSavedSessionsLists(listA, listB, delIdsA, delIdsB) {
    const delIds = [...new Set([...(delIdsA || []), ...(delIdsB || [])].filter(Boolean).map(String))].slice(-40);
    const delSet = new Set(delIds);
    const byId = new Map();
    for (const s of [...(listA || []), ...(listB || [])]) {
      if (!s || typeof s !== "object" || !Array.isArray(s.items) || !s.items.length) continue;
      const id = String(s.id || "");
      if (!id || delSet.has(id)) continue;
      const prev = byId.get(id);
      const tsNew = String(s.updated_at || s.created_at || "");
      const tsPrev = String(prev?.updated_at || prev?.created_at || "");
      if (!prev || tsNew >= tsPrev) byId.set(id, s);
    }
    const merged = [...byId.values()]
      .sort((a, b) => String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || "")))
      .slice(0, MAX_SAVED_SESSIONS);
    return { saved_sessions: merged, deleted_session_ids: delIds };
  }

  function getSavedSessions() {
    if (!state.progress.settings) state.progress.settings = {};
    const list = Array.isArray(state.progress.settings.saved_sessions)
      ? state.progress.settings.saved_sessions.filter((s) => s && Array.isArray(s.items) && s.items.length)
      : [];
    const delSet = new Set((state.progress.settings.deleted_session_ids || []).map(String));

    // Migrate legacy single active session if not already in saved_sessions
    const legacy = state.progress.sessions?.active;
    if (legacy && Array.isArray(legacy.items) && legacy.items.length) {
      const lid = String(legacy.id || "sess_legacy_active");
      if (!delSet.has(lid) && !list.some((s) => s.id === lid)) {
        list.unshift({
          ...legacy,
          id: lid,
          answeredCount: legacy.answeredCount ?? countAnsweredInSession(legacy.answers),
          completed: Boolean(legacy.completed),
          updated_at: legacy.updated_at || nowKstIso(),
          created_at: legacy.created_at || legacy.updated_at || nowKstIso(),
        });
      }
    }
    return list
      .filter((s) => !delSet.has(String(s.id || "")))
      .sort((a, b) => String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || "")))
      .slice(0, MAX_SAVED_SESSIONS);
  }

  function mergeIncomingProgressSessions(remoteProg) {
    if (!remoteProg || typeof remoteProg !== "object") return remoteProg;
    const localSet = state.progress?.settings || {};
    const remSet = remoteProg.settings || {};
    const { saved_sessions, deleted_session_ids } = mergeSavedSessionsLists(
      localSet.saved_sessions,
      remSet.saved_sessions,
      localSet.deleted_session_ids,
      remSet.deleted_session_ids
    );
    remoteProg.settings = { ...remSet, saved_sessions, deleted_session_ids };
    return remoteProg;
  }

  function basename(pathStr) {
    const clean = String(pathStr ?? "").trim();
    if (!clean) return "";
    const parts = clean.split(/[\\/]/);
    return parts[parts.length - 1] || "";
  }

  function isDue(item) {
    if (!item || !item.srs || !item.srs.due_at) return false;
    return new Date(item.srs.due_at).getTime() <= Date.now();
  }

  function isWrongItem(item) {
    if (!item) return false;
    return item.last_result === "wrong" || item.last_result === "partial" || (item.wrong > 0 && item.streak < 2);
  }

  function itemKey(setId, qid) {
    return `${setId}::${qid}`;
  }

  function obsidianUri(sourceNote) {
    if (!sourceNote) return "#";
    const prefs = state.obsPrefs || loadObsidianPrefs();
    // Desktop local Mac hub uses exact resolved vaultId automatically
    if (!isMobileDevice && state.runtimeMode === "local" && state.vaultId) {
      return buildObsidianUriWith(sourceNote, {
        vaultRef: state.vaultId,
        vaultNorm: "RAW",
        fileNorm: "NFC",
        includeExt: false,
      });
    }
    return buildObsidianUriWith(sourceNote, prefs);
  }

  function mediaUrl(image, sourceNote) {
    if (state.runtimeMode === "cloud") {
      const fname = basename(image);
      return state.mediaUrlCache[fname] || "";
    }
    return `/api/media?file=${encodeURIComponent(image)}&note=${encodeURIComponent(sourceNote || "")}`;
  }

  function formatDuration(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function formatShortTime(isoStr) {
    if (!isoStr) return "아직 없음";
    try {
      const d = new Date(isoStr);
      if (isNaN(d.getTime())) return String(isoStr);
      const mm = String(d.getMonth() + 1).padStart(2, "0");
      const dd = String(d.getDate()).padStart(2, "0");
      const hh = String(d.getHours()).padStart(2, "0");
      const mi = String(d.getMinutes()).padStart(2, "0");
      return `${mm}/${dd} ${hh}:${mi}`;
    } catch (_) {
      return String(isoStr);
    }
  }

  function applyTheme(theme) {
    const t = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", t);
    localStorage.setItem("sq_theme", t);
    const meta = $("#themeColorMeta");
    if (meta) meta.setAttribute("content", t === "dark" ? "#131c19" : "#11302a");
  }

  function showToast(html, duration = 4200) {
    const stack = $("#toastStack");
    if (!stack) return;
    const el = document.createElement("div");
    el.className = "toast";
    el.innerHTML = html;
    stack.appendChild(el);
    setTimeout(() => el.remove(), duration);
  }

  /* ---------- Connect Code Encoder / Decoder ---------- */
  function decodeConnectCode(rawInput) {
    let s = String(rawInput ?? "").replace(/\s+/g, "").trim();
    if (!s) throw new Error("연결 코드를 입력하세요.");
    const hashIdx = s.indexOf("#connect=");
    if (hashIdx !== -1) {
      s = s.slice(hashIdx + "#connect=".length).split("&")[0];
    }
    const sqIdx = s.indexOf("SQ1:");
    if (sqIdx !== -1) {
      s = s.slice(sqIdx + 4);
    }
    const b64 = s.replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/=]/g, "");
    if (!b64) throw new Error("유효한 연결 코드가 아닙니다.");
    const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
    const bin = atob(b64 + pad);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const jsonStr = new TextDecoder("utf-8").decode(bytes);
    const obj = JSON.parse(jsonStr);
    const apiUrl = String(obj.u || obj.apiUrl || "").trim();
    const token = String(obj.t || obj.token || "").trim();
    if (!apiUrl.startsWith("https://") || !token) {
      throw new Error("올바른 연결 코드 형식이 아닙니다.");
    }
    return { apiUrl, token };
  }

  function encodeConnectCode(apiUrl, token) {
    const jsonStr = JSON.stringify({ u: apiUrl.trim(), t: token.trim() });
    const bytes = new TextEncoder().encode(jsonStr);
    let bin = "";
    bytes.forEach((b) => { bin += String.fromCharCode(b); });
    const b64 = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return "SQ1:" + b64;
  }

  function loadStoredCloudCfg() {
    try {
      const raw = localStorage.getItem(CLOUD_CFG_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (obj?.apiUrl && obj?.token) return { apiUrl: obj.apiUrl, token: obj.token };
    } catch (_) {}
    return null;
  }

  function saveStoredCloudCfg(cfg) {
    state.cloudCfg = cfg;
    if (cfg) localStorage.setItem(CLOUD_CFG_KEY, JSON.stringify(cfg));
    else localStorage.removeItem(CLOUD_CFG_KEY);
  }

  /* ---------- IndexedDB Offline Store ---------- */
  const idb = (() => {
    const DB_NAME = "StudyQuizPWA_v1";
    const DB_VER = 1;
    let dbPromise = null;

    function open() {
      if (dbPromise) return dbPromise;
      dbPromise = new Promise((resolve, reject) => {
        if (!window.indexedDB) {
          reject(new Error("IndexedDB not supported"));
          return;
        }
        const req = indexedDB.open(DB_NAME, DB_VER);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
          if (!db.objectStoreNames.contains("sets")) db.createObjectStore("sets", { keyPath: "set_id" });
          if (!db.objectStoreNames.contains("media")) db.createObjectStore("media", { keyPath: "filename" });
          if (!db.objectStoreNames.contains("outbox")) db.createObjectStore("outbox", { keyPath: "op_id" });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return dbPromise;
    }

    async function tx(storeName, mode, fn) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const t = db.transaction(storeName, mode);
        const store = t.objectStore(storeName);
        const req = fn(store);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }

    return {
      async getMeta(key) {
        try {
          const row = await tx("meta", "readonly", (s) => s.get(key));
          return row ? row.value : null;
        } catch (_) { return null; }
      },
      async setMeta(key, value) {
        try { await tx("meta", "readwrite", (s) => s.put({ key, value })); } catch (_) {}
      },
      async getSet(setId) {
        try { return await tx("sets", "readonly", (s) => s.get(setId)); } catch (_) { return null; }
      },
      async putSet(setId, sha256, data) {
        try { await tx("sets", "readwrite", (s) => s.put({ set_id: setId, sha256: sha256 || "", data })); } catch (_) {}
      },
      async listSetKeys() {
        try { return await tx("sets", "readonly", (s) => s.getAllKeys()); } catch (_) { return []; }
      },
      async getMedia(filename) {
        try { return await tx("media", "readonly", (s) => s.get(filename)); } catch (_) { return null; }
      },
      async putMedia(filename, mime, data_url) {
        try { await tx("media", "readwrite", (s) => s.put({ filename, mime, data_url })); } catch (_) {}
      },
      async listMediaKeys() {
        try { return await tx("media", "readonly", (s) => s.getAllKeys()); } catch (_) { return []; }
      },
      async addOutbox(op) {
        try { await tx("outbox", "readwrite", (s) => s.put(op)); } catch (_) {}
      },
      async listOutbox() {
        try {
          const all = await tx("outbox", "readonly", (s) => s.getAll());
          return (all || []).sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")));
        } catch (_) { return []; }
      },
      async deleteOutbox(opIds) {
        try {
          const db = await open();
          await new Promise((resolve, reject) => {
            const t = db.transaction("outbox", "readwrite");
            const s = t.objectStore("outbox");
            for (const id of opIds) s.delete(id);
            t.oncomplete = () => resolve();
            t.onerror = () => reject(t.error);
          });
        } catch (_) {}
      },
      async clearAll() {
        try {
          const db = await open();
          await new Promise((resolve, reject) => {
            const t = db.transaction(["meta", "sets", "media", "outbox"], "readwrite");
            t.objectStore("meta").clear();
            t.objectStore("sets").clear();
            t.objectStore("media").clear();
            t.objectStore("outbox").clear();
            t.oncomplete = () => resolve();
            t.onerror = () => reject(t.error);
          });
        } catch (_) {}
      },
    };
  })();

  /* ---------- Client-Side SRS (Mirrors serve_hub.py & Code.gs) ---------- */
  function computeNextSrsLocal(prevSrs, result, nowDate = new Date()) {
    const srs = {
      box: Number(prevSrs?.box || 0),
      interval_days: Number(prevSrs?.interval_days || 0),
      ease: Number(prevSrs?.ease || 2.5),
      due_at: prevSrs?.due_at || null,
    };
    let { box, ease } = srs;
    let interval = 0;
    let dueMs = nowDate.getTime();

    if (result === "wrong") {
      box = 0;
      interval = 0;
      ease = Math.max(1.3, Math.round((ease - 0.2) * 100) / 100);
      dueMs = nowDate.getTime();
    } else if (result === "partial") {
      box = Math.max(1, Math.min(box, 2));
      interval = 1;
      ease = Math.max(1.3, Math.round((ease - 0.1) * 100) / 100);
      dueMs = nowDate.getTime() + 86400000;
    } else {
      box = Math.min(SRS_INTERVALS.length - 1, box + 1);
      const baseDays = SRS_INTERVALS[box];
      interval = box >= 3 ? Math.max(1, Math.round(baseDays * (ease / 2.5))) : baseDays;
      ease = Math.min(3.0, Math.round((ease + 0.08) * 100) / 100);
      dueMs = nowDate.getTime() + interval * 86400000;
    }

    return {
      box,
      interval_days: interval,
      ease,
      due_at: nowKstIso(new Date(dueMs)),
    };
  }

  function ensureLocalProgressItem(key) {
    if (!state.progress.items) state.progress.items = {};
    if (!state.progress.items[key]) {
      state.progress.items[key] = {
        attempts: 0,
        correct: 0,
        partial: 0,
        wrong: 0,
        streak: 0,
        last_result: null,
        last_user_answer: null,
        last_reviewed_at: null,
        srs: null,
        bookmarked: false,
        note: "",
      };
    }
    return state.progress.items[key];
  }

  /* ---------- Transport Layer (Local Hub vs Google Drive Apps Script) ---------- */
  async function localGet(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function localPost(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function gasGet(action, params = {}, cfgOverride = null) {
    const cfg = cfgOverride || state.cloudCfg;
    if (!cfg?.apiUrl || !cfg?.token) throw new Error("Google Drive 연결이 설정되지 않았습니다.");
    const usp = new URLSearchParams({ action, token: cfg.token, ...params });
    const sep = cfg.apiUrl.includes("?") ? "&" : "?";
    const res = await fetch(`${cfg.apiUrl}${sep}${usp.toString()}`, { method: "GET", redirect: "follow" });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      throw new Error("Apps Script 응답이 JSON이 아닙니다. 웹앱 배포 권한('모든 사용자')을 확인하세요.");
    }
    if (!data.ok) throw new Error(data.error || `API 오류 (${action})`);
    return data;
  }

  async function gasPost(action, payload = {}, cfgOverride = null) {
    const cfg = cfgOverride || state.cloudCfg;
    if (!cfg?.apiUrl || !cfg?.token) throw new Error("Google Drive 연결이 설정되지 않았습니다.");
    // text/plain avoids CORS preflight OPTIONS on Google Apps Script!
    const res = await fetch(cfg.apiUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ token: cfg.token, action, ...payload }),
      redirect: "follow",
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      throw new Error("Apps Script POST 응답이 JSON이 아닙니다.");
    }
    if (!data.ok) throw new Error(data.error || `API 오류 (${action})`);
    return data;
  }

  let flushTimer = null;
  function scheduleOutboxFlush(delayMs = 1200) {
    if (state.runtimeMode !== "cloud" || !state.cloudCfg) return;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushOutbox({ silent: true });
    }, delayMs);
  }

  async function flushOutbox({ silent = false } = {}) {
    if (state.runtimeMode !== "cloud" || !state.cloudCfg || !navigator.onLine) {
      await refreshCacheMetrics();
      updateTopbarBadges();
      return { synced: 0 };
    }
    if (state.syncBusy) return { synced: 0 };

    const ops = await idb.listOutbox();
    state.outboxCount = ops.length;
    if (ops.length === 0) {
      updateTopbarBadges();
      return { synced: 0 };
    }

    state.syncBusy = true;
    updateTopbarBadges();
    try {
      const res = await gasPost("sync_ops", { ops });
      const acked = res.applied || ops.map((o) => o.op_id);
      await idb.deleteOutbox(acked);
      if (res.progress) {
        state.progress = mergeIncomingProgressSessions(res.progress);
        await idb.setMeta("progress", state.progress);
      }
      state.lastSyncAt = nowKstIso();
      await idb.setMeta("last_sync_at", state.lastSyncAt);
      await refreshCacheMetrics();
      if (!silent) showToast(`Google Drive 동기화 완료 (${acked.length}건 반영)`, 2400);
      return { synced: acked.length };
    } catch (err) {
      if (!silent) showToast(`동기화 보류 (오프라인 대기): ${esc(err.message)}`, 3600);
      return { synced: 0, error: err.message };
    } finally {
      state.syncBusy = false;
      updateTopbarBadges();
    }
  }

  async function refreshCacheMetrics() {
    if (state.runtimeMode !== "cloud") return;
    const [setKeys, mediaKeys, outbox] = await Promise.all([
      idb.listSetKeys(),
      idb.listMediaKeys(),
      idb.listOutbox(),
    ]);
    state.cachedSetIds = new Set(setKeys || []);
    state.cachedMediaCount = (mediaKeys || []).length;
    state.outboxCount = (outbox || []).length;
  }

  async function hydrateMediaForSet(sdata) {
    if (state.runtimeMode !== "cloud" || !sdata) return;
    const files = [...new Set((sdata.questions || []).map((q) => basename(q.image)).filter(Boolean))];
    const missing = [];
    for (const f of files) {
      if (state.mediaUrlCache[f]) continue;
      const cached = await idb.getMedia(f);
      if (cached?.data_url) {
        state.mediaUrlCache[f] = cached.data_url;
      } else {
        missing.push(f);
      }
    }
    if (missing.length > 0 && navigator.onLine && state.cloudCfg) {
      try {
        const res = await gasPost("media_batch", { files: missing });
        for (const [fname, obj] of Object.entries(res.media || {})) {
          if (obj?.data_url) {
            state.mediaUrlCache[fname] = obj.data_url;
            await idb.putMedia(fname, obj.mime || "image/png", obj.data_url);
          }
        }
        await refreshCacheMetrics();
      } catch (_) {}
    }
  }

  async function ensureQuestionImageLoaded(imageName) {
    if (state.runtimeMode !== "cloud" || !imageName) return;
    const fname = basename(imageName);
    if (!fname) return;
    if (state.mediaUrlCache[fname]) return state.mediaUrlCache[fname];

    const cached = await idb.getMedia(fname);
    if (cached?.data_url) {
      state.mediaUrlCache[fname] = cached.data_url;
      const imgEl = $("#questionImg");
      if (imgEl && !imgEl.getAttribute("src")) imgEl.src = cached.data_url;
      return cached.data_url;
    }

    if (navigator.onLine && state.cloudCfg) {
      try {
        const res = await gasGet("media", { file: fname });
        if (res.data_url) {
          state.mediaUrlCache[fname] = res.data_url;
          await idb.putMedia(fname, res.mime || "image/png", res.data_url);
          await refreshCacheMetrics();
          const imgEl = $("#questionImg");
          if (imgEl) imgEl.src = res.data_url;
          return res.data_url;
        }
      } catch (_) {}
    }
    return "";
  }

  async function downloadAllForOffline() {
    if (state.runtimeMode !== "cloud" || !state.cloudCfg) return;
    if (!navigator.onLine) {
      showToast("오프라인 상태입니다. 인터넷 연결 후 오프라인 전체 저장을 실행하세요.");
      return;
    }
    if (state.offlineDownload?.active) return;

    try {
      await flushOutbox({ silent: true });
      const boot = await gasGet("bootstrap");
      state.sets = boot.sets || [];
      state.vaultName = boot.vault_name || "대학교";
      if (boot.progress) {
        state.progress = boot.progress;
        await idb.setMeta("progress", boot.progress);
      }
      await idb.setMeta("sets_summary", state.sets);
      await idb.setMeta("vault_name", state.vaultName);

      // Determine which sets need download (missing or sha256 changed)
      const setsToFetch = [];
      for (const s of state.sets) {
        const cached = await idb.getSet(s.set_id);
        if (!cached || !cached.data || (s.sha256 && cached.sha256 !== s.sha256)) {
          setsToFetch.push(s);
        } else {
          state.setCache[s.set_id] = cached.data;
        }
      }

      // Collect all referenced media
      const existingMedia = new Set(await idb.listMediaKeys());
      const mediaNeeded = [];
      const seenMed = new Set();
      for (const s of state.sets) {
        for (const f of s.media_files || []) {
          const fname = basename(f);
          if (fname && !existingMedia.has(fname) && !seenMed.has(fname)) {
            seenMed.add(fname);
            mediaNeeded.push(fname);
          }
        }
      }

      const totalSteps = setsToFetch.length + mediaNeeded.length;
      if (totalSteps === 0) {
        state.lastSyncAt = nowKstIso();
        await idb.setMeta("last_sync_at", state.lastSyncAt);
        await refreshCacheMetrics();
        showToast("모든 문제 세트와 이미지가 이미 최신 상태로 오프라인 저장되어 있습니다!", 3000);
        render();
        return;
      }

      let done = 0;
      state.offlineDownload = { active: true, label: "문제 세트 다운로드 중...", done: 0, total: totalSteps };
      render();

      // Batch download sets (5 at a time)
      for (let i = 0; i < setsToFetch.length; i += 5) {
        const chunk = setsToFetch.slice(i, i + 5);
        const res = await gasPost("sets_batch", { set_ids: chunk.map((x) => x.set_id) });
        const shaById = Object.fromEntries(chunk.map((x) => [x.set_id, x.sha256 || ""]));
        for (const sdata of res.sets || []) {
          state.setCache[sdata.set_id] = sdata;
          await idb.putSet(sdata.set_id, shaById[sdata.set_id] || "", sdata);
          // Also pick up any media referenced inside set JSON if summary lacked media_files
          for (const q of sdata.questions || []) {
            const fname = basename(q.image);
            if (fname && !existingMedia.has(fname) && !seenMed.has(fname)) {
              seenMed.add(fname);
              mediaNeeded.push(fname);
              state.offlineDownload.total++;
            }
          }
        }
        done += chunk.length;
        state.offlineDownload.done = done;
        state.offlineDownload.label = `문제 세트 저장 중 (${Math.min(done, setsToFetch.length)}/${setsToFetch.length})`;
        render();
      }

      // Batch download media (3 at a time)
      for (let i = 0; i < mediaNeeded.length; i += 3) {
        const chunk = mediaNeeded.slice(i, i + 3);
        state.offlineDownload.label = `문제 이미지 저장 중 (${i + 1}~${Math.min(i + chunk.length, mediaNeeded.length)}/${mediaNeeded.length})`;
        render();
        const res = await gasPost("media_batch", { files: chunk });
        for (const [fname, obj] of Object.entries(res.media || {})) {
          if (obj?.data_url) {
            state.mediaUrlCache[fname] = obj.data_url;
            await idb.putMedia(fname, obj.mime || "image/png", obj.data_url);
          }
        }
        done += chunk.length;
        state.offlineDownload.done = done;
        render();
      }

      state.lastSyncAt = nowKstIso();
      await idb.setMeta("last_sync_at", state.lastSyncAt);
      await refreshCacheMetrics();
      state.offlineDownload = null;
      showToast(`오프라인 저장 완료! (총 ${state.sets.length}개 세트 · 이미지 ${state.cachedMediaCount}개 — 비행기 모드 풀이 가능)`, 4500);
      render();
    } catch (err) {
      state.offlineDownload = null;
      showToast(`오프라인 저장 중 오류: ${esc(err.message)}`, 4500);
      render();
    }
  }

  /* ---------- Unified Data Loaders & Mutations ---------- */
  async function loadAllData({ silent = false } = {}) {
    if (state.runtimeMode === "local") {
      const [setsRes, progRes, cloudRes] = await Promise.all([
        localGet("/api/sets"),
        localGet("/api/progress"),
        localGet("/api/cloud/status").catch(() => null),
      ]);
      state.sets = setsRes.sets || [];
      state.vaultName = setsRes.vault_name || "대학교";
      state.vaultId = setsRes.vault_id || "";
      state.progress = progRes;
      state.localCloudInfo = cloudRes;
      applyLoadedState();
      return;
    }

    // Cloud PWA Mode
    if (!state.cloudCfg) {
      state.view = "sync";
      updateTopbarBadges();
      render();
      return;
    }

    // 1) Instant render from IndexedDB cache first (0ms startup feel!)
    const [cachedSets, cachedProg, cachedVault, cachedSyncAt] = await Promise.all([
      idb.getMeta("sets_summary"),
      idb.getMeta("progress"),
      idb.getMeta("vault_name"),
      idb.getMeta("last_sync_at"),
    ]);
    if (Array.isArray(cachedSets) && cachedSets.length > 0) {
      state.sets = cachedSets;
    }
    if (cachedProg && typeof cachedProg === "object") {
      state.progress = cachedProg;
    }
    if (cachedVault) state.vaultName = cachedVault;
    if (cachedSyncAt) state.lastSyncAt = cachedSyncAt;
    await refreshCacheMetrics();

    if (state.sets.length > 0) {
      applyLoadedState();
    }

    // 2) If online, flush pending offline answers first, then pull fresh bootstrap
    if (!navigator.onLine) {
      updateTopbarBadges();
      if (state.sets.length === 0) render();
      return;
    }

    state.syncBusy = true;
    updateTopbarBadges();
    try {
      await flushOutbox({ silent: true });
      const boot = await gasGet("bootstrap");
      state.sets = boot.sets || [];
      state.vaultName = boot.vault_name || "대학교";
      state.vaultId = "";
      if (boot.progress) state.progress = mergeIncomingProgressSessions(boot.progress);
      state.lastSyncAt = nowKstIso();

      await Promise.all([
        idb.setMeta("sets_summary", state.sets),
        idb.setMeta("progress", state.progress),
        idb.setMeta("vault_name", state.vaultName),
        idb.setMeta("last_sync_at", state.lastSyncAt),
      ]);
      await refreshCacheMetrics();
      applyLoadedState();
      if (!silent && state.view === "sync") render();
    } catch (err) {
      if (state.sets.length === 0) {
        showToast(`Google Drive 연결 실패: ${esc(err.message)}`, 5000);
        state.view = "sync";
        render();
      } else if (!silent) {
        showToast(`오프라인 캐시로 표시 중 (${esc(err.message)})`, 3500);
      }
    } finally {
      state.syncBusy = false;
      updateTopbarBadges();
    }
  }

  function applyLoadedState() {
    const theme = state.progress.settings?.theme || localStorage.getItem("sq_theme") || "light";
    applyTheme(theme);

    const validIds = new Set(state.sets.map((s) => s.set_id));
    state.selectedSetIds = new Set([...state.selectedSetIds].filter((id) => validIds.has(id)));
    if (state.selectedSetIds.size === 0 && state.sets.length > 0) {
      state.selectedSetIds.add(state.sets[0].set_id);
    }
    updateTopbarBadges();
    render();
  }

  async function ensureSetsLoaded(setIds) {
    if (state.runtimeMode === "local") {
      const missing = setIds.filter((id) => !state.setCache[id]);
      if (missing.length > 0) {
        const res = await localPost("/api/sets/batch", { set_ids: missing });
        for (const s of res.sets || []) state.setCache[s.set_id] = s;
      }
      return setIds.map((id) => state.setCache[id]).filter(Boolean);
    }

    // Cloud Mode: memory -> IndexedDB -> Apps Script batch
    const summaryById = Object.fromEntries(state.sets.map((s) => [s.set_id, s]));
    const needRemote = [];
    for (const id of setIds) {
      if (state.setCache[id]) continue;
      const row = await idb.getSet(id);
      const expectedSha = summaryById[id]?.sha256 || "";
      if (row?.data && (!expectedSha || !navigator.onLine || row.sha256 === expectedSha)) {
        state.setCache[id] = row.data;
      } else {
        if (row?.data) state.setCache[id] = row.data; // fallback if remote fails
        needRemote.push(id);
      }
    }

    if (needRemote.length > 0 && navigator.onLine && state.cloudCfg) {
      try {
        const res = await gasPost("sets_batch", { set_ids: needRemote });
        for (const sdata of res.sets || []) {
          state.setCache[sdata.set_id] = sdata;
          await idb.putSet(sdata.set_id, summaryById[sdata.set_id]?.sha256 || "", sdata);
        }
        await refreshCacheMetrics();
      } catch (err) {
        if (needRemote.some((id) => !state.setCache[id])) {
          showToast(`오프라인 상태라 아직 내려받지 않은 세트를 열 수 없습니다. (동기화 탭에서 '오프라인 전체 저장'을 미리 실행해 두세요)`, 4800);
        }
      }
    }

    const loaded = setIds.map((id) => state.setCache[id]).filter(Boolean);
    // Hydrate referenced images from IndexedDB/network in background
    for (const s of loaded) hydrateMediaForSet(s);
    return loaded;
  }

  async function persistProgressAnswer(item, result, userAnswer, override = false) {
    if (state.runtimeMode === "local") {
      const res = await localPost("/api/progress/answer", {
        set_id: item.set_id,
        question_id: item.question.id,
        result,
        user_answer: userAnswer,
        override,
      });
      state.progress.items[res.key] = res.item;
      updateTopbarBadges();
      return;
    }

    // Cloud PWA Mode: 0ms instant local SRS update + IndexedDB Outbox!
    const nowDt = new Date();
    const nowIso = nowKstIso(nowDt);
    const key = itemKey(item.set_id, item.question.id);
    const rec = ensureLocalProgressItem(key);

    if (override && rec.attempts > 0 && ["correct", "partial", "wrong"].includes(rec.last_result)) {
      rec[rec.last_result] = Math.max(0, Number(rec[rec.last_result] || 0) - 1);
    } else {
      rec.attempts = Number(rec.attempts || 0) + 1;
    }
    rec[result] = Number(rec[result] || 0) + 1;
    rec.streak = result === "correct" ? Number(rec.streak || 0) + 1 : 0;
    rec.last_result = result;
    if (userAnswer !== undefined && userAnswer !== null) rec.last_user_answer = userAnswer;
    rec.last_reviewed_at = nowIso;
    rec.srs = computeNextSrsLocal(rec.srs, result, nowDt);

    await idb.setMeta("progress", state.progress);
    await idb.addOutbox({
      op_id: makeOpId(),
      type: "answer",
      created_at: nowIso,
      payload: {
        set_id: item.set_id,
        question_id: item.question.id,
        result,
        user_answer: userAnswer,
        override,
        reviewed_at: nowIso,
      },
    });
    state.outboxCount++;
    updateTopbarBadges();
    scheduleOutboxFlush(1500);
  }

  async function persistProgressBookmark({ set_id, question_id, bookmarked, note }) {
    if (state.runtimeMode === "local") {
      const payload = { set_id, question_id };
      if (bookmarked !== undefined) payload.bookmarked = bookmarked;
      if (note !== undefined) payload.note = note;
      const res = await localPost("/api/progress/bookmark", payload);
      state.progress.items[res.key] = res.item;
      return res.item;
    }

    const nowIso = nowKstIso();
    const key = itemKey(set_id, question_id);
    const rec = ensureLocalProgressItem(key);
    const payload = { set_id, question_id };
    if (bookmarked !== undefined) {
      rec.bookmarked = Boolean(bookmarked);
      rec.bookmark_updated_at = nowIso;
      payload.bookmarked = rec.bookmarked;
    }
    if (note !== undefined) {
      rec.note = String(note);
      rec.note_updated_at = nowIso;
      payload.note = rec.note;
    }

    await idb.setMeta("progress", state.progress);
    await idb.addOutbox({
      op_id: makeOpId(),
      type: "bookmark",
      created_at: nowIso,
      payload,
    });
    state.outboxCount++;
    updateTopbarBadges();
    scheduleOutboxFlush(1200);
    return rec;
  }

  async function persistProgressSession(payload) {
    if (state.runtimeMode === "local") {
      try { await localPost("/api/progress/session", payload); } catch (_) {}
      return;
    }

    const nowIso = nowKstIso();
    if (!state.progress.sessions) state.progress.sessions = { active: null, history: [] };
    if (!state.progress.settings) state.progress.settings = {};
    if ("active" in payload) {
      const act = payload.active ? { ...payload.active, updated_at: nowIso } : null;
      state.progress.sessions.active = act;
      payload = { ...payload, active: act };
    }
    if (payload.log_completed) {
      const entry = { ...payload.log_completed, completed_at: nowIso };
      state.progress.sessions.history = [entry, ...(state.progress.sessions.history || [])].slice(0, 100);
      payload = { ...payload, log_completed: entry };
    }
    if (payload.settings) {
      Object.assign(state.progress.settings, payload.settings);
    }

    await idb.setMeta("progress", state.progress);
    await idb.addOutbox({
      op_id: makeOpId(),
      type: "session",
      created_at: nowIso,
      payload,
    });
    state.outboxCount++;
    updateTopbarBadges();
    scheduleOutboxFlush(2500);
  }

  /* ---------- Topbar & Mobile Tabbar Badges ---------- */
  function updateTopbarBadges() {
    const items = state.progress.items || {};
    let dueCnt = 0;
    let wrongCnt = 0;
    const validKeys = new Set();
    for (const s of state.sets) {
      for (const qid of s.question_ids || []) validKeys.add(itemKey(s.set_id, qid));
    }
    for (const [k, info] of Object.entries(items)) {
      if (!validKeys.has(k)) continue;
      if (isDue(info)) dueCnt++;
      if (isWrongItem(info)) wrongCnt++;
    }

    const setBadge = (sel, val) => {
      const el = $(sel);
      if (!el) return;
      el.textContent = val > 99 ? "99+" : String(val);
      el.hidden = val === 0;
    };
    setBadge("#navDueBadge", dueCnt);
    setBadge("#mobDueBadge", dueCnt);
    setBadge("#navWrongBadge", wrongCnt);
    setBadge("#mobWrongBadge", wrongCnt);
    setBadge("#navSyncBadge", state.outboxCount);
    setBadge("#mobSyncBadge", state.outboxCount);

    const mobBar = $("#mobileTabbar");
    if (mobBar) {
      mobBar.hidden = state.view === "quiz";
    }

    const pill = $("#syncStatusPill");
    const pillTxt = $("#syncStatusText");
    if (pill && pillTxt) {
      pill.classList.remove("is-online", "is-offline", "is-pending", "is-syncing");
      if (state.runtimeMode === "cloud") {
        pill.hidden = false;
        if (!state.cloudCfg) {
          pill.classList.add("is-offline");
          pillTxt.textContent = "미연결";
        } else if (state.syncBusy || state.offlineDownload?.active) {
          pill.classList.add("is-syncing");
          pillTxt.textContent = "동기화 중";
        } else if (!state.online) {
          pill.classList.add("is-offline");
          pillTxt.textContent = state.outboxCount > 0 ? `오프라인(${state.outboxCount})` : "오프라인";
        } else if (state.outboxCount > 0) {
          pill.classList.add("is-pending");
          pillTxt.textContent = `대기 ${state.outboxCount}`;
        } else {
          pill.classList.add("is-online");
          pillTxt.textContent = "연결됨";
        }
      } else if (state.localCloudInfo?.configured) {
        pill.hidden = false;
        pill.classList.add(state.syncBusy ? "is-syncing" : "is-online");
        pillTxt.textContent = state.syncBusy ? "동기화 중" : "Drive 동기화";
      } else {
        pill.hidden = true;
      }
    }
  }

  /* ---------- Stats Helpers ---------- */
  function computeSetStats(setSummary) {
    const items = state.progress.items || {};
    const stageStats = {
      1: { total: 0, mastered: 0, attempted: 0, wrong: 0, due: 0 },
      2: { total: 0, mastered: 0, attempted: 0, wrong: 0, due: 0 },
      3: { total: 0, mastered: 0, attempted: 0, wrong: 0, due: 0 },
    };
    const qStages = setSummary.question_stages || {};
    for (const qid of setSummary.question_ids || []) {
      const st = qStages[qid] || 1;
      const bucket = stageStats[st];
      if (!bucket) continue;
      bucket.total++;
      const p = items[itemKey(setSummary.set_id, qid)];
      if (p && p.attempts > 0) {
        bucket.attempted++;
        if (p.last_result === "correct") bucket.mastered++;
        if (isWrongItem(p)) bucket.wrong++;
        if (isDue(p)) bucket.due++;
      }
    }
    const total = stageStats[1].total + stageStats[2].total + stageStats[3].total;
    const mastered = stageStats[1].mastered + stageStats[2].mastered + stageStats[3].mastered;
    const wrong = stageStats[1].wrong + stageStats[2].wrong + stageStats[3].wrong;
    const due = stageStats[1].due + stageStats[2].due + stageStats[3].due;
    return { stageStats, total, mastered, wrong, due };
  }

  /* ---------- Smart Local Grading ---------- */
  function gradeShortOrCloze(q, rawInput) {
    const input = String(rawInput ?? "").trim();
    if (!input) return { result: "wrong", detail: "답안을 입력하지 않았습니다." };
    const normInput = normalizeText(input);

    if (Array.isArray(q.require_all_terms) && q.require_all_terms.length > 0) {
      let matched = 0;
      const missingLabels = [];
      for (const group of q.require_all_terms) {
        const syns = String(group).split("|").map((s) => s.trim()).filter(Boolean);
        const hit = syns.some((syn) => {
          const ns = normalizeText(syn);
          return ns && (normInput.includes(ns) || normInput === ns);
        });
        if (hit) matched++;
        else missingLabels.push(syns[0]);
      }
      if (matched === q.require_all_terms.length) {
        return { result: "correct", detail: `필수 핵심어 ${matched}/${q.require_all_terms.length}개 모두 일치` };
      }
      if (matched > 0) {
        return {
          result: "partial",
          detail: `일부 일치 (${matched}/${q.require_all_terms.length}) — 누락: ${missingLabels.join(", ")}`,
        };
      }
      return { result: "wrong", detail: "일치하는 핵심 정답이 감지되지 않았습니다." };
    }

    const accepted = Array.isArray(q.accepted_answers) ? q.accepted_answers : [];
    const exactMatch = accepted.some((ans) => {
      const na = normalizeText(ans);
      return na && (normInput === na || (na.length >= 3 && normInput.includes(na)));
    });
    if (exactMatch) {
      return { result: "correct", detail: "정답 기준과 일치합니다." };
    }
    return { result: "wrong", detail: "등록된 정답 표현과 다릅니다. 의미상 맞으면 아래에서 '정답으로 인정'을 누를 수 있습니다." };
  }

  function detectEssayKeywords(q, rawInput) {
    const normInput = normalizeText(rawInput || "");
    const rawLower = String(rawInput || "").toLowerCase();
    return (q.required_keywords || []).map((kw) => {
      const hit = (kw.patterns || []).some((pat) => {
        const np = normalizeText(pat);
        return (np && normInput.includes(np)) || rawLower.includes(String(pat).toLowerCase());
      });
      return { label: kw.label, hit };
    });
  }

  /* ---------- Client-Side Obsidian Wrong Note Export (Cloud PWA Mode) ---------- */
  function formatCorrectAnswerText(q) {
    if (q.type === "ox") return q.answer ? "O (맞음)" : "X (틀림)";
    if (q.type === "mcq_basic" || q.type === "clinical_mcq") {
      const choices = q.choices || [];
      const idx = q.answer_index ?? 0;
      return choices[idx] !== undefined ? `${idx + 1}번. ${choices[idx]}` : String(idx + 1);
    }
    if (q.type === "cloze" || q.type === "short_answer") {
      return q.model_answer || (q.accepted_answers || []).slice(0, 4).join(" / ");
    }
    return q.model_answer || "";
  }

  function buildWrongNoteMarkdown(selectedTuples, docTitle, targetSubject) {
    const nowStr = nowKstIso().replace("T", " ").slice(0, 16);
    const lines = [
      "---",
      `title: ${docTitle}`,
      `subject: ${targetSubject}`,
      `exported_at: ${nowStr}`,
      `question_count: ${selectedTuples.length}`,
      "tags: [오답노트, 퀴즈복습]",
      "---",
      "",
      `# ${docTitle}`,
      "",
      "> [!NOTE] 오답노트 요약",
      `> - 생성 시각: ${nowStr}`,
      `> - 수록 문항: 총 ${selectedTuples.length}문항`,
      "",
    ];

    const sorted = [...selectedTuples].sort((a, b) => {
      if ((a.q.stage || 9) !== (b.q.stage || 9)) return (a.q.stage || 9) - (b.q.stage || 9);
      return (b.pinfo?.wrong || 0) - (a.pinfo?.wrong || 0);
    });

    for (const stage of [1, 2, 3]) {
      const group = sorted.filter((t) => t.q.stage === stage);
      if (!group.length) continue;
      lines.push(`## ${STAGE_EXPORT_LABELS[stage]}`, "");

      group.forEach(({ sdata, q, pinfo }, i) => {
        const qtypeLabel = TYPE_LABELS[q.type] || q.type;
        const wrongCnt = pinfo?.wrong || 0;
        const attempts = pinfo?.attempts || 0;
        const bmMark = pinfo?.bookmarked ? " / 북마크" : "";
        const noExt = (sdata.source_note || "").replace(/\.md$/, "");
        const stemName = noExt.split("/").pop() || sdata.title;
        const secClean = (q.source_section || "").replace(/[[\]|]/g, "-");
        const wiki = secClean ? `[[${noExt}#${secClean}|${stemName} > ${secClean}]]` : `[[${noExt}|${stemName}]]`;

        lines.push(`### ${i + 1}. [${qtypeLabel}] ${q.source_section || ""}`);
        lines.push(`- ==**출처**==: ${wiki} (오답 ${wrongCnt}회 / 시도 ${attempts}회${bmMark})`);
        if (q.tags?.length) lines.push(`- ==**키워드**==: ${q.tags.join(", ")}`);
        lines.push("");

        if (q.image) {
          lines.push(`![[${basename(q.image)}]]`);
          if (q.image_caption) lines.push(`*${q.image_caption}*`);
          lines.push("");
        }

        lines.push((q.stem || "").trim(), "");

        if (q.choices?.length) {
          q.choices.forEach((ch, ci) => lines.push(`${ci + 1}. ${ch}`));
          lines.push("");
        }

        if (pinfo?.last_user_answer !== undefined && pinfo?.last_user_answer !== null && pinfo?.last_user_answer !== "") {
          lines.push(`- ==**내 마지막 답안**==: ${pinfo.last_user_answer}`);
        }

        const ansText = formatCorrectAnswerText(q);
        if (q.type === "essay") {
          lines.push("", "> [!TIP] 모범 답안 및 채점 포인트");
          ansText.split("\n").forEach((l) => lines.push(`> ${l}`));
          if (q.rubric?.length) {
            lines.push(">", "> **필수 채점 체크리스트**");
            q.rubric.forEach((r) => lines.push(`> - ${r}`));
          }
        } else {
          lines.push(`- ==**정답**==: ${ansText}`);
        }

        const expl = q.explanation || {};
        lines.push("", "> [!WARNING] 핵심 해설 및 오답 정리");
        if (expl.core_rationale) lines.push(`> - **핵심 근거**: ${expl.core_rationale}`);
        if (expl.source_quote) lines.push(`> - **정리본 원문**: ${expl.source_quote}`);
        if (expl.choice_rationales?.length) {
          lines.push("> - **선지별 감별 해설**:");
          expl.choice_rationales.forEach((cr, ci) => lines.push(`>   - ${ci + 1}번: ${cr}`));
        }
        if (expl.extra_note) lines.push(`> - **[정리본 외 보강]**: ${expl.extra_note}`);

        if (pinfo?.note) {
          lines.push("", "> [!NOTE] 내 학습 메모");
          String(pinfo.note).split("\n").forEach((nl) => lines.push(`> ${nl}`));
        }
        lines.push("", "---", "");
      });
    }

    return lines.join("\n").trimEnd() + "\n";
  }

  async function exportWrongNotes(params) {
    if (state.runtimeMode === "local") {
      try {
        const res = await localPost("/api/export-wrong", params);
        showToast(
          `<strong>오답노트 ${res.count}문항 저장 완료</strong>` +
          `<span>${esc(res.rel_path)}</span>` +
          `<a href="${esc(res.obsidian_uri)}">Obsidian에서 바로 열기 →</a>`,
          7000
        );
      } catch (err) {
        showToast(`내보내기 실패: ${esc(err.message)}`);
      }
      return;
    }

    // Cloud PWA Mode: generate exact Obsidian .md client-side & share/download
    try {
      const targetIds = params.set_id ? [params.set_id] : state.sets.map((s) => s.set_id);
      const loaded = await ensureSetsLoaded(targetIds);
      const explicit = params.item_keys ? new Set(params.item_keys) : null;
      const items = state.progress.items || {};
      const selected = [];

      for (const sdata of loaded) {
        if (params.subject && sdata.subject !== params.subject) continue;
        for (const q of sdata.questions || []) {
          const k = itemKey(sdata.set_id, q.id);
          const p = items[k] || {};
          if (explicit) {
            if (!explicit.has(k)) continue;
          } else {
            const wrong = p.last_result === "wrong" || (p.wrong || 0) > 0;
            const partial = params.include_partial !== false && p.last_result === "partial";
            const bm = Boolean(params.include_bookmarked && p.bookmarked);
            if (!(wrong || partial || bm)) continue;
          }
          selected.push({ sdata, q, pinfo: p });
        }
      }

      if (selected.length === 0) {
        showToast("내보낼 오답 또는 북마크 문항이 없습니다.");
        return;
      }

      const firstSet = params.set_id ? loaded.find((s) => s.set_id === params.set_id) : null;
      const targetSubject = firstSet?.subject || params.subject || "통합";
      const docTitle = params.title || (firstSet ? `${firstSet.title} 오답노트` : `${targetSubject} 오답노트`);
      const fileName = `${docTitle.replace(/[\\/:*?"<>|]+/g, "_")}.md`;
      const md = buildWrongNoteMarkdown(selected, docTitle, targetSubject);
      const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
      const file = new File([blob], fileName, { type: "text/markdown" });

      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: docTitle });
        showToast(`오답노트 ${selected.length}문항 공유 완료 (iCloud 대학교/오답노트에 저장할 수 있습니다)`, 5000);
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = fileName;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
        showToast(`오답노트 ${selected.length}문항(.md)을 다운로드했습니다.`, 4500);
      }
    } catch (err) {
      if (err.name !== "AbortError") {
        showToast(`내보내기 실패: ${esc(err.message)}`);
      }
    }
  }

  /* ---------- Session Launch & Persistence ---------- */
  async function startSessionFromOptions({ setIds, stages, status, section, limit, shuffle, mode, title }) {
    const loadedSets = await ensureSetsLoaded(setIds);
    const items = state.progress.items || {};
    let pool = [];

    for (const sdata of loadedSets) {
      for (const q of sdata.questions || []) {
        if (!stages.has(q.stage)) continue;
        if (section && section !== "ALL" && q.source_section !== section) continue;

        const p = items[itemKey(sdata.set_id, q.id)];
        if (status === "unseen" && p && p.attempts > 0) continue;
        if (status === "wrong" && !isWrongItem(p)) continue;
        if (status === "due" && !isDue(p)) continue;
        if (status === "bookmarked" && !(p && p.bookmarked)) continue;

        pool.push({
          set_id: sdata.set_id,
          set_title: sdata.title,
          subject: sdata.subject,
          source_note: sdata.source_note,
          question: q,
        });
      }
    }

    if (pool.length === 0) {
      showToast("선택한 필터 조건에 해당하는 문항이 없습니다. 필터를 조정해 보세요.");
      return;
    }

    if (shuffle) {
      for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
    }

    if (limit > 0 && pool.length > limit) {
      pool = pool.slice(0, limit);
    }

    beginQuizSession({
      id: makeSessionId(),
      title: title || (loadedSets.length === 1 ? loadedSets[0].title : `${loadedSets.length}개 단원 통합 학습`),
      mode,
      items: pool,
      index: 0,
      elapsedSec: 0,
      answers: {},
      examSubmitted: false,
      completed: false,
      created_at: nowKstIso(),
    });
  }

  function beginQuizSession(sessionObj) {
    stopTimer();
    if (!sessionObj.id) sessionObj.id = makeSessionId();
    if (!sessionObj.created_at) sessionObj.created_at = nowKstIso();
    state.quiz = sessionObj;
    state.view = "quiz";
    state.navOpen = false;
    startTimer();
    persistActiveSession();
    updateTopbarBadges();
    render();
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function startTimer() {
    stopTimer();
    state.timerHandle = setInterval(() => {
      if (state.view === "quiz" && state.quiz && !state.quiz.examSubmitted) {
        state.quiz.elapsedSec++;
        const el = $("#quizTimer");
        if (el) el.textContent = formatDuration(state.quiz.elapsedSec);
      }
    }, 1000);
  }

  function stopTimer() {
    if (state.timerHandle) {
      clearInterval(state.timerHandle);
      state.timerHandle = null;
    }
  }

  function buildCompactSession(quizObj, { markCompleted = false } = {}) {
    const nowIso = nowKstIso();
    const id = quizObj.id || makeSessionId();
    quizObj.id = id;
    return {
      id,
      title: quizObj.title,
      mode: quizObj.mode,
      index: quizObj.index,
      elapsedSec: quizObj.elapsedSec || 0,
      examSubmitted: Boolean(quizObj.examSubmitted),
      completed: Boolean(markCompleted || quizObj.completed),
      answeredCount: countAnsweredInSession(quizObj.answers),
      created_at: quizObj.created_at || nowIso,
      updated_at: nowIso,
      items: quizObj.items.map((it) => ({ set_id: it.set_id, question_id: it.question.id })),
      answers: quizObj.answers || {},
    };
  }

  function upsertIntoSavedSessions(compact) {
    if (!state.progress.settings) state.progress.settings = {};
    const existing = getSavedSessions().filter((s) => s.id !== compact.id);
    const updated = [compact, ...existing].slice(0, MAX_SAVED_SESSIONS);
    const delIds = (state.progress.settings.deleted_session_ids || []).filter((id) => id !== compact.id);
    state.progress.settings.saved_sessions = updated;
    state.progress.settings.deleted_session_ids = delIds;
    return { saved_sessions: updated, deleted_session_ids: delIds };
  }

  async function persistActiveSession() {
    if (!state.quiz) return;
    const compact = buildCompactSession(state.quiz);
    const { saved_sessions, deleted_session_ids } = upsertIntoSavedSessions(compact);
    state.progress.sessions.active = compact;
    await persistProgressSession({
      active: compact,
      settings: { saved_sessions, deleted_session_ids },
    });
  }

  async function deleteSavedSession(sessionId) {
    if (!state.progress.settings) state.progress.settings = {};
    const nextList = getSavedSessions().filter((s) => s.id !== sessionId);
    const delIds = [...new Set([...(state.progress.settings.deleted_session_ids || []), String(sessionId)])].slice(-40);
    state.progress.settings.saved_sessions = nextList;
    state.progress.settings.deleted_session_ids = delIds;

    let nextActive = state.progress.sessions?.active || null;
    if (nextActive && String(nextActive.id || "sess_legacy_active") === String(sessionId)) {
      nextActive = nextList.find((s) => !s.completed) || null;
      state.progress.sessions.active = nextActive;
    }
    await persistProgressSession({
      active: nextActive,
      settings: { saved_sessions: nextList, deleted_session_ids: delIds },
    });
    if (state.runtimeMode === "cloud") flushOutbox({ silent: true });
    render();
  }

  async function resumeSavedSession(sessionId = null, { restart = false } = {}) {
    const list = getSavedSessions();
    const saved = sessionId
      ? list.find((s) => s.id === sessionId)
      : (list[0] || state.progress.sessions?.active);
    if (!saved || !saved.items?.length) return;

    const setIds = [...new Set(saved.items.map((it) => it.set_id))];
    await ensureSetsLoaded(setIds);
    const hydrated = [];
    for (const ref of saved.items) {
      const sdata = state.setCache[ref.set_id];
      if (!sdata) continue;
      const q = (sdata.questions || []).find((x) => x.id === ref.question_id);
      if (!q) continue;
      hydrated.push({
        set_id: sdata.set_id,
        set_title: sdata.title,
        subject: sdata.subject,
        source_note: sdata.source_note,
        question: q,
      });
    }
    if (!hydrated.length) {
      showToast("저장된 세션 문항을 찾을 수 없습니다.");
      return;
    }
    beginQuizSession({
      id: saved.id || makeSessionId(),
      title: saved.title || "이어 풀기",
      mode: saved.mode || "study",
      items: hydrated,
      index: restart ? 0 : Math.min(saved.index || 0, hydrated.length - 1),
      elapsedSec: restart ? 0 : (saved.elapsedSec || 0),
      answers: restart ? {} : JSON.parse(JSON.stringify(saved.answers || {})),
      examSubmitted: restart ? false : Boolean(saved.examSubmitted),
      completed: restart ? false : Boolean(saved.completed),
      created_at: saved.created_at || nowKstIso(),
    });
  }

  /* ---------- Views ---------- */
  function render() {
    $$(".nav-tab, .mob-tab").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.view === state.view);
    });
    updateTopbarBadges();

    const main = $("#mainContent");
    if (state.runtimeMode === "cloud" && !state.cloudCfg) {
      renderSyncView(main);
      return;
    }
    if (state.view === "dashboard") renderDashboard(main);
    else if (state.view === "review") renderBankView(main, "review");
    else if (state.view === "wrong") renderBankView(main, "wrong");
    else if (state.view === "sync") renderSyncView(main);
    else if (state.view === "quiz") renderQuizView(main);
    else if (state.view === "summary") renderSummaryView(main);
  }

  /* ----- Sync & Cloud Connection View ----- */
  function renderSyncView(root) {
    if (state.runtimeMode === "local") {
      const info = state.localCloudInfo;
      root.innerHTML = `
        <div class="sync-shell">
          <div class="setup-card">
            <h2>Google Drive 동기화 (맥북 로컬 허브)</h2>
            <p class="setup-sub">맥북의 문제 세트·이미지·풀이 기록을 내 Google Drive와 양방향 동기화해 아이폰 PWA 앱에서 그대로 풀 수 있습니다.</p>
            ${info?.configured ? `
              <div class="kv-grid">
                <div class="kv-box">
                  <span class="kv-label">연결 상태</span>
                  <span class="kv-val" style="color:var(--correct)">연결됨</span>
                </div>
                <div class="kv-box">
                  <span class="kv-label">아이폰 PWA 주소</span>
                  <span class="kv-val" style="font-size:13px;word-break:break-all;">${esc(info.pwa_url || "(미설정)")}</span>
                </div>
              </div>
              <div style="display:flex;gap:10px;flex-wrap:wrap;">
                <button id="localCloudSyncBtn" class="btn btn-primary" type="button" ${state.syncBusy ? "disabled" : ""}>
                  ${state.syncBusy ? "Google Drive 동기화 중..." : "지금 Google Drive 양방향 동기화"}
                </button>
                ${info.folder_url ? `<a class="btn btn-outline" href="${esc(info.folder_url)}" target="_blank" rel="noopener">Google Drive 폴더 열기 ↗</a>` : ""}
              </div>
            ` : `
              <div class="ios-tip-banner">
                아직 Google Drive Apps Script 연결이 설정되지 않았습니다.<br/>
                터미널(또는 Antigravity)에서 <code>sync_gdrive.py configure</code>를 한 번 실행하면 이곳에서 원클릭 동기화를 사용할 수 있습니다.
              </div>
            `}
          </div>
        </div>
      `;

      $("#localCloudSyncBtn", root)?.addEventListener("click", async () => {
        state.syncBusy = true;
        updateTopbarBadges();
        render();
        try {
          const res = await localPost("/api/cloud/sync", {});
          showToast(
            `Google Drive 동기화 완료! (세트 업로드 ${res.sets_uploaded?.length || 0}건 · 이미지 ${res.media_uploaded?.length || 0}건)`,
            4500
          );
          await loadAllData({ silent: true });
        } catch (err) {
          showToast(`동기화 실패: ${esc(err.message)}`, 5000);
        } finally {
          state.syncBusy = false;
          updateTopbarBadges();
          render();
        }
      });
      return;
    }

    // Cloud PWA Mode — Not Connected Yet
    if (!state.cloudCfg) {
      root.innerHTML = `
        <div class="setup-shell">
          <div class="setup-card">
            <h2>Google Drive 연결</h2>
            <p class="setup-sub">이 앱은 문제 데이터가 없는 빈 껍데기 PWA입니다. 본인 Google Drive의 Apps Script 연결 코드를 한 번 입력하면 모든 문제·이미지·SRS 기록이 안전하게 동기화됩니다.</p>

            ${isMobileDevice && !isStandalonePwa ? `
              <div class="ios-tip-banner">
                <strong>아이폰 홈 화면 앱 안내</strong><br/>
                Safari 하단 <strong>공유 버튼 → "홈 화면에 추가"</strong>를 먼저 누른 뒤, 홈 화면에 생긴 <strong>StudyQuiz 아이콘</strong>을 열어서 연결 코드를 붙여넣으세요.<br/>
                <span style="font-size:12.5px;color:var(--ink-2);">(iOS는 Safari 탭과 홈 화면 앱의 저장소가 분리되어 있습니다.)</span>
              </div>
            ` : ""}

            <div class="connect-tabs">
              <button class="connect-tab ${state.connectTab === "code" ? "is-active" : ""}" data-ctab="code" type="button">연결 코드 붙여넣기 (추천)</button>
              <button class="connect-tab ${state.connectTab === "manual" ? "is-active" : ""}" data-ctab="manual" type="button">URL · 토큰 직접 입력</button>
            </div>

            ${state.connectTab === "code" ? `
              <div class="field-group">
                <label class="form-label" for="connectCodeInput">맥북에서 복사한 연결 코드 (<code>SQ1:...</code>)</label>
                <textarea id="connectCodeInput" class="field-textarea" placeholder="SQ1:eyJ1IjoiaHR0cHM6Ly9zY3JpcHQuZ29vZ2xlLmNvbS8uLi4ifQ"></textarea>
              </div>
            ` : `
              <div class="field-group">
                <label class="form-label" for="apiUrlInput">Google Apps Script 웹 앱 URL</label>
                <input id="apiUrlInput" class="field-input" type="url" placeholder="https://script.google.com/macros/s/.../exec" autocomplete="off" />
              </div>
              <div class="field-group">
                <label class="form-label" for="apiTokenInput">비밀 API 토큰</label>
                <input id="apiTokenInput" class="field-input" type="password" placeholder="sq_..." autocomplete="off" />
              </div>
            `}

            <button id="connectSubmitBtn" class="btn btn-primary btn-block" type="button">연결 테스트 및 시작하기</button>
          </div>
        </div>
      `;

      $$("[data-ctab]", root).forEach((b) =>
        b.addEventListener("click", () => {
          state.connectTab = b.dataset.ctab;
          render();
        })
      );

      $("#connectSubmitBtn", root)?.addEventListener("click", async () => {
        const btn = $("#connectSubmitBtn", root);
        try {
          let cfg;
          if (state.connectTab === "code") {
            cfg = decodeConnectCode($("#connectCodeInput", root)?.value || "");
          } else {
            const apiUrl = ($("#apiUrlInput", root)?.value || "").trim();
            const token = ($("#apiTokenInput", root)?.value || "").trim();
            if (!apiUrl.startsWith("https://") || !token) {
              throw new Error("웹 앱 URL(https://...)과 비밀 토큰을 모두 입력하세요.");
            }
            cfg = { apiUrl, token };
          }
          btn.disabled = true;
          btn.textContent = "Google Drive 연결 확인 중...";
          await gasGet("health", {}, cfg);
          saveStoredCloudCfg(cfg);
          showToast("Google Drive 연결 완료! 문제 목록을 불러옵니다.", 3200);
          state.view = "dashboard";
          await loadAllData({ silent: true });
        } catch (err) {
          btn.disabled = false;
          btn.textContent = "연결 테스트 및 시작하기";
          showToast(`연결 실패: ${esc(err.message)}`, 5000);
        }
      });
      return;
    }

    // Cloud PWA Mode — Connected Dashboard
    const totalSets = state.sets.length;
    const cachedSetsCnt = state.sets.filter((s) => state.cachedSetIds.has(s.set_id)).length;
    const dl = state.offlineDownload;
    const dlPct = dl && dl.total ? Math.round((dl.done / dl.total) * 100) : 0;

    root.innerHTML = `
      <div class="sync-shell">
        <div class="setup-card">
          <h2>Google Drive 동기화 & 오프라인 저장</h2>
          <p class="setup-sub">문제와 풀이 기록은 모두 내 Google Drive(<code>StudyQuiz</code> 폴더)에 저장되며, 오프라인으로 내려받으면 비행기 모드에서도 풀 수 있습니다.</p>

          <div class="kv-grid">
            <div class="kv-box">
              <span class="kv-label">네트워크 상태</span>
              <span class="kv-val" style="color:${state.online ? "var(--correct)" : "var(--wrong)"}">
                ${state.online ? "온라인 (Google Drive 연결됨)" : "오프라인 모드"}
              </span>
            </div>
            <div class="kv-box">
              <span class="kv-label">마지막 동기화</span>
              <span class="kv-val tabular">${esc(formatShortTime(state.lastSyncAt))}</span>
            </div>
            <div class="kv-box">
              <span class="kv-label">오프라인 저장된 단원</span>
              <span class="kv-val tabular">${cachedSetsCnt} / ${totalSets}개 단원 · 이미지 ${state.cachedMediaCount}개</span>
            </div>
            <div class="kv-box">
              <span class="kv-label">업로드 대기 기록</span>
              <span class="kv-val tabular" style="color:${state.outboxCount > 0 ? "var(--partial)" : "var(--ink)"}">
                ${state.outboxCount}건
              </span>
            </div>
          </div>

          <div style="display:flex;flex-direction:column;gap:10px;">
            <button id="syncNowBtn" class="btn btn-primary btn-block" type="button" ${state.syncBusy || dl?.active ? "disabled" : ""}>
              ${state.syncBusy ? "동기화 중..." : "지금 Google Drive 동기화 (새 문제·기록 반영)"}
            </button>
            <button id="offlinePackBtn" class="btn btn-subtle btn-block" type="button" ${dl?.active ? "disabled" : ""}>
              ${dl?.active ? "오프라인 저장 진행 중..." : "오프라인 전체 다운로드 (지하철·비행기 모드용)"}
            </button>
          </div>

          ${dl?.active ? `
            <div class="offline-progress">
              <div class="offline-progress-label">
                <span>${esc(dl.label)}</span>
                <span class="tabular">${dlPct}%</span>
              </div>
              <div class="progress-track"><div class="progress-fill" style="width:${dlPct}%;background:var(--primary)"></div></div>
            </div>
          ` : ""}
        </div>

        <div class="setup-card">
          <h3>Obsidian 원문 링크 설정 (아이폰 100% 맞춤)</h3>
          <p class="setup-sub" style="margin-bottom:10px;">
            아이폰 Obsidian 앱에서 아무 노트나 열고 <strong>⋯ → Obsidian URL 복사</strong>를 누른 뒤 아래에 한 번 붙여넣으면, 아이폰 전용 볼트 ID·인코딩을 자동으로 추출해 100% 정확하게 열립니다.
          </p>
          ${(() => {
            const op = state.obsPrefs || loadObsidianPrefs();
            const sampleNote = state.sets[0]?.source_note || "PSY/통합/30. 해리장애.md";
            let displayVault = op.vaultRef;
            if (op.vaultNorm === "RAW") {
              try { displayVault = decodeURIComponent(op.vaultRef) + " (자동감지)"; } catch (_) {}
            }
            const t1 = buildObsidianUriWith(sampleNote, { vaultRef: "대학교", vaultNorm: "NFD", fileNorm: "NFC", includeExt: false });
            const t2 = buildObsidianUriWith(sampleNote, { vaultRef: "대학교", vaultNorm: "NFD", fileNorm: "NFC", includeExt: true });
            const t3 = buildObsidianUriWith(sampleNote, { vaultRef: "대학교", vaultNorm: "NFC", fileNorm: "NFC", includeExt: false });
            const t4 = buildObsidianUriWith(sampleNote, { vaultRef: "대학교", vaultNorm: "NFD", fileNorm: "NFD", includeExt: false });
            return `
              <div class="field-group">
                <label class="form-label" for="obsSampleUrlInput">방법 A (가장 확실) · 아이폰 Obsidian URL 붙여넣기</label>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  <input id="obsSampleUrlInput" class="field-input" style="flex:1;min-width:180px;" type="url" placeholder="obsidian://open?vault=...&file=..." autocomplete="off" />
                  <button id="detectObsUrlBtn" class="btn btn-primary btn-sm" type="button">자동 인식 저장</button>
                </div>
              </div>

              <div class="kv-box" style="margin-bottom:12px;">
                <span class="kv-label">현재 적용 중인 방식</span>
                <span class="kv-val" style="font-size:13px;">볼트: ${esc(displayVault)} · 볼트=${esc(op.vaultNorm)} / 파일=${esc(op.fileNorm)} / ${op.includeExt ? ".md 포함" : ".md 생략"}</span>
              </div>

              <div class="field-group" style="margin-bottom:10px;">
                <span class="form-label">방법 B · 바로 눌러서 열리는 조합 확인 (Obsidian 앱을 백그라운드에 띄워둔 채 테스트)</span>
                <div style="display:flex;flex-direction:column;gap:6px;">
                  <div style="display:flex;gap:6px;">
                    <a class="btn btn-obs btn-sm" style="flex:1;" href="${esc(t1)}">테스트 1: 볼트 NFD + 파일 NFC ↗</a>
                    <button class="btn btn-outline btn-sm" data-obs-preset="1" type="button">이걸로 저장</button>
                  </div>
                  <div style="display:flex;gap:6px;">
                    <a class="btn btn-obs btn-sm" style="flex:1;" href="${esc(t2)}">테스트 2: 볼트 NFD + 파일 NFC(.md) ↗</a>
                    <button class="btn btn-outline btn-sm" data-obs-preset="2" type="button">이걸로 저장</button>
                  </div>
                  <div style="display:flex;gap:6px;">
                    <a class="btn btn-obs btn-sm" style="flex:1;" href="${esc(t3)}">테스트 3: 볼트 NFC + 파일 NFC ↗</a>
                    <button class="btn btn-outline btn-sm" data-obs-preset="3" type="button">이걸로 저장</button>
                  </div>
                  <div style="display:flex;gap:6px;">
                    <a class="btn btn-obs btn-sm" style="flex:1;" href="${esc(t4)}">테스트 4: 볼트 NFD + 파일 NFD ↗</a>
                    <button class="btn btn-outline btn-sm" data-obs-preset="4" type="button">이걸로 저장</button>
                  </div>
                </div>
              </div>

              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <a id="testObsLinkBtn" class="btn btn-primary btn-sm" href="${esc(obsidianUri(sampleNote))}">현재 설정으로 첫 단원 열기 ↗</a>
              </div>
            `;
          })()}
        </div>

        <div class="setup-card">
          <h3>기기 관리 & 백업</h3>
          <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;">
            <button id="copyConnectCodeBtn" class="btn btn-outline btn-sm" type="button">연결 코드 복사 (다른 기기용)</button>
            <button id="backupJsonBtn" class="btn btn-outline btn-sm" type="button">풀이 기록 JSON 백업</button>
            <button id="disconnectBtn" class="btn btn-danger-soft btn-sm" type="button">연결 해제 및 로컬 캐시 초기화</button>
          </div>
          ${isMobileDevice && !isStandalonePwa ? `
            <div class="ios-tip-banner" style="margin-top:14px;margin-bottom:0;">
              <strong>홈 화면 앱으로 전환하기:</strong> 위 <strong>'연결 코드 복사'</strong>를 누른 뒤, Safari 공유 → <strong>'홈 화면에 추가'</strong>로 아이콘을 만들고, 아이콘을 열어 코드를 붙여넣으면 주소창 없는 풀스크린 앱으로 쓸 수 있습니다!
            </div>
          ` : ""}
        </div>
      </div>
    `;

    $("#syncNowBtn", root)?.addEventListener("click", async () => {
      await loadAllData({ silent: false });
      showToast("최신 문제 목록과 풀이 기록을 동기화했습니다.", 2600);
      render();
    });

    $("#offlinePackBtn", root)?.addEventListener("click", downloadAllForOffline);

    $("#detectObsUrlBtn", root)?.addEventListener("click", () => {
      try {
        const detected = detectObsidianPrefsFromSampleUrl($("#obsSampleUrlInput", root)?.value || "");
        saveObsidianPrefs(detected);
        showToast("아이폰 Obsidian 볼트 정보를 자동 인식해 저장했습니다! 바로 테스트해 보세요.", 3600);
        render();
      } catch (err) {
        showToast(esc(err.message), 4000);
      }
    });
    $$("[data-obs-preset]", root).forEach((b) =>
      b.addEventListener("click", () => {
        const p = b.dataset.obsPreset;
        const map = {
          "1": { vaultRef: "대학교", vaultNorm: "NFD", fileNorm: "NFC", includeExt: false },
          "2": { vaultRef: "대학교", vaultNorm: "NFD", fileNorm: "NFC", includeExt: true },
          "3": { vaultRef: "대학교", vaultNorm: "NFC", fileNorm: "NFC", includeExt: false },
          "4": { vaultRef: "대학교", vaultNorm: "NFD", fileNorm: "NFD", includeExt: false },
        };
        if (map[p]) {
          saveObsidianPrefs(map[p]);
          showToast(`테스트 ${p} 방식으로 저장했습니다!`, 2500);
          render();
        }
      })
    );

    $("#copyConnectCodeBtn", root)?.addEventListener("click", async () => {
      const code = encodeConnectCode(state.cloudCfg.apiUrl, state.cloudCfg.token);
      try {
        await navigator.clipboard.writeText(code);
        showToast("연결 코드를 복사했습니다! (홈 화면 앱이나 아이패드에 붙여넣으세요)", 3500);
      } catch (_) {
        prompt("아래 연결 코드를 복사하세요:", code);
      }
    });

    $("#backupJsonBtn", root)?.addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(state.progress, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `studyquiz_progress_${nowKstIso().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      showToast("풀이 기록 JSON 백업을 저장했습니다.", 2800);
    });

    $("#disconnectBtn", root)?.addEventListener("click", async () => {
      if (!confirm("이 기기에서 Google Drive 연결을 해제하고 오프라인 캐시를 비울까요? (Google Drive의 원본 데이터는 유지됩니다)")) return;
      saveStoredCloudCfg(null);
      await idb.clearAll();
      state.sets = [];
      state.setCache = {};
      state.mediaUrlCache = {};
      state.cachedSetIds = new Set();
      state.cachedMediaCount = 0;
      state.outboxCount = 0;
      state.progress = { version: 1, items: {}, sessions: { active: null, history: [] }, settings: {} };
      showToast("연결이 해제되었습니다.", 2500);
      render();
    });
  }

  /* ----- Dashboard View ----- */
  function renderDashboard(root) {
    if (state.sets.length === 0) {
      root.innerHTML = `
        <div class="empty-card">
          <h2>아직 등록된 문제 세트가 없습니다</h2>
          <p>${state.runtimeMode === "cloud"
            ? "맥북에서 <code>/퀴즈</code>를 실행해 문제를 생성·동기화한 뒤 상단 새로고침(↻)을 누르면 이곳에 자동으로 나타납니다."
            : "Antigravity에서 <code>/퀴즈 PSY/통합/30. 해리장애</code>처럼 명령을 실행해 정리본에서 1·2·3단계 문제를 생성하면 이 대시보드에 과목별로 자동 축적됩니다."}</p>
        </div>`;
      return;
    }

    const subjects = ["ALL", ...new Set(state.sets.map((s) => s.subject))];
    let totalQ = 0, totalMastered = 0, totalWrong = 0, totalDue = 0;
    const perSetStats = new Map();
    for (const s of state.sets) {
      const st = computeSetStats(s);
      perSetStats.set(s.set_id, st);
      totalQ += st.total;
      totalMastered += st.mastered;
      totalWrong += st.wrong;
      totalDue += st.due;
    }

    const filteredSets = state.sets.filter((s) => {
      if (state.filterSubject !== "ALL" && s.subject !== state.filterSubject) return false;
      if (state.searchQuery.trim()) {
        const q = state.searchQuery.trim().toLowerCase();
        const hay = `${s.subject} ${s.subpath} ${s.title}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const selectedList = state.sets.filter((s) => state.selectedSetIds.has(s.set_id));
    const singleSelected = selectedList.length === 1 ? selectedList[0] : null;
    if (!singleSelected) state.composer.section = "ALL";

    let matchedCount = 0;
    for (const s of selectedList) {
      const qStages = s.question_stages || {};
      for (const qid of s.question_ids || []) {
        if (!state.composer.stages.has(qStages[qid] || 1)) continue;
        const p = state.progress.items[itemKey(s.set_id, qid)];
        if (state.composer.status === "unseen" && p && p.attempts > 0) continue;
        if (state.composer.status === "wrong" && !isWrongItem(p)) continue;
        if (state.composer.status === "due" && !isDue(p)) continue;
        if (state.composer.status === "bookmarked" && !(p && p.bookmarked)) continue;
        matchedCount++;
      }
    }

    const overallPct = totalQ ? Math.round((totalMastered / totalQ) * 100) : 0;
    const uncachedCnt = state.runtimeMode === "cloud"
      ? state.sets.filter((s) => !state.cachedSetIds.has(s.set_id)).length
      : 0;

    const savedSessions = getSavedSessions();
    const subjectCounts = {};
    for (const s of state.sets) subjectCounts[s.subject] = (subjectCounts[s.subject] || 0) + 1;
    const allFilteredSelected = filteredSets.length > 0 && filteredSets.every((s) => state.selectedSetIds.has(s.set_id));
    const effectiveLimit = state.composer.limit > 0 && state.composer.section === "ALL"
      ? Math.min(matchedCount, state.composer.limit)
      : matchedCount;

    const renderStageBlock = (s, st) => `
      <div class="stage-strip">
        ${[1, 2, 3].map((stageNum) => {
          const b = st.stageStats[stageNum];
          const pct = b.total ? Math.round((b.mastered / b.total) * 100) : 0;
          return `
            <button class="stage-box s${stageNum}" data-quick-set="${esc(s.set_id)}" data-quick-stage="${stageNum}" type="button" title="${STAGE_NAMES[stageNum]} 바로 시작">
              <div class="stage-box-top">
                <span>${STAGE_NAMES[stageNum]}</span>
                <span class="tabular">${pct}%</span>
              </div>
              <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
              <div class="stage-box-foot">정답 ${b.mastered} / ${b.total}문항${b.wrong ? ` · 오답 ${b.wrong}` : ""}</div>
            </button>`;
        }).join("")}
      </div>
      <div class="set-card-actions">
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn btn-subtle btn-sm" data-quick-all="${esc(s.set_id)}" type="button">1~3단계 전체 풀기</button>
          ${st.wrong > 0 ? `<button class="btn btn-danger-soft btn-sm" data-quick-wrong="${esc(s.set_id)}" type="button">오답만 (${st.wrong})</button>` : ""}
          <a class="btn btn-obs btn-sm" href="${esc(obsidianUri(s.source_note))}">Obsidian 원문</a>
        </div>
        ${st.wrong > 0 ? `<button class="btn btn-outline btn-sm" data-export-set="${esc(s.set_id)}" type="button">오답노트 .md 내보내기</button>` : ""}
      </div>`;

    root.innerHTML = `
      <header class="compendium-masthead">
        <div class="masthead-left">
          <h1 class="doc-title">통합 문항 은행</h1>
          <p class="doc-subtitle">${state.sets.length}개 단원 · ${subjects.length - 1}개 과목</p>
        </div>
        <div class="masthead-stats">
          <div class="mstat">
            <span class="mstat-num">${totalQ}</span>
            <span class="mstat-lbl">누적 문항</span>
          </div>
          <div class="mstat">
            <span class="mstat-num is-emerald">${overallPct}%</span>
            <span class="mstat-lbl">마스터리</span>
          </div>
          <div class="mstat">
            <span class="mstat-num">${totalDue}</span>
            <span class="mstat-lbl">오늘 복습</span>
          </div>
          <div class="mstat">
            <span class="mstat-num is-accent">${totalWrong}</span>
            <span class="mstat-lbl">누적 오답</span>
          </div>
        </div>
      </header>

      ${savedSessions.length > 0 ? `
        <section class="saved-sessions-panel">
          <div class="saved-sessions-head">
            <div class="saved-sessions-head-left">
              <strong>최근 세션</strong>
              <span class="saved-sessions-count">${savedSessions.length} / ${MAX_SAVED_SESSIONS}</span>
            </div>
            <button id="toggleSessionsPanelBtn" class="btn btn-outline btn-sm" type="button">
              ${state.sessionsCollapsed ? "펼치기" : "접기"}
            </button>
          </div>
          ${!state.sessionsCollapsed ? `
            <div class="saved-sessions-list">
              ${savedSessions.map((sess) => {
                const totalLen = sess.items.length;
                const curQ = Math.min((sess.index || 0) + 1, totalLen);
                const answered = sess.answeredCount ?? countAnsweredInSession(sess.answers);
                const isDone = Boolean(sess.completed);
                return `
                  <div class="saved-session-row ${isDone ? "is-done" : ""}">
                    <div class="saved-session-info">
                      <div class="saved-session-title-line">
                        <span class="pill ${isDone ? "pill-correct" : "pill-s2"}">${isDone ? "완료" : `Q${curQ}/${totalLen}`}</span>
                        <span class="pill pill-neutral">${sess.mode === "exam" ? "시험" : "학습"}</span>
                        <span class="saved-session-title">${esc(sess.title || "학습 세션")}</span>
                      </div>
                      <div class="saved-session-sub">
                        풀이 ${answered}/${totalLen}문항 · ${esc(formatShortTime(sess.updated_at || sess.created_at))}
                      </div>
                    </div>
                    <div class="saved-session-actions">
                      ${isDone
                        ? `<button class="btn btn-subtle btn-sm" data-restart-sess="${esc(sess.id)}" type="button">다시 풀기</button>
                           <button class="btn btn-outline btn-sm" data-resume-sess="${esc(sess.id)}" type="button">복습</button>`
                        : `<button class="btn btn-primary btn-sm" data-resume-sess="${esc(sess.id)}" type="button">이어 풀기</button>`}
                      <button class="sess-del-btn" data-del-sess="${esc(sess.id)}" type="button" title="세션 삭제" aria-label="세션 삭제">${ICONS.x}</button>
                    </div>
                  </div>`;
              }).join("")}
            </div>` : ""}
        </section>
      ` : ""}

      ${state.runtimeMode === "cloud" && (!state.online || uncachedCnt > 0) ? `
        <div class="offline-banner ${!state.online ? "is-offline" : ""}">
          <div style="font-size:13px;">
            ${!state.online
              ? `<strong>오프라인 모드</strong> · 캐시된 단원은 바로 풀 수 있고, 풀이 기록(${state.outboxCount}건 대기)은 온라인 복귀 시 자동 동기화됩니다.`
              : `<strong>오프라인 준비:</strong> 기기에 미저장된 단원 ${uncachedCnt}개 — 미리 내려받으면 비행기 모드에서도 풀 수 있습니다.`}
          </div>
          ${state.online && uncachedCnt > 0
            ? `<button id="dashOfflineSaveBtn" class="btn btn-primary btn-sm" type="button">오프라인 전체 저장</button>`
            : ""}
        </div>
      ` : ""}

      <div class="dashboard-grid ${selectedList.length > 0 ? "has-mobile-bar" : ""}">
        <div>
          <div class="toolbar-row">
            <div class="chip-group">
              ${subjects.map((subj) => `
                <button class="chip ${state.filterSubject === subj ? "is-active" : ""}" data-subj="${esc(subj)}" type="button">
                  ${subj === "ALL" ? `전체 (${state.sets.length})` : `${esc(subj)} (${subjectCounts[subj] || 0})`}
                </button>`).join("")}
            </div>
            <div class="view-mode-switch" role="group" aria-label="단원 보기 방식">
              <button class="view-mode-btn ${state.unitViewMode === "compact" ? "is-active" : ""}" data-unit-view="compact" type="button">간편 선택</button>
              <button class="view-mode-btn ${state.unitViewMode === "detail" ? "is-active" : ""}" data-unit-view="detail" type="button">상세 카드</button>
            </div>
          </div>

          <div class="toolbar-row toolbar-row-sub">
            <input id="searchInput" class="search-input" type="search" placeholder="단원명·폴더 빠른 검색..." value="${esc(state.searchQuery)}" />
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              <button id="selectAllFilteredBtn" class="btn btn-outline btn-sm" type="button">
                ${allFilteredSelected ? "표시 단원 전체 해제" : "표시 단원 전체 선택"}
              </button>
              ${state.selectedSetIds.size > 0
                ? `<button id="clearSelectionBtn" class="btn btn-outline btn-sm" type="button">선택 초기화 (${state.selectedSetIds.size})</button>`
                : ""}
            </div>
          </div>

          ${state.unitViewMode === "compact" ? `
            <div class="unit-compact-list">
              ${filteredSets.map((s) => {
                const st = perSetStats.get(s.set_id);
                const checked = state.selectedSetIds.has(s.set_id);
                const expanded = state.expandedUnitIds.has(s.set_id);
                const pct = st.total ? Math.round((st.mastered / st.total) * 100) : 0;
                return `
                  <div class="unit-row-wrap ${checked ? "is-selected" : ""}">
                    <div class="unit-row" data-toggle-unit="${esc(s.set_id)}" role="checkbox" aria-checked="${checked ? "true" : "false"}" tabindex="0">
                      <span class="unit-check-box ${checked ? "is-checked" : ""}" aria-hidden="true">${checked ? ICONS.check : ""}</span>
                      <div class="unit-row-main">
                        <div class="unit-row-title">${esc(s.title)}</div>
                        <div class="unit-row-sub">
                          <span>${esc(s.subpath)}</span>
                          <span class="tabular">· ${st.total}문항</span>
                          <span class="tabular">· ${pct}%</span>
                          ${st.wrong > 0 ? `<span class="unit-wrong-tag tabular">· 오답 ${st.wrong}</span>` : ""}
                        </div>
                      </div>
                      <button class="unit-expand-btn ${expanded ? "is-open" : ""}" data-expand-unit="${esc(s.set_id)}" type="button" title="1~3단계 상세 펼치기" aria-label="상세 펼치기">
                        ${ICONS.chevronRight}
                      </button>
                    </div>
                    ${expanded ? `<div class="unit-row-drawer">${renderStageBlock(s, st)}</div>` : ""}
                  </div>`;
              }).join("")}
            </div>
          ` : `
            <div class="sets-list">
              ${filteredSets.map((s) => {
                const st = perSetStats.get(s.set_id);
                const checked = state.selectedSetIds.has(s.set_id);
                const isCached = state.runtimeMode === "local" || state.cachedSetIds.has(s.set_id);
                return `
                  <article class="set-card ${checked ? "is-selected" : ""}" data-set-id="${esc(s.set_id)}">
                    <div class="set-card-head">
                      <div class="set-card-title-wrap" data-toggle-unit="${esc(s.set_id)}" style="cursor:pointer;">
                        <input class="set-checkbox" type="checkbox" data-check-set="${esc(s.set_id)}" ${checked ? "checked" : ""} aria-label="${esc(s.title)} 선택" />
                        <div>
                          <div class="set-path">${esc(s.subpath)}${state.runtimeMode === "cloud" && isCached ? " · 오프라인 저장됨" : ""}</div>
                          <h3 class="set-title">${esc(s.title)}</h3>
                        </div>
                      </div>
                      <div class="set-meta-pills">
                        <span class="pill pill-neutral tabular">총 ${st.total}문항</span>
                        ${st.due > 0 ? `<span class="pill pill-s2 tabular">복습 ${st.due}</span>` : ""}
                        ${st.wrong > 0 ? `<span class="pill pill-wrong tabular">오답 ${st.wrong}</span>` : ""}
                      </div>
                    </div>
                    ${renderStageBlock(s, st)}
                  </article>`;
              }).join("")}
            </div>
          `}
        </div>

        <!-- Sticky Session Composer -->
        <aside id="composerCard" class="composer-card">
          <h2>맞춤 학습 세션 구성</h2>
          <p class="composer-desc">
            ${selectedList.length === 0
              ? "단원을 1개 이상 선택하세요."
              : selectedList.length === 1
                ? `선택됨: ${esc(selectedList[0].title)}`
                : `선택됨: ${selectedList.length}개 단원 혼합 출제`}
          </p>

          ${selectedList.length > 0 ? `
            <div class="selected-chips-wrap">
              ${selectedList.map((s) => `
                <button class="selected-unit-chip" data-unselect-set="${esc(s.set_id)}" type="button" title="클릭해 선택 해제">
                  <span>${esc(s.title)}</span>
                  <span aria-hidden="true">×</span>
                </button>`).join("")}
            </div>
          ` : ""}

          <div class="form-block">
            <span class="form-label">단계 선택</span>
            <div class="toggle-grid">
              ${[1, 2, 3].map((st) => `
                <button class="toggle-pill t-s${st} ${state.composer.stages.has(st) ? "is-active" : ""}" data-comp-stage="${st}" type="button">
                  ${st}단계
                </button>`).join("")}
            </div>
          </div>

          ${singleSelected && singleSelected.sections?.length ? `
            <div class="form-block">
              <label class="form-label" for="compSection">소단원 필터</label>
              <select id="compSection" class="select-input">
                <option value="ALL" ${state.composer.section === "ALL" ? "selected" : ""}>전체 소단원</option>
                ${singleSelected.sections.map((sec) => `
                  <option value="${esc(sec)}" ${state.composer.section === sec ? "selected" : ""}>${esc(sec)}</option>
                `).join("")}
              </select>
            </div>` : ""}

          <div class="form-block">
            <label class="form-label" for="compStatus">문항 상태 필터</label>
            <select id="compStatus" class="select-input">
              <option value="all" ${state.composer.status === "all" ? "selected" : ""}>전체 문항</option>
              <option value="unseen" ${state.composer.status === "unseen" ? "selected" : ""}>아직 안 푼 문항만</option>
              <option value="wrong" ${state.composer.status === "wrong" ? "selected" : ""}>틀린·애매한 문항만</option>
              <option value="due" ${state.composer.status === "due" ? "selected" : ""}>오늘의 SRS 복습 대상만</option>
              <option value="bookmarked" ${state.composer.status === "bookmarked" ? "selected" : ""}>북마크한 문항만</option>
            </select>
          </div>

          <div class="form-block">
            <span class="form-label">문항 수</span>
            <div class="toggle-grid" style="grid-template-columns:repeat(5,1fr);">
              ${[10, 15, 20, 30, 0].map((lim) => `
                <button class="toggle-pill ${state.composer.limit === lim ? "is-active" : ""}" data-comp-limit="${lim}" type="button">
                  ${lim === 0 ? "전체" : lim}
                </button>`).join("")}
            </div>
          </div>

          <div class="form-block">
            <span class="form-label">풀이 모드</span>
            <div class="toggle-grid cols-2" style="margin-bottom:8px;">
              <button class="toggle-pill ${state.composer.mode === "study" ? "is-active" : ""}" data-comp-mode="study" type="button">학습 모드</button>
              <button class="toggle-pill ${state.composer.mode === "exam" ? "is-active" : ""}" data-comp-mode="exam" type="button">시험 모드</button>
            </div>
            <label style="display:flex;align-items:center;gap:7px;font-size:13px;color:var(--ink-2);cursor:pointer;">
              <input id="compShuffle" type="checkbox" ${state.composer.shuffle ? "checked" : ""} />
              문항 순서 섞기
            </label>
          </div>

          <div class="composer-summary">
            <span>조건 일치 문항</span>
            <strong>${state.composer.section === "ALL" ? `${matchedCount}문항` : "소단원 필터 적용"}</strong>
          </div>

          <div class="composer-actions">
            <button id="startComposedBtn" class="btn btn-primary btn-block" type="button" ${selectedList.length === 0 ? "disabled" : ""}>
              선택 조건으로 학습 시작
            </button>
            <button id="exportSelectedWrongBtn" class="btn btn-outline btn-block" type="button" ${selectedList.length === 0 ? "disabled" : ""}>
              선택 단원 오답 Obsidian(.md) 내보내기
            </button>
          </div>
        </aside>
      </div>

      ${selectedList.length > 0 ? `
        <div class="mobile-selection-bar" role="region" aria-label="선택 단원 빠른 시작">
          <div class="mob-sel-info">
            <strong>${selectedList.length}개 단원 선택</strong>
            <span class="tabular">${state.composer.section === "ALL" ? `출제 ${effectiveLimit}문항` : "소단원 필터"}</span>
          </div>
          <div class="mob-sel-actions">
            <button id="mobJumpComposerBtn" class="btn btn-outline btn-sm" type="button">조건 설정</button>
            <button id="mobQuickStartBtn" class="btn btn-primary btn-sm" type="button">바로 시작 →</button>
          </div>
        </div>
      ` : ""}
    `;

    $("#toggleSessionsPanelBtn", root)?.addEventListener("click", () => {
      state.sessionsCollapsed = !state.sessionsCollapsed;
      render();
    });

    $$("[data-resume-sess]", root).forEach((btn) =>
      btn.addEventListener("click", () => resumeSavedSession(btn.dataset.resumeSess, { restart: false }))
    );

    $$("[data-restart-sess]", root).forEach((btn) =>
      btn.addEventListener("click", () => resumeSavedSession(btn.dataset.restartSess, { restart: true }))
    );

    $$("[data-del-sess]", root).forEach((btn) =>
      btn.addEventListener("click", () => deleteSavedSession(btn.dataset.delSess))
    );

    $("#dashOfflineSaveBtn", root)?.addEventListener("click", () => {
      state.view = "sync";
      downloadAllForOffline();
    });

    $$(".chip[data-subj]", root).forEach((btn) =>
      btn.addEventListener("click", () => {
        state.filterSubject = btn.dataset.subj;
        render();
      })
    );

    $$("[data-unit-view]", root).forEach((btn) =>
      btn.addEventListener("click", () => {
        state.unitViewMode = btn.dataset.unitView === "detail" ? "detail" : "compact";
        try { localStorage.setItem(UNIT_VIEW_KEY, state.unitViewMode); } catch (_) {}
        render();
      })
    );

    const searchInput = $("#searchInput", root);
    if (searchInput) {
      searchInput.addEventListener("input", (e) => {
        state.searchQuery = e.target.value;
        render();
        const nextInput = $("#searchInput");
        if (nextInput) {
          nextInput.focus();
          nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length);
        }
      });
    }

    $("#selectAllFilteredBtn", root)?.addEventListener("click", () => {
      if (allFilteredSelected) filteredSets.forEach((s) => state.selectedSetIds.delete(s.set_id));
      else filteredSets.forEach((s) => state.selectedSetIds.add(s.set_id));
      render();
    });

    $("#clearSelectionBtn", root)?.addEventListener("click", () => {
      state.selectedSetIds.clear();
      render();
    });

    const toggleUnitId = (id) => {
      if (state.selectedSetIds.has(id)) state.selectedSetIds.delete(id);
      else state.selectedSetIds.add(id);
      render();
    };

    $$("[data-toggle-unit]", root).forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target.closest("[data-expand-unit]") || e.target.closest("[data-check-set]")) return;
        toggleUnitId(el.dataset.toggleUnit);
      });
      el.addEventListener("keydown", (e) => {
        if (e.key === " " || e.key === "Enter") {
          e.preventDefault();
          toggleUnitId(el.dataset.toggleUnit);
        }
      });
    });

    $$("[data-expand-unit]", root).forEach((btn) =>
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = btn.dataset.expandUnit;
        if (state.expandedUnitIds.has(id)) state.expandedUnitIds.delete(id);
        else state.expandedUnitIds.add(id);
        render();
      })
    );

    $$("[data-unselect-set]", root).forEach((btn) =>
      btn.addEventListener("click", () => {
        state.selectedSetIds.delete(btn.dataset.unselectSet);
        render();
      })
    );

    $$("[data-check-set]", root).forEach((cb) =>
      cb.addEventListener("change", () => {
        const id = cb.dataset.checkSet;
        if (cb.checked) state.selectedSetIds.add(id);
        else state.selectedSetIds.delete(id);
        render();
      })
    );

    $("#mobJumpComposerBtn", root)?.addEventListener("click", () => {
      $("#composerCard", root)?.scrollIntoView({ behavior: "smooth", block: "start" });
    });

    $("#mobQuickStartBtn", root)?.addEventListener("click", () => {
      startSessionFromOptions({
        setIds: [...state.selectedSetIds],
        stages: new Set(state.composer.stages),
        status: state.composer.status,
        section: state.composer.section,
        limit: state.composer.limit,
        shuffle: state.composer.shuffle,
        mode: state.composer.mode,
      });
    });

    $$("[data-quick-set]", root).forEach((btn) =>
      btn.addEventListener("click", () => {
        const sid = btn.dataset.quickSet;
        const st = Number(btn.dataset.quickStage);
        startSessionFromOptions({
          setIds: [sid],
          stages: new Set([st]),
          status: "all",
          section: "ALL",
          limit: 0,
          shuffle: false,
          mode: state.composer.mode,
          title: `${state.sets.find((s) => s.set_id === sid)?.title || sid} · ${STAGE_NAMES[st]}`,
        });
      })
    );

    $$("[data-quick-all]", root).forEach((btn) =>
      btn.addEventListener("click", () => {
        const sid = btn.dataset.quickAll;
        startSessionFromOptions({
          setIds: [sid],
          stages: new Set([1, 2, 3]),
          status: "all",
          section: "ALL",
          limit: 0,
          shuffle: false,
          mode: state.composer.mode,
        });
      })
    );

    $$("[data-quick-wrong]", root).forEach((btn) =>
      btn.addEventListener("click", () => {
        const sid = btn.dataset.quickWrong;
        startSessionFromOptions({
          setIds: [sid],
          stages: new Set([1, 2, 3]),
          status: "wrong",
          section: "ALL",
          limit: 0,
          shuffle: true,
          mode: "study",
          title: `${state.sets.find((s) => s.set_id === sid)?.title || sid} · 오답 복습`,
        });
      })
    );

    $$("[data-export-set]", root).forEach((btn) =>
      btn.addEventListener("click", () => exportWrongNotes({ set_id: btn.dataset.exportSet, include_partial: true }))
    );

    $$("[data-comp-stage]", root).forEach((btn) =>
      btn.addEventListener("click", () => {
        const st = Number(btn.dataset.compStage);
        if (state.composer.stages.has(st)) {
          if (state.composer.stages.size > 1) state.composer.stages.delete(st);
        } else {
          state.composer.stages.add(st);
        }
        render();
      })
    );

    $("#compSection", root)?.addEventListener("change", (e) => {
      state.composer.section = e.target.value;
    });
    $("#compStatus", root)?.addEventListener("change", (e) => {
      state.composer.status = e.target.value;
      render();
    });
    $$("[data-comp-limit]", root).forEach((btn) =>
      btn.addEventListener("click", () => {
        state.composer.limit = Number(btn.dataset.compLimit);
        render();
      })
    );
    $$("[data-comp-mode]", root).forEach((btn) =>
      btn.addEventListener("click", () => {
        state.composer.mode = btn.dataset.compMode;
        render();
      })
    );
    $("#compShuffle", root)?.addEventListener("change", (e) => {
      state.composer.shuffle = e.target.checked;
    });

    $("#startComposedBtn", root)?.addEventListener("click", () => {
      startSessionFromOptions({
        setIds: [...state.selectedSetIds],
        stages: new Set(state.composer.stages),
        status: state.composer.status,
        section: state.composer.section,
        limit: state.composer.limit,
        shuffle: state.composer.shuffle,
        mode: state.composer.mode,
      });
    });

    $("#exportSelectedWrongBtn", root)?.addEventListener("click", () => {
      const ids = [...state.selectedSetIds];
      if (ids.length === 1) {
        exportWrongNotes({ set_id: ids[0], include_partial: true });
      } else {
        const keys = [];
        for (const sid of ids) {
          const s = state.sets.find((x) => x.set_id === sid);
          for (const qid of s?.question_ids || []) {
            const k = itemKey(sid, qid);
            if (isWrongItem(state.progress.items[k])) keys.push(k);
          }
        }
        exportWrongNotes({ item_keys: keys, title: `선택 단원 통합 오답노트` });
      }
    });
  }

  /* ----- Review Queue & Wrong Bank View ----- */
  async function renderBankView(root, kind) {
    root.innerHTML = `<div class="loading-state">목록을 불러오는 중...</div>`;
    const allIds = state.sets.map((s) => s.set_id);
    const loadedSets = await ensureSetsLoaded(allIds);
    const items = state.progress.items || {};

    const rows = [];
    for (const sdata of loadedSets) {
      for (const q of sdata.questions || []) {
        const k = itemKey(sdata.set_id, q.id);
        const p = items[k];
        if (kind === "review" && !isDue(p)) continue;
        if (kind === "wrong" && !isWrongItem(p)) continue;
        rows.push({
          key: k,
          set_id: sdata.set_id,
          set_title: sdata.title,
          subject: sdata.subject,
          source_note: sdata.source_note,
          question: q,
          progress: p,
        });
      }
    }

    const subjects = ["ALL", ...new Set(rows.map((r) => r.subject))];
    const filtered = rows.filter((r) => {
      if (state.bankFilterSubject !== "ALL" && r.subject !== state.bankFilterSubject) return false;
      if (state.bankFilterStage !== "ALL" && r.question.stage !== Number(state.bankFilterStage)) return false;
      return true;
    });

    filtered.sort((a, b) => (b.progress?.wrong || 0) - (a.progress?.wrong || 0));

    const heading = kind === "review" ? "오늘의 SRS 복습 큐" : "누적 오답은행";
    const subdesc =
      kind === "review"
        ? "망각 주기에 맞춰 복습 시기가 도래한 문항들입니다. 틀렸거나 애매했던 문제가 우선 배치됩니다."
        : "틀렸거나 부분정답·연속 정답 미달 문항이 과목·단계별로 누적됩니다.";

    if (rows.length === 0) {
      root.innerHTML = `
        <div class="empty-card">
          <h2>${heading}가 비어 있습니다</h2>
          <p>${kind === "review" ? "오늘 복습할 문항을 모두 완료했거나 아직 풀이 기록이 없습니다." : "아직 누적된 오답 문항이 없습니다. 대시보드에서 새 단원을 풀어보세요!"}</p>
          <button class="btn btn-primary" id="goDashBtn" type="button">대시보드로 돌아가기</button>
        </div>`;
      $("#goDashBtn", root)?.addEventListener("click", () => {
        state.view = "dashboard";
        render();
      });
      return;
    }

    root.innerHTML = `
      <div class="toolbar-row">
        <div>
          <h2 style="margin:0 0 2px;font-size:20px;">${heading} <span class="pill pill-neutral tabular">${filtered.length}문항</span></h2>
          <p style="margin:0;font-size:13px;color:var(--ink-3);">${subdesc}</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="startBankQuizBtn" class="btn btn-primary" type="button" ${filtered.length === 0 ? "disabled" : ""}>
            필터된 ${filtered.length}문항 바로 복습 시작
          </button>
          <button id="exportBankBtn" class="btn btn-outline" type="button" ${filtered.length === 0 ? "disabled" : ""}>
            Obsidian 오답노트(.md) 내보내기
          </button>
        </div>
      </div>

      <div class="toolbar-row">
        <div class="chip-group">
          ${subjects.map((subj) => `
            <button class="chip ${state.bankFilterSubject === subj ? "is-active" : ""}" data-bsubj="${esc(subj)}" type="button">
              ${subj === "ALL" ? "전체 과목" : esc(subj)}
            </button>`).join("")}
        </div>
        <div class="chip-group">
          ${["ALL", "1", "2", "3"].map((st) => `
            <button class="chip ${state.bankFilterStage === st ? "is-active" : ""}" data-bstage="${st}" type="button">
              ${st === "ALL" ? "전체 단계" : `${st}단계`}
            </button>`).join("")}
        </div>
      </div>

      <div class="bank-list">
        ${filtered.map((r, i) => `
          <div class="bank-row">
            <div class="bank-row-main">
              <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
                <span class="pill pill-s${r.question.stage}">${r.question.stage}단계</span>
                <span class="pill pill-neutral">${esc(TYPE_LABELS[r.question.type] || r.question.type)}</span>
                <span class="section-crumb">${esc(r.subject)} · ${esc(r.set_title)} · ${esc(r.question.source_section)}</span>
              </div>
              <p class="bank-stem">${esc(r.question.stem)}</p>
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
              <span class="pill pill-wrong tabular">오답 ${r.progress?.wrong || 0}회</span>
              <button class="btn btn-subtle btn-sm" data-solve-one="${i}" type="button">풀기</button>
            </div>
          </div>`).join("")}
      </div>
    `;

    $$("[data-bsubj]", root).forEach((b) =>
      b.addEventListener("click", () => {
        state.bankFilterSubject = b.dataset.bsubj;
        render();
      })
    );
    $$("[data-bstage]", root).forEach((b) =>
      b.addEventListener("click", () => {
        state.bankFilterStage = b.dataset.bstage;
        render();
      })
    );

    $("#startBankQuizBtn", root)?.addEventListener("click", () => {
      beginQuizSession({
        title: `${heading} (${filtered.length}문항)`,
        mode: "study",
        items: filtered.map((r) => ({
          set_id: r.set_id,
          set_title: r.set_title,
          subject: r.subject,
          source_note: r.source_note,
          question: r.question,
        })),
        index: 0,
        elapsedSec: 0,
        answers: {},
        examSubmitted: false,
      });
    });

    $("#exportBankBtn", root)?.addEventListener("click", () => {
      exportWrongNotes({
        item_keys: filtered.map((r) => r.key),
        subject: state.bankFilterSubject !== "ALL" ? state.bankFilterSubject : null,
      });
    });

    $$("[data-solve-one]", root).forEach((btn) =>
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.solveOne);
        const r = filtered[idx];
        beginQuizSession({
          title: `${r.set_title} · 단건 복습`,
          mode: "study",
          items: [{
            set_id: r.set_id,
            set_title: r.set_title,
            subject: r.subject,
            source_note: r.source_note,
            question: r.question,
          }],
          index: 0,
          elapsedSec: 0,
          answers: {},
          examSubmitted: false,
        });
      })
    );
  }

  /* ----- Active Quiz View ----- */
  function renderQuizView(root) {
    const quiz = state.quiz;
    if (!quiz || !quiz.items.length) {
      state.view = "dashboard";
      render();
      return;
    }

    const idx = quiz.index;
    const item = quiz.items[idx];
    const q = item.question;
    const ans = quiz.answers[idx] || {};
    const progItem = state.progress.items[itemKey(item.set_id, q.id)] || {};
    const isRevealed = quiz.mode === "study" ? Boolean(ans.revealed) : Boolean(quiz.examSubmitted);
    const total = quiz.items.length;
    const pct = Math.round(((idx + 1) / total) * 100);

    const stemHtml =
      q.type === "cloze"
        ? esc(q.stem).replace(/\[?_{3,}\]?|□/g, () => {
            if (isRevealed) {
              const shown = q.model_answer || (q.accepted_answers && q.accepted_answers[0]) || "정답";
              return `<span class="cloze-blank">${esc(shown)}</span>`;
            }
            return `<span class="cloze-blank">?</span>`;
          })
        : esc(q.stem);

    const imgSrc = q.image ? mediaUrl(q.image, item.source_note) : "";

    root.innerHTML = `
      <div class="quiz-shell" id="quizSwipeArea">
        <div class="quiz-header">
          <div class="quiz-header-row">
            <button id="exitQuizBtn" class="btn btn-outline btn-sm" type="button">← 나가기</button>
            <div style="display:flex;align-items:center;gap:6px;margin-left:auto;">
              <span class="pill pill-neutral">${quiz.mode === "exam" ? "시험" : "학습"}</span>
              <span id="quizTimer" class="pill pill-neutral mono">${formatDuration(quiz.elapsedSec)}</span>
              <button id="toggleNavBtn" class="btn btn-outline btn-sm tabular" type="button">
                ${idx + 1} / ${total} ▾
              </button>
              ${quiz.mode === "exam" && !quiz.examSubmitted
                ? `<button id="submitExamBtn" class="btn btn-primary btn-sm" type="button">제출</button>`
                : ""}
            </div>
          </div>
          <div class="quiz-header-title">${esc(quiz.title)}</div>
        </div>

        <div class="quiz-progress-bar"><div class="quiz-progress-fill" style="width:${pct}%"></div></div>

        ${state.navOpen ? `
          <div class="nav-drawer">
            <div class="nav-grid">
              ${quiz.items.map((_, ni) => {
                const na = quiz.answers[ni] || {};
                let cls = "nav-dot";
                if (ni === idx) cls += " is-current";
                if (quiz.mode === "study" || quiz.examSubmitted) {
                  if (na.result === "correct") cls += " is-correct";
                  else if (na.result === "partial") cls += " is-partial";
                  else if (na.result === "wrong") cls += " is-wrong";
                } else if (na.userAnswer !== undefined && na.userAnswer !== "") {
                  cls += " is-answered";
                }
                return `<button class="${cls}" data-jump="${ni}" type="button">${ni + 1}</button>`;
              }).join("")}
            </div>
          </div>` : ""}

        <article class="question-card">
          <div class="question-meta">
            <div class="question-meta-left">
              <div class="q-head-line">
                <span class="q-num-mark">Q${String(idx + 1).padStart(2, "0")}</span>
                <span class="pill pill-s${q.stage}">${STAGE_NAMES[q.stage]}</span>
                <span class="pill pill-neutral">${esc(TYPE_LABELS[q.type] || q.type)}</span>
              </div>
            </div>
            <button id="bookmarkBtn" class="bookmark-btn ${progItem.bookmarked ? "is-active" : ""}" type="button">
              ${progItem.bookmarked ? `${ICONS.bookmarkFilled} 북마크` : `${ICONS.bookmark} 북마크`}
            </button>
          </div>

          ${q.image ? `
            <figure class="question-image-box">
              <img id="questionImg" src="${esc(imgSrc)}" alt="${esc(q.image_caption || "문제 첨부 이미지")}" />
              ${q.image_caption ? `<figcaption class="question-image-caption">${esc(q.image_caption)} (탭하여 확대)</figcaption>` : `<figcaption class="question-image-caption">이미지를 탭하면 크게 볼 수 있습니다</figcaption>`}
            </figure>` : ""}

          <div class="question-stem">${stemHtml}</div>

          <div id="answerZone">${renderAnswerZone(q, ans, isRevealed, quiz.mode)}</div>

          ${isRevealed ? renderExplanationPanel(q, item, ans, progItem) : ""}
        </article>

        <div class="quiz-footer">
          <button id="prevBtn" class="btn btn-outline" type="button" ${idx === 0 ? "disabled" : ""}>← 이전</button>
          <span class="quiz-shortcut-hint" style="font-size:12px;color:var(--ink-3);">
            단축키: ${q.type === "ox" ? "O/X" : q.type.includes("mcq") ? "1~5 선택" : "Enter 제출"} · B 북마크 · ←/→ 이동
          </span>
          ${idx < total - 1
            ? `<button id="nextBtn" class="btn btn-primary" type="button">다음 문항 →</button>`
            : `<button id="finishBtn" class="btn btn-primary" type="button">${quiz.mode === "exam" && !quiz.examSubmitted ? "제출 및 채점" : "결과 요약 보기 →"}</button>`}
        </div>
      </div>
    `;

    if (q.image && !imgSrc && state.runtimeMode === "cloud") {
      ensureQuestionImageLoaded(q.image);
    }

    bindQuizEvents(root, item, q, ans, isRevealed, progItem);
  }

  function renderAnswerZone(q, ans, isRevealed, mode) {
    if (q.type === "ox") {
      const picked = ans.userAnswer;
      const clsFor = (val) => {
        if (!isRevealed) return picked === val ? "is-chosen" : "";
        if (q.answer === val) return "is-correct";
        if (picked === val && q.answer !== val) return "is-wrong";
        return "";
      };
      return `
        <div class="ox-grid">
          <button class="ox-btn ${clsFor(true)}" data-ox="true" type="button" ${isRevealed && mode === "study" ? "disabled" : ""}>
            <span class="ox-symbol">O</span>
            <span class="ox-label">맞음</span>
          </button>
          <button class="ox-btn ${clsFor(false)}" data-ox="false" type="button" ${isRevealed && mode === "study" ? "disabled" : ""}>
            <span class="ox-symbol">X</span>
            <span class="ox-label">틀림</span>
          </button>
        </div>`;
    }

    if (q.type === "mcq_basic" || q.type === "clinical_mcq") {
      const picked = ans.userAnswer;
      const elim = new Set(ans.eliminated || []);
      return `
        <div class="choices-list">
          ${(q.choices || []).map((ch, ci) => {
            let cls = "";
            if (!isRevealed) {
              if (picked === ci) cls = "is-chosen";
            } else {
              if (ci === q.answer_index) cls = "is-correct";
              else if (picked === ci && ci !== q.answer_index) cls = "is-wrong";
            }
            return `
              <div class="choice-row ${elim.has(ci) ? "is-eliminated" : ""}">
                <button class="choice-btn ${cls}" data-choice="${ci}" type="button" ${isRevealed && mode === "study" ? "disabled" : ""}>
                  <span class="choice-num">${ci + 1}</span>
                  <span>${esc(ch)}</span>
                </button>
                ${!isRevealed ? `<button class="choice-elim-btn" data-elim="${ci}" type="button" title="선지 소거 토글" aria-label="선지 소거">${ICONS.x}</button>` : ""}
              </div>`;
          }).join("")}
        </div>`;
    }

    if (q.type === "cloze" || q.type === "short_answer") {
      const val = ans.userAnswer ?? "";
      const gradeBanner = isRevealed && ans.result ? `
        <div class="grade-banner is-${ans.result}">
          <div>
            <span>${ans.result === "correct" ? "정답" : ans.result === "partial" ? "부분정답 (복습 권장)" : "오답"}</span>
            <span style="font-weight:500;font-size:13px;margin-left:8px;">${esc(ans.gradeDetail || "")}</span>
          </div>
          <div class="override-group">
            ${ans.result !== "correct" ? `<button class="btn btn-outline btn-sm" data-override="correct" type="button">정답으로 인정</button>` : ""}
            ${ans.result !== "wrong" ? `<button class="btn btn-outline btn-sm" data-override="wrong" type="button">오답으로 처리</button>` : ""}
          </div>
        </div>` : "";

      return `
        <div class="answer-input-wrap">
          <input id="shortAnswerInput" class="text-answer-input" type="text"
            placeholder="${q.type === "cloze" ? "빈칸에 들어갈 핵심어를 입력하세요" : "정답을 입력하세요 (한글·영문·약어 가능)"}"
            value="${esc(val)}" ${isRevealed && mode === "study" ? "readonly" : ""} autocomplete="off" />
          ${ans.hintShown && q.hint ? `<div class="hint-box">힌트: ${esc(q.hint)}</div>` : ""}
          ${!isRevealed ? `
            <div class="input-actions">
              <div>
                ${q.hint && !ans.hintShown ? `<button id="showHintBtn" class="btn btn-outline btn-sm" type="button">힌트 보기</button>` : ""}
              </div>
              <button id="submitTextBtn" class="btn btn-primary" type="button">
                ${mode === "exam" ? "답안 저장" : "채점 및 정답 확인"}
              </button>
            </div>` : ""}
          ${isRevealed ? `<div class="source-quote"><strong>등록 정답:</strong> ${esc(q.model_answer || (q.accepted_answers || []).join(" / "))}</div>` : ""}
          ${gradeBanner}
        </div>`;
    }

    if (q.type === "essay") {
      const val = ans.userAnswer ?? "";
      const kws = isRevealed ? detectEssayKeywords(q, val) : [];
      const hitCnt = kws.filter((k) => k.hit).length;
      const checkedSet = new Set(ans.rubricChecked || []);

      return `
        <div class="answer-input-wrap">
          <textarea id="essayInput" class="essay-textarea"
            placeholder="핵심 기전·감별 포인트·치료 원칙을 자유롭게 서술하세요. (눈으로 빠르게 회독하려면 비워두고 바로 '모범답안 확인'을 눌러도 됩니다)"
            ${isRevealed && mode === "study" ? "readonly" : ""}>${esc(val)}</textarea>

          ${!isRevealed ? `
            <div class="input-actions">
              <span class="quiz-shortcut-hint" style="font-size:12.5px;color:var(--ink-3);">Cmd/Ctrl + Enter로 바로 확인</span>
              <button id="submitEssayBtn" class="btn btn-primary" type="button">
                ${mode === "exam" ? "서술 답안 저장" : "모범답안 확인 및 루브릭 채점"}
              </button>
            </div>` : `
            <div class="rubric-panel">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                <strong style="font-size:14px;">자동 감지된 필수 핵심어 (${hitCnt} / ${kws.length})</strong>
                <span style="font-size:12px;color:var(--ink-3);">초록색: 내 답안에서 자동 감지됨</span>
              </div>
              <div class="kw-chips">
                ${kws.map((k) => `<span class="kw-chip ${k.hit ? "is-hit" : ""}">${k.hit ? "✓ " : "○ "}${esc(k.label)}</span>`).join("")}
              </div>

              <div class="form-label">모범 답안</div>
              <div class="model-answer-box">${esc(q.model_answer || "")}</div>

              <div class="form-label">채점 루브릭 체크리스트 (체크 후 자가채점 버튼을 누르세요)</div>
              <div class="rubric-list">
                ${(q.rubric || []).map((ritem, ri) => `
                  <label class="rubric-item">
                    <input type="checkbox" data-rubric="${ri}" ${checkedSet.has(ri) ? "checked" : ""} />
                    <span>${esc(ritem)}</span>
                  </label>`).join("")}
              </div>

              <div class="self-grade-bar">
                <button class="grade-btn g-correct ${ans.result === "correct" ? "is-picked" : ""}" data-essay-grade="correct" type="button">
                  완전정답 (간격 연장)
                </button>
                <button class="grade-btn g-partial ${ans.result === "partial" ? "is-picked" : ""}" data-essay-grade="partial" type="button">
                  부분정답·애매함 (내일 복습)
                </button>
                <button class="grade-btn g-wrong ${ans.result === "wrong" ? "is-picked" : ""}" data-essay-grade="wrong" type="button">
                  오답 (오답은행 추가)
                </button>
              </div>
            </div>`}
        </div>`;
    }

    return "";
  }

  function renderExplanationPanel(q, item, ans, progItem) {
    const expl = q.explanation || {};
    const crat = expl.choice_rationales;
    const keyAnsText = q.type !== "essay" ? formatCorrectAnswerText(q) : "";
    return `
      <section class="explanation-box">
        <div class="expl-origin">
          <span class="expl-origin-label">출제 단원</span>
          <span class="expl-origin-path">${esc(item.set_title)}${q.source_section ? ` › <strong>${esc(q.source_section)}</strong>` : ""}</span>
        </div>

        ${keyAnsText ? `
          <div class="ans-box">
            <div class="ans-cat">정답</div>
            <div class="ans-main">${esc(keyAnsText)}</div>
          </div>` : ""}

        <div class="expl-section">
          <h4>핵심 해설</h4>
          <p>${esc(expl.core_rationale || "")}</p>
        </div>

        ${expl.source_quote ? `
          <div class="expl-section">
            <h4>정리본 원문 근거</h4>
            <div class="source-quote">${esc(expl.source_quote)}</div>
          </div>` : ""}

        ${Array.isArray(crat) && crat.length > 0 ? `
          <div class="expl-section">
            <h4>선지별 감별 해설</h4>
            <ul class="choice-rationale-list">
              ${crat.map((r, ci) => `
                <li class="${ci === q.answer_index ? "is-ans" : ""}">
                  <strong>${ci + 1}번${ci === q.answer_index ? " (정답)" : ""}:</strong> ${esc(r)}
                </li>`).join("")}
            </ul>
          </div>` : ""}

        ${expl.extra_note ? `
          <div class="extra-note-box">
            <span class="extra-badge">정리본 외 보강 · 국시·교과서 확장</span>
            <div>${esc(expl.extra_note)}</div>
          </div>` : ""}

        ${item.source_note ? `
          <a class="obs-link-row" href="${esc(obsidianUri(item.source_note))}">
            <span class="obs-link-left">
              <span class="obs-badge">Obsidian</span>
              <span class="obs-link-path">${esc(item.source_note.replace(/\.md$/, ""))}</span>
            </span>
            <span class="obs-link-go">원문 열기 ${ICONS.external}</span>
          </a>` : ""}

        <div class="memo-row">
          <input id="memoInput" class="memo-input" type="text" placeholder="이 문항에 대한 나만의 암기 팁·메모 저장..." value="${esc(progItem.note || "")}" />
          <button id="saveMemoBtn" class="btn btn-outline btn-sm" type="button">메모 저장</button>
        </div>
      </section>`;
  }

  function bindQuizEvents(root, item, q, ans, isRevealed, progItem) {
    const quiz = state.quiz;
    const idx = quiz.index;

    const setAns = (patch) => {
      quiz.answers[idx] = { ...(quiz.answers[idx] || {}), ...patch };
    };

    $("#exitQuizBtn", root)?.addEventListener("click", async () => {
      await persistActiveSession();
      if (state.runtimeMode === "cloud") flushOutbox({ silent: true });
      stopTimer();
      state.view = "dashboard";
      render();
    });

    $("#toggleNavBtn", root)?.addEventListener("click", () => {
      state.navOpen = !state.navOpen;
      render();
    });

    $$("[data-jump]", root).forEach((b) =>
      b.addEventListener("click", () => {
        quiz.index = Number(b.dataset.jump);
        persistActiveSession();
        render();
        window.scrollTo({ top: 0, behavior: "instant" });
      })
    );

    $("#questionImg", root)?.addEventListener("click", async () => {
      let src = mediaUrl(q.image, item.source_note);
      if (!src && state.runtimeMode === "cloud") {
        src = await ensureQuestionImageLoaded(q.image);
      }
      if (!src) return;
      $("#lightboxImg").src = src;
      $("#lightboxCaption").textContent = q.image_caption || q.image;
      $("#lightbox").hidden = false;
    });

    $("#bookmarkBtn", root)?.addEventListener("click", async () => {
      await persistProgressBookmark({
        set_id: item.set_id,
        question_id: q.id,
        bookmarked: !progItem.bookmarked,
      });
      render();
    });

    // O/X
    $$("[data-ox]", root).forEach((btn) =>
      btn.addEventListener("click", async () => {
        const val = btn.dataset.ox === "true";
        if (quiz.mode === "exam" && !quiz.examSubmitted) {
          setAns({ userAnswer: val });
          persistActiveSession();
          render();
        } else {
          const result = val === q.answer ? "correct" : "wrong";
          setAns({ userAnswer: val, result, revealed: true });
          await persistProgressAnswer(item, result, val ? "O" : "X");
          persistActiveSession();
          render();
        }
      })
    );

    // MCQ
    $$("[data-choice]", root).forEach((btn) =>
      btn.addEventListener("click", async () => {
        const ci = Number(btn.dataset.choice);
        if (quiz.mode === "exam" && !quiz.examSubmitted) {
          setAns({ userAnswer: ci });
          persistActiveSession();
          render();
        } else {
          const result = ci === q.answer_index ? "correct" : "wrong";
          setAns({ userAnswer: ci, result, revealed: true });
          await persistProgressAnswer(item, result, `${ci + 1}번. ${q.choices[ci]}`);
          persistActiveSession();
          render();
        }
      })
    );

    $$("[data-elim]", root).forEach((btn) =>
      btn.addEventListener("click", () => {
        const ci = Number(btn.dataset.elim);
        const set = new Set(ans.eliminated || []);
        if (set.has(ci)) set.delete(ci);
        else set.add(ci);
        setAns({ eliminated: [...set] });
        render();
      })
    );

    // Cloze / Short Answer
    $("#showHintBtn", root)?.addEventListener("click", () => {
      setAns({ hintShown: true });
      render();
    });

    const handleShortSubmit = async () => {
      const val = $("#shortAnswerInput", root)?.value ?? "";
      if (quiz.mode === "exam" && !quiz.examSubmitted) {
        setAns({ userAnswer: val });
        persistActiveSession();
        showToast("답안이 저장되었습니다.", 1600);
        render();
      } else {
        const g = gradeShortOrCloze(q, val);
        setAns({ userAnswer: val, result: g.result, gradeDetail: g.detail, revealed: true });
        await persistProgressAnswer(item, g.result, val);
        persistActiveSession();
        render();
      }
    };

    $("#submitTextBtn", root)?.addEventListener("click", handleShortSubmit);
    $("#shortAnswerInput", root)?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !isRevealed) {
        e.preventDefault();
        handleShortSubmit();
      }
    });

    $$("[data-override]", root).forEach((btn) =>
      btn.addEventListener("click", async () => {
        const newRes = btn.dataset.override;
        setAns({ result: newRes, gradeDetail: newRes === "correct" ? "수동으로 정답 처리됨" : "수동으로 오답 처리됨" });
        await persistProgressAnswer(item, newRes, ans.userAnswer ?? "", true);
        persistActiveSession();
        render();
      })
    );

    // Essay
    const handleEssayReveal = () => {
      const val = $("#essayInput", root)?.value ?? "";
      if (quiz.mode === "exam" && !quiz.examSubmitted) {
        setAns({ userAnswer: val });
        persistActiveSession();
        showToast("서술 답안이 저장되었습니다.", 1600);
        render();
      } else {
        setAns({ userAnswer: val, revealed: true });
        persistActiveSession();
        render();
      }
    };

    $("#submitEssayBtn", root)?.addEventListener("click", handleEssayReveal);
    $("#essayInput", root)?.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !isRevealed) {
        e.preventDefault();
        handleEssayReveal();
      }
    });

    $$("[data-rubric]", root).forEach((cb) =>
      cb.addEventListener("change", () => {
        const ri = Number(cb.dataset.rubric);
        const set = new Set(ans.rubricChecked || []);
        if (cb.checked) set.add(ri);
        else set.delete(ri);
        setAns({ rubricChecked: [...set] });
      })
    );

    $$("[data-essay-grade]", root).forEach((btn) =>
      btn.addEventListener("click", async () => {
        const grade = btn.dataset.essayGrade;
        const alreadyGraded = Boolean(ans.result);
        setAns({ result: grade, revealed: true });
        await persistProgressAnswer(item, grade, ans.userAnswer ?? "", alreadyGraded);
        persistActiveSession();
        render();
      })
    );

    $("#saveMemoBtn", root)?.addEventListener("click", async () => {
      const noteText = $("#memoInput", root)?.value ?? "";
      await persistProgressBookmark({
        set_id: item.set_id,
        question_id: q.id,
        note: noteText,
      });
      showToast("문항 메모가 저장되었습니다.", 2000);
    });

    const submitExam = async () => {
      for (let i = 0; i < quiz.items.length; i++) {
        const it = quiz.items[i];
        const qq = it.question;
        const a = quiz.answers[i] || {};
        if (qq.type === "ox") {
          const r = a.userAnswer === qq.answer ? "correct" : "wrong";
          quiz.answers[i] = { ...a, result: r, revealed: true };
          await persistProgressAnswer(it, r, a.userAnswer === true ? "O" : a.userAnswer === false ? "X" : "미응답");
        } else if (qq.type === "mcq_basic" || qq.type === "clinical_mcq") {
          const r = a.userAnswer === qq.answer_index ? "correct" : "wrong";
          quiz.answers[i] = { ...a, result: r, revealed: true };
          const label = typeof a.userAnswer === "number" ? `${a.userAnswer + 1}번. ${qq.choices[a.userAnswer]}` : "미응답";
          await persistProgressAnswer(it, r, label);
        } else if (qq.type === "cloze" || qq.type === "short_answer") {
          const g = gradeShortOrCloze(qq, a.userAnswer || "");
          quiz.answers[i] = { ...a, result: g.result, gradeDetail: g.detail, revealed: true };
          await persistProgressAnswer(it, g.result, a.userAnswer || "미응답");
        } else if (qq.type === "essay") {
          const r = a.result || (a.userAnswer?.trim() ? "partial" : "wrong");
          quiz.answers[i] = { ...a, result: r, revealed: true };
          await persistProgressAnswer(it, r, a.userAnswer || "미응답");
        }
      }
      quiz.examSubmitted = true;
      stopTimer();
      await finishQuizToSummary();
    };

    $("#submitExamBtn", root)?.addEventListener("click", submitExam);

    const goPrev = () => {
      if (quiz.index > 0) {
        quiz.index--;
        persistActiveSession();
        render();
        window.scrollTo({ top: 0, behavior: "instant" });
      }
    };
    const goNext = () => {
      if (quiz.index < quiz.items.length - 1) {
        quiz.index++;
        persistActiveSession();
        render();
        window.scrollTo({ top: 0, behavior: "instant" });
      }
    };

    $("#prevBtn", root)?.addEventListener("click", goPrev);
    $("#nextBtn", root)?.addEventListener("click", goNext);
    $("#finishBtn", root)?.addEventListener("click", () => {
      if (quiz.mode === "exam" && !quiz.examSubmitted) submitExam();
      else finishQuizToSummary();
    });

    // Gentle horizontal swipe navigation on touch devices
    const swipeEl = $("#quizSwipeArea", root);
    if (swipeEl && isMobileDevice) {
      let sx = 0, sy = 0, tracking = false;
      swipeEl.addEventListener("touchstart", (e) => {
        const tag = (e.target?.tagName || "").toLowerCase();
        if (tag === "input" || tag === "textarea" || tag === "select" || e.touches.length !== 1) return;
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        tracking = true;
      }, { passive: true });
      swipeEl.addEventListener("touchend", (e) => {
        if (!tracking || !e.changedTouches.length) return;
        tracking = false;
        const dx = e.changedTouches[0].clientX - sx;
        const dy = e.changedTouches[0].clientY - sy;
        if (Math.abs(dx) > 78 && Math.abs(dx) > Math.abs(dy) * 2.2) {
          if (dx < 0) goNext();
          else goPrev();
        }
      }, { passive: true });
    }
  }

  async function finishQuizToSummary() {
    stopTimer();
    const quiz = state.quiz;
    let c = 0, p = 0, w = 0;
    for (let i = 0; i < quiz.items.length; i++) {
      const r = quiz.answers[i]?.result;
      if (r === "correct") c++;
      else if (r === "partial") p++;
      else w++;
    }
    state.quiz.completed = true;
    const completedCompact = buildCompactSession(quiz, { markCompleted: true });
    const { saved_sessions, deleted_session_ids } = upsertIntoSavedSessions(completedCompact);
    state.progress.sessions.active = null;
    await persistProgressSession({
      active: null,
      settings: { saved_sessions, deleted_session_ids },
      log_completed: {
        title: quiz.title,
        mode: quiz.mode,
        total: quiz.items.length,
        correct: c,
        partial: p,
        wrong: w,
        elapsed_sec: quiz.elapsedSec,
      },
    });
    if (state.runtimeMode === "cloud") flushOutbox({ silent: true });
    state.view = "summary";
    render();
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  /* ----- Session Summary View ----- */
  function renderSummaryView(root) {
    const quiz = state.quiz;
    if (!quiz) {
      state.view = "dashboard";
      render();
      return;
    }

    let correct = 0, partial = 0, wrong = 0;
    const wrongItems = [];
    const byStage = { 1: [0, 0], 2: [0, 0], 3: [0, 0] };

    quiz.items.forEach((it, i) => {
      const r = quiz.answers[i]?.result || "wrong";
      byStage[it.question.stage][1]++;
      if (r === "correct") {
        correct++;
        byStage[it.question.stage][0]++;
      } else if (r === "partial") {
        partial++;
        wrongItems.push({ it, idx: i, result: r });
      } else {
        wrong++;
        wrongItems.push({ it, idx: i, result: r });
      }
    });

    const pct = Math.round((correct / quiz.items.length) * 100);

    root.innerHTML = `
      <div class="summary-card">
        <span class="pill pill-neutral">${quiz.mode === "exam" ? "시험 모드 완료" : "학습 세션 완료"}</span>
        <h2 style="margin:8px 0 4px;font-size:22px;">${esc(quiz.title)}</h2>
        <p style="margin:0;color:var(--ink-3);font-size:13.5px;">소요 시간 ${formatDuration(quiz.elapsedSec)} · 전체 ${quiz.items.length}문항</p>

        <div class="summary-stats">
          <div class="kpi-card">
            <span class="kpi-label">정답률</span>
            <span class="kpi-value" style="color:var(--primary)">${pct}%</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">완전정답</span>
            <span class="kpi-value" style="color:var(--correct)">${correct}</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">부분정답·애매함</span>
            <span class="kpi-value" style="color:var(--partial)">${partial}</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">오답</span>
            <span class="kpi-value" style="color:var(--wrong)">${wrong}</span>
          </div>
        </div>

        <div class="stage-strip">
          ${[1, 2, 3].map((st) => {
            const [ok, tot] = byStage[st];
            const sp = tot ? Math.round((ok / tot) * 100) : 0;
            return `
              <div class="stage-box s${st}" style="cursor:default;">
                <div class="stage-box-top"><span>${STAGE_NAMES[st]}</span><span>${tot ? `${sp}%` : "-"}</span></div>
                <div class="progress-track"><div class="progress-fill" style="width:${sp}%"></div></div>
                <div class="stage-box-foot">${ok} / ${tot} 정답</div>
              </div>`;
          }).join("")}
        </div>

        <div style="display:flex;flex-wrap:wrap;gap:10px;margin:20px 0;">
          ${wrongItems.length > 0 ? `
            <button id="retryWrongBtn" class="btn btn-primary" type="button">틀린·애매한 ${wrongItems.length}문항 바로 다시 풀기</button>
            <button id="exportSessionWrongBtn" class="btn btn-outline" type="button">이번 오답 Obsidian(.md) 내보내기</button>
          ` : ""}
          <button id="reviewAllAnswersBtn" class="btn btn-subtle" type="button">문항별 해설 다시 보기</button>
          <button id="backDashBtn" class="btn btn-outline" type="button">대시보드로 돌아가기</button>
        </div>

        ${wrongItems.length > 0 ? `
          <h3 style="margin:22px 0 8px;font-size:15px;">오답 및 부분정답 목록 (${wrongItems.length})</h3>
          <div class="bank-list">
            ${wrongItems.map(({ it, idx, result }) => `
              <div class="bank-row">
                <div class="bank-row-main">
                  <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                    <span class="pill pill-s${it.question.stage}">${it.question.stage}단계</span>
                    <span class="pill ${result === "partial" ? "pill-partial" : "pill-wrong"}">${result === "partial" ? "부분정답" : "오답"}</span>
                    <span class="section-crumb">${esc(it.question.source_section)}</span>
                  </div>
                  <p class="bank-stem">${esc(it.question.stem)}</p>
                </div>
                <button class="btn btn-outline btn-sm" data-open-idx="${idx}" type="button">해설 보기</button>
              </div>`).join("")}
          </div>` : ""}
      </div>
    `;

    $("#retryWrongBtn", root)?.addEventListener("click", () => {
      beginQuizSession({
        title: `${quiz.title} · 오답 재도전`,
        mode: "study",
        items: wrongItems.map((w) => w.it),
        index: 0,
        elapsedSec: 0,
        answers: {},
        examSubmitted: false,
      });
    });

    $("#exportSessionWrongBtn", root)?.addEventListener("click", () => {
      const keys = wrongItems.map((w) => itemKey(w.it.set_id, w.it.question.id));
      const uniqueSets = [...new Set(wrongItems.map((w) => w.it.set_id))];
      exportWrongNotes({
        item_keys: keys,
        set_id: uniqueSets.length === 1 ? uniqueSets[0] : null,
        title: `${quiz.title} 오답노트`,
      });
    });

    $("#reviewAllAnswersBtn", root)?.addEventListener("click", () => {
      quiz.examSubmitted = true;
      quiz.index = 0;
      state.view = "quiz";
      render();
    });

    $$("[data-open-idx]", root).forEach((b) =>
      b.addEventListener("click", () => {
        quiz.examSubmitted = true;
        quiz.index = Number(b.dataset.openIdx);
        state.view = "quiz";
        render();
      })
    );

    $("#backDashBtn", root)?.addEventListener("click", () => {
      state.view = "dashboard";
      render();
    });
  }

  /* ---------- Global Navigation, Online/Offline, Keyboard ---------- */
  $("#brandBtn")?.addEventListener("click", () => {
    stopTimer();
    state.view = "dashboard";
    render();
  });

  $$(".nav-tab, .mob-tab").forEach((btn) =>
    btn.addEventListener("click", () => {
      stopTimer();
      state.view = btn.dataset.view;
      render();
      window.scrollTo({ top: 0, behavior: "instant" });
    })
  );

  $("#syncStatusPill")?.addEventListener("click", () => {
    stopTimer();
    state.view = "sync";
    render();
  });

  $("#resumeBannerBtn")?.addEventListener("click", resumeSavedSession);

  $("#refreshBtn")?.addEventListener("click", async () => {
    state.setCache = {};
    await loadAllData({ silent: false });
    showToast("최신 데이터로 새로고침했습니다.", 2000);
  });

  $("#themeToggleBtn")?.addEventListener("click", async () => {
    const cur = document.documentElement.getAttribute("data-theme") || "light";
    const next = cur === "light" ? "dark" : "light";
    applyTheme(next);
    await persistProgressSession({ settings: { theme: next } });
  });

  window.addEventListener("online", () => {
    state.online = true;
    updateTopbarBadges();
    if (state.runtimeMode === "cloud" && state.cloudCfg) {
      flushOutbox({ silent: false });
    }
  });

  window.addEventListener("offline", () => {
    state.online = false;
    updateTopbarBadges();
    if (state.runtimeMode === "cloud") {
      showToast("오프라인으로 전환되었습니다. 캐시된 단원은 계속 풀 수 있습니다.", 3000);
    }
  });

  const closeLightbox = () => { $("#lightbox").hidden = true; };
  $("#lightboxClose")?.addEventListener("click", closeLightbox);
  $("#lightboxBackdrop")?.addEventListener("click", closeLightbox);

  document.addEventListener("keydown", (e) => {
    if (!$("#lightbox").hidden && e.key === "Escape") {
      closeLightbox();
      return;
    }
    if (state.view !== "quiz" || !state.quiz) return;
    const tag = (document.activeElement?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return;

    const q = state.quiz.items[state.quiz.index]?.question;
    if (!q) return;

    if (e.key === "ArrowLeft") $("#prevBtn")?.click();
    else if (e.key === "ArrowRight") ($("#nextBtn") || $("#finishBtn"))?.click();
    else if (e.key.toLowerCase() === "b") $("#bookmarkBtn")?.click();
    else if (q.type === "ox") {
      if (e.key.toLowerCase() === "o" || e.key === "1") $('[data-ox="true"]')?.click();
      if (e.key.toLowerCase() === "x" || e.key === "2") $('[data-ox="false"]')?.click();
    } else if ((q.type === "mcq_basic" || q.type === "clinical_mcq") && /^[1-5]$/.test(e.key)) {
      $(`[data-choice="${Number(e.key) - 1}"]`)?.click();
    } else if (e.key === "Enter") {
      const ans = state.quiz.answers[state.quiz.index];
      if (ans?.revealed) ($("#nextBtn") || $("#finishBtn"))?.click();
    }
  });

  /* ---------- Boot Sequence ---------- */
  async function boot() {
    state.obsPrefs = loadObsidianPrefs();
    applyTheme(localStorage.getItem("sq_theme") || "light");

    // Detect #connect=... hash (URL fragments are NEVER sent to GitHub Pages servers!)
    if (location.hash && location.hash.startsWith("#connect=")) {
      try {
        const cfg = decodeConnectCode(location.hash);
        saveStoredCloudCfg(cfg);
        history.replaceState(null, "", location.pathname + location.search);
        showToast("연결 코드가 자동 인식되었습니다!", 2800);
      } catch (err) {
        showToast(`연결 링크 오류: ${esc(err.message)}`, 4500);
      }
    }

    // Detect Local Hub vs Cloud PWA Mode
    let isLocalHub = false;
    if (location.hostname === "127.0.0.1" || location.hostname === "localhost") {
      try {
        const res = await fetch("/api/health", { cache: "no-store" });
        if (res.ok) {
          const data = await res.json();
          if (data?.service === "obsidian-study-quiz-hub") isLocalHub = true;
        }
      } catch (_) {}
    }

    state.runtimeMode = isLocalHub ? "local" : "cloud";
    if (state.runtimeMode === "cloud") {
      state.cloudCfg = loadStoredCloudCfg();
      // Register Service Worker in Cloud PWA mode for full offline App Shell
      if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
        navigator.serviceWorker.register("./sw.js").catch(() => {});
      }
    }

    await loadAllData({ silent: true });
  }

  boot().catch((err) => {
    $("#mainContent").innerHTML = `
      <div class="empty-card">
        <h2>초기화 오류</h2>
        <p>${esc(err.message)}</p>
      </div>`;
  });
})();
