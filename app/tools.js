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
 * Strict token-validated scientific expression compiler & evaluator (no raw eval).
 * Supports implicit multiplication (2pi, 3sin(30), 2x), factorials (5!),
 * hyperbolic/inverse trig, cbrt, abs, ln, log, exp, mod %, constants pi/e/ans, and variable x.
 */
function factorial(n) {
  if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n || n > 170) return NaN;
  let res = 1;
  for (let i = 2; i <= n; i += 1) res *= i;
  return res;
}

const ALLOWED_MATH_IDS = new Set([
  "sin", "cos", "tan", "asin", "acos", "atan",
  "sinh", "cosh", "tanh",
  "sqrt", "cbrt", "abs", "ln", "log", "exp", "fact",
  "pi", "e", "ans", "x",
]);

function normalizeMathSource(rawExpr, allowX = false) {
  let input = String(rawExpr ?? "").trim();
  if (!input) throw new Error("Enter a math expression (e.g. 2sin(30) + sqrt(16)).");

  // Normalize unicode operators if pasted
  input = input
    .replace(/×/g, "*")
    .replace(/÷/g, "/")
    .replace(/[−–]/g, "-")
    .replace(/π/g, "pi");

  if (/[^0-9A-Za-z_+\-*/^%().,!\s]/.test(input)) {
    throw new Error("Unsupported character in expression.");
  }

  // Strip numeric scientific notation (e.g. 1.5e3, 1e-4) before identifier checks
  const strippedSci = input.replace(/(?:\d+(?:\.\d*)?|\.\d+)[eE][+-]?\d+/g, " ");
  const tokens = strippedSci.match(/[A-Za-z_][A-Za-z0-9_]*/g) || [];
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (!ALLOWED_MATH_IDS.has(low) || (!allowX && low === "x")) {
      throw new Error(`Unknown symbol '${tok}'.`);
    }
  }

  // Protect scientific notation literals before implicit-multiplication transforms
  const sciTokens = [];
  let expr = input.replace(/(?:\d+(?:\.\d*)?|\.\d+)[eE][+-]?\d+/g, (m) => {
    const idx = sciTokens.length;
    sciTokens.push(m);
    return `__SCI${idx}__`;
  });

  // Lowercase identifiers (skipping __SCI#__ placeholders)
  expr = expr.replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g, (id) => (id.startsWith("__SCI") ? id : id.toLowerCase()));

  // Convert postfix factorials: (expr)! or number! or x! -> fact(...)
  for (let pass = 0; pass < 4 && expr.includes("!"); pass += 1) {
    expr = expr.replace(/(\d+(?:\.\d+)?|pi|e|x|ans|__SCI\d+__)\s*!/g, "fact($1)");
    expr = expr.replace(/(\([^()]+\))\s*!/g, "fact$1");
  }
  if (expr.includes("!")) {
    throw new Error("Invalid factorial syntax.");
  }

  // Implicit multiplication: 2x, 2pi, 2sin(x), 2(3+4), (2)(3), pi(2), x(x+1), )x
  expr = expr
    .replace(/(\d|\)|__SCI\d+__)\s*(\()/g, "$1*$2")
    .replace(/(\d|\)|__SCI\d+__)\s*(?=[a-z])/g, "$1*")
    .replace(/\b(pi|e|x|ans)\s*(\()/g, "$1*$2")
    .replace(/\b(pi|e|x|ans)\s*(?=\d)/g, "$1*");

  // Restore scientific notation literals
  expr = expr.replace(/__SCI(\d+)__/g, (_, i) => sciTokens[Number(i)]);

  // Power operator ^ -> ** (wrap unary minus outside the full power: -x^2 -> -(x**2))
  expr = expr.replace(/(^|[+\-*/(,\s])-\s*([A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?|\([^()]+\))\s*\^\s*([+-]?(?:[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?|\([^()]+\)))/g, "$1-($2**$3)");
  expr = expr.replace(/\^/g, "**");
  return expr;
}

export function compileMathFn(rawExpr, angleMode = "rad", lastAns = 0) {
  const expr = normalizeMathSource(rawExpr, true);
  const toRad = angleMode === "deg" ? (v) => (v * Math.PI) / 180 : (v) => v;
  const fromRad = angleMode === "deg" ? (v) => (v * 180) / Math.PI : (v) => v;

  const scope = {
    sin: (v) => Math.sin(toRad(v)),
    cos: (v) => Math.cos(toRad(v)),
    tan: (v) => Math.tan(toRad(v)),
    asin: (v) => fromRad(Math.asin(v)),
    acos: (v) => fromRad(Math.acos(v)),
    atan: (v) => fromRad(Math.atan(v)),
    sinh: (v) => Math.sinh(v),
    cosh: (v) => Math.cosh(v),
    tanh: (v) => Math.tanh(v),
    sqrt: (v) => Math.sqrt(v),
    cbrt: (v) => Math.cbrt(v),
    abs: (v) => Math.abs(v),
    ln: (v) => Math.log(v),
    log: (v) => Math.log10(v),
    exp: (v) => Math.exp(v),
    fact: factorial,
    pi: Math.PI,
    e: Math.E,
    ans: Number.isFinite(Number(lastAns)) ? Number(lastAns) : 0,
  };

  let compiled;
  try {
    compiled = new Function(...Object.keys(scope), "x", `"use strict"; return (${expr});`);
  } catch {
    throw new Error("Invalid syntax — check parentheses or operators.");
  }
  const baseArgs = Object.values(scope);
  return (xVal) => compiled(...baseArgs, xVal);
}

export function evaluateMathExpr(rawExpr, angleMode = "deg", lastAns = 0) {
  const expr = normalizeMathSource(rawExpr, false);
  const fn = compileMathFn(expr, angleMode, lastAns);
  let val;
  try {
    val = fn(0);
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
  let calcMemory = 0;
  let hasMemory = false;
  let shiftMode = false;
  let calcMode = "sci"; // "sci" | "graph"
  let calcHistory = [];
  let currentSubjectId = "";

  const calcModeSciBtn = document.getElementById("calcModeSciBtn");
  const calcModeGraphBtn = document.getElementById("calcModeGraphBtn");
  const calcSciPanel = document.getElementById("calcSciPanel");
  const calcGraphPanel = document.getElementById("calcGraphPanel");
  const calcShiftBtn = document.getElementById("calcShiftBtn");
  const calcShiftBadge = document.getElementById("calcShiftBadge");
  const calcMemBadge = document.getElementById("calcMemBadge");

  // Graph Maker elements
  const graphFnInputs = [
    document.getElementById("graphFn1"),
    document.getElementById("graphFn2"),
    document.getElementById("graphFn3"),
  ];
  const graphCanvas = document.getElementById("calcGraphCanvas");
  const graphReadout = document.getElementById("graphReadout");
  const graphError = document.getElementById("graphError");
  const graphAngleNote = document.getElementById("graphAngleNote");
  const graphPlotBtn = document.getElementById("graphPlotBtn");
  const graphZoomInBtn = document.getElementById("graphZoomInBtn");
  const graphZoomOutBtn = document.getElementById("graphZoomOutBtn");
  const graphResetBtn = document.getElementById("graphResetBtn");

  const GRAPH_COLORS = ["#c2410c", "#1b5e43", "#1d4ed8"];
  let graphView = { cx: 0, cy: 0, spanX: 12 };
  let graphFns = [];
  let graphHoverPx = null;
  let graphDragging = false;
  let graphDragStart = null;

  function setShiftMode(next) {
    shiftMode = Boolean(next);
    calcShiftBtn?.classList.toggle("active", shiftMode);
    if (calcShiftBadge) calcShiftBadge.hidden = !shiftMode;
    document.querySelectorAll("[data-shift-label]").forEach((btn) => {
      btn.textContent = shiftMode ? btn.dataset.shiftLabel : btn.dataset.label;
    });
  }

  function syncMemBadge() {
    if (calcMemBadge) calcMemBadge.hidden = !hasMemory;
  }

  function setCalcMode(mode) {
    calcMode = mode === "graph" ? "graph" : "sci";
    const isGraph = calcMode === "graph";
    calcModeSciBtn?.classList.toggle("active", !isGraph);
    calcModeSciBtn?.setAttribute("aria-selected", String(!isGraph));
    calcModeGraphBtn?.classList.toggle("active", isGraph);
    calcModeGraphBtn?.setAttribute("aria-selected", String(isGraph));
    if (calcSciPanel) calcSciPanel.hidden = isGraph;
    if (calcGraphPanel) calcGraphPanel.hidden = !isGraph;
    if (isGraph) {
      compileAndDrawGraph();
    } else {
      calcInput?.focus();
    }
  }

  function niceGridStep(span) {
    const raw = span / 6;
    const pow = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / pow;
    if (norm < 1.5) return pow;
    if (norm < 3.5) return 2 * pow;
    if (norm < 7.5) return 5 * pow;
    return 10 * pow;
  }

  function compileGraphFunctions() {
    const compiled = [];
    const errs = [];
    // Grapher uses RAD by default unless user explicitly switched, show current mode
    const gAngle = angleMode;
    if (graphAngleNote) graphAngleNote.textContent = gAngle.toUpperCase();
    graphFnInputs.forEach((inp, idx) => {
      const txt = inp?.value.trim() || "";
      if (!txt) return;
      try {
        compiled.push({ fn: compileMathFn(txt, gAngle, lastAns), color: GRAPH_COLORS[idx], label: `f${idx + 1}`, expr: txt });
      } catch (err) {
        errs.push(`f${idx + 1}: ${err.message}`);
      }
    });
    if (graphError) {
      if (errs.length) {
        graphError.textContent = errs.join(" | ");
        graphError.hidden = false;
      } else {
        graphError.hidden = true;
      }
    }
    graphFns = compiled;
  }

  function drawGraph() {
    if (!graphCanvas) return;
    const ctx = graphCanvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = graphCanvas.getBoundingClientRect();
    const cssW = Math.max(240, Math.round(rect.width || 380));
    const cssH = Math.max(200, Math.round(rect.height || 250));
    if (graphCanvas.width !== Math.round(cssW * dpr) || graphCanvas.height !== Math.round(cssH * dpr)) {
      graphCanvas.width = Math.round(cssW * dpr);
      graphCanvas.height = Math.round(cssH * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const cs = getComputedStyle(document.documentElement);
    const bg = cs.getPropertyValue("--bg").trim() || "#f4efe6";
    const gridCol = cs.getPropertyValue("--border").trim() || "#ddd4c3";
    const axisCol = cs.getPropertyValue("--text-muted").trim() || "#575046";
    const textCol = cs.getPropertyValue("--text-faint").trim() || "#877d6e";

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, cssW, cssH);

    const spanX = graphView.spanX;
    const spanY = spanX * (cssH / cssW);
    const xMin = graphView.cx - spanX / 2;
    const xMax = graphView.cx + spanX / 2;
    const yMin = graphView.cy - spanY / 2;
    const yMax = graphView.cy + spanY / 2;

    const toPxX = (x) => ((x - xMin) / spanX) * cssW;
    const toPxY = (y) => cssH - ((y - yMin) / spanY) * cssH;
    const toMathX = (px) => xMin + (px / cssW) * spanX;

    // Grid lines
    const step = niceGridStep(spanX);
    ctx.lineWidth = 1;
    ctx.strokeStyle = gridCol;
    ctx.beginPath();
    const startX = Math.floor(xMin / step) * step;
    for (let x = startX; x <= xMax + step * 0.5; x += step) {
      const px = Math.round(toPxX(x)) + 0.5;
      ctx.moveTo(px, 0);
      ctx.lineTo(px, cssH);
    }
    const startY = Math.floor(yMin / step) * step;
    for (let y = startY; y <= yMax + step * 0.5; y += step) {
      const py = Math.round(toPxY(y)) + 0.5;
      ctx.moveTo(0, py);
      ctx.lineTo(cssW, py);
    }
    ctx.stroke();

    // Axes
    ctx.strokeStyle = axisCol;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    if (yMin <= 0 && yMax >= 0) {
      const y0 = Math.round(toPxY(0)) + 0.5;
      ctx.moveTo(0, y0);
      ctx.lineTo(cssW, y0);
    }
    if (xMin <= 0 && xMax >= 0) {
      const x0 = Math.round(toPxX(0)) + 0.5;
      ctx.moveTo(x0, 0);
      ctx.lineTo(x0, cssH);
    }
    ctx.stroke();

    // Tick labels
    ctx.fillStyle = textCol;
    ctx.font = "10.5px 'JetBrains Mono', monospace";
    const axisY = Math.min(cssH - 14, Math.max(12, toPxY(0) + 12));
    const axisX = Math.min(cssW - 28, Math.max(4, toPxX(0) + 4));
    for (let x = startX; x <= xMax; x += step) {
      if (Math.abs(x) < step * 1e-6) continue;
      const px = toPxX(x);
      if (px > 14 && px < cssW - 14) {
        ctx.fillText(String(Number(x.toPrecision(4))), px - 8, axisY);
      }
    }
    for (let y = startY; y <= yMax; y += step) {
      if (Math.abs(y) < step * 1e-6) continue;
      const py = toPxY(y);
      if (py > 12 && py < cssH - 8) {
        ctx.fillText(String(Number(y.toPrecision(4))), axisX, py + 3);
      }
    }

    // Plot curves with discontinuity clipping
    const samples = cssW * 2;
    for (const item of graphFns) {
      ctx.strokeStyle = item.color;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      let penDown = false;
      let prevPy = 0;
      for (let i = 0; i <= samples; i += 1) {
        const px = (i / samples) * cssW;
        const x = toMathX(px);
        let y;
        try {
          y = item.fn(x);
        } catch {
          y = NaN;
        }
        if (typeof y !== "number" || !Number.isFinite(y) || Math.abs(y - graphView.cy) > spanY * 12) {
          penDown = false;
          continue;
        }
        const py = toPxY(y);
        if (penDown && Math.abs(py - prevPy) > cssH * 0.9) {
          penDown = false;
        }
        if (!penDown) {
          ctx.moveTo(px, py);
          penDown = true;
        } else {
          ctx.lineTo(px, py);
        }
        prevPy = py;
      }
      ctx.stroke();
    }

    // Hover crosshair & coordinate readout
    if (graphHoverPx !== null && graphHoverPx >= 0 && graphHoverPx <= cssW) {
      const x = toMathX(graphHoverPx);
      ctx.save();
      ctx.strokeStyle = axisCol;
      ctx.setLineDash([3, 3]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(graphHoverPx, 0);
      ctx.lineTo(graphHoverPx, cssH);
      ctx.stroke();
      ctx.restore();

      const parts = [`x = ${x.toFixed(2)}`];
      for (const item of graphFns) {
        let y = NaN;
        try { y = item.fn(x); } catch { y = NaN; }
        if (Number.isFinite(y)) {
          const py = toPxY(y);
          if (py >= -6 && py <= cssH + 6) {
            ctx.fillStyle = item.color;
            ctx.beginPath();
            ctx.arc(graphHoverPx, py, 4, 0, Math.PI * 2);
            ctx.fill();
          }
          parts.push(`${item.label} = ${formatMathResult(Number(y.toPrecision(5)))}`);
        }
      }
      if (graphReadout) graphReadout.textContent = parts.join("   |   ");
    }
  }

  function compileAndDrawGraph() {
    compileGraphFunctions();
    drawGraph();
  }

  function openToolsDrawer() {
    closePomoPopover();
    if (toolsDrawer) toolsDrawer.hidden = false;
    if (toolsBackdrop) toolsBackdrop.hidden = false;
    if (calcMode === "graph") {
      requestAnimationFrame(compileAndDrawGraph);
    } else {
      calcInput?.focus();
    }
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

  calcModeSciBtn?.addEventListener("click", () => setCalcMode("sci"));
  calcModeGraphBtn?.addEventListener("click", () => {
    if (angleMode === "deg") {
      angleMode = "rad";
      if (calcAngleBtn) calcAngleBtn.textContent = "RAD";
    }
    setCalcMode("graph");
  });

  calcShiftBtn?.addEventListener("click", () => setShiftMode(!shiftMode));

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
    if (calcMode === "graph") {
      compileAndDrawGraph();
    } else if (calcInput?.value.trim()) {
      runCalc();
    }
  });

  function insertAtCursor(token) {
    if (!calcInput) return;
    const start = calcInput.selectionStart ?? calcInput.value.length;
    const end = calcInput.selectionEnd ?? calcInput.value.length;
    calcInput.value = calcInput.value.slice(0, start) + token + calcInput.value.slice(end);
    const pos = start + token.length;
    calcInput.setSelectionRange(pos, pos);
    calcInput.focus();
  }

  document.querySelectorAll("[data-calc-insert]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const token = (shiftMode && btn.dataset.shiftInsert) ? btn.dataset.shiftInsert : btn.dataset.calcInsert;
      insertAtCursor(token);
      if (shiftMode) setShiftMode(false);
    });
  });

  document.querySelectorAll("[data-calc-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!calcInput) return;
      const act = btn.dataset.calcAction;
      if (act === "CLEAR") {
        calcInput.value = "";
        if (calcOutput) {
          calcOutput.textContent = "= 0";
          calcOutput.classList.remove("is-error");
        }
        calcInput.focus();
        return;
      }
      if (act === "BACKSPACE") {
        const start = calcInput.selectionStart ?? calcInput.value.length;
        const end = calcInput.selectionEnd ?? calcInput.value.length;
        if (start !== end) {
          calcInput.value = calcInput.value.slice(0, start) + calcInput.value.slice(end);
          calcInput.setSelectionRange(start, start);
        } else if (start > 0) {
          calcInput.value = calcInput.value.slice(0, start - 1) + calcInput.value.slice(start);
          calcInput.setSelectionRange(start - 1, start - 1);
        }
        calcInput.focus();
        return;
      }
      if (act === "NEGATE") {
        const val = calcInput.value.trim();
        if (!val) {
          insertAtCursor("-");
        } else if (val.startsWith("-(") && val.endsWith(")")) {
          calcInput.value = val.slice(2, -1);
        } else if (val.startsWith("-")) {
          calcInput.value = val.slice(1);
        } else {
          calcInput.value = `-(${val})`;
        }
        calcInput.focus();
        return;
      }
      if (act === "MC") {
        calcMemory = 0;
        hasMemory = false;
        syncMemBadge();
        return;
      }
      if (act === "MR") {
        insertAtCursor(formatMathResult(calcMemory));
        return;
      }
      if (act === "M+" || act === "M-") {
        if (calcInput.value.trim()) runCalc();
        calcMemory += act === "M+" ? lastAns : -lastAns;
        hasMemory = true;
        syncMemBadge();
      }
    });
  });

  // Graph Maker events
  graphPlotBtn?.addEventListener("click", compileAndDrawGraph);
  graphFnInputs.forEach((inp) => {
    inp?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        compileAndDrawGraph();
      }
    });
  });

  graphZoomInBtn?.addEventListener("click", () => {
    graphView.spanX = Math.max(0.5, graphView.spanX * 0.65);
    drawGraph();
  });
  graphZoomOutBtn?.addEventListener("click", () => {
    graphView.spanX = Math.min(200, graphView.spanX * 1.5);
    drawGraph();
  });
  graphResetBtn?.addEventListener("click", () => {
    graphView = { cx: 0, cy: 0, spanX: 12 };
    drawGraph();
  });

  document.querySelectorAll("[data-graph-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const parts = btn.dataset.graphPreset.split("|");
      graphFnInputs.forEach((inp, i) => {
        if (inp) inp.value = parts[i] || "";
      });
      graphView = { cx: 0, cy: 0, spanX: 12 };
      compileAndDrawGraph();
    });
  });

  graphCanvas?.addEventListener("pointerdown", (e) => {
    graphDragging = true;
    graphDragStart = { x: e.clientX, y: e.clientY, cx: graphView.cx, cy: graphView.cy };
    graphCanvas.setPointerCapture?.(e.pointerId);
  });
  graphCanvas?.addEventListener("pointermove", (e) => {
    const rect = graphCanvas.getBoundingClientRect();
    graphHoverPx = e.clientX - rect.left;
    if (graphDragging && graphDragStart) {
      const dxPx = e.clientX - graphDragStart.x;
      const dyPx = e.clientY - graphDragStart.y;
      const unitsPerPx = graphView.spanX / Math.max(1, rect.width);
      graphView.cx = graphDragStart.cx - dxPx * unitsPerPx;
      graphView.cy = graphDragStart.cy + dyPx * unitsPerPx;
    }
    drawGraph();
  });
  graphCanvas?.addEventListener("pointerup", () => {
    graphDragging = false;
    graphDragStart = null;
  });
  graphCanvas?.addEventListener("pointerleave", () => {
    graphDragging = false;
    graphDragStart = null;
    graphHoverPx = null;
    if (graphReadout) graphReadout.textContent = "Hover or drag to inspect";
    drawGraph();
  });
  graphCanvas?.addEventListener("wheel", (e) => {
    e.preventDefault();
    const factor = e.deltaY > 0 ? 1.18 : 0.85;
    graphView.spanX = Math.max(0.5, Math.min(200, graphView.spanX * factor));
    drawGraph();
  }, { passive: false });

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
