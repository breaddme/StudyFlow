/**
 * Exam-prep tools: Pomodoro Focus Timer (with Web Audio chime & brown noise),
 * Scientific Expression Evaluator, and per-subject Scratchpad Drawer.
 * Zero external dependencies.
 */

const POMO_STORAGE_KEY = "studyflow.pomo";
const SCRATCH_PREFIX = "studyflow.scratch.";

export function getTodayDateKey() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function readPomoState() {
  try {
    const raw = localStorage.getItem(POMO_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function writePomoState(obj) {
  try {
    localStorage.setItem(POMO_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // Ignore storage restriction
  }
}

export function getTodayPomos() {
  const saved = readPomoState();
  return saved.date === getTodayDateKey() ? Number(saved.count || 0) : 0;
}

function incrementTodayPomos() {
  const today = getTodayDateKey();
  const next = getTodayPomos() + 1;
  writePomoState({ date: today, count: next });
  return next;
}

function formatClock(totalSec) {
  const s = Math.max(0, Math.ceil(totalSec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

/**
 * Strict token-validated scientific expression evaluator (no raw eval).
 */
export function evaluateMathExpr(rawExpr, angleMode = "deg", lastAns = 0) {
  const input = String(rawExpr ?? "").trim();
  if (!input) throw new Error("Enter a math expression (e.g. sqrt(2*9.8*10)).");

  // Validate allowed characters
  if (/[^0-9A-Za-z_+\-*/^().,\s]/.test(input)) {
    throw new Error("Unsupported character in expression.");
  }

  // Validate every identifier against strict math allowlist
  const allowedIds = new Set([
    "sin", "cos", "tan", "asin", "acos", "atan",
    "sqrt", "abs", "ln", "log", "exp", "pi", "e", "ans",
  ]);
  // Strip numeric scientific notation (e.g. 1.013e5, 1e-3, .5E+2) before validating identifiers
  const strippedSci = input.replace(/(?:\d+(?:\.\d*)?|\.\d+)[eE][+-]?\d+/g, " ");
  const tokens = strippedSci.match(/[A-Za-z_][A-Za-z0-9_]*/g) || [];
  for (const tok of tokens) {
    if (!allowedIds.has(tok.toLowerCase())) {
      throw new Error(`Unknown symbol '${tok}'. Allowed: sin, cos, tan, asin, acos, atan, sqrt, abs, ln, log, exp, pi, e, ans.`);
    }
  }

  // Normalize power ^ -> ** and lowercase function names (keep scientific E inside numbers untouched)
  let expr = input.replace(/\^/g, "**");
  expr = expr.replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g, (id) => id.toLowerCase());

  const toRad = angleMode === "deg" ? (x) => (x * Math.PI) / 180 : (x) => x;
  const fromRad = angleMode === "deg" ? (x) => (x * 180) / Math.PI : (x) => x;

  const scope = {
    sin: (x) => Math.sin(toRad(x)),
    cos: (x) => Math.cos(toRad(x)),
    tan: (x) => Math.tan(toRad(x)),
    asin: (x) => fromRad(Math.asin(x)),
    acos: (x) => fromRad(Math.acos(x)),
    atan: (x) => fromRad(Math.atan(x)),
    sqrt: (x) => Math.sqrt(x),
    abs: (x) => Math.abs(x),
    ln: (x) => Math.log(x),
    log: (x) => Math.log10(x),
    exp: (x) => Math.exp(x),
    pi: Math.PI,
    e: Math.E,
    ans: Number.isFinite(Number(lastAns)) ? Number(lastAns) : 0,
  };

  let val;
  try {
    const fn = new Function(...Object.keys(scope), `"use strict"; return (${expr});`);
    val = fn(...Object.values(scope));
  } catch {
    throw new Error("Invalid syntax — check parentheses or operators.");
  }

  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error("Result is undefined or infinite.");
  }
  if (Math.abs(val) < 1e-14) return 0;
  return Number(val.toPrecision(12));
}

export function formatMathResult(num) {
  if (num === 0) return "0";
  const abs = Math.abs(num);
  if (abs >= 1e9 || abs < 1e-5) return num.toExponential(5).replace(/\.?0+e/, "e");
  return String(num);
}

// --- Web Audio Helpers (Chime + Ambient Brown/Rain Focus Noise) ---

let sharedAudioCtx = null;
function ensureAudioCtx() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!sharedAudioCtx) sharedAudioCtx = new Ctx();
  if (sharedAudioCtx.state === "suspended") {
    sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

function playGentleChime() {
  try {
    const ctx = ensureAudioCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const freqs = [880, 1318.51]; // A5 -> E6
    freqs.forEach((f, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(f, now + idx * 0.16);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.16);
      gain.gain.exponentialRampToValueAtTime(0.12, now + idx * 0.16 + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.16 + 0.55);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.16);
      osc.stop(now + idx * 0.16 + 0.6);
    });
  } catch {
    // Audio playback optional
  }
}

function createNoiseController() {
  let source = null;
  let gainNode = null;
  let filterNode = null;

  return {
    start(volume = 0.25) {
      const ctx = ensureAudioCtx();
      if (!ctx) return false;
      this.stop();
      const sampleRate = ctx.sampleRate;
      const length = sampleRate * 4;
      const buffer = ctx.createBuffer(1, length, sampleRate);
      const data = buffer.getChannelData(0);
      let lastOut = 0;
      for (let i = 0; i < length; i += 1) {
        const white = Math.random() * 2 - 1;
        lastOut = (lastOut + 0.025 * white) / 1.025;
        data[i] = lastOut * 2.8;
      }
      source = ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;

      filterNode = ctx.createBiquadFilter();
      filterNode.type = "lowpass";
      filterNode.frequency.value = 380;

      gainNode = ctx.createGain();
      gainNode.gain.value = Math.max(0.01, Math.min(0.8, Number(volume) || 0.25)) * 0.4;

      source.connect(filterNode);
      filterNode.connect(gainNode);
      gainNode.connect(ctx.destination);
      source.start();
      return true;
    },
    setVolume(volume) {
      if (gainNode) {
        gainNode.gain.value = Math.max(0.01, Math.min(0.8, Number(volume) || 0.25)) * 0.4;
      }
    },
    stop() {
      try {
        if (source) {
          source.stop();
          source.disconnect();
        }
        if (filterNode) filterNode.disconnect();
        if (gainNode) gainNode.disconnect();
      } catch {
        // Ignore cleanup errors
      }
      source = null;
      filterNode = null;
      gainNode = null;
    },
  };
}

export function initStudyTools({ onPomoComplete } = {}) {
  // --- Pomodoro Elements ---
  const pomoBtn = document.getElementById("pomoToggleBtn");
  const pomoPopover = document.getElementById("pomoPopover");
  const pomoTopTime = document.getElementById("pomoTopTime");
  const pomoBigTime = document.getElementById("pomoBigTime");
  const pomoPhasePill = document.getElementById("pomoPhasePill");
  const pomoStartBtn = document.getElementById("pomoStartBtn");
  const pomoResetBtn = document.getElementById("pomoResetBtn");
  const pomoSkipBtn = document.getElementById("pomoSkipBtn");
  const pomoFocusInput = document.getElementById("pomoFocusMins");
  const pomoBreakInput = document.getElementById("pomoBreakMins");
  const pomoTodayCount = document.getElementById("pomoTodayCount");
  const pomoNoiseToggle = document.getElementById("pomoNoiseToggle");
  const pomoNoiseVol = document.getElementById("pomoNoiseVol");

  const noise = createNoiseController();
  let pomo = {
    phase: "focus", // "focus" | "break"
    focusMin: 25,
    breakMin: 5,
    remainingSec: 25 * 60,
    running: false,
    endAt: 0,
    intervalId: null,
  };

  function syncPomoUI() {
    const str = formatClock(pomo.remainingSec);
    if (pomoTopTime) pomoTopTime.textContent = str;
    if (pomoBigTime) pomoBigTime.textContent = str;
    if (pomoBtn) {
      pomoBtn.classList.toggle("is-running", pomo.running);
      pomoBtn.classList.toggle("is-break", pomo.phase === "break");
    }
    if (pomoPhasePill) {
      pomoPhasePill.textContent = pomo.phase === "focus" ? "Focus Session" : "Break Time";
      pomoPhasePill.className = `pill ${pomo.phase === "focus" ? "pill-primary" : "pill-success"}`;
    }
    if (pomoStartBtn) {
      pomoStartBtn.textContent = pomo.running ? "Pause" : "Start";
    }
    if (pomoTodayCount) {
      pomoTodayCount.textContent = String(getTodayPomos());
    }
  }

  function stopPomoTick() {
    if (pomo.intervalId) {
      clearInterval(pomo.intervalId);
      pomo.intervalId = null;
    }
    pomo.running = false;
  }

  function switchPhase(nextPhase, autoStart = false) {
    stopPomoTick();
    pomo.phase = nextPhase;
    pomo.remainingSec = (nextPhase === "focus" ? pomo.focusMin : pomo.breakMin) * 60;
    if (autoStart) startPomo();
    else syncPomoUI();
  }

  function tickPomo() {
    if (!pomo.running) return;
    const rem = Math.max(0, Math.ceil((pomo.endAt - Date.now()) / 1000));
    pomo.remainingSec = rem;
    if (rem <= 0) {
      playGentleChime();
      const finishedPhase = pomo.phase;
      if (finishedPhase === "focus") {
        incrementTodayPomos();
        if (typeof onPomoComplete === "function") onPomoComplete();
        switchPhase("break", false);
      } else {
        switchPhase("focus", false);
      }
      return;
    }
    syncPomoUI();
  }

  function startPomo() {
    if (pomo.running) return;
    if (pomo.remainingSec <= 0) {
      pomo.remainingSec = (pomo.phase === "focus" ? pomo.focusMin : pomo.breakMin) * 60;
    }
    pomo.running = true;
    pomo.endAt = Date.now() + pomo.remainingSec * 1000;
    pomo.intervalId = setInterval(tickPomo, 250);
    syncPomoUI();
  }

  function pausePomo() {
    if (!pomo.running) return;
    pomo.remainingSec = Math.max(0, Math.ceil((pomo.endAt - Date.now()) / 1000));
    stopPomoTick();
    syncPomoUI();
  }

  function resetPomo() {
    stopPomoTick();
    pomo.remainingSec = (pomo.phase === "focus" ? pomo.focusMin : pomo.breakMin) * 60;
    syncPomoUI();
  }

  function closePomoPopover() {
    if (pomoPopover) pomoPopover.hidden = true;
  }

  pomoBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (pomoPopover) {
      pomoPopover.hidden = !pomoPopover.hidden;
      syncPomoUI();
    }
  });

  pomoPopover?.addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => closePomoPopover());

  pomoStartBtn?.addEventListener("click", () => {
    if (pomo.running) pausePomo();
    else startPomo();
  });
  pomoResetBtn?.addEventListener("click", resetPomo);
  pomoSkipBtn?.addEventListener("click", () => {
    switchPhase(pomo.phase === "focus" ? "break" : "focus", false);
  });

  document.querySelectorAll("[data-pomo-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const [f, b] = btn.dataset.pomoPreset.split("/").map((n) => parseInt(n, 10));
      if (!f || !b) return;
      pomo.focusMin = f;
      pomo.breakMin = b;
      if (pomoFocusInput) pomoFocusInput.value = String(f);
      if (pomoBreakInput) pomoBreakInput.value = String(b);
      switchPhase("focus", false);
    });
  });

  const applyCustomDurations = () => {
    const f = Math.max(1, Math.min(180, parseInt(pomoFocusInput?.value || "25", 10) || 25));
    const b = Math.max(1, Math.min(60, parseInt(pomoBreakInput?.value || "5", 10) || 5));
    pomo.focusMin = f;
    pomo.breakMin = b;
    if (!pomo.running) {
      pomo.remainingSec = (pomo.phase === "focus" ? f : b) * 60;
      syncPomoUI();
    }
  };
  pomoFocusInput?.addEventListener("change", applyCustomDurations);
  pomoBreakInput?.addEventListener("change", applyCustomDurations);

  pomoNoiseToggle?.addEventListener("change", () => {
    if (pomoNoiseToggle.checked) {
      noise.start(parseFloat(pomoNoiseVol?.value || "0.25"));
    } else {
      noise.stop();
    }
  });
  pomoNoiseVol?.addEventListener("input", () => {
    noise.setVolume(parseFloat(pomoNoiseVol.value || "0.25"));
  });

  syncPomoUI();

  // --- Calculator & Scratchpad Drawer ---
  const toolsBtn = document.getElementById("toolsDrawerBtn");
  const toolsDrawer = document.getElementById("toolsDrawer");
  const toolsBackdrop = document.getElementById("toolsBackdrop");
  const closeToolsBtn = document.getElementById("closeToolsDrawerBtn");
  const calcInput = document.getElementById("calcInput");
  const calcEvalBtn = document.getElementById("calcEvalBtn");
  const calcAngleBtn = document.getElementById("calcAngleToggle");
  const calcOutput = document.getElementById("calcOutput");
  const calcHistoryEl = document.getElementById("calcHistory");
  const scratchArea = document.getElementById("scratchpadArea");
  const clearScratchBtn = document.getElementById("clearScratchBtn");
  const toolsSubjectLabel = document.getElementById("toolsSubjectLabel");

  let angleMode = "deg";
  let lastAns = 0;
  let calcHistory = [];
  let currentSubjectId = "";

  function openToolsDrawer() {
    closePomoPopover();
    if (toolsDrawer) toolsDrawer.hidden = false;
    if (toolsBackdrop) toolsBackdrop.hidden = false;
    calcInput?.focus();
  }

  function closeToolsDrawer() {
    if (toolsDrawer) toolsDrawer.hidden = true;
    if (toolsBackdrop) toolsBackdrop.hidden = true;
  }

  function renderCalcHistory() {
    if (!calcHistoryEl) return;
    if (!calcHistory.length) {
      calcHistoryEl.innerHTML = `<p class="muted-xs">Recent calculations appear here (click to reuse).</p>`;
      return;
    }
    calcHistoryEl.innerHTML = calcHistory.slice(0, 6).map((item, idx) => `
      <button type="button" class="calc-hist-row" data-hist-idx="${idx}">
        <span class="calc-hist-expr">${item.expr.replace(/</g, "&lt;")}</span>
        <strong class="calc-hist-res">= ${item.resStr}</strong>
      </button>
    `).join("");
  }

  function runCalc() {
    if (!calcInput || !calcOutput) return;
    const raw = calcInput.value.trim();
    if (!raw) return;
    try {
      const val = evaluateMathExpr(raw, angleMode, lastAns);
      lastAns = val;
      const resStr = formatMathResult(val);
      calcOutput.textContent = `= ${resStr}`;
      calcOutput.classList.remove("is-error");
      calcHistory.unshift({ expr: raw, resStr });
      calcHistory = calcHistory.slice(0, 12);
      renderCalcHistory();
    } catch (err) {
      calcOutput.textContent = err.message;
      calcOutput.classList.add("is-error");
    }
  }

  toolsBtn?.addEventListener("click", openToolsDrawer);
  closeToolsBtn?.addEventListener("click", closeToolsDrawer);
  toolsBackdrop?.addEventListener("click", closeToolsDrawer);

  calcEvalBtn?.addEventListener("click", runCalc);
  calcInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runCalc();
    }
  });

  calcAngleBtn?.addEventListener("click", () => {
    angleMode = angleMode === "deg" ? "rad" : "deg";
    calcAngleBtn.textContent = angleMode.toUpperCase();
    if (calcInput?.value.trim()) runCalc();
  });

  document.querySelectorAll("[data-calc-insert]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!calcInput) return;
      const token = btn.dataset.calcInsert;
      if (token === "CLEAR") {
        calcInput.value = "";
        if (calcOutput) {
          calcOutput.textContent = "= 0";
          calcOutput.classList.remove("is-error");
        }
        calcInput.focus();
        return;
      }
      const start = calcInput.selectionStart ?? calcInput.value.length;
      const end = calcInput.selectionEnd ?? calcInput.value.length;
      calcInput.value = calcInput.value.slice(0, start) + token + calcInput.value.slice(end);
      const pos = start + token.length;
      calcInput.setSelectionRange(pos, pos);
      calcInput.focus();
    });
  });

  calcHistoryEl?.addEventListener("click", (e) => {
    const row = e.target.closest("[data-hist-idx]");
    if (!row || !calcInput) return;
    const item = calcHistory[parseInt(row.dataset.histIdx, 10)];
    if (!item) return;
    calcInput.value = item.expr;
    runCalc();
  });

  scratchArea?.addEventListener("input", () => {
    if (!currentSubjectId) return;
    try {
      localStorage.setItem(SCRATCH_PREFIX + currentSubjectId, scratchArea.value);
    } catch {
      // Ignore quota errors
    }
  });

  clearScratchBtn?.addEventListener("click", () => {
    if (!scratchArea) return;
    scratchArea.value = "";
    if (currentSubjectId) {
      try {
        localStorage.removeItem(SCRATCH_PREFIX + currentSubjectId);
      } catch {
        // Ignore
      }
    }
  });

  renderCalcHistory();

  return {
    syncSubject(subjectId, subjectLabel) {
      currentSubjectId = subjectId || "";
      if (toolsSubjectLabel) {
        toolsSubjectLabel.textContent = subjectLabel ? `Notes for ${subjectLabel}` : "Subject Scratchpad";
      }
      if (scratchArea) {
        try {
          scratchArea.value = currentSubjectId ? (localStorage.getItem(SCRATCH_PREFIX + currentSubjectId) || "") : "";
        } catch {
          scratchArea.value = "";
        }
      }
    },
    openToolsDrawer,
    closeToolsDrawer,
    closePomoPopover,
  };
}
