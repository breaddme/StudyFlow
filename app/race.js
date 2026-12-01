const FIREBASE_CONFIG = {
  apiKey: "AIzaSyD1uEvahAn9MwoKZUDjwQamO5oRsB6GtCk",
  authDomain: "studyflowy-c653b.firebaseapp.com",
  databaseURL: "https://studyflowy-c653b-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "studyflowy-c653b",
  storageBucket: "studyflowy-c653b.firebasestorage.app",
  messagingSenderId: "971270893276",
  appId: "1:971270893276:web:cf7baea56a6da709b24e19",
};

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const NAME_STORAGE_KEY = "studyflow.raceName";
const PLAYER_ID_STORAGE_KEY = "studyflow.racePlayerId";
const COUNTS = [5, 10, 15, 20];
const PRANK_COOLDOWN_MS = 10000;
const PRANK_DEFS = {
  shake: {
    icon: "🫨",
    key: "race.prankShake",
    label: "Screen Shake",
    hitKey: "race.prankHitShake",
    hitFallback: "{name} shook your screen!",
    ms: 3000,
  },
  blur: {
    icon: "🌫️",
    key: "race.prankBlur",
    label: "Ink Blur",
    hitKey: "race.prankHitBlur",
    hitFallback: "{name} splashed ink on your screen!",
    ms: 3500,
  },
  flip: {
    icon: "🙃",
    key: "race.prankFlip",
    label: "Flip Card",
    hitKey: "race.prankHitFlip",
    hitFallback: "{name} flipped your question upside down!",
    ms: 4000,
  },
};

let fbPromise = null;

const race = {
  code: "",
  room: null,
  roundKey: "",
  unsubscribe: null,
  onDisconnectRef: null,
  timerId: null,
  container: null,
  ctx: null,
  index: 0,
  answers: {},
  streak: 0,
  bestStreak: 0,
  solutionOpen: false,
  localFinished: false,
  busy: false,
  draftCode: "",
  filters: { topicId: "all", difficulty: "all", type: "all", count: "10" },
  prankCooldownUntil: 0,
  prankCooldownTimer: null,
  lastPrankId: "",
  activePrank: null,
};

export function hasActiveRace() {
  return Boolean(race.code && race.room);
}

function getPlayerId() {
  let id = sessionStorage.getItem(PLAYER_ID_STORAGE_KEY);
  if (!id) {
    const rand = typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
    id = `p_${rand}`;
    sessionStorage.setItem(PLAYER_ID_STORAGE_KEY, id);
  }
  return id;
}

function getSavedName() {
  return localStorage.getItem(NAME_STORAGE_KEY) || "";
}

function saveName(name) {
  localStorage.setItem(NAME_STORAGE_KEY, name);
}

function normalizeCode(raw) {
  return String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 6);
}

function generateRoomCode() {
  let code = "";
  for (let i = 0; i < 6; i += 1) {
    code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return code;
}

function formatDuration(totalSec) {
  const sec = Math.max(0, Math.floor(totalSec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function tr(ctx, key, fallback, vars) {
  const res = ctx?.t ? ctx.t(key, vars) : key;
  if (res && res !== key) return res;
  let out = fallback;
  if (vars && typeof vars === "object") {
    out = out.replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : `{${k}}`));
  }
  return out;
}

async function getFb() {
  if (!fbPromise) {
    fbPromise = (async () => {
      const [appMod, dbMod] = await Promise.all([
        import("https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js"),
        import("https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js"),
      ]);
      const app = appMod.getApps().length
        ? appMod.getApp()
        : appMod.initializeApp(FIREBASE_CONFIG);
      return {
        db: dbMod.getDatabase(app),
        ref: dbMod.ref,
        set: dbMod.set,
        get: dbMod.get,
        update: dbMod.update,
        remove: dbMod.remove,
        onValue: dbMod.onValue,
        onDisconnect: dbMod.onDisconnect,
      };
    })().catch((err) => {
      fbPromise = null;
      throw err;
    });
  }
  return fbPromise;
}

function clearRaceTimer() {
  if (race.timerId) {
    clearInterval(race.timerId);
    race.timerId = null;
  }
}

function clearActivePrank() {
  if (race.activePrank?.timerId) {
    clearTimeout(race.activePrank.timerId);
  }
  race.activePrank = null;
  const card = document.getElementById("raceQuestionCard");
  if (card) {
    card.classList.remove("race-prank-shake", "race-prank-blur", "race-prank-flip");
    card.querySelector(".race-ink-overlay")?.remove();
  }
}

function clearPrankCooldownTimer() {
  if (race.prankCooldownTimer) {
    clearInterval(race.prankCooldownTimer);
    race.prankCooldownTimer = null;
  }
}

function detachListener() {
  clearRaceTimer();
  clearActivePrank();
  clearPrankCooldownTimer();
  race.prankCooldownUntil = 0;
  if (race.unsubscribe) {
    race.unsubscribe();
    race.unsubscribe = null;
  }
  if (race.onDisconnectRef) {
    race.onDisconnectRef.cancel().catch(() => {});
    race.onDisconnectRef = null;
  }
}

function resetLocalRound() {
  clearActivePrank();
  clearPrankCooldownTimer();
  race.prankCooldownUntil = 0;
  race.lastPrankId = "";
  race.index = 0;
  race.answers = {};
  race.streak = 0;
  race.bestStreak = 0;
  race.solutionOpen = false;
  race.localFinished = false;
}

function getMatchingQuestions(ctx, topicId, difficulty, questionType = "all") {
  const questions = ctx.getState().study?.questions || [];
  const typeOf = ctx.getQuestionType || ((q) => q?.type || "mcq");
  return questions.filter((q) => {
    if (topicId && topicId !== "all" && q.topicId !== topicId) return false;
    if (difficulty && difficulty !== "all" && q.difficulty !== difficulty) return false;
    if (questionType && questionType !== "all" && typeOf(q) !== questionType) return false;
    return true;
  });
}

function resolveRoomQuestions(ctx, room) {
  const all = ctx.getState().study?.questions || [];
  const byId = new Map(all.map((q) => [q.id, q]));
  return (room?.questionIds || []).map((id) => byId.get(id)).filter(Boolean);
}

function rankPlayers(playersObj) {
  return Object.entries(playersObj || {})
    .map(([id, p]) => ({ id, ...(p || {}) }))
    .sort((a, b) => {
      const cDiff = (b.correct || 0) - (a.correct || 0);
      if (cDiff !== 0) return cDiff;
      const aFin = Number(a.finishedAt || 0);
      const bFin = Number(b.finishedAt || 0);
      if (Boolean(aFin) !== Boolean(bFin)) return aFin ? -1 : 1;
      if (aFin && bFin && aFin !== bFin) return aFin - bFin;
      const aDiff = (b.answered || 0) - (a.answered || 0);
      if (aDiff !== 0) return aDiff;
      const jDiff = (a.joinedAt || 0) - (b.joinedAt || 0);
      if (jDiff !== 0) return jDiff;
      return a.id.localeCompare(b.id);
    });
}

function roundKeyFor(room) {
  if (!room) return "";
  const ids = Array.isArray(room.questionIds) ? room.questionIds.join(",") : "";
  return `${room.startedAt || 0}_${ids}`;
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

function renderScoreboardRowsHtml(ctx, room, { showAccuracy = false } = {}) {
  const { escapeHtml } = ctx;
  const playerId = getPlayerId();
  const total = (room?.questionIds || []).length;
  const ranked = rankPlayers(room?.players);
  if (!ranked.length) {
    return `<p class="muted-xs">${escapeHtml(tr(ctx, "race.waitingPlayers", "Waiting for players…"))}</p>`;
  }

  const cooldownMs = Math.max(0, race.prankCooldownUntil - Date.now());
  const cooldownSec = Math.ceil(cooldownMs / 1000);
  const canSendPranks = room?.status === "racing" && !showAccuracy && !race.localFinished;

  return ranked.map((p, idx) => {
    const rank = idx + 1;
    const isMe = p.id === playerId;
    const isLeader = rank === 1 && ((p.correct || 0) > 0 || (p.answered || 0) > 0);
    const isOffline = p.online === false;
    const isHost = p.id === room.hostId;
    const answered = Number(p.answered || 0);
    const correct = Number(p.correct || 0);
    const streak = Number(p.streak || 0);
    const pct = total ? Math.min(100, Math.round((answered / total) * 100)) : 0;
    const acc = total ? Math.round((correct / total) * 100) : 0;

    let statusText;
    if (p.finishedAt && room.startedAt) {
      const elapsed = Math.max(0, Math.round((p.finishedAt - room.startedAt) / 1000));
      statusText = tr(ctx, "race.statusFinished", "Done in {time}", { time: formatDuration(elapsed) });
    } else {
      statusText = tr(ctx, "race.statusRacing", "{answered}/{total}", { answered, total });
    }

    const rowCls = [
      "race-player-row",
      isMe ? "is-me" : "",
      isLeader ? "is-leader" : "",
      isOffline ? "is-offline" : "",
      isHost ? "is-host" : "",
    ].filter(Boolean).join(" ");

    const isDone = Number(p.finishedAt || 0) > 0;
    const showRowPranks = canSendPranks && !isMe && !isOffline && !isDone;

    return `
      <div class="${rowCls}">
        <div class="race-player-head">
          <div class="race-player-ident">
            <span class="race-player-rank">#${rank}</span>
            <span class="race-player-name">${escapeHtml(p.name || "Player")}</span>
            ${isMe ? `<span class="pill pill-primary">${escapeHtml(tr(ctx, "race.youBadge", "You"))}</span>` : ""}
            ${streak >= 3 ? `<span class="race-streak-pill" title="${escapeHtml(tr(ctx, "race.streakLabel", "{n} streak", { n: streak }))}">🔥${streak}</span>` : ""}
            ${isOffline ? `<span class="pill">${escapeHtml(tr(ctx, "race.offline", "Offline"))}</span>` : ""}
          </div>
          <div style="font-family:var(--font-mono); font-size:13px; white-space:nowrap; flex-shrink:0;">
            <strong>${correct}/${total}</strong>${showAccuracy ? ` <span class="muted-xs">(${acc}%)</span>` : ""}
          </div>
        </div>
        <div class="race-progress-track">
          <div class="race-progress-fill${isDone ? " is-done" : ""}" style="width:${pct}%"></div>
        </div>
        <div class="race-player-meta-row">
          <span class="race-player-meta">${escapeHtml(statusText)}</span>
          ${showRowPranks ? `
            <div class="race-prank-bar" role="group" aria-label="Prank ${escapeHtml(p.name || "Player")}">
              ${Object.entries(PRANK_DEFS).map(([type, def]) => {
                const label = tr(ctx, def.key, def.label);
                const tip = cooldownSec > 0
                  ? tr(ctx, "race.prankCooldown", "Wait {s}s before sending another prank", { s: cooldownSec })
                  : label;
                return `<button type="button" class="race-prank-btn" data-prank="${type}" data-target="${escapeHtml(p.id)}" data-target-name="${escapeHtml(p.name || "Player")}" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}" ${cooldownSec > 0 ? "disabled" : ""}>${def.icon}${cooldownSec > 0 ? `<span>${cooldownSec}s</span>` : ""}</button>`;
              }).join("")}
            </div>
          ` : ""}
        </div>
      </div>
    `;
  }).join("");
}

function renderLobbyPlayersHtml(ctx, room) {
  const { escapeHtml } = ctx;
  const playerId = getPlayerId();
  const list = Object.entries(room?.players || {})
    .map(([id, p]) => ({ id, ...(p || {}) }))
    .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));

  return list.map((p) => {
    const isMe = p.id === playerId;
    const isHost = p.id === room.hostId;
    const isOffline = p.online === false;
    const cls = [
      "race-player-row",
      isMe ? "is-me" : "",
      isHost ? "is-host" : "",
      isOffline ? "is-offline" : "",
    ].filter(Boolean).join(" ");

    return `
      <div class="${cls}">
        <div class="race-player-head">
          <div class="race-player-ident">
            ${isHost ? `<span aria-hidden="true">👑</span>` : ""}
            <span class="race-player-name">${escapeHtml(p.name || "Player")}</span>
            ${isHost ? `<span class="pill pill-warning">${escapeHtml(tr(ctx, "race.hostBadge", "Host"))}</span>` : ""}
            ${isMe ? `<span class="pill pill-primary">${escapeHtml(tr(ctx, "race.youBadge", "You"))}</span>` : ""}
          </div>
          <span class="pill ${isOffline ? "" : "pill-success"}" style="flex-shrink:0;">${escapeHtml(tr(ctx, isOffline ? "race.offline" : "race.online", isOffline ? "Offline" : "Online"))}</span>
        </div>
      </div>
    `;
  }).join("");
}

function renderPodiumHtml(ctx, room) {
  const { escapeHtml } = ctx;
  const total = (room?.questionIds || []).length;
  const top3 = rankPlayers(room?.players).slice(0, 3);
  const medals = ["🥇", "🥈", "🥉"];
  const slotCls = ["is-first", "is-second", "is-third"];

  return top3.map((p, idx) => {
    const correct = Number(p.correct || 0);
    const acc = total ? Math.round((correct / total) * 100) : 0;
    const elapsed = p.finishedAt && room.startedAt
      ? formatDuration(Math.max(0, Math.round((p.finishedAt - room.startedAt) / 1000)))
      : "—";
    return `
      <div class="card race-podium-slot ${slotCls[idx]}">
        <div class="race-podium-medal" aria-hidden="true">${medals[idx]}</div>
        <div class="race-podium-name">${escapeHtml(p.name || "Player")}</div>
        <div class="race-podium-score"><strong>${correct}/${total}</strong> <span class="muted-xs">${escapeHtml(tr(ctx, "race.accuracy", "{pct}%", { pct: acc }))}</span></div>
        <div class="muted-xs">${escapeHtml(tr(ctx, "race.finishTime", "Time: {time}", { time: elapsed }))}</div>
      </div>
    `;
  }).join("");
}

function playPrankSound() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ac = new AudioCtx();
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(520, ac.currentTime);
    osc.frequency.exponentialRampToValueAtTime(190, ac.currentTime + 0.18);
    gain.gain.setValueAtTime(0.12, ac.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + 0.22);
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start();
    osc.stop(ac.currentTime + 0.23);
    osc.onended = () => { ac.close().catch(() => {}); };
  } catch {
    // Audio optional
  }
}

function applyActivePrankToCard(ctx) {
  const card = document.getElementById("raceQuestionCard");
  if (!card) return;
  card.classList.remove("race-prank-shake", "race-prank-blur", "race-prank-flip");
  card.querySelector(".race-ink-overlay")?.remove();

  const active = race.activePrank;
  if (!active || Date.now() >= active.endsAt) {
    race.activePrank = null;
    return;
  }

  card.classList.add(`race-prank-${active.type}`);
  if (active.type === "blur" && active.tapsLeft > 0) {
    const overlay = document.createElement("button");
    overlay.type = "button";
    overlay.className = "race-ink-overlay";
    overlay.textContent = tr(ctx, "race.prankWipe", "Wipe ink! ({n})", { n: active.tapsLeft });
    overlay.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!race.activePrank) return;
      race.activePrank.tapsLeft -= 1;
      if (race.activePrank.tapsLeft <= 0) {
        clearActivePrank();
      } else {
        overlay.textContent = tr(ctx, "race.prankWipe", "Wipe ink! ({n})", { n: race.activePrank.tapsLeft });
      }
    });
    card.appendChild(overlay);
  }
}

function triggerIncomingPrank(ctx, prank) {
  const def = PRANK_DEFS[prank?.type];
  if (!def || race.localFinished) return;

  clearActivePrank();
  const sender = prank.fromName || "Someone";
  playPrankSound();
  ctx.showToast(tr(ctx, def.hitKey, def.hitFallback, { name: sender }), "error");

  const endsAt = Date.now() + def.ms;
  const timerId = setTimeout(() => {
    clearActivePrank();
  }, def.ms);

  race.activePrank = {
    type: prank.type,
    endsAt,
    tapsLeft: prank.type === "blur" ? 2 : 0,
    timerId,
  };
  applyActivePrankToCard(ctx);
}

async function sendPrank(ctx, targetId, targetName, type) {
  const def = PRANK_DEFS[type];
  if (!def || !race.code || !race.room || race.room.status !== "racing") return;
  const now = Date.now();
  if (now < race.prankCooldownUntil) return;

  const myId = getPlayerId();
  const myName = race.room.players?.[myId]?.name || getSavedName() || "Player";
  race.prankCooldownUntil = now + PRANK_COOLDOWN_MS;

  clearPrankCooldownTimer();
  const refreshBar = () => {
    const sb = document.getElementById("raceScoreboardList");
    if (sb && race.room?.status === "racing" && !race.localFinished) {
      sb.innerHTML = renderScoreboardRowsHtml(ctx, race.room);
    }
    if (Date.now() >= race.prankCooldownUntil) {
      clearPrankCooldownTimer();
    }
  };
  refreshBar();
  race.prankCooldownTimer = setInterval(refreshBar, 1000);

  ctx.showToast(
    tr(ctx, "race.prankSent", "Sent {prank} to {name}!", {
      prank: tr(ctx, def.key, def.label),
      name: targetName || "Player",
    }),
    "success",
  );

  try {
    const { db, ref, set } = await getFb();
    await set(ref(db, `rooms/${race.code}/pranks/${targetId}`), {
      id: `prk_${now}_${Math.random().toString(36).slice(2, 6)}`,
      type,
      fromId: myId,
      fromName: String(myName).slice(0, 32),
      sentAt: now,
    });
  } catch (err) {
    ctx.showToast(tr(ctx, "race.errConnect", "Connection error: {msg}", { msg: err.message }), "error");
  }
}

function attachRoomListener(code) {
  detachListener();
  const playerId = getPlayerId();
  getFb().then(({ db, ref, onValue, onDisconnect }) => {
    if (race.code !== code) return;

    const onlineRef = ref(db, `rooms/${code}/players/${playerId}/online`);
    const od = onDisconnect(onlineRef);
    race.onDisconnectRef = od;
    od.set(false).catch(() => {});

    const roomRef = ref(db, `rooms/${code}`);
    race.unsubscribe = onValue(roomRef, (snap) => {
      if (race.code !== code) return;
      if (!snap.exists()) {
        detachListener();
        race.code = "";
        race.room = null;
        race.roundKey = "";
        resetLocalRound();
        if (race.container?.isConnected && race.ctx) {
          renderRaceView(race.container, race.ctx);
        }
        return;
      }

      const nextRoom = snap.val();
      const prevStatus = race.room?.status;
      const prevHost = race.room?.hostId;
      const prevRoundKey = race.roundKey;
      const nextRoundKey = roundKeyFor(nextRoom);

      race.room = nextRoom;
      race.roundKey = nextRoundKey;

      const isNewRound = Boolean(nextRoundKey && nextRoundKey !== prevRoundKey && nextRoom.status === "racing");
      if (isNewRound) {
        resetLocalRound();
      }

      if (!race.container?.isConnected || !race.ctx) return;

      const statusChanged = prevStatus !== nextRoom.status;
      const hostChanged = prevHost !== nextRoom.hostId;

      const incomingPrank = nextRoom.pranks?.[getPlayerId()];
      if (
        incomingPrank
        && incomingPrank.id
        && incomingPrank.id !== race.lastPrankId
        && Date.now() - Number(incomingPrank.sentAt || 0) < 15000
      ) {
        race.lastPrankId = incomingPrank.id;
        if (nextRoom.status === "racing" && !race.localFinished) {
          triggerIncomingPrank(race.ctx, incomingPrank);
        }
      }

      // In racing view (when local player hasn't finished), NEVER re-render question card on player updates
      if (!isNewRound && nextRoom.status === "racing" && !race.localFinished && !statusChanged) {
        const sb = document.getElementById("raceScoreboardList");
        if (sb) {
          sb.innerHTML = renderScoreboardRowsHtml(race.ctx, nextRoom);
          return;
        }
      }

      // On podium view, update live podium + standings without resetting scroll or missed review
      if (!isNewRound && (race.localFinished || nextRoom.status === "finished") && !hostChanged) {
        const sb = document.getElementById("raceScoreboardList");
        const pod = document.getElementById("racePodium");
        if (sb && pod) {
          sb.innerHTML = renderScoreboardRowsHtml(race.ctx, nextRoom, { showAccuracy: true });
          pod.innerHTML = renderPodiumHtml(race.ctx, nextRoom);
          const note = document.getElementById("racePodiumStatus");
          if (note) {
            const allDone = Object.values(nextRoom.players || {}).every((p) => p?.finishedAt > 0);
            note.hidden = allDone || nextRoom.status === "finished";
          }
          return;
        }
      }

      // In lobby, update player list smoothly unless host changed
      if (nextRoom.status === "lobby" && !statusChanged && !hostChanged) {
        const listEl = document.getElementById("raceLobbyPlayers");
        const countEl = document.getElementById("raceLobbyCount");
        if (listEl && countEl) {
          const count = Object.keys(nextRoom.players || {}).length;
          listEl.innerHTML = renderLobbyPlayersHtml(race.ctx, nextRoom);
          countEl.textContent = tr(race.ctx, "race.playersCount", "Players ({n})", { n: count });
          return;
        }
      }

      renderRaceView(race.container, race.ctx);
    }, (err) => {
      race.ctx?.showToast(tr(race.ctx, "race.errConnect", "Connection error: {msg}", { msg: err.message }), "error");
    });
  }).catch((err) => {
    race.ctx?.showToast(tr(race.ctx, "race.errConnect", "Connection error: {msg}", { msg: err.message }), "error");
  });
}

async function createRoom(ctx) {
  if (race.busy) return;
  const name = (document.getElementById("raceNameInput")?.value || getSavedName()).trim().slice(0, 32);
  if (!name) {
    ctx.showToast(tr(ctx, "race.errNoNickname", "Please enter a nickname first."), "error");
    document.getElementById("raceNameInput")?.focus();
    return;
  }
  saveName(name);

  const { topicId, difficulty, type, count } = race.filters;
  const pool = getMatchingQuestions(ctx, topicId, difficulty, type);
  if (!pool.length) {
    ctx.showToast(tr(ctx, "race.errNoQuestions", "No questions match these filters."), "error");
    return;
  }

  const state = ctx.getState();
  const limit = Math.max(1, Math.min(parseInt(count, 10) || 10, pool.length));
  const picked = ctx.pickFreshQuestions
    ? ctx.pickFreshQuestions(pool, limit, {
        storageKey: `studyflow.seen.${state.activeSubjectId}`,
        balanceTopics: (topicId || "all") === "all",
      }).questions.map((q) => q.id)
    : ctx.shuffleArray(pool).slice(0, limit).map((q) => q.id);
  const subjectName = state.study?.name || state.activeSubjectId || "Subject";
  const playerId = getPlayerId();

  race.busy = true;
  renderRaceView(race.container, ctx);

  try {
    const { db, ref, get, set } = await getFb();
    let code = "";
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = generateRoomCode();
      const snap = await get(ref(db, `rooms/${candidate}`));
      if (!snap.exists()) {
        code = candidate;
        break;
      }
    }
    if (!code) throw new Error("Could not allocate a unique room code.");

    const now = Date.now();
    const room = {
      createdAt: now,
      status: "lobby",
      hostId: playerId,
      subjectId: state.activeSubjectId || "unknown",
      subjectName: String(subjectName).slice(0, 120),
      topicId: topicId || "all",
      difficulty: difficulty || "all",
      questionType: type || "all",
      questionIds: picked,
      usedQuestionIds: picked,
      startedAt: 0,
      players: {
        [playerId]: {
          name,
          online: true,
          answered: 0,
          correct: 0,
          streak: 0,
          bestStreak: 0,
          finishedAt: 0,
          joinedAt: now,
        },
      },
    };

    await set(ref(db, `rooms/${code}`), room);
    race.code = code;
    race.room = room;
    race.roundKey = roundKeyFor(room);
    resetLocalRound();
    attachRoomListener(code);
  } catch (err) {
    ctx.showToast(tr(ctx, "race.errConnect", "Connection error: {msg}", { msg: err.message }), "error");
  } finally {
    race.busy = false;
    if (race.container?.isConnected) renderRaceView(race.container, ctx);
  }
}

async function joinRoom(ctx) {
  if (race.busy) return;
  const name = (document.getElementById("raceNameInput")?.value || getSavedName()).trim().slice(0, 32);
  if (!name) {
    ctx.showToast(tr(ctx, "race.errNoNickname", "Please enter a nickname first."), "error");
    document.getElementById("raceNameInput")?.focus();
    return;
  }
  saveName(name);

  const rawCode = document.getElementById("raceCodeInput")?.value || race.draftCode;
  const code = normalizeCode(rawCode);
  race.draftCode = code;
  if (code.length !== 6) {
    ctx.showToast(tr(ctx, "race.errBadCode", "Enter a valid 6-character room code."), "error");
    document.getElementById("raceCodeInput")?.focus();
    return;
  }

  race.busy = true;
  renderRaceView(race.container, ctx);

  try {
    const { db, ref, get, set, update } = await getFb();
    const roomSnap = await get(ref(db, `rooms/${code}`));
    if (!roomSnap.exists()) {
      ctx.showToast(tr(ctx, "race.errRoomNotFound", "Room not found. Check the code and try again."), "error");
      return;
    }

    const room = roomSnap.val();
    const playerId = getPlayerId();
    const existingPlayer = room.players?.[playerId];

    if (room.status !== "lobby" && !existingPlayer) {
      ctx.showToast(tr(ctx, "race.errAlreadyStarted", "This race has already started."), "error");
      return;
    }

    if (room.subjectId && room.subjectId !== ctx.getState().activeSubjectId) {
      await ctx.selectSubject(room.subjectId);
      if (ctx.getState().activeSubjectId !== room.subjectId || !(ctx.getState().study?.questions || []).length) {
        ctx.showToast(tr(ctx, "race.errSubjectLoad", "Could not load the room's subject."), "error");
        return;
      }
    }

    const playerRef = ref(db, `rooms/${code}/players/${playerId}`);
    if (existingPlayer) {
      await update(playerRef, { name, online: true });
    } else {
      const playerObj = {
        name,
        online: true,
        answered: 0,
        correct: 0,
        streak: 0,
        bestStreak: 0,
        finishedAt: 0,
        joinedAt: Date.now(),
      };
      await set(playerRef, playerObj);
      room.players = { ...(room.players || {}), [playerId]: playerObj };
    }

    ctx.clearInitialRoomCode?.();
    race.draftCode = "";
    race.code = code;
    race.room = room;
    race.roundKey = roundKeyFor(room);
    resetLocalRound();
    attachRoomListener(code);
  } catch (err) {
    ctx.showToast(tr(ctx, "race.errConnect", "Connection error: {msg}", { msg: err.message }), "error");
  } finally {
    race.busy = false;
    if (race.container?.isConnected) renderRaceView(race.container, ctx);
  }
}

async function startRace(ctx) {
  if (!race.code || !race.room || race.busy) return;
  race.busy = true;
  renderRaceView(race.container, ctx);
  try {
    const { db, ref, update } = await getFb();
    await update(ref(db, `rooms/${race.code}`), {
      status: "racing",
      startedAt: Date.now(),
    });
  } catch (err) {
    ctx.showToast(tr(ctx, "race.errConnect", "Connection error: {msg}", { msg: err.message }), "error");
  } finally {
    race.busy = false;
    if (race.container?.isConnected) renderRaceView(race.container, ctx);
  }
}

async function restartRace(ctx) {
  if (!race.code || !race.room || race.busy) return;
  const room = race.room;
  const pool = getMatchingQuestions(ctx, room.topicId, room.difficulty, room.questionType || "all");
  if (!pool.length) {
    ctx.showToast(tr(ctx, "race.errNoQuestions", "No questions match these filters."), "error");
    return;
  }

  const count = Math.max(1, Math.min((room.questionIds || []).length || 10, pool.length));
  let nextIds;
  let nextUsedIds;
  if (ctx.pickFreshQuestions) {
    const deal = ctx.pickFreshQuestions(pool, count, {
      storageKey: `studyflow.seen.${room.subjectId}`,
      usedIds: room.usedQuestionIds || room.questionIds || [],
      balanceTopics: (room.topicId || "all") === "all",
    });
    nextIds = deal.questions.map((q) => q.id);
    nextUsedIds = deal.nextUsedIds;
  } else {
    nextIds = ctx.shuffleArray(pool).slice(0, count).map((q) => q.id);
    nextUsedIds = nextIds;
  }

  const resetPlayers = {};
  Object.entries(room.players || {}).forEach(([pid, p]) => {
    resetPlayers[pid] = {
      name: p?.name || "Player",
      online: Boolean(p?.online),
      answered: 0,
      correct: 0,
      streak: 0,
      bestStreak: 0,
      finishedAt: 0,
      joinedAt: p?.joinedAt || Date.now(),
    };
  });

  race.busy = true;
  renderRaceView(race.container, ctx);
  try {
    const { db, ref, update } = await getFb();
    await update(ref(db, `rooms/${race.code}`), {
      status: "racing",
      startedAt: Date.now(),
      questionIds: nextIds,
      usedQuestionIds: nextUsedIds,
      pranks: null,
      players: resetPlayers,
    });
  } catch (err) {
    ctx.showToast(tr(ctx, "race.errConnect", "Connection error: {msg}", { msg: err.message }), "error");
  } finally {
    race.busy = false;
    if (race.container?.isConnected) renderRaceView(race.container, ctx);
  }
}

async function leaveRoom(ctx) {
  const code = race.code;
  const room = race.room;
  const playerId = getPlayerId();

  detachListener();
  race.code = "";
  race.room = null;
  race.roundKey = "";
  resetLocalRound();
  renderRaceView(race.container, ctx);

  if (!code) return;
  try {
    const { db, ref, update, remove } = await getFb();
    const others = Object.entries(room?.players || {})
      .filter(([pid]) => pid !== playerId)
      .sort((a, b) => Number(b[1]?.online) - Number(a[1]?.online) || (a[1]?.joinedAt || 0) - (b[1]?.joinedAt || 0));

    if (!others.length) {
      await remove(ref(db, `rooms/${code}`));
    } else {
      if (room?.hostId === playerId) {
        await update(ref(db, `rooms/${code}`), { hostId: others[0][0] });
      }
      await remove(ref(db, `rooms/${code}/players/${playerId}`));
    }
  } catch {
    // Best-effort cleanup
  }
}

async function submitAnswer(ctx, q, answerVal, questions) {
  if (!race.code || !race.room || race.answers[q.id] !== undefined) return;
  const grade = ctx.gradeQuestionAnswer || ((item, ans) => Number(ans) === Number(item.answerIndex));
  race.answers[q.id] = answerVal;
  const isCorrect = grade(q, answerVal);
  race.streak = isCorrect ? race.streak + 1 : 0;
  race.bestStreak = Math.max(race.bestStreak, race.streak);

  const answered = Object.keys(race.answers).length;
  const correct = questions.filter((item) => grade(item, race.answers[item.id])).length;
  const isLast = answered >= questions.length;
  const now = Date.now();
  const playerId = getPlayerId();

  // Optimistically update local player snapshot so scoreboard reflects immediately
  if (race.room.players?.[playerId]) {
    Object.assign(race.room.players[playerId], {
      answered,
      correct,
      streak: race.streak,
      bestStreak: race.bestStreak,
      ...(isLast ? { finishedAt: now } : {}),
    });
  }

  renderRaceView(race.container, ctx);

  try {
    const { db, ref, update } = await getFb();
    const patch = {
      answered,
      correct,
      streak: race.streak,
      bestStreak: race.bestStreak,
      ...(isLast ? { finishedAt: now } : {}),
    };
    await update(ref(db, `rooms/${race.code}/players/${playerId}`), patch);
  } catch (err) {
    ctx.showToast(tr(ctx, "race.errConnect", "Connection error: {msg}", { msg: err.message }), "error");
  }
}

async function finishLocalRace(ctx) {
  race.localFinished = true;
  renderRaceView(race.container, ctx);

  if (!race.code || !race.room?.players) return;
  const everyoneDone = Object.values(race.room.players).every((p) => p?.finishedAt > 0);
  if (everyoneDone && race.room.status !== "finished") {
    try {
      const { db, ref, update } = await getFb();
      await update(ref(db, `rooms/${race.code}`), { status: "finished" });
    } catch {
      // Non-fatal
    }
  }
}

function renderLanding(container, ctx) {
  clearRaceTimer();
  const { escapeHtml } = ctx;
  const state = ctx.getState();
  const initial = normalizeCode(ctx.getInitialRoomCode?.() || "");
  if (initial && !race.draftCode) {
    race.draftCode = initial;
    ctx.clearInitialRoomCode?.();
  }

  const topics = state.study?.topics || [];
  if (race.filters.topicId !== "all" && !topics.some((tItem) => tItem.id === race.filters.topicId)) {
    race.filters.topicId = "all";
  }

  const savedName = getSavedName();
  const poolCount = getMatchingQuestions(ctx, race.filters.topicId, race.filters.difficulty, race.filters.type).length;
  const subjectLabel = `${state.study?.code || state.activeSubjectId || "—"} — ${state.study?.name || ""}`;

  container.innerHTML = `
    <div class="section-head">
      <div>
        <h1 class="page-title">${escapeHtml(tr(ctx, "race.title", "Quiz Race"))}</h1>
        <p class="page-subtitle">${escapeHtml(tr(ctx, "race.subtitle", "Compete live with friends in real-time multiplayer sprints."))}</p>
      </div>
    </div>

    <div class="card" style="margin-bottom:18px;">
      <label for="raceNameInput" class="field-label">${escapeHtml(tr(ctx, "race.nickname", "Your Nickname"))}</label>
      <input id="raceNameInput" class="input" type="text" maxlength="32" value="${escapeHtml(savedName)}" placeholder="${escapeHtml(tr(ctx, "race.nicknamePlaceholder", "Enter your nickname…"))}" style="max-width:360px;">
    </div>

    <div class="race-landing-grid">
      <div class="card race-setup-card">
        <div>
          <h2 style="margin:0 0 4px; font-size:19px;">${escapeHtml(tr(ctx, "race.hostTitle", "Host a Race"))}</h2>
          <p class="muted-xs">${escapeHtml(tr(ctx, "race.hostDesc", "Create a room from the active subject and invite friends."))}</p>
        </div>

        <div>
          <div class="field-label">${escapeHtml(tr(ctx, "race.subject", "Subject"))}</div>
          <div class="pill pill-primary">${escapeHtml(subjectLabel)}</div>
        </div>

        <div>
          <label for="raceTopicSel" class="field-label">${escapeHtml(tr(ctx, "race.topic", "Topic"))}</label>
          <select id="raceTopicSel" class="input-select">
            <option value="all">${escapeHtml(tr(ctx, "race.allTopics", "All Topics"))}</option>
            ${(state.study?.topics || []).map((topic) => `<option value="${escapeHtml(topic.id)}">${escapeHtml(topic.code || topic.id)} — ${escapeHtml(topic.title)}</option>`).join("")}
          </select>
        </div>

        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:12px;">
          <div>
            <label for="raceDiffSel" class="field-label">${escapeHtml(tr(ctx, "race.difficulty", "Difficulty"))}</label>
            <select id="raceDiffSel" class="input-select">
              <option value="all">${escapeHtml(tr(ctx, "race.allDifficulties", "All Difficulties"))}</option>
              <option value="easy">${escapeHtml(tr(ctx, "race.easy", "Easy"))}</option>
              <option value="medium">${escapeHtml(tr(ctx, "race.medium", "Medium"))}</option>
              <option value="hard">${escapeHtml(tr(ctx, "race.hard", "Hard"))}</option>
            </select>
          </div>
          <div>
            <label for="raceTypeSel" class="field-label">${escapeHtml(tr(ctx, "qtype.label", "Type"))}</label>
            <select id="raceTypeSel" class="input-select">
              <option value="all">${escapeHtml(tr(ctx, "qtype.all", "All Types"))}</option>
              <option value="mcq">${escapeHtml(tr(ctx, "qtype.mcq", "Multiple Choice"))}</option>
              <option value="fill">${escapeHtml(tr(ctx, "qtype.fill", "Fill Output / Word"))}</option>
              <option value="drag">${escapeHtml(tr(ctx, "qtype.drag", "Drag into Code"))}</option>
              <option value="bug">${escapeHtml(tr(ctx, "qtype.bug", "Spot the Bug"))}</option>
            </select>
          </div>
          <div>
            <label for="raceCountSel" class="field-label">${escapeHtml(tr(ctx, "race.questionCount", "Questions"))}</label>
            <select id="raceCountSel" class="input-select">
              ${COUNTS.map((n) => `<option value="${n}">${escapeHtml(tr(ctx, "race.nQuestions", "{n} questions", { n }))}</option>`).join("")}
            </select>
          </div>
        </div>

        <div style="display:flex; align-items:center; justify-content:space-between; gap:12px; margin-top:auto; padding-top:8px;">
          <span id="raceMatchCount" class="muted-xs">${escapeHtml(tr(ctx, "race.matchingCount", "{n} matching questions", { n: poolCount }))}</span>
          <button type="button" id="raceCreateBtn" class="btn btn-primary" ${poolCount === 0 || race.busy ? "disabled" : ""}>
            ${escapeHtml(tr(ctx, race.busy ? "race.creating" : "race.createRoom", race.busy ? "Creating…" : "Create Room"))}
          </button>
        </div>
      </div>

      <div class="card race-setup-card">
        <div>
          <h2 style="margin:0 0 4px; font-size:19px;">${escapeHtml(tr(ctx, "race.joinTitle", "Join a Race"))}</h2>
          <p class="muted-xs">${escapeHtml(tr(ctx, "race.joinDesc", "Enter a 6-character room code or open an invite link."))}</p>
        </div>

        <div>
          <label for="raceCodeInput" class="field-label">${escapeHtml(tr(ctx, "race.roomCode", "Room Code"))}</label>
          <input id="raceCodeInput" class="input" type="text" maxlength="6" autocomplete="off" spellcheck="false" value="${escapeHtml(race.draftCode)}" placeholder="${escapeHtml(tr(ctx, "race.roomCodePlaceholder", "e.g. A7K9M2"))}" style="font-family:var(--font-mono); font-size:20px; font-weight:700; letter-spacing:0.2em; text-transform:uppercase; text-align:center;">
        </div>

        <div style="display:flex; justify-content:flex-end; margin-top:auto; padding-top:8px;">
          <button type="button" id="raceJoinBtn" class="btn btn-primary" ${race.busy ? "disabled" : ""}>
            ${escapeHtml(tr(ctx, race.busy ? "race.joining" : "race.joinRoom", race.busy ? "Joining…" : "Join Room"))}
          </button>
        </div>
      </div>
    </div>
  `;

  const topicSel = document.getElementById("raceTopicSel");
  const diffSel = document.getElementById("raceDiffSel");
  const typeSel = document.getElementById("raceTypeSel");
  const countSel = document.getElementById("raceCountSel");
  topicSel.value = race.filters.topicId;
  diffSel.value = race.filters.difficulty;
  typeSel.value = race.filters.type || "all";
  countSel.value = race.filters.count;

  const syncFilters = () => {
    race.filters.topicId = topicSel.value;
    race.filters.difficulty = diffSel.value;
    race.filters.type = typeSel.value;
    race.filters.count = countSel.value;
    const count = getMatchingQuestions(ctx, race.filters.topicId, race.filters.difficulty, race.filters.type).length;
    document.getElementById("raceMatchCount").textContent = tr(ctx, "race.matchingCount", "{n} matching questions", { n: count });
    document.getElementById("raceCreateBtn").disabled = count === 0 || race.busy;
  };
  [topicSel, diffSel, typeSel, countSel].forEach((el) => el.addEventListener("change", syncFilters));

  document.getElementById("raceNameInput").addEventListener("input", (e) => {
    saveName(e.target.value.slice(0, 32));
  });

  const codeInput = document.getElementById("raceCodeInput");
  codeInput.addEventListener("input", (e) => {
    const clean = normalizeCode(e.target.value);
    e.target.value = clean;
    race.draftCode = clean;
  });
  codeInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      joinRoom(ctx);
    }
  });

  document.getElementById("raceCreateBtn").addEventListener("click", () => createRoom(ctx));
  document.getElementById("raceJoinBtn").addEventListener("click", () => joinRoom(ctx));
}

function renderLobby(container, ctx) {
  clearRaceTimer();
  const { escapeHtml } = ctx;
  const room = race.room;
  const state = ctx.getState();
  const isHost = room.hostId === getPlayerId();
  const playersCount = Object.keys(room.players || {}).length;
  const qCount = (room.questionIds || []).length;
  const topicObj = (state.study?.topics || []).find((tItem) => tItem.id === room.topicId);
  const topicLabel = room.topicId && room.topicId !== "all"
    ? (topicObj ? `${topicObj.code || topicObj.id} — ${topicObj.title}` : room.topicId)
    : tr(ctx, "race.allTopics", "All Topics");
  const diffLabel = room.difficulty && room.difficulty !== "all"
    ? tr(ctx, `race.${room.difficulty}`, room.difficulty)
    : tr(ctx, "race.allDifficulties", "All Difficulties");

  container.innerHTML = `
    <div class="section-head">
      <div>
        <h1 class="page-title">${escapeHtml(tr(ctx, "race.lobbyTitle", "Race Lobby"))}</h1>
        <p class="page-subtitle">${escapeHtml(isHost ? tr(ctx, "race.readyToStart", "Share the code or invite link, then start whenever ready.") : tr(ctx, "race.waitingForHost", "Waiting for the host to start the race…"))}</p>
      </div>
      <button type="button" id="raceLeaveBtn" class="btn btn-outline">${escapeHtml(tr(ctx, "race.leaveRoom", "Leave Room"))}</button>
    </div>

    <div class="card race-lobby-card">
      <div style="display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px;">
        <div class="race-code-badge notranslate" translate="no">${escapeHtml(race.code)}</div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button type="button" id="raceCopyLinkBtn" class="btn btn-primary btn-sm">${escapeHtml(tr(ctx, "race.copyLink", "Copy Invite Link"))}</button>
          <button type="button" id="raceCopyCodeBtn" class="btn btn-outline btn-sm">${escapeHtml(tr(ctx, "race.copyCode", "Copy Code"))}</button>
        </div>
      </div>

      <div class="question-meta">
        <span class="pill pill-primary">${escapeHtml(room.subjectName || room.subjectId)}</span>
        <span class="pill">${escapeHtml(topicLabel)}</span>
        <span class="pill">${escapeHtml(diffLabel)}</span>
        <span class="pill">${escapeHtml(tr(ctx, "race.nQuestions", "{n} questions", { n: qCount }))}</span>
      </div>

      <div style="display:flex; align-items:center; justify-content:space-between; gap:10px;">
        <h3 id="raceLobbyCount" style="margin:0; font-size:16px;">${escapeHtml(tr(ctx, "race.playersCount", "Players ({n})", { n: playersCount }))}</h3>
      </div>

      <div id="raceLobbyPlayers" class="race-player-list">
        ${renderLobbyPlayersHtml(ctx, room)}
      </div>

      <div style="display:flex; align-items:center; justify-content:flex-end; gap:12px; padding-top:8px; border-top:1px solid var(--border);">
        ${isHost
          ? `<button type="button" id="raceStartBtn" class="btn btn-primary" ${race.busy ? "disabled" : ""}>${escapeHtml(tr(ctx, race.busy ? "race.starting" : "race.startRace", race.busy ? "Starting…" : "Start Race"))}</button>`
          : `<span class="muted">${escapeHtml(tr(ctx, "race.waitingForHost", "Waiting for the host to start the race…"))}</span>`}
      </div>
    </div>
  `;

  document.getElementById("raceLeaveBtn").addEventListener("click", () => leaveRoom(ctx));
  document.getElementById("raceStartBtn")?.addEventListener("click", () => startRace(ctx));

  document.getElementById("raceCopyLinkBtn").addEventListener("click", async () => {
    const url = `${location.origin}${location.pathname}?race=${race.code}`;
    if (await copyText(url)) {
      ctx.showToast(tr(ctx, "race.linkCopied", "Invite link copied!"), "success");
    }
  });
  document.getElementById("raceCopyCodeBtn").addEventListener("click", async () => {
    if (await copyText(race.code)) {
      ctx.showToast(tr(ctx, "race.codeCopied", "Room code copied!"), "success");
    }
  });
}

function startElapsedTimer(startedAt) {
  clearRaceTimer();
  const update = () => {
    const el = document.getElementById("raceTimer");
    if (!el || !race.code || race.localFinished) {
      clearRaceTimer();
      return;
    }
    const elapsed = Math.max(0, Math.floor((Date.now() - (startedAt || Date.now())) / 1000));
    el.textContent = formatDuration(elapsed);
  };
  update();
  race.timerId = setInterval(update, 1000);
}

function renderRacing(container, ctx, questions) {
  const { escapeHtml, renderMathText, renderVisualFigure, LETTERS } = ctx;
  const room = race.room;
  const state = ctx.getState();

  if (!questions.length) {
    clearRaceTimer();
    container.innerHTML = `
      <div class="card">
        <p class="muted">${escapeHtml(tr(ctx, "race.errSubjectLoad", "Could not load questions for this race."))}</p>
        <button type="button" id="raceLeaveBtn" class="btn btn-outline">${escapeHtml(tr(ctx, "race.leaveRoom", "Leave Room"))}</button>
      </div>
    `;
    document.getElementById("raceLeaveBtn").addEventListener("click", () => leaveRoom(ctx));
    return;
  }

  const idx = Math.max(0, Math.min(race.index, questions.length - 1));
  race.index = idx;
  const q = questions[idx];
  const topic = (state.study?.topics || []).find((tItem) => tItem.id === q.topicId);
  const chosen = race.answers[q.id];
  const isAnswered = chosen !== undefined;
  const grade = ctx.gradeQuestionAnswer || ((item, ans) => Number(ans) === Number(item.answerIndex));
  const typeOf = ctx.getQuestionType || ((item) => item?.type || "mcq");
  const qType = typeOf(q);
  const isCorrect = isAnswered && grade(q, chosen);
  const elapsedInit = Math.max(0, Math.floor((Date.now() - (room.startedAt || Date.now())) / 1000));

  container.innerHTML = `
    <div class="race-layout">
      <div class="race-main">
        <div class="section-head" style="margin-bottom:12px;">
          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <span class="pill pill-primary">${escapeHtml(tr(ctx, "race.questionOf", "Question {idx} of {total}", { idx: idx + 1, total: questions.length }))}</span>
            <span id="raceTimer" class="race-timer-pill notranslate" translate="no">${formatDuration(elapsedInit)}</span>
          </div>
          <button type="button" id="raceLeaveBtn" class="btn btn-sm btn-outline">${escapeHtml(tr(ctx, "race.leaveRoom", "Leave Room"))}</button>
        </div>

        <div id="raceQuestionCard" class="card question-card">
          <div class="race-question-inner">
            <div class="question-meta">
              ${q.topicId ? `<span class="pill pill-primary">${escapeHtml(topic?.code || q.topicId)}</span>` : ""}
              <span class="pill">${escapeHtml(tr(ctx, `qtype.${qType}`, qType.toUpperCase()))}</span>
              ${q.difficulty ? `<span class="pill">${escapeHtml(q.difficulty)}</span>` : ""}
              ${q.category ? `<span class="pill">${escapeHtml(q.category)}</span>` : ""}
            </div>

            <div class="question-prompt">${renderMathText(q.prompt)}</div>
            ${renderVisualFigure ? renderVisualFigure(q.visual, "Question diagram") : ""}

            <div id="raceInteractiveHost">
              ${ctx.renderQuestionInteractiveHtml ? ctx.renderQuestionInteractiveHtml(q, {
                answer: chosen,
                isAnswered,
                immediateSubmit: true,
                LETTERS,
                escapeHtml,
                renderMathText,
                t: ctx.t,
              }) : ""}
            </div>

            ${isAnswered ? `
              <div class="solution-box ${isCorrect ? "is-correct" : "is-wrong"}">
                <div style="display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px;">
                  <strong>${isCorrect
                    ? escapeHtml(tr(ctx, "race.correct", "Correct!"))
                    : qType === "mcq"
                      ? escapeHtml(tr(ctx, "race.incorrect", "Not quite — Answer is {letter}", { letter: LETTERS[q.answerIndex] || "?" }))
                      : `${escapeHtml(tr(ctx, "qtype.notQuiteAnswer", "Not quite — Correct answer:"))} ${ctx.formatCorrectAnswerHtml ? ctx.formatCorrectAnswerHtml(q, { LETTERS, escapeHtml, renderMathText, t: ctx.t }) : ""}`}</strong>
                  ${q.solution ? `<button type="button" id="raceSolToggleBtn" class="btn btn-sm btn-ghost">${escapeHtml(tr(ctx, race.solutionOpen ? "race.hideSolution" : "race.showSolution", race.solutionOpen ? "Hide Solution" : "Show Solution"))}</button>` : ""}
                </div>
                ${q.solution && race.solutionOpen ? `<div style="margin-top:8px;">${renderMathText(q.solution)}</div>` : ""}
              </div>
              <div style="display:flex; justify-content:flex-end;">
                <button type="button" id="raceNextBtn" class="btn btn-primary">
                  ${idx + 1 < questions.length
                    ? `${escapeHtml(tr(ctx, "race.nextQuestion", "Next Question"))} &rarr;`
                    : escapeHtml(tr(ctx, "race.finishRace", "Finish Race"))}
                </button>
              </div>
            ` : ""}
          </div>
        </div>
      </div>

      <aside class="card race-scoreboard" aria-label="${escapeHtml(tr(ctx, "race.scoreboardTitle", "Live Scoreboard"))}">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:12px;">
          <h3 style="margin:0; font-size:16px;">${escapeHtml(tr(ctx, "race.scoreboardTitle", "Live Scoreboard"))}</h3>
          <span class="pill notranslate" translate="no">${escapeHtml(race.code)}</span>
        </div>
        <div id="raceScoreboardList" class="race-player-list">
          ${renderScoreboardRowsHtml(ctx, room)}
        </div>
      </aside>
    </div>
  `;

  startElapsedTimer(room.startedAt);
  applyActivePrankToCard(ctx);

  document.getElementById("raceScoreboardList")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-prank]");
    if (!btn || btn.disabled) return;
    sendPrank(ctx, btn.dataset.target, btn.dataset.targetName, btn.dataset.prank);
  });

  document.getElementById("raceLeaveBtn").addEventListener("click", () => leaveRoom(ctx));

  ctx.bindQuestionInteractive?.(document.getElementById("raceInteractiveHost"), q, {
    answer: chosen,
    isAnswered,
    immediateSubmit: true,
    onSubmit: (answerVal) => submitAnswer(ctx, q, answerVal, questions),
  });

  document.getElementById("raceSolToggleBtn")?.addEventListener("click", () => {
    race.solutionOpen = !race.solutionOpen;
    renderRaceView(container, ctx);
  });

  document.getElementById("raceNextBtn")?.addEventListener("click", () => {
    if (idx + 1 < questions.length) {
      race.index += 1;
      race.solutionOpen = false;
      renderRaceView(container, ctx);
    } else {
      finishLocalRace(ctx);
    }
  });
}

function renderPodium(container, ctx, questions) {
  clearRaceTimer();
  const { escapeHtml, renderMathText, LETTERS } = ctx;
  const room = race.room;
  const playerId = getPlayerId();
  const isHost = room.hostId === playerId;
  const total = questions.length;
  const grade = ctx.gradeQuestionAnswer || ((item, ans) => Number(ans) === Number(item.answerIndex));
  const correct = questions.filter((q) => grade(q, race.answers[q.id])).length;
  const pct = total ? Math.round((correct / total) * 100) : 0;
  const missed = questions.filter((q) => !grade(q, race.answers[q.id]));
  const allDone = Object.values(room.players || {}).every((p) => p?.finishedAt > 0);

  container.innerHTML = `
    <div class="section-head">
      <div>
        <h1 class="page-title">${escapeHtml(tr(ctx, "race.podiumTitle", "Race Results"))}</h1>
        <p class="page-subtitle">${escapeHtml(tr(ctx, "race.yourScore", "Your score: {correct}/{total} ({pct}%)", { correct, total, pct }))}</p>
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        ${isHost ? `<button type="button" id="raceAgainBtn" class="btn btn-primary" ${race.busy ? "disabled" : ""}>${escapeHtml(tr(ctx, race.busy ? "race.restarting" : "race.raceAgain", race.busy ? "Starting…" : "Race Again"))}</button>` : ""}
        <button type="button" id="raceLeaveBtn" class="btn btn-outline">${escapeHtml(tr(ctx, "race.leaveRoom", "Leave Room"))}</button>
      </div>
    </div>

    <p id="racePodiumStatus" class="muted" style="margin:0 0 14px;" ${allDone || room.status === "finished" ? "hidden" : ""}>
      ${escapeHtml(tr(ctx, "race.waitingOthers", "Other players are still finishing — standings update live."))}
    </p>

    <div id="racePodium" class="race-podium">
      ${renderPodiumHtml(ctx, room)}
    </div>

    <div class="card" style="margin-bottom:18px;">
      <h3 style="margin:0 0 12px; font-size:16px;">${escapeHtml(tr(ctx, "race.fullStandings", "Full Standings"))}</h3>
      <div id="raceScoreboardList" class="race-player-list">
        ${renderScoreboardRowsHtml(ctx, room, { showAccuracy: true })}
      </div>
    </div>

    <div class="card">
      ${missed.length ? `
        <h3 style="margin:0 0 12px; font-size:16px;">${escapeHtml(tr(ctx, "race.missedHeading", "Missed Questions ({n})", { n: missed.length }))}</h3>
        <div class="table-list">
          ${missed.map((q) => {
            const chosen = race.answers[q.id];
            const chosenText = ctx.formatUserAnswerHtml
              ? ctx.formatUserAnswerHtml(q, chosen, { LETTERS, escapeHtml, renderMathText, t: ctx.t })
              : "—";
            const rightText = ctx.formatCorrectAnswerHtml
              ? ctx.formatCorrectAnswerHtml(q, { LETTERS, escapeHtml, renderMathText, t: ctx.t })
              : "—";
            return `
              <div class="list-row" style="align-items:flex-start; flex-direction:column; gap:6px;">
                <strong>${renderMathText(q.prompt)}</strong>
                <span class="muted-xs">${escapeHtml(tr(ctx, "race.yourAnswer", "Your answer:"))} ${chosenText}</span>
                <span class="muted-xs" style="color:var(--success-text);">${escapeHtml(tr(ctx, "race.correctAnswer", "Correct answer:"))} ${rightText}</span>
                ${q.solution ? `<div class="muted-xs" style="margin-top:2px;">${renderMathText(q.solution)}</div>` : ""}
              </div>
            `;
          }).join("")}
        </div>
      ` : `<p class="pill pill-success" style="margin:0;">${escapeHtml(tr(ctx, "race.perfectScore", "Perfect score! You got every question right."))}</p>`}
    </div>
  `;

  document.getElementById("raceLeaveBtn").addEventListener("click", () => leaveRoom(ctx));
  document.getElementById("raceAgainBtn")?.addEventListener("click", () => restartRace(ctx));
}

export function renderRaceView(container, ctx) {
  if (!container || !ctx) return;
  race.container = container;
  race.ctx = ctx;

  if (!race.code || !race.room) {
    renderLanding(container, ctx);
    return;
  }

  if (race.room.status === "lobby") {
    renderLobby(container, ctx);
    return;
  }

  const questions = resolveRoomQuestions(ctx, race.room);
  if (race.localFinished || race.room.status === "finished") {
    renderPodium(container, ctx, questions);
    return;
  }

  renderRacing(container, ctx, questions);
}
