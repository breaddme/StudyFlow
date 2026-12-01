import { mountGraphViewer } from "./graph.js";
import { generateWithGemini, generateOfflineFromNotes, getSavedApiKey, saveApiKey } from "./generator.js";
import { initStudyTools, getTodayDateKey, getTodayPomos } from "./tools.js";
import { renderRaceView, hasActiveRace } from "./race.js";
import {
  getQuestionType,
  gradeQuestionAnswer,
  formatCorrectAnswerHtml,
  formatUserAnswerHtml,
  formatCorrectAnswerText,
  renderQuestionInteractiveHtml,
  bindQuestionInteractive,
} from "./qtypes.js";

let toolsHandle = null;
let pendingRaceCode = "";

const VALID_TABS = new Set(["dashboard", "handbook", "quiz", "race", "exam", "study", "graph", "mistakes", "materials"]);
const HANDBOOK_READ_KEY = "studyflow_handbook_read_v1";
const LETTERS = ["A", "B", "C", "D"];

const state = {
  lang: localStorage.getItem("studyflow.lang") === "th" ? "th" : "en",
  subjects: [],
  activeSubjectId: localStorage.getItem("studyflow.subject") || "",
  study: emptyStudySkeleton(""),
  graphCache: new Map(),
  progress: { subjects: {} },
  tab: "dashboard",
  studySubTab: "formulas",
  handbook: {
    topicId: "",
    expandedExamples: new Set(),
  },
  quiz: {
    filters: { topicId: "all", difficulty: "all", category: "all", type: "all", count: "10", shuffle: true },
    session: null,
  },
  exam: {
    filters: { selectedTopics: null, count: 25, minutes: 45 },
    session: null,
  },
  formulas: { topicId: "all", search: "" },
  flashcards: { topicId: "all", mode: "all", index: 0, flipped: false, hintOpen: false },
  materials: { addTab: "topic", importMode: "merge" },
  generator: {
    mode: "ai",
    topicTitle: "",
    questionCount: 15,
    examStyle: "balanced",
    language: "auto",
    notesText: "",
    files: [],
    busy: false,
    preview: null,
    error: "",
    saveMode: "merge",
  },
  graphHandle: null,
};

function emptyStudySkeleton(id) {
  return {
    id: id || "",
    name: id || "",
    code: id ? id.toUpperCase() : "",
    description: "",
    topics: [],
    formulas: [],
    flashcards: [],
    questions: [],
  };
}

// --- Security & Math Helpers ---

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderKatexExpr(expr, displayMode) {
  if (window.katex && typeof window.katex.renderToString === "function") {
    try {
      const rendered = window.katex.renderToString(expr, {
        displayMode,
        throwOnError: false,
        strict: false,
      });
      return displayMode
        ? `<div class="math-keep-block notranslate" translate="no">${rendered}</div>`
        : `<span class="math-keep notranslate" translate="no">${rendered}</span>`;
    } catch {
      // Fall back to escaped text below
    }
  }
  return displayMode
    ? `<div class="math-fallback notranslate" translate="no"><code>${escapeHtml(expr)}</code></div>`
    : `<code class="math-fallback notranslate" translate="no">${escapeHtml(expr)}</code>`;
}

function renderLatexBlock(rawLatex) {
  const clean = String(rawLatex ?? "")
    .trim()
    .replace(/^\$\$([\s\S]+)\$\$$/, "$1")
    .replace(/^\$([\s\S]+)\$$/, "$1")
    .trim();
  return clean ? renderKatexExpr(clean, true) : `<span class="muted-xs">—</span>`;
}

function renderFormulaMain(f) {
  if (f?.code && String(f.code).trim()) {
    return `<pre class="code-block formula-code notranslate" translate="no"><code>${escapeHtml(String(f.code).trimEnd())}</code></pre>`;
  }
  return `<div class="formula-math notranslate" translate="no">${renderLatexBlock(f?.latex)}</div>`;
}

function formatPlainSegment(str) {
  const codeSpans = [];
  let out = escapeHtml(str).replace(/`([^`\n]+?)`/g, (_, code) => {
    codeSpans.push(`<code class="inline-code notranslate" translate="no">${code}</code>`);
    return `\uE000${codeSpans.length - 1}\uE001`;
  });
  // Render simple inline **bold** markdown without allowing raw HTML
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\n/g, "<br>");
  return codeSpans.length
    ? out.replace(/\uE000(\d+)\uE001/g, (_, idx) => codeSpans[Number(idx)])
    : out;
}

function renderMathInlineAndPlain(text) {
  let out = "";
  let buf = "";
  let i = 0;

  const flushPlain = () => {
    if (buf) {
      out += formatPlainSegment(buf);
      buf = "";
    }
  };

  while (i < text.length) {
    // Handle escaped dollar sign \$
    if (text[i] === "\\" && text[i + 1] === "$") {
      buf += "$";
      i += 2;
      continue;
    }

    // Display math $$...$$
    if (text[i] === "$" && text[i + 1] === "$") {
      const closeIdx = text.indexOf("$$", i + 2);
      if (closeIdx !== -1 && text[closeIdx - 1] !== "\\") {
        const inner = text.slice(i + 2, closeIdx).trim();
        if (inner.length > 0) {
          flushPlain();
          out += renderKatexExpr(inner, true);
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Inline math $...$
    if (text[i] === "$") {
      let closeIdx = -1;
      for (let j = i + 1; j < text.length; j += 1) {
        if (text[j] === "\n") break;
        if (text[j] === "$" && text[j - 1] !== "\\") {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 1) {
        const inner = text.slice(i + 1, closeIdx);
        const trimmed = inner.trim();
        // Only treat as plain currency if it is strictly a price like "$50 and $100" (no LaTeX/math ops inside)
        const hasMathSignal = /[\\^_{}=+\-*/×÷<>±]|text\{/.test(trimmed);
        const isPlainPriceWithSentence = /^\d+(?:,\d{3})*(?:\.\d{1,2})?\s+[a-z]{2,}/i.test(trimmed) && !hasMathSignal;
        if (trimmed.length > 0 && !isPlainPriceWithSentence) {
          flushPlain();
          out += renderKatexExpr(trimmed, false);
          i = closeIdx + 1;
          continue;
        }
      }
    }

    buf += text[i];
    i += 1;
  }

  flushPlain();
  return out;
}

function renderMathText(raw) {
  const text = String(raw ?? "");
  if (!text) return "";

  const fenceRe = /```[A-Za-z0-9_+-]*\r?\n([\s\S]*?)```/g;
  let out = "";
  let lastIdx = 0;
  let match;
  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      out += renderMathInlineAndPlain(text.slice(lastIdx, match.index));
    }
    const codeBody = match[1].replace(/\r?\n$/, "");
    out += `<pre class="code-block notranslate" translate="no"><code>${escapeHtml(codeBody)}</code></pre>`;
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < text.length) {
    out += renderMathInlineAndPlain(text.slice(lastIdx));
  }
  return out;
}

function renderVisualFigure(visual, altText = "Diagram") {
  if (!visual) return "";
  let src = "";
  let caption = "";
  if (typeof visual === "string") {
    src = visual.trim();
  } else if (typeof visual === "object") {
    src = String(visual.src || "").trim();
    caption = String(visual.caption || "").trim();
  }
  if (!src) return "";
  return `
    <figure class="question-visual notranslate" translate="no">
      <img src="${escapeHtml(src)}" alt="${escapeHtml(altText)}" loading="lazy" decoding="async">
      ${caption ? `<figcaption class="question-visual-caption">${renderMathText(caption)}</figcaption>` : ""}
    </figure>
  `;
}

function formatBytes(bytes) {
  const b = Number(bytes || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(totalSec) {
  const sec = Math.max(0, Math.floor(totalSec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Pick `count` questions from `pool` without repeating previously seen items
 * until the unseen deck runs out, balancing evenly across topics when requested.
 */
function pickFreshQuestions(pool, count, { storageKey = "", usedIds = null, balanceTopics = true } = {}) {
  const safePool = Array.isArray(pool) ? pool : [];
  const targetCount = Math.max(0, Math.min(safePool.length, Number(count) || safePool.length));
  if (!safePool.length || targetCount === 0) {
    return { questions: [], nextUsedIds: [] };
  }

  const seenSet = new Set();
  if (storageKey) {
    try {
      const raw = localStorage.getItem(storageKey);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) {
        parsed.forEach((id) => { if (typeof id === "string" && id) seenSet.add(id); });
      }
    } catch {
      // Ignore corrupt localStorage entries
    }
  }
  if (Array.isArray(usedIds)) {
    usedIds.forEach((id) => { if (typeof id === "string" && id) seenSet.add(id); });
  }

  const dealBalanced = (items) => {
    if (!balanceTopics || items.length <= 1) return shuffleArray(items);
    const groups = new Map();
    items.forEach((item) => {
      const key = item.topicId || "__none__";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    });
    if (groups.size <= 1) return shuffleArray(items);

    const topicKeys = shuffleArray([...groups.keys()]);
    const buckets = topicKeys.map((key) => shuffleArray(groups.get(key)));
    const result = [];
    let added = true;
    while (added) {
      added = false;
      for (const bucket of buckets) {
        if (bucket.length) {
          result.push(bucket.pop());
          added = true;
        }
      }
    }
    return result;
  };

  const unseen = safePool.filter((q) => !seenSet.has(q.id));
  const seen = safePool.filter((q) => seenSet.has(q.id));

  const picked = dealBalanced(unseen).slice(0, targetCount);
  let deckReset = false;
  if (picked.length < targetCount && seen.length) {
    const pickedIds = new Set(picked.map((q) => q.id));
    const extras = dealBalanced(seen).filter((q) => !pickedIds.has(q.id));
    picked.push(...extras.slice(0, targetCount - picked.length));
    deckReset = true;
  }

  const newIds = picked.map((q) => q.id);
  const nextUsedIds = deckReset
    ? newIds
    : [...new Set([...seenSet, ...newIds])];

  if (storageKey) {
    try {
      localStorage.setItem(storageKey, JSON.stringify(nextUsedIds));
    } catch {
      // Ignore storage quota errors
    }
  }

  return { questions: picked, nextUsedIds };
}

function slugify(str) {
  return String(str || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 48);
}

// --- i18n Dictionary & Language Toggle ---

const I18N = {
  en: {
    "nav.dashboard": "Dashboard",
    "nav.handbook": "Handbook",
    "nav.quiz": "Topic Quiz",
    "nav.race": "Quiz Race",
    "nav.exam": "Timed Mock Exam",
    "nav.study": "Formulas & Flashcards",
    "nav.graph": "Concept Graph",
    "nav.mistakes": "Mistake Bank",
    "nav.materials": "Generate & Data",
    "sidebar.activeSubject": "Active Subject",
    "sidebar.newSubject": "+ New Subject",
    "sidebar.createOrSelect": "Create or select a subject",
    "sidebar.noSubjects": "No subjects found",
    "sidebar.miniMeta": "{topics} topics · {questions} Q · {formulas} formulas · {files} files",
    "topbar.calcPad": "Calc & Pad",
    "topbar.mastery": "Mastery:",
    "topbar.noSubject": "No Subject",
    "theme.dark": "Dark",
    "theme.light": "Light",
    "pomo.focusSession": "Focus Session",
    "pomo.today": "today",
    "pomo.start": "Start",
    "pomo.reset": "Reset",
    "pomo.skip": "Skip",
    "pomo.rainNoise": "Rain Focus Noise",
    "mbn.home": "Home",
    "mbn.book": "Book",
    "mbn.quiz": "Quiz",
    "mbn.race": "Race",
    "mbn.exam": "Exam",
    "mbn.cards": "Cards",
    "mbn.gen": "Gen",
    "drawer.formulaTitle": "Formula Reference",
    "drawer.formulaSub": "Quick reference during timed mock exams",
    "drawer.formulaSearchPlaceholder": "Search formulas, symbols, topics…",
    "drawer.toolsTitle": "Calculator & Scratchpad",
    "drawer.sciCalc": "Scientific Calculator",
    "drawer.scratchpad": "Scratchpad (Auto-saved)",
    "drawer.clear": "Clear",
    "drawer.allTopicsCount": "All Topics ({n})",
    "drawer.noFormulas": "No formulas match your filter.",
    "modal.newSubjectTitle": "Create New Subject",
    "modal.subjectName": "Subject Name",
    "modal.courseCode": "Course Code",
    "modal.folderSlug": "Folder Slug",
    "modal.description": "Description",
    "modal.cancel": "Cancel",
    "modal.createSubject": "Create Subject",
    "dash.welcome": "Welcome to StudyFlow",
    "dash.welcomeSub": "Create your first subject using + New Subject in the sidebar to begin.",
    "dash.eyebrow": "{code} · Final Exam Studio",
    "dash.defaultDesc": "Build quizzes, flashcards, and timed mock exams from your course materials.",
    "dash.takeMockExam": "Take Timed Mock Exam",
    "dash.topicQuiz": "Topic Quiz",
    "dash.autoGen": "Auto-Generate Study Pack",
    "dash.mastery": "Mastery",
    "dash.ringMeta": "{topics} topics · {formulas} formulas",
    "dash.examCountdown": "Exam Countdown",
    "dash.examDate": "Exam Date:",
    "dash.setDate": "Set Date",
    "dash.daysLeft": "{n} days left",
    "dash.dayLeft": "1 day left",
    "dash.examToday": "Exam Today!",
    "dash.completed": "Completed",
    "dash.dailyGoal": "Daily Goal",
    "dash.dailyComplete": "Daily target complete!",
    "dash.solvedToday": "Questions solved today",
    "dash.qPerDay": "{n} Q / day",
    "dash.weakestTopic": "Weakest Topic",
    "dash.mistakesLogged": "{n} mistake(s) logged",
    "dash.lowestCompletion": "Lowest chapter completion",
    "dash.practiceWeakest": "Practice Weakest Topic",
    "dash.addQuestionsSpotlight": "Add questions to unlock topic spotlighting.",
    "dash.overallMastery": "Overall Mastery",
    "dash.ofQuestionsMastered": "{done} of {total} questions mastered",
    "dash.attemptAccuracy": "Attempt Accuracy",
    "dash.totalAttempts": "{correct} / {total} total attempts",
    "dash.startMistakeDrill": "Start Mistake Drill",
    "dash.zeroMistakes": "Zero pending mistakes",
    "dash.flashcardsMastered": "Flashcards Mastered",
    "dash.formulasInRef": "{n} formulas in reference",
    "dash.topicsOverview": "Topics Overview",
    "dash.pctMastered": "{pct}% mastered",
    "dash.moreKeyPoints": "Show {n} more key points",
    "dash.topicCounts": "{q} Q · {f} Formulas · {c} Cards",
    "dash.readHandbook": "Read Handbook",
    "dash.startQuiz": "Start Quiz",
    "dash.recentMockHistory": "Recent Mock Exam History",
    "dash.noMockHistory": "No timed mock exams completed yet.",
    "dash.noTopicsTitle": "No topics yet for {name}",
    "dash.noTopicsSub": "Upload source PDFs, import a Study Pack JSON, or add topics and questions manually in Generate & Data.",
    "dash.openMaterials": "Open Generate & Data",
    "hb.title": "Learning Handbook",
    "hb.selectSubject": "Select or create a subject to read its chapter handbook.",
    "hb.noChaptersTitle": "No chapters yet for {name}",
    "hb.noChaptersSub": "Add topics or auto-generate a study pack in Generate & Data to build your interactive handbook.",
    "hb.chapters": "Chapters",
    "hb.readProgress": "{done} / {total} read",
    "hb.inThisChapter": "In This Chapter",
    "hb.chapterIndex": "Chapter ({idx}/{total})",
    "hb.jumpToSection": "Jump to section ({n})",
    "hb.readBadge": "Read",
    "hb.autoGuide": "Auto-synthesized Guide",
    "hb.markAsRead": "Mark as Read",
    "hb.markedAsRead": "Marked as Read",
    "hb.printChapter": "Print Chapter",
    "hb.bigPicture": "The Big Picture",
    "hb.keyFormulas": "Key Formulas & Syntax in This Chapter",
    "hb.formulaCount": "{n} formula(s)",
    "hb.workedExamples": "Worked Examples",
    "hb.exampleNum": "Example {n}",
    "hb.expandAll": "Expand All",
    "hb.collapseAll": "Collapse All",
    "hb.showSolution": "Show Solution",
    "hb.hideSolution": "Hide Solution",
    "hb.finalAnswer": "Final Answer:",
    "hb.examRecognition": "Exam Recognition & Pitfalls",
    "hb.watchForFinal": "What to Watch For on the Final",
    "hb.practiceChapterQuiz": "Practice Chapter Quiz ({n} Q)",
    "hb.studyChapterFlashcards": "Study Chapter Flashcards ({n})",
    "hb.prev": "Prev:",
    "hb.next": "Next:",
    "hb.intuition": "Intuition",
    "hb.coreRule": "Core Rule",
    "hb.examTrap": "Exam Trap",
    "hb.variables": "Variables:",
    "hb.whenToUse": "When to use:",
    "hb.pitfall": "Pitfall:",
    "hb.toastMarked": "Marked \"{title}\" as read.",
    "hb.toastUnmarked": "Unmarked \"{title}\".",
    "quiz.subtitle": "Instant feedback, step-by-step solutions, and automatic Mistake Bank tracking",
    "quiz.drillMistakeBank": "Drill Mistake Bank ({n})",
    "quiz.topic": "Topic",
    "quiz.allTopics": "All Topics",
    "quiz.difficulty": "Difficulty",
    "quiz.allDifficulties": "All Difficulties",
    "quiz.easy": "Easy",
    "quiz.medium": "Medium",
    "quiz.hard": "Hard",
    "quiz.category": "Category",
    "quiz.allCategories": "All Categories",
    "quiz.conceptual": "Conceptual",
    "quiz.calculation": "Calculation",
    "quiz.questions": "Questions",
    "quiz.nQuestions": "{n} Questions",
    "quiz.allMatching": "All Matching",
    "quiz.shuffle": "Shuffle question order",
    "quiz.matchingCount": "{n} matching questions",
    "quiz.mistakeDrill": "Mistake Drill",
    "quiz.drillComplete": "Mistake Drill Complete",
    "quiz.quizComplete": "Quiz Complete",
    "quiz.score": "Score: {correct} / {total} ({pct}%)",
    "quiz.practiceAgain": "Practice Again",
    "quiz.changeFilters": "Change Filters",
    "quiz.graduatedCount": "Graduated {n} question(s) from Mistake Bank!",
    "quiz.missedHeading": "Missed Questions ({n} recorded in Mistake Bank)",
    "quiz.correctAnswer": "Correct Answer:",
    "quiz.perfectScore": "Perfect score on this set!",
    "quiz.questionOf": "Question {idx} of {total}",
    "quiz.streakToGraduate": "Streak {streak}/2 to graduate",
    "quiz.exitQuiz": "Exit Quiz",
    "quiz.showHint": "Show Hint",
    "quiz.hideHint": "Hide Hint",
    "quiz.hint": "Hint",
    "quiz.explanation": "Explanation",
    "quiz.correct": "Correct!",
    "quiz.notQuite": "Not quite — Correct answer is {letter}",
    "qtype.label": "Type",
    "qtype.all": "All Types",
    "qtype.mcq": "Multiple Choice",
    "qtype.fill": "Fill Output / Word",
    "qtype.drag": "Drag into Code",
    "qtype.bug": "Spot the Bug",
    "qtype.checkAnswer": "Check Answer",
    "qtype.clearBlanks": "Clear",
    "qtype.typePlaceholder": "Type exact output or keyword…",
    "qtype.dragHint": "Drag or tap tokens to fill each blank. Tap a filled blank to remove it.",
    "qtype.bugHint": "Click the line that contains the bug or error.",
    "qtype.line": "Line",
    "qtype.lineN": "Line {n}",
    "qtype.notQuiteAnswer": "Not quite — Correct answer:",
    "quiz.graduatedOne": "Graduated from Mistake Bank!",
    "quiz.addedToMistake": "Added to Mistake Bank",
    "quiz.nextQuestion": "Next Question",
    "quiz.finishSummary": "Finish & See Summary",
    "quiz.linkedFormulas": "Linked Formulas ({n})",
    "exam.subtitle": "Simulate exam pressure with a live countdown, question palette, and slide-over formula reference",
    "exam.quickPresets": "Quick Presets",
    "exam.topicCoverage": "Topic Coverage & Custom Setup",
    "exam.questionCount": "Question Count (Available: {n})",
    "exam.durationMins": "Duration (minutes)",
    "exam.startCustom": "Start Custom Exam",
    "exam.finalScore": "Final Score: {correct} / {total} ({pct}%)",
    "exam.timeTaken": "Time taken: {time}",
    "exam.syncedMistakes": "Synced {n} Missed to Mistake Bank ✓",
    "exam.addMistakes": "Add {n} Missed to Mistake Bank",
    "exam.newMockExam": "New Mock Exam",
    "exam.topicBreakdown": "Topic Breakdown",
    "exam.fullReview": "Full Answer Review",
    "exam.allCount": "All ({n})",
    "exam.missedCount": "Missed ({n})",
    "exam.unanswered": "Unanswered",
    "exam.incorrect": "Not quite",
    "exam.noSolution": "No solution text provided.",
    "exam.zeroMissed": "Zero missed questions!",
    "exam.answeredOf": "Answered {answered} of {total}",
    "exam.formulaSheet": "Formula Sheet",
    "exam.flag": "Flag",
    "exam.flagged": "Flagged",
    "exam.flaggedForReview": "Flagged for review",
    "exam.submitExam": "Submit Exam",
    "exam.previous": "Previous",
    "exam.next": "Next",
    "exam.reviewSubmit": "Review / Submit",
    "exam.palette": "Question Palette",
    "exam.paletteAnswered": "Highlighted = Answered",
    "exam.paletteFlagged": "Amber dot = Flagged",
    "study.subtitle": "Printable formula crib sheet and active-recall 3D flashcards",
    "study.formulaSheetCount": "Formula Sheet ({n})",
    "study.flashcardsCount": "Flashcards ({n})",
    "study.search": "Search",
    "study.searchPlaceholder": "Name, variable, pitfall…",
    "study.printFormulas": "Print Formula Sheet",
    "study.deckMode": "Deck Mode",
    "study.allCards": "All Cards",
    "study.needReview": "Need Review (Not Mastered)",
    "study.deckHelp": "{n} cards in deck · Space flip · 1/2/3 rate · ←/→ nav",
    "study.unrated": "Unrated",
    "study.showAnswer": "Show Answer",
    "study.flipBack": "Press Space to flip back",
    "study.answer": "Answer",
    "study.rateConfidence": "Rate confidence below (1, 2, or 3)",
    "study.again": "Again",
    "study.good": "Good",
    "study.mastered": "Mastered",
    "study.allMastered": "All flashcards in this filter are mastered!",
    "study.noFlashcards": "No flashcards available yet.",
    "graph.subtitle": "{nodes} nodes · {edges} edges · {comms} communities",
    "graph.uploadBtn": "Upload / Update graph.json",
    "graph.topGodNodes": "Top God Nodes:",
    "mistakes.subtitle": "Answer a missed question correctly 2 times in a row during Mistake Drill to graduate it",
    "mistakes.startAll": "Start Mistake Drill ({n})",
    "mistakes.missedTimes": "Missed {n}×",
    "mistakes.drillOne": "Drill Question",
    "mistakes.markMastered": "Mark Mastered",
    "mistakes.emptyTitle": "Mistake Bank is empty",
    "mistakes.emptySub": "Missed questions from Topic Quiz or Timed Mock Exam are automatically saved here for focused review.",
    "materials.subtitle": "Auto-generate quizzes & mock exams, upload PDFs, import packs, or add items for {name}",
    "race.title": "Quiz Race",
    "race.subtitle": "Race friends in real time on any subject — no account needed.",
    "race.nickname": "Your Nickname",
    "race.nicknamePlaceholder": "Enter nickname…",
    "race.hostTitle": "Host a Race",
    "race.hostDesc": "Create a room from the active subject and share the invite link.",
    "race.subject": "Subject",
    "race.topic": "Topic",
    "race.allTopics": "All Topics",
    "race.difficulty": "Difficulty",
    "race.allDifficulties": "All Difficulties",
    "race.easy": "Easy",
    "race.medium": "Medium",
    "race.hard": "Hard",
    "race.questionCount": "Questions",
    "race.nQuestions": "{n} Questions",
    "race.matchingCount": "{n} matching questions",
    "race.createRoom": "Create Room",
    "race.creating": "Creating…",
    "race.joinTitle": "Join a Race",
    "race.joinDesc": "Enter a 6-character room code from your friend.",
    "race.roomCode": "Room Code",
    "race.roomCodePlaceholder": "e.g. A7K9P2",
    "race.joinRoom": "Join Room",
    "race.joining": "Joining…",
    "race.lobbyTitle": "Race Lobby",
    "race.waitingForHost": "Waiting for the host to start…",
    "race.readyToStart": "Share the code or link, then start whenever everyone is ready.",
    "race.copyLink": "Copy Invite Link",
    "race.linkCopied": "Invite link copied!",
    "race.copyCode": "Copy Code",
    "race.codeCopied": "Room code copied!",
    "race.playersCount": "Players ({n})",
    "race.hostBadge": "Host",
    "race.youBadge": "You",
    "race.online": "Online",
    "race.offline": "Offline",
    "race.startRace": "Start Race",
    "race.starting": "Starting…",
    "race.leaveRoom": "Leave Room",
    "race.questionOf": "Q {idx} / {total}",
    "race.showSolution": "Show Explanation",
    "race.hideSolution": "Hide Explanation",
    "race.nextQuestion": "Next Question",
    "race.finishRace": "Finish & View Podium",
    "race.correct": "Correct!",
    "race.incorrect": "Incorrect — Answer: {letter}",
    "race.scoreboardTitle": "Live Scoreboard",
    "race.streakLabel": "{n} streak",
    "race.statusFinished": "Finished · {time}",
    "race.statusRacing": "Racing · {answered}/{total}",
    "race.waitingPlayers": "Waiting for players…",
    "race.podiumTitle": "Race Complete!",
    "race.waitingOthers": "You finished! Watching live as others wrap up…",
    "race.yourScore": "Your Score: {correct} / {total} ({pct}%)",
    "race.finishTime": "Time: {time}",
    "race.accuracy": "{pct}% accuracy",
    "race.fullStandings": "Full Standings",
    "race.raceAgain": "Race Again",
    "race.restarting": "Dealing new round…",
    "race.missedHeading": "Missed Questions ({n})",
    "race.perfectScore": "Perfect run — zero missed questions!",
    "race.correctAnswer": "Correct answer:",
    "race.yourAnswer": "Your answer:",
    "race.errNoNickname": "Please enter a nickname first.",
    "race.errBadCode": "Enter a valid 6-character room code.",
    "race.errNoQuestions": "No questions match the selected filters.",
    "race.errRoomNotFound": "Room not found. Check the code and try again.",
    "race.errAlreadyStarted": "This race has already started.",
    "race.errConnect": "Could not connect to race server: {msg}",
    "race.errSubjectLoad": "Could not load subject questions for this room.",
    "race.leaveBeforeSwitch": "Leave the current race room before switching subjects.",
    "race.prankShake": "Screen Shake",
    "race.prankBlur": "Ink Blur",
    "race.prankFlip": "Flip Card",
    "race.prankCooldown": "Wait {s}s before sending another prank",
    "race.prankSent": "Sent {prank} to {name}!",
    "race.prankHitShake": "{name} shook your screen!",
    "race.prankHitBlur": "{name} splashed ink on your screen!",
    "race.prankHitFlip": "{name} flipped your question upside down!",
    "race.prankWipe": "Wipe ink! ({n})",
  },
  th: {
    "nav.dashboard": "แดชบอร์ด",
    "nav.handbook": "คู่มือเรียน",
    "nav.quiz": "ฝึกทำโจทย์",
    "nav.race": "แข่งตอบโจทย์",
    "nav.exam": "ข้อสอบจำลอง",
    "nav.study": "สูตร & แฟลชการ์ด",
    "nav.graph": "แผนผังแนวคิด",
    "nav.mistakes": "คลังข้อที่ผิด",
    "nav.materials": "สร้างชุดข้อสอบ & ข้อมูล",
    "sidebar.activeSubject": "วิชาที่กำลังเรียน",
    "sidebar.newSubject": "+ เพิ่มวิชา",
    "sidebar.createOrSelect": "สร้างหรือเลือกวิชา",
    "sidebar.noSubjects": "ไม่พบรายวิชา",
    "sidebar.miniMeta": "{topics} บท · {questions} ข้อ · {formulas} สูตร · {files} ไฟล์",
    "topbar.calcPad": "เครื่องคิดเลข",
    "topbar.mastery": "ความแม่นยำ:",
    "topbar.noSubject": "ยังไม่ได้เลือกวิชา",
    "theme.dark": "โหมดมืด",
    "theme.light": "โหมดสว่าง",
    "pomo.focusSession": "โฟกัส",
    "pomo.today": "วันนี้",
    "pomo.start": "เริ่ม",
    "pomo.reset": "รีเซ็ต",
    "pomo.skip": "ข้าม",
    "pomo.rainNoise": "เสียงฝนช่วยโฟกัส",
    "mbn.home": "หน้าหลัก",
    "mbn.book": "คู่มือ",
    "mbn.quiz": "โจทย์",
    "mbn.race": "แข่ง",
    "mbn.exam": "สอบ",
    "mbn.cards": "สูตร",
    "mbn.gen": "สร้าง",
    "drawer.formulaTitle": "คลังสูตรอ้างอิง",
    "drawer.formulaSub": "เปิดดูสูตรด่วนระหว่างทำข้อสอบจำลอง",
    "drawer.formulaSearchPlaceholder": "ค้นหาสูตร ตัวแปร หรือบทเรียน…",
    "drawer.toolsTitle": "เครื่องคิดเลข & กระดาษทด",
    "drawer.sciCalc": "เครื่องคิดเลขวิทยาศาสตร์",
    "drawer.scratchpad": "กระดาษทด (บันทึกอัตโนมัติ)",
    "drawer.clear": "ล้าง",
    "drawer.allTopicsCount": "ทุกบทเรียน ({n})",
    "drawer.noFormulas": "ไม่พบสูตรที่ตรงกับคำค้นหา",
    "modal.newSubjectTitle": "เพิ่มวิชาใหม่",
    "modal.subjectName": "ชื่อวิชา",
    "modal.courseCode": "รหัสวิชา",
    "modal.folderSlug": "ชื่อโฟลเดอร์ (Slug)",
    "modal.description": "คำอธิบายรายวิชา",
    "modal.cancel": "ยกเลิก",
    "modal.createSubject": "สร้างวิชา",
    "dash.welcome": "ยินดีต้อนรับสู่ StudyFlow",
    "dash.welcomeSub": "สร้างวิชาแรกของคุณโดยกดปุ่ม + เพิ่มวิชา ที่แถบด้านข้าง",
    "dash.eyebrow": "{code} · สตูดิโอติวสอบปลายภาค",
    "dash.defaultDesc": "สร้างแบบฝึกหัด แฟลชการ์ด และข้อสอบจำลองจับเวลาจากเอกสารการเรียนของคุณ",
    "dash.takeMockExam": "ทำข้อสอบจำลอง",
    "dash.topicQuiz": "ฝึกทำโจทย์",
    "dash.autoGen": "สร้างชุดข้อสอบอัตโนมัติ",
    "dash.mastery": "ความแม่นยำ",
    "dash.ringMeta": "{topics} บท · {formulas} สูตร",
    "dash.examCountdown": "นับถอยหลังวันสอบ",
    "dash.examDate": "วันสอบ:",
    "dash.setDate": "ตั้งวันสอบ",
    "dash.daysLeft": "เหลือ {n} วัน",
    "dash.dayLeft": "เหลือ 1 วัน",
    "dash.examToday": "สอบวันนี้!",
    "dash.completed": "สอบแล้ว",
    "dash.dailyGoal": "เป้าหมายรายวัน",
    "dash.dailyComplete": "ทำครบเป้าหมายวันนี้แล้ว!",
    "dash.solvedToday": "จำนวนข้อที่ทำวันนี้",
    "dash.qPerDay": "{n} ข้อ / วัน",
    "dash.weakestTopic": "บทที่ควรเน้น",
    "dash.mistakesLogged": "ผิดสะสม {n} ครั้ง",
    "dash.lowestCompletion": "บทที่ยังแม่นยำน้อยที่สุด",
    "dash.practiceWeakest": "ฝึกบทที่ยังอ่อน",
    "dash.addQuestionsSpotlight": "เพิ่มข้อสอบเพื่อวิเคราะห์บทที่ควรเน้น",
    "dash.overallMastery": "ความแม่นยำรวม",
    "dash.ofQuestionsMastered": "ทำถูก {done} จาก {total} ข้อ",
    "dash.attemptAccuracy": "อัตราตอบถูก",
    "dash.totalAttempts": "ถูก {correct} / {total} ครั้ง",
    "dash.startMistakeDrill": "เริ่มฝึกข้อที่ผิด",
    "dash.zeroMistakes": "ไม่มีข้อที่ผิดค้างอยู่",
    "dash.flashcardsMastered": "แฟลชการ์ดที่จำได้",
    "dash.formulasInRef": "มี {n} สูตรในคลังอ้างอิง",
    "dash.topicsOverview": "ภาพรวมบทเรียน",
    "dash.pctMastered": "{pct}% แม่นยำ",
    "dash.moreKeyPoints": "ดูประเด็นสำคัญเพิ่มอีก {n} ข้อ",
    "dash.topicCounts": "{q} ข้อ · {f} สูตร · {c} การ์ด",
    "dash.readHandbook": "อ่านคู่มือ",
    "dash.startQuiz": "เริ่มทำโจทย์",
    "dash.recentMockHistory": "ประวัติการสอบจำลอง",
    "dash.noMockHistory": "ยังไม่มีประวัติการทำข้อสอบจำลอง",
    "dash.noTopicsTitle": "ยังไม่มีบทเรียนสำหรับ {name}",
    "dash.noTopicsSub": "อัปโหลดไฟล์ PDF นำเข้าไฟล์ Study Pack JSON หรือเพิ่มบทเรียนในหน้า สร้างชุดข้อสอบ & ข้อมูล",
    "dash.openMaterials": "ไปที่ สร้างชุดข้อสอบ & ข้อมูล",
    "hb.title": "คู่มือเรียน",
    "hb.selectSubject": "เลือกหรือสร้างวิชาเพื่ออ่านคู่มือเรียนประจำบท",
    "hb.noChaptersTitle": "ยังไม่มีบทเรียนสำหรับ {name}",
    "hb.noChaptersSub": "เพิ่มบทเรียนหรือสร้างชุดข้อสอบอัตโนมัติในหน้า สร้างชุดข้อสอบ & ข้อมูล",
    "hb.chapters": "บทเรียน",
    "hb.readProgress": "อ่านแล้ว {done} / {total}",
    "hb.inThisChapter": "หัวข้อในบทนี้",
    "hb.chapterIndex": "บทเรียน ({idx}/{total})",
    "hb.jumpToSection": "ข้ามไปยังหัวข้อ ({n})",
    "hb.readBadge": "อ่านแล้ว",
    "hb.autoGuide": "สรุปอัตโนมัติ",
    "hb.markAsRead": "ทำเครื่องหมายว่าอ่านแล้ว",
    "hb.markedAsRead": "อ่านแล้ว",
    "hb.printChapter": "พิมพ์บทนี้",
    "hb.bigPicture": "ภาพรวมสำคัญ",
    "hb.keyFormulas": "สูตรและไวยากรณ์สำคัญในบทนี้",
    "hb.formulaCount": "{n} สูตร",
    "hb.workedExamples": "ตัวอย่างวิธีทำ",
    "hb.exampleNum": "ตัวอย่างที่ {n}",
    "hb.expandAll": "เปิดเฉลยทั้งหมด",
    "hb.collapseAll": "ซ่อนเฉลยทั้งหมด",
    "hb.showSolution": "ดูวิธีทำ",
    "hb.hideSolution": "ซ่อนวิธีทำ",
    "hb.finalAnswer": "คำตอบ:",
    "hb.examRecognition": "จุดสังเกตและข้อควรระวังในข้อสอบ",
    "hb.watchForFinal": "สิ่งที่ต้องระวังในห้องสอบ",
    "hb.practiceChapterQuiz": "ฝึกทำโจทย์บทนี้ ({n} ข้อ)",
    "hb.studyChapterFlashcards": "ทบทวนแฟลชการ์ดบทนี้ ({n})",
    "hb.prev": "ก่อนหน้า:",
    "hb.next": "ถัดไป:",
    "hb.intuition": "ความเข้าใจเชิงภาพ",
    "hb.coreRule": "หลักการสำคัญ",
    "hb.examTrap": "กับดักข้อสอบ",
    "hb.variables": "ตัวแปร:",
    "hb.whenToUse": "ใช้เมื่อ:",
    "hb.pitfall": "ข้อควรระวัง:",
    "hb.toastMarked": "ทำเครื่องหมายว่าอ่าน \"{title}\" แล้ว",
    "hb.toastUnmarked": "ยกเลิกเครื่องหมายอ่าน \"{title}\" แล้ว",
    "quiz.subtitle": "ตรวจคำตอบทันที พร้อมเฉลยละเอียดและบันทึกข้อที่ผิดอัตโนมัติ",
    "quiz.drillMistakeBank": "ฝึกคลังข้อที่ผิด ({n})",
    "quiz.topic": "บทเรียน",
    "quiz.allTopics": "ทุกบทเรียน",
    "quiz.difficulty": "ระดับความยาก",
    "quiz.allDifficulties": "ทุกระดับ",
    "quiz.easy": "ง่าย",
    "quiz.medium": "ปานกลาง",
    "quiz.hard": "ยาก",
    "quiz.category": "ประเภทโจทย์",
    "quiz.allCategories": "ทุกประเภท",
    "quiz.conceptual": "ความเข้าใจ/ทฤษฎี",
    "quiz.calculation": "คำนวณ",
    "quiz.questions": "จำนวนข้อ",
    "quiz.nQuestions": "{n} ข้อ",
    "quiz.allMatching": "ทุกข้อที่ตรงเงื่อนไข",
    "quiz.shuffle": "สลับลำดับข้อสอบ",
    "quiz.matchingCount": "พบ {n} ข้อที่ตรงเงื่อนไข",
    "quiz.mistakeDrill": "ฝึกซ้ำข้อที่ผิด",
    "quiz.drillComplete": "ฝึกข้อที่ผิดเสร็จสิ้น",
    "quiz.quizComplete": "ทำโจทย์เสร็จสิ้น",
    "quiz.score": "คะแนน: {correct} / {total} ({pct}%)",
    "quiz.practiceAgain": "ทำใหม่อีกครั้ง",
    "quiz.changeFilters": "เปลี่ยนตัวกรอง",
    "quiz.graduatedCount": "ปลดล็อกออกจากคลังข้อที่ผิด {n} ข้อ!",
    "quiz.missedHeading": "ข้อที่ตอบผิด ({n} ข้อ บันทึกในคลังข้อที่ผิดแล้ว)",
    "quiz.correctAnswer": "คำตอบที่ถูกต้อง:",
    "quiz.perfectScore": "ยอดเยี่ยม! ตอบถูกครบทุกข้อ",
    "quiz.questionOf": "ข้อที่ {idx} จาก {total}",
    "quiz.streakToGraduate": "ถูกติดกัน {streak}/2 เพื่อปลดล็อก",
    "quiz.exitQuiz": "ออกจากแบบฝึกหัด",
    "quiz.showHint": "ดูคำใบ้",
    "quiz.hideHint": "ซ่อนคำใบ้",
    "quiz.hint": "คำใบ้",
    "quiz.explanation": "คำอธิบาย",
    "quiz.correct": "ถูกต้อง!",
    "quiz.notQuite": "ยังไม่ถูก — คำตอบที่ถูกคือข้อ {letter}",
    "qtype.label": "รูปแบบโจทย์",
    "qtype.all": "ทุกรูปแบบ",
    "qtype.mcq": "ปรนัย 4 ตัวเลือก",
    "qtype.fill": "เติมคำ / ทายผลลัพธ์",
    "qtype.drag": "ลากวางคำตอบในโค้ด",
    "qtype.bug": "หาจุดผิดในโค้ด",
    "qtype.checkAnswer": "ตรวจคำตอบ",
    "qtype.clearBlanks": "ล้างช่องว่าง",
    "qtype.typePlaceholder": "พิมพ์คำตอบหรือผลลัพธ์ที่ถูกต้อง…",
    "qtype.dragHint": "ลากหรือแตะตัวเลือกเพื่อใส่ในช่องว่าง (แตะที่ช่องเพื่อนำออก)",
    "qtype.bugHint": "คลิกเลือกบรรทัดที่มีข้อผิดพลาด (Bug)",
    "qtype.line": "บรรทัด",
    "qtype.lineN": "บรรทัดที่ {n}",
    "qtype.notQuiteAnswer": "ยังไม่ถูก — คำตอบที่ถูกต้อง:",
    "quiz.graduatedOne": "ปลดล็อกออกจากคลังข้อที่ผิดแล้ว!",
    "quiz.addedToMistake": "เพิ่มเข้าคลังข้อที่ผิดแล้ว",
    "quiz.nextQuestion": "ข้อถัดไป",
    "quiz.finishSummary": "จบชุดและดูสรุปผล",
    "quiz.linkedFormulas": "สูตรที่เกี่ยวข้อง ({n})",
    "exam.subtitle": "จำลองบรรยากาศห้องสอบจริง พร้อมจับเวลาถอยหลัง แผงเลือกข้อ และคลังสูตรอ้างอิง",
    "exam.quickPresets": "ชุดสอบด่วน",
    "exam.topicCoverage": "เลือกบทเรียนและกำหนดเอง",
    "exam.questionCount": "จำนวนข้อสอบ (มีทั้งหมด: {n})",
    "exam.durationMins": "เวลาสอบ (นาที)",
    "exam.startCustom": "เริ่มสอบแบบกำหนดเอง",
    "exam.finalScore": "คะแนนรวม: {correct} / {total} ({pct}%)",
    "exam.timeTaken": "เวลาที่ใช้: {time}",
    "exam.syncedMistakes": "บันทึกข้อที่ผิด {n} ข้อเข้าคลังแล้ว ✓",
    "exam.addMistakes": "เพิ่มข้อที่ผิด {n} ข้อเข้าคลัง",
    "exam.newMockExam": "ทำข้อสอบจำลองใหม่",
    "exam.topicBreakdown": "คะแนนแยกตามบทเรียน",
    "exam.fullReview": "เฉลยละเอียดทุกข้อ",
    "exam.allCount": "ทั้งหมด ({n})",
    "exam.missedCount": "ข้อที่ผิด ({n})",
    "exam.unanswered": "ไม่ได้ตอบ",
    "exam.incorrect": "ยังไม่ถูก",
    "exam.noSolution": "ไม่มีคำอธิบายเฉลย",
    "exam.zeroMissed": "ไม่มีข้อที่ตอบผิดเลย!",
    "exam.answeredOf": "ตอบแล้ว {answered} จาก {total} ข้อ",
    "exam.formulaSheet": "แผ่นสูตร",
    "exam.flag": "ปักธง",
    "exam.flagged": "ปักธงไว้",
    "exam.flaggedForReview": "ปักธงไว้ทบทวน",
    "exam.submitExam": "ส่งข้อสอบ",
    "exam.previous": "ข้อก่อนหน้า",
    "exam.next": "ข้อถัดไป",
    "exam.reviewSubmit": "ตรวจทาน / ส่งข้อสอบ",
    "exam.palette": "แผงเลือกข้อสอบ",
    "exam.paletteAnswered": "แถบสี = ตอบแล้ว",
    "exam.paletteFlagged": "จุดส้ม = ปักธงไว้",
    "study.subtitle": "แผ่นสรุปสูตรพร้อมพิมพ์ และแฟลชการ์ดทบทวนความจำแบบ 3 มิติ",
    "study.formulaSheetCount": "แผ่นสูตร ({n})",
    "study.flashcardsCount": "แฟลชการ์ด ({n})",
    "study.search": "ค้นหา",
    "study.searchPlaceholder": "ชื่อสูตร ตัวแปร ข้อควรระวัง…",
    "study.printFormulas": "พิมพ์แผ่นสูตร",
    "study.deckMode": "โหมดการ์ด",
    "study.allCards": "การ์ดทั้งหมด",
    "study.needReview": "ต้องทบทวน (ยังไม่แม่น)",
    "study.deckHelp": "{n} ใบในชุด · Space พลิกการ์ด · 1/2/3 ประเมิน · ←/→ เปลี่ยนใบ",
    "study.unrated": "ยังไม่ประเมิน",
    "study.showAnswer": "ดูคำตอบ",
    "study.flipBack": "กด Space เพื่อพลิกกลับ",
    "study.answer": "คำตอบ",
    "study.rateConfidence": "ประเมินความจำด้านล่าง (1, 2 หรือ 3)",
    "study.again": "ทวนใหม่",
    "study.good": "พอจำได้",
    "study.mastered": "จำได้แม่น",
    "study.allMastered": "จำแฟลชการ์ดในตัวกรองนี้ได้แม่นครบแล้ว!",
    "study.noFlashcards": "ยังไม่มีแฟลชการ์ด",
    "graph.subtitle": "{nodes} โหนด · {edges} เส้นเชื่อม · {comms} กลุ่มแนวคิด",
    "graph.uploadBtn": "อัปโหลด / อัปเดต graph.json",
    "graph.topGodNodes": "แนวคิดแกนหลัก (God Nodes):",
    "mistakes.subtitle": "ตอบข้อที่เคยผิดให้ถูกติดกัน 2 ครั้งในโหมดฝึกซ้ำเพื่อปลดล็อกออกจากคลัง",
    "mistakes.startAll": "เริ่มฝึกคลังข้อที่ผิด ({n})",
    "mistakes.missedTimes": "ผิด {n} ครั้ง",
    "mistakes.drillOne": "ฝึกข้อนี้",
    "mistakes.markMastered": "จำได้แม่นแล้ว",
    "mistakes.emptyTitle": "คลังข้อที่ผิดว่างอยู่",
    "mistakes.emptySub": "ข้อที่ตอบผิดจากการฝึกทำโจทย์หรือข้อสอบจำลองจะถูกบันทึกไว้ที่นี่อัตโนมัติ",
    "materials.subtitle": "สร้างโจทย์และข้อสอบจำลองอัตโนมัติ อัปโหลด PDF นำเข้าชุดข้อสอบ หรือเพิ่มข้อมูลสำหรับ {name}",
    "race.title": "แข่งตอบโจทย์",
    "race.subtitle": "แข่งตอบคำถามกับเพื่อนแบบเรียลไทม์ในทุกวิชา ไม่ต้องสมัครสมาชิก",
    "race.nickname": "ชื่อเล่นของคุณ",
    "race.nicknamePlaceholder": "ใส่ชื่อเล่น…",
    "race.hostTitle": "สร้างห้องแข่ง",
    "race.hostDesc": "สร้างห้องจากวิชาที่เลือกอยู่ แล้วแชร์ลิงก์เชิญให้เพื่อน",
    "race.subject": "วิชา",
    "race.topic": "บทเรียน",
    "race.allTopics": "ทุกบทเรียน",
    "race.difficulty": "ระดับความยาก",
    "race.allDifficulties": "ทุกระดับ",
    "race.easy": "ง่าย",
    "race.medium": "ปานกลาง",
    "race.hard": "ยาก",
    "race.questionCount": "จำนวนข้อ",
    "race.nQuestions": "{n} ข้อ",
    "race.matchingCount": "พบ {n} ข้อที่ตรงเงื่อนไข",
    "race.createRoom": "สร้างห้อง",
    "race.creating": "กำลังสร้างห้อง…",
    "race.joinTitle": "เข้าร่วมห้องแข่ง",
    "race.joinDesc": "ใส่รหัสห้อง 6 ตัวอักษรที่ได้รับจากเพื่อน",
    "race.roomCode": "รหัสห้อง",
    "race.roomCodePlaceholder": "เช่น A7K9P2",
    "race.joinRoom": "เข้าร่วมห้อง",
    "race.joining": "กำลังเข้าร่วม…",
    "race.lobbyTitle": "ห้องรอเริ่มแข่ง",
    "race.waitingForHost": "รอหัวหน้าห้องกดเริ่มการแข่งขัน…",
    "race.readyToStart": "แชร์รหัสหรือลิงก์ให้เพื่อน แล้วกดเริ่มได้ทันทีเมื่อพร้อม",
    "race.copyLink": "คัดลอกลิงก์เชิญ",
    "race.linkCopied": "คัดลอกลิงก์เชิญแล้ว!",
    "race.copyCode": "คัดลอกรหัส",
    "race.codeCopied": "คัดลอกรหัสห้องแล้ว!",
    "race.playersCount": "ผู้เล่น ({n} คน)",
    "race.hostBadge": "หัวหน้าห้อง",
    "race.youBadge": "คุณ",
    "race.online": "ออนไลน์",
    "race.offline": "ออฟไลน์",
    "race.startRace": "เริ่มแข่งขัน",
    "race.starting": "กำลังเริ่ม…",
    "race.leaveRoom": "ออกจากห้อง",
    "race.questionOf": "ข้อ {idx} / {total}",
    "race.showSolution": "ดูคำอธิบาย",
    "race.hideSolution": "ซ่อนคำอธิบาย",
    "race.nextQuestion": "ข้อถัดไป",
    "race.finishRace": "จบและดูอันดับ",
    "race.correct": "ถูกต้อง!",
    "race.incorrect": "ยังไม่ถูก — คำตอบคือข้อ {letter}",
    "race.scoreboardTitle": "กระดานคะแนนสด",
    "race.streakLabel": "ถูกติดกัน {n}",
    "race.statusFinished": "จบแล้ว · {time}",
    "race.statusRacing": "กำลังแข่ง · {answered}/{total}",
    "race.waitingPlayers": "รอผู้เล่น…",
    "race.podiumTitle": "จบการแข่งขันแล้ว!",
    "race.waitingOthers": "คุณทำครบแล้ว! รอดูอันดับเพื่อนแบบเรียลไทม์…",
    "race.yourScore": "คะแนนของคุณ: {correct} / {total} ({pct}%)",
    "race.finishTime": "เวลาที่ใช้: {time}",
    "race.accuracy": "แม่นยำ {pct}%",
    "race.fullStandings": "ตารางอันดับทั้งหมด",
    "race.raceAgain": "แข่งอีกครั้ง",
    "race.restarting": "กำลังแจกโจทย์รอบใหม่…",
    "race.missedHeading": "ข้อที่ตอบผิด ({n} ข้อ)",
    "race.perfectScore": "สุดยอด! ตอบถูกครบทุกข้อ",
    "race.correctAnswer": "คำตอบที่ถูกต้อง:",
    "race.yourAnswer": "คำตอบของคุณ:",
    "race.errNoNickname": "กรุณาใส่ชื่อเล่นก่อน",
    "race.errBadCode": "กรุณาใส่รหัสห้อง 6 ตัวอักษรให้ถูกต้อง",
    "race.errNoQuestions": "ไม่พบข้อสอบที่ตรงกับตัวกรองที่เลือก",
    "race.errRoomNotFound": "ไม่พบห้องนี้ กรุณาตรวจสอบรหัสอีกครั้ง",
    "race.errAlreadyStarted": "การแข่งขันในห้องนี้เริ่มไปแล้ว",
    "race.errConnect": "ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์แข่งขันได้: {msg}",
    "race.errSubjectLoad": "ไม่สามารถโหลดคลังข้อสอบของวิชานี้ได้",
    "race.leaveBeforeSwitch": "กรุณาออกจากห้องแข่งก่อนเปลี่ยนวิชา",
    "race.prankShake": "เขย่าจอ",
    "race.prankBlur": "ป้ายหมึกเบลอ",
    "race.prankFlip": "กลับหัวโจทย์",
    "race.prankCooldown": "รออีก {s} วินาทีก่อนแกล้งเพื่อนอีกครั้ง",
    "race.prankSent": "ส่ง {prank} ไปแกล้ง {name} แล้ว!",
    "race.prankHitShake": "{name} เขย่าหน้าจอของคุณ!",
    "race.prankHitBlur": "{name} สาดหมึกใส่หน้าจอของคุณ!",
    "race.prankHitFlip": "{name} กลับหัวโจทย์ของคุณ!",
    "race.prankWipe": "เช็ดหมึก! ({n})",
  },
};

function t(key, vars) {
  const dict = I18N[state.lang] || I18N.en;
  let str = dict[key] ?? I18N.en[key] ?? key;
  if (vars && typeof vars === "object") {
    str = str.replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : `{${k}}`));
  }
  return str;
}

function studyApiUrl(subjectId) {
  return `/api/subjects/${encodeURIComponent(subjectId)}/study?lang=${encodeURIComponent(state.lang)}`;
}

function applyI18nChrome() {
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    if (key) el.textContent = t(key);
  });

  const drawerSearch = document.getElementById("drawerSearchInput");
  if (drawerSearch) drawerSearch.placeholder = t("drawer.formulaSearchPlaceholder");

  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  const themeLabel = document.getElementById("themeLabel");
  if (themeLabel) themeLabel.textContent = t(isDark ? "theme.light" : "theme.dark");

  const langBtn = document.getElementById("langToggleBtn");
  if (langBtn) {
    langBtn.innerHTML = `<span class="lang-opt ${state.lang === "en" ? "active" : ""}">EN</span><span class="lang-sep">/</span><span class="lang-opt ${state.lang === "th" ? "active" : ""}">ไทย</span>`;
  }
}

function applyLanguage(lang) {
  state.lang = lang === "th" ? "th" : "en";
  localStorage.setItem("studyflow.lang", state.lang);
  document.documentElement.dataset.lang = state.lang;
  document.documentElement.lang = state.lang;
  applyI18nChrome();
}

async function switchLanguage(nextLang) {
  const normalized = nextLang === "th" ? "th" : "en";
  if (normalized === state.lang) return;
  applyLanguage(normalized);

  if (state.activeSubjectId) {
    try {
      state.study = await apiJson(studyApiUrl(state.activeSubjectId));
    } catch (err) {
      showToast(`Could not load study data: ${err.message}`, "error");
    }

    // Keep any active quiz or exam session intact by refreshing question text by ID
    const qById = new Map((state.study.questions || []).map((q) => [q.id, q]));
    if (state.quiz.session?.questions) {
      state.quiz.session.questions = state.quiz.session.questions.map((q) => qById.get(q.id) || q);
    }
    if (state.exam.session?.questions) {
      state.exam.session.questions = state.exam.session.questions.map((q) => qById.get(q.id) || q);
    }
  }

  updateHeaderAndBadges();
  populateDrawerTopicOptions();
  renderFormulaDrawerBody();
  renderCurrentView();
}

// --- Toast & Theme ---

function showToast(message, kind = "info") {
  const region = document.getElementById("toastRegion");
  if (!region) return;
  const el = document.createElement("div");
  el.className = `toast ${kind === "error" ? "error" : kind === "success" ? "success" : ""}`;
  el.textContent = message;
  region.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

function applyTheme(theme) {
  const isDark = theme === "dark";
  if (isDark) {
    document.documentElement.setAttribute("data-theme", "dark");
  } else {
    document.documentElement.removeAttribute("data-theme");
  }
  localStorage.setItem("studyflow.theme", isDark ? "dark" : "light");
  const icon = document.getElementById("themeIcon");
  const label = document.getElementById("themeLabel");
  if (icon) icon.innerHTML = isDark ? "&#9728;" : "&#9790;";
  if (label) label.textContent = t(isDark ? "theme.light" : "theme.dark");
}

// --- API Layer (with automatic GitHub Pages / static-host localStorage fallback) ---

const STATIC_KEYS = {
  subjects: "studyflow.static.subjects",
  progress: "studyflow.static.progress",
  studyPrefix: "studyflow.static.study.",
  graphPrefix: "studyflow.static.graph.",
};
let staticMode = false;

function readLsJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeLsJson(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function mergeByIdClient(existing, incoming) {
  const result = (existing || []).filter((x) => x && typeof x === "object");
  const idxMap = new Map();
  result.forEach((item, idx) => {
    if (typeof item.id === "string" && item.id) idxMap.set(item.id, idx);
  });
  for (const item of incoming || []) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.id === "string" && item.id && idxMap.has(item.id)) {
      result[idxMap.get(item.id)] = item;
    } else {
      if (typeof item.id === "string" && item.id) idxMap.set(item.id, result.length);
      result.push(item);
    }
  }
  return result;
}

async function fetchStaticSubjects() {
  const baseRes = await fetch("./subjects.json", { cache: "no-store" });
  const baseList = baseRes.ok ? ((await baseRes.json())?.subjects || []) : [];
  const customList = readLsJson(STATIC_KEYS.subjects, []);
  const byId = new Map();
  for (const s of [...baseList, ...customList]) {
    if (!s || !s.id) continue;
    const savedStudy = readLsJson(STATIC_KEYS.studyPrefix + s.id, null);
    const savedGraph = readLsJson(STATIC_KEYS.graphPrefix + s.id, null);
    const counts = { ...(s.counts || {}) };
    if (savedStudy) {
      counts.topics = (savedStudy.topics || []).length;
      counts.questions = (savedStudy.questions || []).length;
      counts.formulas = (savedStudy.formulas || []).length;
      counts.flashcards = (savedStudy.flashcards || []).length;
    }
    if (savedGraph && Array.isArray(savedGraph.nodes)) {
      counts.graphNodes = savedGraph.nodes.length;
    }
    byId.set(s.id, {
      ...s,
      name: savedStudy?.name || s.name,
      code: savedStudy?.code || s.code,
      description: savedStudy?.description ?? s.description ?? "",
      counts,
      files: Array.isArray(s.files) ? s.files : [],
    });
  }
  return { subjects: Array.from(byId.values()) };
}

async function staticApiDispatch(url, options = {}) {
  const method = String(options.method || "GET").toUpperCase();
  const body = options.body ? JSON.parse(options.body) : null;
  const u = new URL(url, window.location.href);
  const path = u.pathname.replace(/^.*?(\/api\/)/, "/api/");

  if (path === "/api/subjects" && method === "GET") {
    return fetchStaticSubjects();
  }
  if (path === "/api/subjects" && method === "POST") {
    const name = String(body?.name || "").trim();
    if (!name) throw new Error("Subject 'name' is required.");
    const id = String(body?.id || slugify(name)).trim();
    const RESERVED = ["app", "graphify-out", "api", "files", "static", "progress", "node_modules"];
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(id) || RESERVED.includes(id.toLowerCase()) || id.startsWith(".") || id.startsWith("_")) {
      throw new Error("Invalid subject id; use 1-48 chars [A-Za-z0-9_-].");
    }
    const current = (await fetchStaticSubjects()).subjects;
    if (current.some((s) => s.id === id)) throw new Error(`Subject '${id}' already exists.`);
    const createdStudy = {
      ...emptyStudySkeleton(id),
      name,
      code: String(body?.code ?? id.toUpperCase()).trim(),
      description: String(body?.description || "").trim(),
    };
    const customList = readLsJson(STATIC_KEYS.subjects, []);
    const summary = {
      id,
      name: createdStudy.name,
      code: createdStudy.code,
      description: createdStudy.description,
      counts: { topics: 0, questions: 0, formulas: 0, flashcards: 0, graphNodes: 0 },
      files: [],
    };
    writeLsJson(STATIC_KEYS.studyPrefix + id, createdStudy);
    writeLsJson(STATIC_KEYS.subjects, [...customList, summary]);
    return summary;
  }

  if (path === "/api/progress") {
    if (method === "GET") return readLsJson(STATIC_KEYS.progress, { subjects: {} });
    if (method === "PUT") {
      writeLsJson(STATIC_KEYS.progress, body || { subjects: {} });
      return { ok: true };
    }
  }

  const m = path.match(/^\/api\/subjects\/([^/]+)\/(study|graph|import)$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    const action = m[2];
    if (action === "study") {
      if (method === "GET") {
        const reqLang = u.searchParams.get("lang") || state.lang || "en";
        if (reqLang === "th") {
          try {
            const rTh = await fetch(`./${encodeURIComponent(id)}/study.th.json`, { cache: "no-store" });
            if (rTh.ok) return rTh.json();
          } catch {
            // Fall back to default study.json below
          }
        }
        const ls = readLsJson(STATIC_KEYS.studyPrefix + id, null);
        if (ls) return ls;
        const r = await fetch(`./${encodeURIComponent(id)}/study.json`, { cache: "no-store" });
        if (r.ok) return r.json();
        return emptyStudySkeleton(id);
      }
      if (method === "PUT") {
        writeLsJson(STATIC_KEYS.studyPrefix + id, body);
        return { ok: true, study: body };
      }
    }
    if (action === "import" && method === "POST") {
      const current = await staticApiDispatch(`/api/subjects/${encodeURIComponent(id)}/study`);
      const mode = body?.mode === "replace" ? "replace" : "merge";
      const data = body?.data || {};
      const incomingTopics = Array.isArray(data.topics) ? data.topics : data.topic ? [data.topic] : undefined;
      const updated = mode === "replace"
        ? { ...emptyStudySkeleton(id), name: data.name || current.name, code: data.code ?? current.code, description: data.description ?? current.description }
        : { ...current };
      if (incomingTopics) updated.topics = mode === "replace" ? mergeByIdClient([], incomingTopics) : mergeByIdClient(current.topics, incomingTopics);
      for (const k of ["formulas", "flashcards", "questions"]) {
        if (Array.isArray(data[k])) updated[k] = mode === "replace" ? mergeByIdClient([], data[k]) : mergeByIdClient(current[k], data[k]);
      }
      writeLsJson(STATIC_KEYS.studyPrefix + id, updated);
      return { ok: true, study: updated };
    }
    if (action === "graph") {
      if (method === "GET") {
        const ls = readLsJson(STATIC_KEYS.graphPrefix + id, null);
        if (ls) return ls;
        const r = await fetch(`./${encodeURIComponent(id)}/graph.json`, { cache: "no-store" });
        if (r.ok) return r.json();
        return { nodes: [], links: [] };
      }
      if (method === "PUT") {
        writeLsJson(STATIC_KEYS.graphPrefix + id, body);
        return { ok: true, counts: { nodes: (body?.nodes || []).length } };
      }
    }
  }
  throw new Error("Action requires running local server (python server.py).");
}

function apiUrl(absPath) {
  return absPath.startsWith("/") ? `.${absPath}` : absPath;
}

async function apiJson(url, options = {}) {
  if (staticMode) {
    return staticApiDispatch(url, options);
  }
  let res;
  try {
    res = await fetch(apiUrl(url), {
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    });
  } catch {
    if (url === "/api/subjects" || url === "/api/progress") {
      staticMode = true;
      return staticApiDispatch(url, options);
    }
    throw new Error("Network error contacting backend.");
  }
  const ct = res.headers.get("content-type") || "";
  if (url === "/api/subjects" && (!res.ok || !ct.includes("application/json"))) {
    staticMode = true;
    return staticApiDispatch(url, options);
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    throw new Error(body?.error || `Request failed (${res.status})`);
  }
  return body;
}

function activeSubjectSummary() {
  return state.subjects.find((s) => s.id === state.activeSubjectId) || null;
}

function subjectFileMap() {
  const summary = activeSubjectSummary();
  const files = Array.isArray(summary?.files) ? summary.files : [];
  return new Map(files.map((f) => [String(f.name).toLowerCase(), f]));
}

function getTopicById(topicId) {
  return state.study.topics.find((t) => t.id === topicId) || null;
}

function getSubjectProgress(subjectId = state.activeSubjectId) {
  if (!subjectId) {
    return { questionStats: {}, mistakes: {}, flashcards: {}, examHistory: [] };
  }
  if (!state.progress.subjects || typeof state.progress.subjects !== "object") {
    state.progress.subjects = {};
  }
  if (!state.progress.subjects[subjectId]) {
    state.progress.subjects[subjectId] = {
      questionStats: {},
      mistakes: {},
      flashcards: {},
      examHistory: [],
    };
  }
  const sp = state.progress.subjects[subjectId];
  sp.questionStats ||= {};
  sp.mistakes ||= {};
  sp.flashcards ||= {};
  sp.examHistory ||= [];
  sp.examDate = typeof sp.examDate === "string" ? sp.examDate : "";
  sp.dailyGoal = Number.isFinite(Number(sp.dailyGoal)) && Number(sp.dailyGoal) > 0 ? Number(sp.dailyGoal) : 15;
  sp.dailyActivity = sp.dailyActivity && typeof sp.dailyActivity === "object" ? sp.dailyActivity : {};
  return sp;
}

async function persistProgress() {
  try {
    await apiJson("/api/progress", {
      method: "PUT",
      body: JSON.stringify(state.progress),
    });
  } catch (err) {
    showToast(`Failed to save progress: ${err.message}`, "error");
  }
}

function activeMistakeQuestions() {
  const sp = getSubjectProgress();
  return state.study.questions.filter((q) => Boolean(sp.mistakes[q.id]));
}

function recordQuestionAttempt(question, answer, { isDrill = false } = {}) {
  const sp = getSubjectProgress();
  const todayKey = getTodayDateKey();
  sp.dailyActivity[todayKey] = (sp.dailyActivity[todayKey] || 0) + 1;
  const isCorrect = gradeQuestionAnswer(question, answer);
  const prev = sp.questionStats[question.id] || { attempts: 0, correct: 0 };
  const now = new Date().toISOString();

  sp.questionStats[question.id] = {
    attempts: (prev.attempts || 0) + 1,
    correct: (prev.correct || 0) + (isCorrect ? 1 : 0),
    lastAnswer: answer,
    lastCorrect: isCorrect,
    lastAt: now,
  };

  let graduated = false;
  if (!isCorrect) {
    const prevM = sp.mistakes[question.id];
    sp.mistakes[question.id] = {
      missCount: (prevM?.missCount || 0) + 1,
      streak: 0,
      lastMissedAt: now,
    };
  } else if (isDrill && sp.mistakes[question.id]) {
    const nextStreak = (sp.mistakes[question.id].streak || 0) + 1;
    if (nextStreak >= 2) {
      delete sp.mistakes[question.id];
      graduated = true;
    } else {
      sp.mistakes[question.id].streak = nextStreak;
    }
  }

  return { isCorrect, graduated };
}

function computeMasteryStats() {
  const questions = state.study.questions || [];
  const sp = getSubjectProgress();
  let masteredCount = 0;
  let totalAttempts = 0;
  let totalCorrect = 0;

  for (const q of questions) {
    const stat = sp.questionStats[q.id];
    if (stat) {
      totalAttempts += stat.attempts || 0;
      totalCorrect += stat.correct || 0;
      if (stat.lastCorrect) masteredCount += 1;
    }
  }

  const totalQ = questions.length;
  const masteryPct = totalQ > 0 ? Math.round((masteredCount / totalQ) * 100) : 0;
  const accuracyPct = totalAttempts > 0 ? Math.round((totalCorrect / totalAttempts) * 100) : 0;
  return { totalQ, masteredCount, masteryPct, totalAttempts, totalCorrect, accuracyPct };
}

function updateHeaderAndBadges() {
  const summary = activeSubjectSummary();
  const code = state.study.code || summary?.code || state.activeSubjectId.toUpperCase() || "—";
  const name = state.study.name || summary?.name || state.activeSubjectId || t("topbar.noSubject");

  document.getElementById("topSubjectCode").textContent = code;
  document.getElementById("topSubjectName").textContent = name;

  const mini = document.getElementById("subjectMiniMeta");
  if (summary) {
    const c = summary.counts;
    mini.textContent = t("sidebar.miniMeta", {
      topics: c.topics,
      questions: c.questions,
      formulas: c.formulas,
      files: c.files ?? summary.files.length,
    });
  } else {
    mini.textContent = t("sidebar.createOrSelect");
  }

  const stats = computeMasteryStats();
  const pill = document.getElementById("topMasteryPill");
  pill.innerHTML = `${escapeHtml(t("topbar.mastery"))} <strong class="notranslate" translate="no">${stats.masteryPct}%</strong> &middot; <span class="notranslate" translate="no">${stats.masteredCount}/${stats.totalQ}</span>`;

  const mistakeCount = activeMistakeQuestions().length;
  const badge = document.getElementById("mistakeBadge");
  badge.textContent = String(mistakeCount);
  badge.hidden = mistakeCount === 0;
}

// --- Data Loading ---

async function refreshSubjectsList() {
  const data = await apiJson("/api/subjects");
  state.subjects = Array.isArray(data?.subjects) ? data.subjects : [];
  renderSubjectSelect();
}

function renderSubjectSelect() {
  const select = document.getElementById("subjectSelect");
  if (!state.subjects.length) {
    select.innerHTML = `<option value="">${escapeHtml(t("sidebar.noSubjects"))}</option>`;
    return;
  }
  select.innerHTML = state.subjects
    .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.code ? `${s.code} — ${s.name}` : s.name)}</option>`)
    .join("");
  if (state.subjects.some((s) => s.id === state.activeSubjectId)) {
    select.value = state.activeSubjectId;
  }
}

async function selectSubject(subjectId) {
  clearExamTimer();
  state.exam.session = null;
  state.quiz.session = null;
  state.exam.filters.selectedTopics = null;
  state.activeSubjectId = subjectId;
  localStorage.setItem("studyflow.subject", subjectId);

  const select = document.getElementById("subjectSelect");
  if (select && select.value !== subjectId) select.value = subjectId;

  if (!subjectId) {
    state.study = emptyStudySkeleton("");
    updateHeaderAndBadges();
    renderCurrentView();
    return;
  }

  try {
    state.study = await apiJson(studyApiUrl(subjectId));
  } catch (err) {
    state.study = emptyStudySkeleton(subjectId);
    showToast(`Could not load study data: ${err.message}`, "error");
  }
  state.flashcards.index = 0;
  state.flashcards.flipped = false;
  state.flashcards.hintOpen = false;
  state.handbook.topicId = "";
  state.handbook.expandedExamples.clear();
  toolsHandle?.syncSubject(subjectId, state.study.name || subjectId);
  updateHeaderAndBadges();
  populateDrawerTopicOptions();
  renderFormulaDrawerBody();
  renderCurrentView();
}

// --- Independent Formula Drawer ---

function populateDrawerTopicOptions() {
  const sel = document.getElementById("drawerTopicSelect");
  if (!sel) return;
  const cur = sel.value;
  sel.innerHTML = `<option value="all">${escapeHtml(t("drawer.allTopicsCount", { n: state.study.formulas.length }))}</option>` +
    state.study.topics.map((tItem) => `<option value="${escapeHtml(tItem.id)}">${escapeHtml(tItem.code || tItem.id)} — ${escapeHtml(tItem.title)}</option>`).join("");
  if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
}

function renderFormulaDrawerBody() {
  const body = document.getElementById("drawerBody");
  if (!body) return;
  const query = (document.getElementById("drawerSearchInput")?.value || "").trim().toLowerCase();
  const topicFilter = document.getElementById("drawerTopicSelect")?.value || "all";

  const items = state.study.formulas.filter((f) => {
    if (topicFilter !== "all" && f.topicId !== topicFilter) return false;
    if (!query) return true;
    const hay = `${f.name || ""} ${f.latex || ""} ${f.code || ""} ${f.variables || ""} ${f.whenToUse || ""} ${f.pitfall || ""}`.toLowerCase();
    return hay.includes(query);
  });

  if (!items.length) {
    body.innerHTML = `<div class="empty-state">${escapeHtml(t("drawer.noFormulas"))}</div>`;
    return;
  }

  body.innerHTML = items.map((f) => {
    const topic = getTopicById(f.topicId);
    return `
      <div class="card card-compact formula-card">
        <div class="question-meta">
          <span class="pill pill-primary">${escapeHtml(topic?.code || f.topicId || "Formula")}</span>
          <strong>${escapeHtml(f.name)}</strong>
        </div>
        ${renderFormulaMain(f)}
        ${f.variables ? `<p class="formula-detail"><strong>${escapeHtml(t("hb.variables"))}</strong> ${renderMathText(f.variables)}</p>` : ""}
        ${f.whenToUse ? `<p class="formula-detail"><strong>${escapeHtml(t("hb.whenToUse"))}</strong> ${renderMathText(f.whenToUse)}</p>` : ""}
      </div>
    `;
  }).join("");
}

function openFormulaDrawer() {
  populateDrawerTopicOptions();
  renderFormulaDrawerBody();
  document.getElementById("formulaDrawer").hidden = false;
  document.getElementById("drawerBackdrop").hidden = false;
}

function closeFormulaDrawer() {
  document.getElementById("formulaDrawer").hidden = true;
  document.getElementById("drawerBackdrop").hidden = true;
}

// --- Navigation & Shell ---

function setActiveTab(tab) {
  if (!VALID_TABS.has(tab)) return;
  if (state.tab === "graph" && tab !== "graph" && state.graphHandle) {
    state.graphHandle.destroy();
    state.graphHandle = null;
  }
  state.tab = tab;
  document.querySelectorAll(".nav-item").forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".mbn-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  });
  closeMobileSidebar();
  renderCurrentView();
}

function closeMobileSidebar() {
  document.getElementById("sidebar")?.classList.remove("open");
  const bd = document.getElementById("sidebarBackdrop");
  if (bd) bd.hidden = true;
}

function renderSourceChip(filename, fileMap) {
  if (!filename) return "";
  const base = String(filename).split(/[\\/]/).pop();
  const match = base ? fileMap.get(base.toLowerCase()) : null;
  if (match) {
    return `<a class="file-chip" href="${escapeHtml(match.url)}" target="_blank" rel="noopener">&#128196; ${escapeHtml(match.name)}</a>`;
  }
  return `<span class="pill">${escapeHtml(base || filename)}</span>`;
}

function renderLinkedFormulasHtml(formulaIds) {
  if (!Array.isArray(formulaIds) || !formulaIds.length) return "";
  const found = formulaIds
    .map((fid) => state.study.formulas.find((f) => f.id === fid))
    .filter(Boolean);
  if (!found.length) return "";
  return `
    <details style="margin-top:10px;">
      <summary style="cursor:pointer; font-weight:600; font-size:13.5px;">${escapeHtml(t("quiz.linkedFormulas", { n: found.length }))}</summary>
      <div style="display:flex; flex-direction:column; gap:10px; margin-top:10px;">
        ${found.map((f) => `
          <div class="card card-compact formula-card">
            <strong>${escapeHtml(f.name)}</strong>
            ${renderFormulaMain(f)}
            ${f.variables ? `<p class="formula-detail"><strong>${escapeHtml(t("hb.variables"))}</strong> ${renderMathText(f.variables)}</p>` : ""}
            ${f.pitfall ? `<div class="formula-pitfall"><strong>${escapeHtml(t("hb.pitfall"))}</strong> ${renderMathText(f.pitfall)}</div>` : ""}
          </div>
        `).join("")}
      </div>
    </details>
  `;
}

// --- View 1: Dashboard ---

function renderDashboard(main) {
  if (!state.activeSubjectId) {
    main.innerHTML = `
      <div class="card empty-state">
        <h2>${escapeHtml(t("dash.welcome"))}</h2>
        <p>${escapeHtml(t("dash.welcomeSub"))}</p>
      </div>
    `;
    return;
  }

  const stats = computeMasteryStats();
  const sp = getSubjectProgress();
  const mistakes = activeMistakeQuestions();
  const fcMastered = state.study.flashcards.filter((fc) => sp.flashcards[fc.id]?.rating === 3).length;
  const fileMap = subjectFileMap();

  const topics = state.study.topics || [];
  const topicCardsHtml = topics.length
    ? topics.map((topicItem) => {
        const tQuestions = state.study.questions.filter((q) => q.topicId === topicItem.id);
        const tFormulas = state.study.formulas.filter((f) => f.topicId === topicItem.id);
        const tCards = state.study.flashcards.filter((fc) => fc.topicId === topicItem.id);
        const tDone = tQuestions.filter((q) => sp.questionStats[q.id]?.lastCorrect).length;
        const accPct = tQuestions.length ? Math.round((tDone / tQuestions.length) * 100) : 0;
        const fillClass = accPct >= 80 ? "good" : accPct >= 45 ? "warn" : "";
        const kps = Array.isArray(topicItem.keyPoints) ? topicItem.keyPoints : [];
        const previewKps = kps.slice(0, 3);
        const extraKps = kps.slice(3);
        const srcFiles = Array.isArray(topicItem.sourceFiles) ? topicItem.sourceFiles : [];

        return `
          <article class="card topic-card">
            <div class="topic-card-head">
              <div>
                <span class="pill pill-primary">${escapeHtml(topicItem.code || topicItem.id)}</span>
                <h3 class="topic-title">${renderMathText(topicItem.title)}</h3>
              </div>
              <span class="pill ${accPct >= 80 ? "pill-success" : ""}">${escapeHtml(t("dash.pctMastered", { pct: accPct }))}</span>
            </div>
            <div class="progress-track" aria-label="Topic mastery ${accPct}%">
              <div class="progress-fill ${fillClass}" style="width:${accPct}%"></div>
            </div>
            ${topicItem.summary ? `<p class="muted" style="margin:0; font-size:14px;">${renderMathText(topicItem.summary)}</p>` : ""}
            ${previewKps.length ? `
              <ul class="keypoints-list">
                ${previewKps.map((kp) => `<li>${renderMathText(kp)}</li>`).join("")}
              </ul>
            ` : ""}
            ${extraKps.length ? `
              <details>
                <summary class="muted-xs" style="cursor:pointer; font-weight:600;">${escapeHtml(t("dash.moreKeyPoints", { n: extraKps.length }))}</summary>
                <ul class="keypoints-list" style="margin-top:6px;">
                  ${extraKps.map((kp) => `<li>${renderMathText(kp)}</li>`).join("")}
                </ul>
              </details>
            ` : ""}
            ${srcFiles.length ? `
              <div class="chip-row">
                ${srcFiles.map((fn) => renderSourceChip(fn, fileMap)).join("")}
              </div>
            ` : ""}
            <div style="margin-top:auto; padding-top:8px; border-top:1px solid var(--border); display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
              <span class="muted-xs">${escapeHtml(t("dash.topicCounts", { q: tQuestions.length, f: tFormulas.length, c: tCards.length }))}</span>
              <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                <button type="button" class="btn btn-outline btn-sm" data-open-handbook="${escapeHtml(topicItem.id)}">${escapeHtml(t("dash.readHandbook"))}</button>
                <button type="button" class="btn btn-primary btn-sm" data-action="topic-quiz" data-topic-id="${escapeHtml(topicItem.id)}">${escapeHtml(t("dash.startQuiz"))}</button>
              </div>
            </div>
          </article>
        `;
      }).join("")
    : `
      <div class="card empty-state" style="grid-column:1/-1;">
        <h3 style="margin-top:0;">${escapeHtml(t("dash.noTopicsTitle", { name: state.study.name }))}</h3>
        <p>${escapeHtml(t("dash.noTopicsSub"))}</p>
        <button type="button" class="btn btn-primary" data-action="go-materials">${escapeHtml(t("dash.openMaterials"))}</button>
      </div>
    `;

  const history = [...(sp.examHistory || [])].reverse().slice(0, 8);
  const historyHtml = history.length
    ? `<div class="table-list">
        ${history.map((h) => `
          <div class="list-row">
            <div>
              <strong>${escapeHtml(h.label || t("nav.exam"))}</strong>
              <p class="muted-xs">${escapeHtml(new Date(h.date).toLocaleString())} &middot; ${formatDuration(h.durationSec || 0)}</p>
            </div>
            <div style="display:flex; align-items:center; gap:8px;">
              <span class="pill ${h.percent >= 80 ? "pill-success" : h.percent >= 60 ? "pill-warning" : "pill-danger"}">
                ${h.correct}/${h.total} (${h.percent}%)
              </span>
            </div>
          </div>
        `).join("")}
      </div>`
    : `<p class="muted" style="margin:0;">${escapeHtml(t("dash.noMockHistory"))}</p>`;

  const ringRadius = 38;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - stats.masteryPct / 100);
  const needsStarterBanner = state.study.questions.length === 0;

  // Exam countdown, daily target & weakest topic calculations
  let daysLeftText = t("dash.setDate");
  let daysLeftPillClass = "";
  if (sp.examDate) {
    const [ey, em, ed] = sp.examDate.split("-").map(Number);
    const nowD = new Date();
    const todayMid = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate()).getTime();
    const examMid = new Date(ey, (em || 1) - 1, ed || 1).getTime();
    const diffDays = Math.round((examMid - todayMid) / 86400000);
    if (diffDays > 0) {
      daysLeftText = diffDays === 1 ? t("dash.dayLeft") : t("dash.daysLeft", { n: diffDays });
      daysLeftPillClass = diffDays <= 3 ? "pill-danger" : diffDays <= 10 ? "pill-warning" : "pill-primary";
    } else if (diffDays === 0) {
      daysLeftText = t("dash.examToday");
      daysLeftPillClass = "pill-danger";
    } else {
      daysLeftText = t("dash.completed");
      daysLeftPillClass = "pill-success";
    }
  }

  const todayCount = sp.dailyActivity[getTodayDateKey()] || 0;
  const dailyGoal = sp.dailyGoal || 15;
  const dailyPct = Math.min(100, Math.round((todayCount / dailyGoal) * 100));
  const pomosToday = getTodayPomos();

  let weakestTopic = null;
  if (topics.length && state.study.questions.length) {
    const scoredTopics = topics.map((topicItem) => {
      const tQs = state.study.questions.filter((q) => q.topicId === topicItem.id);
      const tDone = tQs.filter((q) => sp.questionStats[q.id]?.lastCorrect).length;
      const tMistakes = tQs.reduce((acc, q) => acc + (sp.mistakes[q.id]?.missCount || 0), 0);
      const pct = tQs.length ? Math.round((tDone / tQs.length) * 100) : 100;
      return { topic: topicItem, qCount: tQs.length, pct, tMistakes };
    }).filter((x) => x.qCount > 0);
    scoredTopics.sort((a, b) => (b.tMistakes - a.tMistakes) || (a.pct - b.pct));
    weakestTopic = scoredTopics[0] || null;
  }

  main.innerHTML = `
    <section class="hero-banner" aria-label="Course study overview">
      <div>
        <span class="hero-eyebrow">${escapeHtml(t("dash.eyebrow", { code: state.study.code || state.activeSubjectId.toUpperCase() }))}</span>
        <h1 class="hero-title">${escapeHtml(state.study.name || state.activeSubjectId)}</h1>
        ${state.study.description ? `<p class="hero-desc">${escapeHtml(state.study.description)}</p>` : `<p class="hero-desc">${escapeHtml(t("dash.defaultDesc"))}</p>`}
        <div class="hero-actions">
          <button type="button" class="btn btn-primary" data-action="go-exam" ${state.study.questions.length === 0 ? "disabled" : ""}>&#9201; ${escapeHtml(t("dash.takeMockExam"))}</button>
          <button type="button" class="btn btn-outline" data-action="go-quiz" ${state.study.questions.length === 0 ? "disabled" : ""}>&#10003; ${escapeHtml(t("dash.topicQuiz"))}</button>
          <button type="button" class="btn btn-ghost" data-action="go-materials">&#10022; ${escapeHtml(t("dash.autoGen"))}</button>
        </div>
      </div>

      <div class="mastery-ring-box">
        <div class="mastery-ring" aria-label="${stats.masteryPct}% mastered">
          <svg viewBox="0 0 96 96">
            <circle class="ring-track" cx="48" cy="48" r="${ringRadius}"></circle>
            <circle class="ring-fill ${stats.masteryPct >= 80 ? "good" : ""}" cx="48" cy="48" r="${ringRadius}"
              stroke-dasharray="${ringCircumference.toFixed(2)}"
              stroke-dashoffset="${ringOffset.toFixed(2)}"></circle>
          </svg>
          <div class="mastery-ring-label">
            <span class="mastery-ring-pct">${stats.masteryPct}%</span>
            <span class="mastery-ring-sub">${escapeHtml(t("dash.mastery"))}</span>
          </div>
        </div>
        <div style="text-align:center;">
          <div style="font-weight:700; font-size:13px;">${stats.masteredCount}/${stats.totalQ} Q</div>
          <div class="muted-xs">${escapeHtml(t("dash.ringMeta", { topics: topics.length, formulas: state.study.formulas.length }))}</div>
        </div>
      </div>
    </section>

    <section class="focus-strip" aria-label="Exam countdown and daily focus">
      <div class="card card-compact focus-card">
        <div class="focus-card-row">
          <span class="stat-label">${escapeHtml(t("dash.examCountdown"))}</span>
          <span class="pill ${daysLeftPillClass}" id="examDaysBadge">${escapeHtml(daysLeftText)}</span>
        </div>
        <div style="display:flex; align-items:center; gap:8px;">
          <label for="examDateInput" class="muted-xs" style="white-space:nowrap;">${escapeHtml(t("dash.examDate"))}</label>
          <input type="date" id="examDateInput" class="input" value="${escapeHtml(sp.examDate)}" style="padding:5px 8px; font-size:13px;">
        </div>
      </div>

      <div class="card card-compact focus-card">
        <div class="focus-card-row">
          <span class="stat-label">${escapeHtml(t("dash.dailyGoal"))}</span>
          <span class="muted-xs"><strong>${todayCount}/${dailyGoal}</strong> Q &middot; <strong>${pomosToday}</strong> Pomos</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill ${dailyPct >= 100 ? "good" : ""}" style="width:${dailyPct}%"></div>
        </div>
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
          <span class="muted-xs">${escapeHtml(dailyPct >= 100 ? t("dash.dailyComplete") : t("dash.solvedToday"))}</span>
          <select id="dailyGoalSel" class="input-select" aria-label="Daily question goal" style="width:auto; padding:3px 8px; font-size:12px;">
            ${[10, 15, 25, 40].map((g) => `<option value="${g}" ${dailyGoal === g ? "selected" : ""}>${escapeHtml(t("dash.qPerDay", { n: g }))}</option>`).join("")}
          </select>
        </div>
      </div>

      <div class="card card-compact focus-card">
        <div class="focus-card-row">
          <span class="stat-label">${escapeHtml(t("dash.weakestTopic"))}</span>
          ${weakestTopic ? `<span class="pill pill-warning">${escapeHtml(t("dash.pctMastered", { pct: weakestTopic.pct }))}</span>` : ""}
        </div>
        ${weakestTopic ? `
          <div style="font-weight:700; font-size:14px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
            ${escapeHtml(weakestTopic.topic.code || weakestTopic.topic.id)} &mdash; ${escapeHtml(weakestTopic.topic.title)}
          </div>
          <div class="focus-card-row" style="margin-top:auto;">
            <span class="muted-xs">${escapeHtml(weakestTopic.tMistakes ? t("dash.mistakesLogged", { n: weakestTopic.tMistakes }) : t("dash.lowestCompletion"))}</span>
            <button type="button" class="btn btn-primary btn-sm" id="fixWeakSpotBtn" data-topic-id="${escapeHtml(weakestTopic.topic.id)}">${escapeHtml(t("dash.practiceWeakest"))} &rarr;</button>
          </div>
        ` : `<p class="muted-xs">${escapeHtml(t("dash.addQuestionsSpotlight"))}</p>`}
      </div>
    </section>

    ${needsStarterBanner ? `
      <div class="card generator-card" style="margin-bottom:20px; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px;">
        <div>
          <strong style="font-size:16px;">New subject ready! Auto-generate your exam bank in seconds.</strong>
          <p class="muted-xs" style="margin-top:4px;">Drop PDFs/images with a free Gemini key or paste lecture notes for instant offline quiz &amp; mock exam generation.</p>
        </div>
        <button type="button" class="btn btn-primary" data-action="go-materials">${escapeHtml(t("dash.openMaterials"))} &rarr;</button>
      </div>
    ` : ""}

    <section class="stats-grid" aria-label="Study summary">
      <div class="card stat-card">
        <span class="stat-label">${escapeHtml(t("dash.overallMastery"))}</span>
        <span class="stat-value">${stats.masteryPct}%</span>
        <span class="stat-sub">${escapeHtml(t("dash.ofQuestionsMastered", { done: stats.masteredCount, total: stats.totalQ }))}</span>
      </div>
      <div class="card stat-card">
        <span class="stat-label">${escapeHtml(t("dash.attemptAccuracy"))}</span>
        <span class="stat-value">${stats.accuracyPct}%</span>
        <span class="stat-sub">${escapeHtml(t("dash.totalAttempts", { correct: stats.totalCorrect, total: stats.totalAttempts }))}</span>
      </div>
      <div class="card stat-card">
        <span class="stat-label">${escapeHtml(t("nav.mistakes"))}</span>
        <span class="stat-value">${mistakes.length}</span>
        <span class="stat-sub">${mistakes.length ? `<button type="button" class="btn btn-sm btn-ghost" data-action="start-drill" style="padding:0;">${escapeHtml(t("dash.startMistakeDrill"))} &rarr;</button>` : escapeHtml(t("dash.zeroMistakes"))}</span>
      </div>
      <div class="card stat-card">
        <span class="stat-label">${escapeHtml(t("dash.flashcardsMastered"))}</span>
        <span class="stat-value">${fcMastered} / ${state.study.flashcards.length}</span>
        <span class="stat-sub">${escapeHtml(t("dash.formulasInRef", { n: state.study.formulas.length }))}</span>
      </div>
    </section>

    <div class="section-head" style="margin-bottom:12px;">
      <h2 class="page-title" style="font-size:24px;">${escapeHtml(t("dash.topicsOverview"))}</h2>
    </div>
    <section class="topics-grid">${topicCardsHtml}</section>

    <section class="card">
      <h2 class="page-title" style="font-size:22px; margin-bottom:12px;">${escapeHtml(t("dash.recentMockHistory"))}</h2>
      ${historyHtml}
    </section>
  `;

  document.getElementById("examDateInput")?.addEventListener("change", async (e) => {
    sp.examDate = e.target.value || "";
    renderCurrentView();
    await persistProgress();
  });
  document.getElementById("dailyGoalSel")?.addEventListener("change", async (e) => {
    sp.dailyGoal = parseInt(e.target.value, 10) || 15;
    renderCurrentView();
    await persistProgress();
  });
  document.getElementById("fixWeakSpotBtn")?.addEventListener("click", (e) => {
    state.quiz.filters.topicId = e.currentTarget.dataset.topicId;
    state.quiz.session = null;
    setActiveTab("quiz");
    startQuizSession("quiz");
  });

  main.querySelectorAll("[data-open-handbook]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openHandbookTopic(btn.dataset.openHandbook);
    });
  });
  main.querySelectorAll("[data-action='topic-quiz']").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.quiz.filters.topicId = btn.dataset.topicId;
      state.quiz.session = null;
      setActiveTab("quiz");
      startQuizSession("quiz");
    });
  });
  main.querySelector("[data-action='go-quiz']")?.addEventListener("click", () => setActiveTab("quiz"));
  main.querySelector("[data-action='go-exam']")?.addEventListener("click", () => setActiveTab("exam"));
  main.querySelector("[data-action='go-materials']")?.addEventListener("click", () => setActiveTab("materials"));
  main.querySelector("[data-action='start-drill']")?.addEventListener("click", () => {
    setActiveTab("quiz");
    startQuizSession("drill");
  });
}

// --- View 1B: Learning Handbook / Textbook ---

function getHandbookReadMap() {
  const data = readLsJson(HANDBOOK_READ_KEY, {});
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

function handbookReadStorageKey(subjectId, topicId) {
  return `${subjectId}:${topicId}`;
}

function isHandbookTopicRead(subjectId, topicId) {
  if (!subjectId || !topicId) return false;
  return Boolean(getHandbookReadMap()[handbookReadStorageKey(subjectId, topicId)]);
}

function toggleHandbookTopicRead(subjectId, topicId) {
  if (!subjectId || !topicId) return false;
  const map = getHandbookReadMap();
  const key = handbookReadStorageKey(subjectId, topicId);
  if (map[key]) {
    delete map[key];
  } else {
    map[key] = true;
  }
  writeLsJson(HANDBOOK_READ_KEY, map);
  return Boolean(map[key]);
}

function openHandbookTopic(topicId) {
  if (topicId) state.handbook.topicId = topicId;
  setActiveTab("handbook");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function renderHandbookProse(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  const fenceRe = /```[A-Za-z0-9_+-]*\r?\n[\s\S]*?```/g;
  const segments = [];
  let lastIdx = 0;
  let match;
  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      segments.push({ type: "text", value: text.slice(lastIdx, match.index) });
    }
    segments.push({ type: "code", value: match[0] });
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < text.length) {
    segments.push({ type: "text", value: text.slice(lastIdx) });
  }

  return segments.map((seg) => {
    if (seg.type === "code") {
      return renderMathText(seg.value);
    }
    return seg.value
      .split(/\r?\n\s*\r?\n/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => `<p>${renderMathText(p)}</p>`)
      .join("");
  }).join("");
}

function resolveTopicHandbook(topic) {
  const hb = topic?.handbook && typeof topic.handbook === "object" ? topic.handbook : null;
  const hasAuthored = Boolean(
    hb && (
      (typeof hb.bigPicture === "string" && hb.bigPicture.trim()) ||
      (Array.isArray(hb.sections) && hb.sections.length > 0) ||
      (Array.isArray(hb.workedExamples) && hb.workedExamples.length > 0)
    )
  );

  if (hasAuthored) {
    return {
      isFallback: false,
      subtitle: hb.subtitle || topic.summary || "",
      readTime: hb.readTime || "8 min read",
      bigPicture: hb.bigPicture || topic.summary || "",
      sections: Array.isArray(hb.sections) ? hb.sections : [],
      workedExamples: Array.isArray(hb.workedExamples) ? hb.workedExamples : [],
      examTips: Array.isArray(hb.examTips) ? hb.examTips : [],
    };
  }

  // Synthesize a complete textbook fallback for topics without authored handbook data
  const topicFormulas = state.study.formulas.filter((f) => f.topicId === topic.id);
  const topicQuestions = state.study.questions.filter((q) => q.topicId === topic.id);
  const keyPoints = Array.isArray(topic.keyPoints) ? topic.keyPoints.filter(Boolean) : [];

  const sections = [];
  if (keyPoints.length) {
    sections.push({
      heading: "Core Concepts & Key Ideas",
      body: keyPoints.map((kp, i) => `**${i + 1}.** ${kp}`).join("\n\n"),
      callout: topicFormulas[0]?.whenToUse
        ? {
            type: "intuition",
            title: "When to Apply This Chapter",
            text: `${topicFormulas[0].name}: ${topicFormulas[0].whenToUse}`,
          }
        : null,
    });
  } else if (topic.summary) {
    sections.push({
      heading: "Chapter Overview",
      body: topic.summary,
      callout: null,
    });
  }

  const workedExamples = topicQuestions.slice(0, 3).map((q, idx) => {
    const rawSteps = String(q.solution || "")
      .split(/\r?\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const steps = [];
    if (q.hint && (!rawSteps.length || rawSteps.length === 1)) {
      steps.push(`Hint: ${q.hint}`);
    }
    if (rawSteps.length) {
      steps.push(...rawSteps);
    } else {
      steps.push("Review the chapter concepts and key formulas above to identify the governing rule.");
    }
    const answerText = formatCorrectAnswerText(q, { LETTERS, t }) || "See worked steps above.";

    return {
      title: `Worked Problem ${idx + 1}${q.category ? ` (${q.category})` : ""}`,
      source: q.sourceFile || (q.difficulty ? `${q.difficulty} practice` : ""),
      problem: q.prompt || "",
      steps,
      answer: answerText,
    };
  });

  const examTips = [];
  for (const f of topicFormulas) {
    if (f.pitfall && examTips.length < 5) {
      examTips.push(`**${f.name}:** ${f.pitfall}`);
    }
  }
  if (!examTips.length && keyPoints.length) {
    examTips.push("Verify every unit, boundary condition, and assumption before substituting values.");
    examTips.push("Practice the chapter quiz after reading to lock in active recall.");
  }

  const estMins = Math.max(3, Math.min(12, 2 + Math.ceil((keyPoints.length + topicFormulas.length + workedExamples.length * 2) / 2)));

  return {
    isFallback: true,
    subtitle: `${state.study.code || state.study.name || "Course"} — Chapter Study Guide`,
    readTime: `${estMins} min read`,
    bigPicture: topic.summary || `Master the core principles, formulas, and exam problem patterns in **${topic.title}**.`,
    sections,
    workedExamples,
    examTips,
  };
}

function renderHandbook(main) {
  if (!state.activeSubjectId) {
    main.innerHTML = `
      <section id="tab-handbook" class="tab-panel">
        <div class="card empty-state">
          <h2>${escapeHtml(t("hb.title"))}</h2>
          <p>${escapeHtml(t("hb.selectSubject"))}</p>
        </div>
      </section>
    `;
    return;
  }

  const topics = state.study.topics || [];
  if (!topics.length) {
    main.innerHTML = `
      <section id="tab-handbook" class="tab-panel">
        <div class="card empty-state">
          <h2 style="margin-top:0;">${escapeHtml(t("hb.noChaptersTitle", { name: state.study.name || state.activeSubjectId }))}</h2>
          <p>${escapeHtml(t("hb.noChaptersSub"))}</p>
          <button type="button" class="btn btn-primary" id="hbGoMaterialsBtn">${escapeHtml(t("dash.openMaterials"))}</button>
        </div>
      </section>
    `;
    document.getElementById("hbGoMaterialsBtn")?.addEventListener("click", () => setActiveTab("materials"));
    return;
  }

  const activeIdx = Math.max(0, topics.findIndex((topicItem) => topicItem.id === state.handbook.topicId));
  const topic = topics[activeIdx] || topics[0];
  state.handbook.topicId = topic.id;

  const hb = resolveTopicHandbook(topic);
  const fileMap = subjectFileMap();
  const srcFiles = Array.isArray(topic.sourceFiles) ? topic.sourceFiles : [];
  const chapterFormulas = state.study.formulas.filter((f) => f.topicId === topic.id);
  const chapterQuestions = state.study.questions.filter((q) => q.topicId === topic.id);
  const chapterCards = state.study.flashcards.filter((fc) => fc.topicId === topic.id);

  const readCount = topics.filter((topicItem) => isHandbookTopicRead(state.activeSubjectId, topicItem.id)).length;
  const readPct = topics.length ? Math.round((readCount / topics.length) * 100) : 0;
  const isCurrentRead = isHandbookTopicRead(state.activeSubjectId, topic.id);

  const prevTopic = activeIdx > 0 ? topics[activeIdx - 1] : null;
  const nextTopic = activeIdx + 1 < topics.length ? topics[activeIdx + 1] : null;

  const jumpLinks = [];
  if (hb.bigPicture) jumpLinks.push({ href: "#hb-big-picture", label: t("hb.bigPicture") });
  if (hb.sections.length) {
    hb.sections.forEach((sec, idx) => {
      jumpLinks.push({ href: `#hb-section-${idx}`, label: `${String(idx + 1).padStart(2, "0")}. ${sec.heading || `Section ${idx + 1}`}` });
    });
  }
  if (chapterFormulas.length) jumpLinks.push({ href: "#hb-formulas", label: `${t("hb.keyFormulas")} (${chapterFormulas.length})` });
  if (hb.workedExamples.length) jumpLinks.push({ href: "#hb-examples", label: `${t("hb.workedExamples")} (${hb.workedExamples.length})` });
  if (hb.examTips.length) jumpLinks.push({ href: "#hb-tips", label: t("hb.examRecognition") });

  const allExamplesExpanded = hb.workedExamples.length > 0 &&
    hb.workedExamples.every((_, idx) => state.handbook.expandedExamples.has(`${topic.id}:${idx}`));

  const calloutMeta = {
    intuition: { cls: "hb-callout-intuition", badge: t("hb.intuition") },
    rule: { cls: "hb-callout-rule", badge: t("hb.coreRule") },
    warning: { cls: "hb-callout-warning", badge: t("hb.examTrap") },
  };

  main.innerHTML = `
    <section id="tab-handbook" class="tab-panel">
      <div class="handbook-layout">
        <!-- Sticky Left Chapter TOC Rail (Desktop) -->
        <aside class="card handbook-toc no-print" aria-label="Handbook table of contents">
          <div class="hb-toc-head">
            <div class="hb-toc-title-row">
              <span class="hb-toc-label">${escapeHtml(t("hb.chapters"))}</span>
              <span class="pill ${readCount === topics.length ? "pill-success" : "pill-primary"}">${escapeHtml(t("hb.readProgress", { done: readCount, total: topics.length }))}</span>
            </div>
            <div class="progress-track" aria-label="${readCount} of ${topics.length} chapters read">
              <div class="progress-fill ${readPct === 100 ? "good" : ""}" style="width:${readPct}%"></div>
            </div>
          </div>

          <div class="hb-chapter-list" role="navigation" aria-label="Subject chapters">
            ${topics.map((topicItem, i) => {
              const read = isHandbookTopicRead(state.activeSubjectId, topicItem.id);
              const active = topicItem.id === topic.id;
              return `
                <button type="button" class="hb-chapter-btn ${active ? "active" : ""} ${read ? "is-read" : ""}" data-hb-chapter="${escapeHtml(topicItem.id)}" aria-current="${active ? "page" : "false"}">
                  <span class="hb-chapter-check" aria-hidden="true">${read ? "&#10003;" : ""}</span>
                  <span class="hb-chapter-meta">
                    <span class="hb-chapter-code">${escapeHtml(topicItem.code || `CH ${i + 1}`)}</span>
                    <span class="hb-chapter-name">${renderMathText(topicItem.title)}</span>
                  </span>
                </button>
              `;
            }).join("")}
          </div>

          ${jumpLinks.length ? `
            <div class="hb-jump-block">
              <span class="hb-toc-label">${escapeHtml(t("hb.inThisChapter"))}</span>
              <div class="hb-jump-list">
                ${jumpLinks.map((lnk) => `<a class="hb-jump-link" href="${lnk.href}">${renderMathText(lnk.label)}</a>`).join("")}
              </div>
            </div>
          ` : ""}
        </aside>

        <!-- Mobile Stacked Chapter Picker -->
        <div class="card hb-mobile-bar no-print">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
            <label for="hbMobileChapterSelect" class="hb-toc-label" style="margin:0;">${escapeHtml(t("hb.chapterIndex", { idx: activeIdx + 1, total: topics.length }))}</label>
            <span class="pill ${readCount === topics.length ? "pill-success" : "pill-primary"}">${escapeHtml(t("hb.readProgress", { done: readCount, total: topics.length }))}</span>
          </div>
          <select id="hbMobileChapterSelect" class="input-select" aria-label="Select handbook chapter">
            ${topics.map((topicItem, i) => {
              const read = isHandbookTopicRead(state.activeSubjectId, topicItem.id);
              return `<option value="${escapeHtml(topicItem.id)}" ${topicItem.id === topic.id ? "selected" : ""}>${read ? "✓ " : ""}${escapeHtml(topicItem.code || `Ch ${i + 1}`)} — ${escapeHtml(topicItem.title)}</option>`;
            }).join("")}
          </select>
          ${jumpLinks.length ? `
            <details>
              <summary class="muted-xs" style="cursor:pointer; font-weight:600;">${escapeHtml(t("hb.jumpToSection", { n: jumpLinks.length }))}</summary>
              <div class="hb-jump-list" style="margin-top:6px;">
                ${jumpLinks.map((lnk) => `<a class="hb-jump-link" href="${lnk.href}">${renderMathText(lnk.label)}</a>`).join("")}
              </div>
            </details>
          ` : ""}
        </div>

        <!-- Main Textbook Article -->
        <article class="handbook-article">
          <header class="card hb-header">
            <div class="hb-eyebrow-row">
              <span class="pill pill-primary">${escapeHtml(topic.code || `Chapter ${activeIdx + 1}`)}</span>
              <span class="pill">${escapeHtml(hb.readTime)}</span>
              ${isCurrentRead ? `<span class="pill pill-success">&#10003; ${escapeHtml(t("hb.readBadge"))}</span>` : ""}
              ${hb.isFallback ? `<span class="pill">${escapeHtml(t("hb.autoGuide"))}</span>` : ""}
            </div>
            <h1 class="hb-title">${renderMathText(topic.title)}</h1>
            ${hb.subtitle ? `<p class="hb-subtitle">${renderMathText(hb.subtitle)}</p>` : ""}
            ${srcFiles.length ? `
              <div class="chip-row">
                ${srcFiles.map((fn) => renderSourceChip(fn, fileMap)).join("")}
              </div>
            ` : ""}
            <div class="hb-header-actions no-print">
              <button type="button" id="hbToggleReadBtn" class="btn btn-sm ${isCurrentRead ? "btn-success" : "btn-outline"}">
                ${isCurrentRead ? `&#10003; ${escapeHtml(t("hb.markedAsRead"))}` : escapeHtml(t("hb.markAsRead"))}
              </button>
              <button type="button" id="hbPrintBtn" class="btn btn-sm btn-outline">${escapeHtml(t("hb.printChapter"))}</button>
            </div>
          </header>

          ${hb.bigPicture ? `
            <section id="hb-big-picture" class="hb-big-picture" aria-label="The Big Picture">
              <div class="hb-section-eyebrow">${escapeHtml(t("hb.bigPicture"))}</div>
              <div class="hb-prose">${renderHandbookProse(hb.bigPicture)}</div>
            </section>
          ` : ""}

          ${hb.sections.length ? `
            <div id="hb-sections" class="hb-sections-wrap">
              ${hb.sections.map((sec, idx) => {
                const cType = sec.callout?.type && calloutMeta[sec.callout.type] ? sec.callout.type : "rule";
                const cInfo = calloutMeta[cType];
                return `
                  <section id="hb-section-${idx}" class="card hb-section">
                    <h2 class="hb-section-heading">
                      <span class="hb-section-num">${String(idx + 1).padStart(2, "0")}</span>
                      <span>${renderMathText(sec.heading || `Section ${idx + 1}`)}</span>
                    </h2>
                    <div class="hb-prose">${renderHandbookProse(sec.body || "")}</div>
                    ${sec.callout && (sec.callout.title || sec.callout.text) ? `
                      <aside class="hb-callout ${cInfo.cls}">
                        <div class="hb-callout-title">${renderMathText(sec.callout.title || cInfo.badge)}</div>
                        <div class="hb-callout-body">${renderHandbookProse(sec.callout.text || "")}</div>
                      </aside>
                    ` : ""}
                  </section>
                `;
              }).join("")}
            </div>
          ` : ""}

          ${chapterFormulas.length ? `
            <section id="hb-formulas" class="hb-block" aria-label="Key Formulas and Syntax">
              <div class="hb-block-head">
                <h2 class="hb-block-title">${escapeHtml(t("hb.keyFormulas"))}</h2>
                <span class="pill pill-primary">${escapeHtml(t("hb.formulaCount", { n: chapterFormulas.length }))}</span>
              </div>
              <div class="hb-formula-list">
                ${chapterFormulas.map((f) => `
                  <div class="card card-compact formula-card hb-formula-item">
                    <strong style="font-size:14.5px;">${renderMathText(f.name)}</strong>
                    ${renderFormulaMain(f)}
                    ${f.variables ? `<p class="formula-detail"><strong>${escapeHtml(t("hb.variables"))}</strong> ${renderMathText(f.variables)}</p>` : ""}
                    ${f.whenToUse ? `<p class="formula-detail"><strong>${escapeHtml(t("hb.whenToUse"))}</strong> ${renderMathText(f.whenToUse)}</p>` : ""}
                    ${f.pitfall ? `<div class="formula-pitfall"><strong>${escapeHtml(t("hb.pitfall"))}</strong> ${renderMathText(f.pitfall)}</div>` : ""}
                  </div>
                `).join("")}
              </div>
            </section>
          ` : ""}

          ${hb.workedExamples.length ? `
            <section id="hb-examples" class="hb-block" aria-label="Worked Examples">
              <div class="hb-block-head">
                <h2 class="hb-block-title">${escapeHtml(t("hb.workedExamples"))}</h2>
                <button type="button" id="hbToggleAllExamplesBtn" class="btn btn-sm btn-outline no-print">
                  ${escapeHtml(allExamplesExpanded ? t("hb.collapseAll") : t("hb.expandAll"))}
                </button>
              </div>
              <div class="hb-examples-list">
                ${hb.workedExamples.map((ex, idx) => {
                  const key = `${topic.id}:${idx}`;
                  const isOpen = state.handbook.expandedExamples.has(key);
                  const steps = Array.isArray(ex.steps) ? ex.steps.filter(Boolean) : [];
                  return `
                    <article class="card hb-example-card">
                      <div class="hb-example-head">
                        <h3 class="hb-example-title">
                          <span class="pill pill-primary">${escapeHtml(t("hb.exampleNum", { n: idx + 1 }))}</span>
                          <span>${renderMathText(ex.title || t("hb.exampleNum", { n: idx + 1 }))}</span>
                        </h3>
                        ${ex.source ? `<span class="pill">${escapeHtml(ex.source)}</span>` : ""}
                      </div>
                      <div class="hb-example-problem">${renderHandbookProse(ex.problem || "")}</div>
                      ${renderVisualFigure(ex.visual, ex.title || "Worked example diagram")}
                      <div class="no-print">
                        <button type="button" class="btn btn-sm ${isOpen ? "btn-outline" : "btn-primary"}" data-hb-example-toggle="${idx}" aria-expanded="${isOpen ? "true" : "false"}">
                          ${escapeHtml(isOpen ? t("hb.hideSolution") : t("hb.showSolution"))}
                        </button>
                      </div>
                      <div class="hb-example-solution" ${isOpen ? "" : "hidden"}>
                        ${steps.length ? `
                          <ol class="hb-steps">
                            ${steps.map((st) => `<li>${renderMathText(st)}</li>`).join("")}
                          </ol>
                        ` : ""}
                        ${ex.answer ? `
                          <div class="hb-final-answer">
                            <strong>${escapeHtml(t("hb.finalAnswer"))}</strong> ${renderMathText(ex.answer)}
                          </div>
                        ` : ""}
                      </div>
                    </article>
                  `;
                }).join("")}
              </div>
            </section>
          ` : ""}

          ${hb.examTips.length ? `
            <section id="hb-tips" class="hb-tips-card" aria-label="Exam Recognition and Pitfalls">
              <div class="hb-section-eyebrow" style="color:var(--accent-amber); margin-bottom:0;">${escapeHtml(t("hb.examRecognition"))}</div>
              <h2 class="hb-block-title" style="font-size:23px;">${escapeHtml(t("hb.watchForFinal"))}</h2>
              <ul class="hb-tips-list">
                ${hb.examTips.map((tip) => `<li>${renderMathText(tip)}</li>`).join("")}
              </ul>
            </section>
          ` : ""}

          <footer class="card hb-footer no-print">
            <div class="hb-footer-actions">
              <button type="button" id="hbPracticeQuizBtn" class="btn btn-primary" ${chapterQuestions.length === 0 ? "disabled" : ""}>
                ${escapeHtml(t("hb.practiceChapterQuiz", { n: chapterQuestions.length }))} &rarr;
              </button>
              <button type="button" id="hbStudyCardsBtn" class="btn btn-outline" ${chapterCards.length === 0 && chapterFormulas.length === 0 ? "disabled" : ""}>
                ${escapeHtml(t("hb.studyChapterFlashcards", { n: chapterCards.length }))} &rarr;
              </button>
            </div>
            <div class="hb-footer-nav">
              ${prevTopic
                ? `<button type="button" class="btn btn-outline btn-sm" data-hb-chapter="${escapeHtml(prevTopic.id)}">&larr; ${escapeHtml(t("hb.prev"))} ${escapeHtml(prevTopic.code || prevTopic.title)}</button>`
                : `<span></span>`
              }
              ${nextTopic
                ? `<button type="button" class="btn btn-outline btn-sm" data-hb-chapter="${escapeHtml(nextTopic.id)}">${escapeHtml(t("hb.next"))} ${escapeHtml(nextTopic.code || nextTopic.title)} &rarr;</button>`
                : `<span></span>`
              }
            </div>
          </footer>
        </article>
      </div>
    </section>
  `;

  // Wire Chapter Switching (TOC + Footer Prev/Next + Mobile Select)
  main.querySelectorAll("[data-hb-chapter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.handbook.topicId = btn.dataset.hbChapter;
      renderCurrentView();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  });

  document.getElementById("hbMobileChapterSelect")?.addEventListener("change", (e) => {
    state.handbook.topicId = e.target.value;
    renderCurrentView();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  // Mark as Read toggle
  document.getElementById("hbToggleReadBtn")?.addEventListener("click", () => {
    const nowRead = toggleHandbookTopicRead(state.activeSubjectId, topic.id);
    showToast(t(nowRead ? "hb.toastMarked" : "hb.toastUnmarked", { title: topic.title }), nowRead ? "success" : "info");
    renderCurrentView();
  });

  // Print Chapter
  document.getElementById("hbPrintBtn")?.addEventListener("click", () => window.print());

  // Worked Examples Toggle (Individual + Expand/Collapse All)
  main.querySelectorAll("[data-hb-example-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = btn.dataset.hbExampleToggle;
      const key = `${topic.id}:${idx}`;
      if (state.handbook.expandedExamples.has(key)) {
        state.handbook.expandedExamples.delete(key);
      } else {
        state.handbook.expandedExamples.add(key);
      }
      renderCurrentView();
    });
  });

  document.getElementById("hbToggleAllExamplesBtn")?.addEventListener("click", () => {
    if (allExamplesExpanded) {
      hb.workedExamples.forEach((_, idx) => state.handbook.expandedExamples.delete(`${topic.id}:${idx}`));
    } else {
      hb.workedExamples.forEach((_, idx) => state.handbook.expandedExamples.add(`${topic.id}:${idx}`));
    }
    renderCurrentView();
  });

  // 1-Click Quiz & Flashcards Launchers
  document.getElementById("hbPracticeQuizBtn")?.addEventListener("click", () => {
    state.quiz.filters.topicId = topic.id;
    state.quiz.session = null;
    setActiveTab("quiz");
    startQuizSession("quiz");
  });

  document.getElementById("hbStudyCardsBtn")?.addEventListener("click", () => {
    state.studySubTab = chapterCards.length ? "flashcards" : "formulas";
    state.flashcards.topicId = topic.id;
    state.flashcards.index = 0;
    state.flashcards.flipped = false;
    state.flashcards.hintOpen = false;
    state.formulas.topicId = topic.id;
    setActiveTab("study");
  });
}

// --- View 2: Topic Quiz (+ Mistake Drill) ---

function filteredQuizPool() {
  const f = state.quiz.filters;
  return state.study.questions.filter((q) => {
    if (f.topicId !== "all" && q.topicId !== f.topicId) return false;
    if (f.difficulty !== "all" && q.difficulty !== f.difficulty) return false;
    if (f.category !== "all" && q.category !== f.category) return false;
    if (f.type && f.type !== "all" && getQuestionType(q) !== f.type) return false;
    return true;
  });
}

function startQuizSession(mode = "quiz", customQuestions = null) {
  let pool = customQuestions
    ? [...customQuestions]
    : mode === "drill"
      ? activeMistakeQuestions()
      : filteredQuizPool();

  if (!pool.length) {
    showToast(mode === "drill" ? "Mistake Bank is empty!" : "No questions match those filters.", "error");
    renderCurrentView();
    return;
  }

  if (mode === "quiz") {
    const limit = state.quiz.filters.count === "all"
      ? pool.length
      : (parseInt(state.quiz.filters.count, 10) || pool.length);
    if (state.quiz.filters.shuffle) {
      pool = pickFreshQuestions(pool, limit, {
        storageKey: `studyflow.seen.${state.activeSubjectId}`,
        balanceTopics: state.quiz.filters.topicId === "all",
      }).questions;
    } else if (state.quiz.filters.count !== "all" && Number.isFinite(limit) && limit > 0) {
      pool = pool.slice(0, limit);
    }
  } else if (mode === "drill") {
    pool = shuffleArray(pool);
  }

  state.quiz.session = {
    mode,
    questions: pool,
    index: 0,
    answers: {},
    results: {},
    hintOpen: false,
    finished: false,
    graduatedIds: [],
  };
  renderCurrentView();
}

function renderQuiz(main) {
  const session = state.quiz.session;

  if (!session) {
    const f = state.quiz.filters;
    const poolCount = filteredQuizPool().length;
    const mistakeCount = activeMistakeQuestions().length;

    main.innerHTML = `
      <div class="section-head">
        <div>
          <h1 class="page-title">${escapeHtml(t("nav.quiz"))}</h1>
          <p class="page-subtitle">${escapeHtml(t("quiz.subtitle"))}</p>
        </div>
        ${mistakeCount ? `<button type="button" id="launchDrillBtn" class="btn btn-warning">${escapeHtml(t("quiz.drillMistakeBank", { n: mistakeCount }))}</button>` : ""}
      </div>

      <div class="card" style="margin-bottom:18px;">
        <div class="filter-bar">
          <div>
            <label for="quizTopicSel" class="field-label">${escapeHtml(t("quiz.topic"))}</label>
            <select id="quizTopicSel" class="input-select">
              <option value="all">${escapeHtml(t("quiz.allTopics"))}</option>
              ${state.study.topics.map((topicItem) => `<option value="${escapeHtml(topicItem.id)}">${escapeHtml(topicItem.code || topicItem.id)} — ${escapeHtml(topicItem.title)}</option>`).join("")}
            </select>
          </div>
          <div>
            <label for="quizDiffSel" class="field-label">${escapeHtml(t("quiz.difficulty"))}</label>
            <select id="quizDiffSel" class="input-select">
              <option value="all">${escapeHtml(t("quiz.allDifficulties"))}</option>
              <option value="easy">${escapeHtml(t("quiz.easy"))}</option>
              <option value="medium">${escapeHtml(t("quiz.medium"))}</option>
              <option value="hard">${escapeHtml(t("quiz.hard"))}</option>
            </select>
          </div>
          <div>
            <label for="quizCatSel" class="field-label">${escapeHtml(t("quiz.category"))}</label>
            <select id="quizCatSel" class="input-select">
              <option value="all">${escapeHtml(t("quiz.allCategories"))}</option>
              <option value="conceptual">${escapeHtml(t("quiz.conceptual"))}</option>
              <option value="calculation">${escapeHtml(t("quiz.calculation"))}</option>
            </select>
          </div>
          <div>
            <label for="quizTypeSel" class="field-label">${escapeHtml(t("qtype.label"))}</label>
            <select id="quizTypeSel" class="input-select">
              <option value="all">${escapeHtml(t("qtype.all"))}</option>
              <option value="mcq">${escapeHtml(t("qtype.mcq"))}</option>
              <option value="fill">${escapeHtml(t("qtype.fill"))}</option>
              <option value="drag">${escapeHtml(t("qtype.drag"))}</option>
              <option value="bug">${escapeHtml(t("qtype.bug"))}</option>
            </select>
          </div>
          <div>
            <label for="quizCountSel" class="field-label">${escapeHtml(t("quiz.questions"))}</label>
            <select id="quizCountSel" class="input-select">
              <option value="5">${escapeHtml(t("quiz.nQuestions", { n: 5 }))}</option>
              <option value="10">${escapeHtml(t("quiz.nQuestions", { n: 10 }))}</option>
              <option value="15">${escapeHtml(t("quiz.nQuestions", { n: 15 }))}</option>
              <option value="20">${escapeHtml(t("quiz.nQuestions", { n: 20 }))}</option>
              <option value="all">${escapeHtml(t("quiz.allMatching"))}</option>
            </select>
          </div>
        </div>
        <div style="display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; margin-top:16px; padding-top:14px; border-top:1px solid var(--border);">
          <label style="display:inline-flex; align-items:center; gap:8px; cursor:pointer;">
            <input type="checkbox" id="quizShuffleChk" ${f.shuffle ? "checked" : ""}>
            <span>${escapeHtml(t("quiz.shuffle"))}</span>
          </label>
          <div style="display:flex; align-items:center; gap:12px;">
            <span class="muted-xs" id="quizMatchCount">${escapeHtml(t("quiz.matchingCount", { n: poolCount }))}</span>
            <button type="button" id="startQuizBtn" class="btn btn-primary" ${poolCount === 0 ? "disabled" : ""}>${escapeHtml(t("dash.startQuiz"))}</button>
          </div>
        </div>
      </div>
    `;

    const topicSel = document.getElementById("quizTopicSel");
    const diffSel = document.getElementById("quizDiffSel");
    const catSel = document.getElementById("quizCatSel");
    const typeSel = document.getElementById("quizTypeSel");
    const countSel = document.getElementById("quizCountSel");
    const shuffleChk = document.getElementById("quizShuffleChk");

    topicSel.value = f.topicId;
    diffSel.value = f.difficulty;
    catSel.value = f.category;
    typeSel.value = f.type || "all";
    countSel.value = f.count;

    const updateFilters = () => {
      f.topicId = topicSel.value;
      f.difficulty = diffSel.value;
      f.category = catSel.value;
      f.type = typeSel.value;
      f.count = countSel.value;
      f.shuffle = shuffleChk.checked;
      const count = filteredQuizPool().length;
      document.getElementById("quizMatchCount").textContent = t("quiz.matchingCount", { n: count });
      document.getElementById("startQuizBtn").disabled = count === 0;
    };

    [topicSel, diffSel, catSel, typeSel, countSel, shuffleChk].forEach((el) => el.addEventListener("change", updateFilters));
    document.getElementById("startQuizBtn").addEventListener("click", () => startQuizSession("quiz"));
    document.getElementById("launchDrillBtn")?.addEventListener("click", () => startQuizSession("drill"));
    return;
  }

  if (session.finished) {
    const total = session.questions.length;
    const correct = session.questions.filter((q) => session.results[q.id]?.isCorrect).length;
    const pct = total ? Math.round((correct / total) * 100) : 0;
    const missed = session.questions.filter((q) => !session.results[q.id]?.isCorrect);

    main.innerHTML = `
      <div class="card" style="margin-bottom:18px;">
        <div class="section-head" style="margin-bottom:10px;">
          <div>
            <span class="pill pill-primary">${escapeHtml(session.mode === "drill" ? t("quiz.drillComplete") : t("quiz.quizComplete"))}</span>
            <h1 class="page-title" style="margin-top:6px;">${escapeHtml(t("quiz.score", { correct, total, pct }))}</h1>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button type="button" id="quizRetryBtn" class="btn btn-primary">${escapeHtml(t("quiz.practiceAgain"))}</button>
            <button type="button" id="quizBackBtn" class="btn btn-outline">${escapeHtml(t("quiz.changeFilters"))}</button>
          </div>
        </div>
        ${session.graduatedIds.length ? `<p class="pill pill-success">${escapeHtml(t("quiz.graduatedCount", { n: session.graduatedIds.length }))}</p>` : ""}
        ${missed.length ? `
          <div style="margin-top:16px;">
            <h3 style="margin:0 0 10px; font-size:16px;">${escapeHtml(t("quiz.missedHeading", { n: missed.length }))}</h3>
            <div class="table-list">
              ${missed.map((q) => `
                <div class="list-row" style="align-items:flex-start; flex-direction:column;">
                  <strong>${renderMathText(q.prompt)}</strong>
                  <span class="muted-xs">${escapeHtml(t("quiz.correctAnswer"))} ${formatCorrectAnswerHtml(q, { LETTERS, escapeHtml, renderMathText, t })}</span>
                </div>
              `).join("")}
            </div>
          </div>
        ` : `<p class="muted" style="margin:8px 0 0;">${escapeHtml(t("quiz.perfectScore"))}</p>`}
      </div>
    `;
    document.getElementById("quizRetryBtn").addEventListener("click", () => startQuizSession(session.mode));
    document.getElementById("quizBackBtn").addEventListener("click", () => {
      state.quiz.session = null;
      renderCurrentView();
    });
    return;
  }

  const q = session.questions[session.index];
  const topic = getTopicById(q.topicId);
  const chosen = session.answers[q.id];
  const graded = session.results[q.id];
  const isAnswered = chosen !== undefined;
  const fileMap = subjectFileMap();
  const sp = getSubjectProgress();
  const mistakeInfo = sp.mistakes[q.id];

  main.innerHTML = `
    <div class="section-head" style="margin-bottom:12px;">
      <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
        <span class="pill ${session.mode === "drill" ? "pill-warning" : "pill-primary"}">
          ${escapeHtml(session.mode === "drill" ? t("quiz.mistakeDrill") : t("nav.quiz"))}
        </span>
        <strong>${escapeHtml(t("quiz.questionOf", { idx: session.index + 1, total: session.questions.length }))}</strong>
        ${session.mode === "drill" && mistakeInfo ? `<span class="pill">${escapeHtml(t("quiz.streakToGraduate", { streak: mistakeInfo.streak || 0 }))}</span>` : ""}
      </div>
      <button type="button" id="endQuizBtn" class="btn btn-sm btn-outline">${escapeHtml(t("quiz.exitQuiz"))}</button>
    </div>

    <div class="progress-track" style="margin-bottom:16px;">
      <div class="progress-fill" style="width:${Math.round(((session.index + (isAnswered ? 1 : 0)) / session.questions.length) * 100)}%"></div>
    </div>

    <div class="card question-card">
      <div class="question-meta">
        <span class="pill pill-primary">${escapeHtml(topic?.code || q.topicId)}</span>
        <span class="pill">${escapeHtml(t(`qtype.${getQuestionType(q)}`))}</span>
        ${q.difficulty ? `<span class="pill">${escapeHtml(q.difficulty)}</span>` : ""}
        ${q.category ? `<span class="pill">${escapeHtml(q.category)}</span>` : ""}
        ${q.sourceFile ? renderSourceChip(q.sourceFile, fileMap) : ""}
      </div>

      <div class="question-prompt">${renderMathText(q.prompt)}</div>
      ${renderVisualFigure(q.visual, "Question diagram")}

      ${q.hint ? `
        <div>
          <button type="button" id="toggleHintBtn" class="btn btn-sm btn-ghost">${escapeHtml(session.hintOpen ? t("quiz.hideHint") : t("quiz.showHint"))}</button>
          ${session.hintOpen ? `<div class="hint-box" style="margin-top:8px;"><strong>${escapeHtml(t("quiz.hint"))}:</strong> ${renderMathText(q.hint)}</div>` : ""}
        </div>
      ` : ""}

      <div id="quizInteractiveHost">
        ${renderQuestionInteractiveHtml(q, {
          answer: chosen,
          isAnswered,
          immediateSubmit: true,
          LETTERS,
          escapeHtml,
          renderMathText,
          t,
        })}
      </div>

      ${isAnswered ? `
        <div class="solution-box ${graded.isCorrect ? "is-correct" : "is-wrong"}">
          <div style="display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px;">
            <strong>${graded.isCorrect
              ? escapeHtml(t("quiz.correct"))
              : getQuestionType(q) === "mcq"
                ? escapeHtml(t("quiz.notQuite", { letter: LETTERS[q.answerIndex] }))
                : `${escapeHtml(t("qtype.notQuiteAnswer"))} ${formatCorrectAnswerHtml(q, { LETTERS, escapeHtml, renderMathText, t })}`}</strong>
            ${graded.graduated ? `<span class="pill pill-success">${escapeHtml(t("quiz.graduatedOne"))}</span>` : !graded.isCorrect ? `<span class="pill pill-danger">${escapeHtml(t("quiz.addedToMistake"))}</span>` : ""}
          </div>
          ${q.solution ? `<div><strong class="muted-xs" style="display:block; margin-bottom:4px;">${escapeHtml(t("quiz.explanation"))}:</strong>${renderMathText(q.solution)}</div>` : ""}
          ${renderLinkedFormulasHtml(q.formulaIds)}
        </div>
        <div style="display:flex; justify-content:flex-end;">
          <button type="button" id="nextQuizBtn" class="btn btn-primary">
            ${session.index + 1 < session.questions.length ? `${escapeHtml(t("quiz.nextQuestion"))} &rarr;` : escapeHtml(t("quiz.finishSummary"))}
          </button>
        </div>
      ` : ""}
    </div>
  `;

  document.getElementById("endQuizBtn").addEventListener("click", () => {
    state.quiz.session = null;
    renderCurrentView();
  });

  document.getElementById("toggleHintBtn")?.addEventListener("click", () => {
    session.hintOpen = !session.hintOpen;
    renderCurrentView();
  });

  bindQuestionInteractive(document.getElementById("quizInteractiveHost"), q, {
    answer: chosen,
    isAnswered,
    immediateSubmit: true,
    onSubmit: async (answerVal) => {
      if (session.answers[q.id] !== undefined) return;
      session.answers[q.id] = answerVal;
      const outcome = recordQuestionAttempt(q, answerVal, { isDrill: session.mode === "drill" });
      session.results[q.id] = outcome;
      if (outcome.graduated) session.graduatedIds.push(q.id);
      updateHeaderAndBadges();
      renderCurrentView();
      await persistProgress();
    },
  });

  document.getElementById("nextQuizBtn")?.addEventListener("click", () => {
    if (session.index + 1 < session.questions.length) {
      session.index += 1;
      session.hintOpen = false;
    } else {
      session.finished = true;
    }
    renderCurrentView();
  });
}

// --- View 3: Timed Mock Exam ---

function clearExamTimer() {
  if (state.exam.session?.timerId) {
    clearInterval(state.exam.session.timerId);
    state.exam.session.timerId = null;
  }
}

function getExamSelectedTopics() {
  const allIds = state.study.topics.map((t) => t.id);
  if (!state.exam.filters.selectedTopics) {
    state.exam.filters.selectedTopics = new Set(allIds);
  }
  return state.exam.filters.selectedTopics;
}

function filteredExamPool() {
  const sel = getExamSelectedTopics();
  if (!state.study.topics.length) return [...state.study.questions];
  return state.study.questions.filter((q) => sel.has(q.topicId) || !q.topicId);
}

function startTimedExam(count, minutes, label) {
  clearExamTimer();
  const rawPool = filteredExamPool();
  if (!rawPool.length) {
    showToast("Select at least one topic with questions to start an exam.", "error");
    return;
  }
  const actualCount = count === "all" ? rawPool.length : Math.min(rawPool.length, Math.max(1, Number(count)));
  const selectedQuestions = pickFreshQuestions(rawPool, actualCount, {
    storageKey: `studyflow.seen.${state.activeSubjectId}`,
    balanceTopics: true,
  }).questions;
  const totalSec = Math.max(60, Math.round(Number(minutes) * 60));

  const session = {
    label: label || `${actualCount}Q / ${minutes}m`,
    totalSec,
    remainingSec: totalSec,
    timerId: null,
    questions: selectedQuestions,
    index: 0,
    answers: {},
    flagged: new Set(),
    submitted: false,
    result: null,
    reviewFilter: "all",
  };

  session.timerId = setInterval(() => {
    if (!state.exam.session || state.exam.session !== session || session.submitted) return;
    session.remainingSec = Math.max(0, session.remainingSec - 1);
    const timerEl = document.getElementById("examTimerDisplay");
    if (timerEl) {
      timerEl.textContent = formatDuration(session.remainingSec);
      timerEl.classList.toggle("warn", session.remainingSec <= 300 && session.remainingSec > 60);
      timerEl.classList.toggle("danger", session.remainingSec <= 60);
    }
    if (session.remainingSec <= 0) {
      showToast("Time is up! Exam auto-submitted.", "info");
      submitTimedExam(true);
    }
  }, 1000);

  state.exam.session = session;
  renderCurrentView();
}

async function submitTimedExam(autoSubmitted = false) {
  const session = state.exam.session;
  if (!session || session.submitted) return;
  clearExamTimer();
  session.submitted = true;

  let correct = 0;
  const topicBreakdown = {};
  const missedQuestions = [];

  for (const q of session.questions) {
    const tId = q.topicId || "general";
    topicBreakdown[tId] ||= { correct: 0, total: 0 };
    topicBreakdown[tId].total += 1;

    const chosen = session.answers[q.id];
    const isCorrect = gradeQuestionAnswer(q, chosen);
    if (isCorrect) {
      correct += 1;
      topicBreakdown[tId].correct += 1;
    } else {
      missedQuestions.push(q);
    }

    if (chosen !== undefined) {
      recordQuestionAttempt(q, chosen, { isDrill: false });
    } else {
      // Unanswered in exam counts as missed in Mistake Bank
      const sp = getSubjectProgress();
      const prevM = sp.mistakes[q.id];
      sp.mistakes[q.id] = {
        missCount: (prevM?.missCount || 0) + 1,
        streak: 0,
        lastMissedAt: new Date().toISOString(),
      };
    }
  }

  const total = session.questions.length;
  const percent = total ? Math.round((correct / total) * 100) : 0;
  const durationSec = Math.max(1, session.totalSec - session.remainingSec);

  const sp = getSubjectProgress();
  sp.examHistory.push({
    id: `exam-${Date.now()}`,
    date: new Date().toISOString(),
    label: session.label,
    total,
    correct,
    percent,
    durationSec,
    autoSubmitted,
    topicBreakdown,
  });

  session.result = {
    correct,
    total,
    percent,
    durationSec,
    topicBreakdown,
    missedCount: missedQuestions.length,
    syncedToMistakes: true,
  };

  updateHeaderAndBadges();
  renderCurrentView();
  await persistProgress();
}

function renderExam(main) {
  const session = state.exam.session;

  if (!session) {
    const selected = getExamSelectedTopics();
    const poolSize = filteredExamPool().length;
    const fullCount = Math.min(60, Math.max(1, poolSize));

    main.innerHTML = `
      <div class="section-head">
        <div>
          <h1 class="page-title">${escapeHtml(t("nav.exam"))}</h1>
          <p class="page-subtitle">${escapeHtml(t("exam.subtitle"))}</p>
        </div>
      </div>

      <div class="card" style="margin-bottom:18px;">
        <h2 style="margin:0 0 12px; font-size:16px;">${escapeHtml(t("exam.quickPresets"))}</h2>
        <div style="display:flex; flex-wrap:wrap; gap:10px; margin-bottom:20px;">
          <button type="button" class="btn btn-outline" data-preset="15,20,Quick 15Q / 20m" ${poolSize === 0 ? "disabled" : ""}>Quick 15Q / 20m</button>
          <button type="button" class="btn btn-outline" data-preset="25,45,Standard 25Q / 45m" ${poolSize === 0 ? "disabled" : ""}>Standard 25Q / 45m</button>
          <button type="button" class="btn btn-primary" data-preset="${fullCount},90,Full Final (${poolSize < 60 ? `All ${poolSize}Q` : "60Q"} / 90m)" ${poolSize === 0 ? "disabled" : ""}>
            Full Final (${poolSize < 60 ? `All ${poolSize}Q` : "60Q"} / 90m)
          </button>
        </div>

        <h3 style="margin:0 0 10px; font-size:15px;">${escapeHtml(t("exam.topicCoverage"))}</h3>
        ${state.study.topics.length ? `
          <div class="chip-row" style="margin-bottom:14px;">
            ${state.study.topics.map((topicItem) => `
              <label class="file-chip" style="cursor:pointer;">
                <input type="checkbox" class="exam-topic-chk" value="${escapeHtml(topicItem.id)}" ${selected.has(topicItem.id) ? "checked" : ""}>
                <span>${escapeHtml(topicItem.code || topicItem.id)} · ${escapeHtml(topicItem.title)}</span>
              </label>
            `).join("")}
          </div>
        ` : ""}

        <div class="filter-bar">
          <div>
            <label for="examCustomCount" class="field-label">${escapeHtml(t("exam.questionCount", { n: poolSize }))}</label>
            <input id="examCustomCount" type="number" min="1" max="${Math.max(1, poolSize)}" value="${Math.min(state.study.questions.length || 25, state.exam.filters.count)}" class="input">
          </div>
          <div>
            <label for="examCustomMins" class="field-label">${escapeHtml(t("exam.durationMins"))}</label>
            <input id="examCustomMins" type="number" min="1" max="240" value="${state.exam.filters.minutes}" class="input">
          </div>
          <div>
            <button type="button" id="startCustomExamBtn" class="btn btn-primary" ${poolSize === 0 ? "disabled" : ""} style="width:100%;">${escapeHtml(t("exam.startCustom"))}</button>
          </div>
        </div>
      </div>
    `;

    main.querySelectorAll(".exam-topic-chk").forEach((chk) => {
      chk.addEventListener("change", () => {
        if (chk.checked) selected.add(chk.value);
        else selected.delete(chk.value);
        const avail = filteredExamPool().length;
        const lbl = main.querySelector("label[for='examCustomCount']");
        if (lbl) lbl.textContent = t("exam.questionCount", { n: avail });
        main.querySelectorAll("[data-preset], #startCustomExamBtn").forEach((b) => {
          b.disabled = avail === 0;
        });
      });
    });

    main.querySelectorAll("[data-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const [cnt, mins, ...rest] = btn.dataset.preset.split(",");
        startTimedExam(Number(cnt), Number(mins), rest.join(","));
      });
    });

    document.getElementById("startCustomExamBtn").addEventListener("click", () => {
      const cnt = Math.max(1, parseInt(document.getElementById("examCustomCount").value, 10) || 15);
      const mins = Math.max(1, parseInt(document.getElementById("examCustomMins").value, 10) || 20);
      state.exam.filters.count = cnt;
      state.exam.filters.minutes = mins;
      startTimedExam(cnt, mins, `Custom ${Math.min(cnt, filteredExamPool().length)}Q / ${mins}m`);
    });
    return;
  }

  // Graded Exam Summary View
  if (session.submitted && session.result) {
    const r = session.result;
    const reviewItems = session.questions
      .map((q, idx) => ({ q, idx, chosen: session.answers[q.id], correct: gradeQuestionAnswer(q, session.answers[q.id]) }))
      .filter((item) => session.reviewFilter === "all" || !item.correct);

    main.innerHTML = `
      <div class="card" style="margin-bottom:18px;">
        <div class="section-head">
          <div>
            <span class="pill pill-primary">${escapeHtml(session.label)}</span>
            <h1 class="page-title" style="margin-top:6px;">${escapeHtml(t("exam.finalScore", { correct: r.correct, total: r.total, pct: r.percent }))}</h1>
            <p class="page-subtitle">${escapeHtml(t("exam.timeTaken", { time: formatDuration(r.durationSec) }))}</p>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            ${r.missedCount ? `<button type="button" id="syncMistakesBtn" class="btn btn-warning">${escapeHtml(r.syncedToMistakes ? t("exam.syncedMistakes", { n: r.missedCount }) : t("exam.addMistakes", { n: r.missedCount }))}</button>` : ""}
            <button type="button" id="newExamBtn" class="btn btn-primary">${escapeHtml(t("exam.newMockExam"))}</button>
          </div>
        </div>

        <h3 style="margin:8px 0 12px; font-size:16px;">${escapeHtml(t("exam.topicBreakdown"))}</h3>
        <div style="display:flex; flex-direction:column; gap:10px;">
          ${Object.entries(r.topicBreakdown).map(([tId, info]) => {
            const topicItem = getTopicById(tId);
            const pct = info.total ? Math.round((info.correct / info.total) * 100) : 0;
            const cls = pct >= 80 ? "good" : pct >= 50 ? "warn" : "";
            return `
              <div>
                <div style="display:flex; justify-content:space-between; font-size:13.5px; margin-bottom:4px;">
                  <strong>${escapeHtml(topicItem ? `${topicItem.code} — ${topicItem.title}` : tId)}</strong>
                  <span>${info.correct}/${info.total} (${pct}%)</span>
                </div>
                <div class="progress-track"><div class="progress-fill ${cls}" style="width:${pct}%"></div></div>
              </div>
            `;
          }).join("")}
        </div>
      </div>

      <div class="section-head" style="margin-bottom:12px;">
        <h2 style="margin:0; font-size:18px;">${escapeHtml(t("exam.fullReview"))}</h2>
        <div class="subtabs">
          <button type="button" class="subtab-btn ${session.reviewFilter === "all" ? "active" : ""}" data-rev-filter="all">${escapeHtml(t("exam.allCount", { n: session.questions.length }))}</button>
          <button type="button" class="subtab-btn ${session.reviewFilter === "missed" ? "active" : ""}" data-rev-filter="missed">${escapeHtml(t("exam.missedCount", { n: r.missedCount }))}</button>
        </div>
      </div>

      <div style="display:flex; flex-direction:column; gap:14px;">
        ${reviewItems.length ? reviewItems.map(({ q, idx, chosen, correct }) => {
          const topicItem = getTopicById(q.topicId);
          return `
            <div class="card question-card">
              <div class="question-meta">
                <strong>Q${idx + 1}</strong>
                <span class="pill pill-primary">${escapeHtml(topicItem?.code || q.topicId)}</span>
                <span class="pill ${correct ? "pill-success" : "pill-danger"}">${escapeHtml(correct ? t("quiz.correct") : chosen === undefined ? t("exam.unanswered") : t("exam.incorrect"))}</span>
              </div>
              <div class="question-prompt">${renderMathText(q.prompt)}</div>
              ${renderVisualFigure(q.visual, "Question diagram")}
              ${renderQuestionInteractiveHtml(q, {
                answer: chosen,
                isAnswered: true,
                immediateSubmit: false,
                LETTERS,
                escapeHtml,
                renderMathText,
                t,
              })}
              ${getQuestionType(q) !== "mcq" && !correct ? `
                <div class="muted-xs" style="margin-bottom:8px;">
                  <strong>${escapeHtml(t("quiz.correctAnswer"))}</strong> ${formatCorrectAnswerHtml(q, { LETTERS, escapeHtml, renderMathText, t })}
                </div>
              ` : ""}
              <div class="solution-box ${correct ? "is-correct" : "is-wrong"}">
                ${q.solution ? renderMathText(q.solution) : `<span class="muted-xs">${escapeHtml(t("exam.noSolution"))}</span>`}
                ${renderLinkedFormulasHtml(q.formulaIds)}
              </div>
            </div>
          `;
        }).join("") : `<div class="card empty-state">${escapeHtml(t("exam.zeroMissed"))}</div>`}
      </div>
    `;

    main.querySelectorAll("[data-rev-filter]").forEach((b) => {
      b.addEventListener("click", () => {
        session.reviewFilter = b.dataset.revFilter;
        renderCurrentView();
      });
    });
    document.getElementById("syncMistakesBtn")?.addEventListener("click", () => {
      setActiveTab("mistakes");
    });
    document.getElementById("newExamBtn").addEventListener("click", () => {
      state.exam.session = null;
      renderCurrentView();
    });
    return;
  }

  // Active Exam View
  const q = session.questions[session.index];
  const topic = getTopicById(q.topicId);
  const chosen = session.answers[q.id];
  const answeredCount = Object.keys(session.answers).length;
  const isFlagged = session.flagged.has(q.id);

  main.innerHTML = `
    <div class="exam-bar">
      <div style="display:flex; align-items:center; gap:12px; flex-wrap:wrap;">
        <span id="examTimerDisplay" class="exam-timer ${session.remainingSec <= 60 ? "danger" : session.remainingSec <= 300 ? "warn" : ""}">${formatDuration(session.remainingSec)}</span>
        <div>
          <strong style="font-size:14px;">${escapeHtml(session.label)}</strong>
          <div class="muted-xs">${escapeHtml(t("exam.answeredOf", { answered: answeredCount, total: session.questions.length }))}</div>
        </div>
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button type="button" id="openDrawerBtn" class="btn btn-outline btn-sm">${escapeHtml(t("exam.formulaSheet"))}</button>
        <button type="button" id="examToolsBtn" class="btn btn-outline btn-sm">${escapeHtml(t("topbar.calcPad"))}</button>
        <button type="button" id="toggleFlagBtn" class="btn btn-sm ${isFlagged ? "btn-warning" : "btn-outline"}">
          ${isFlagged ? `&#9873; ${escapeHtml(t("exam.flagged"))}` : `&#9872; ${escapeHtml(t("exam.flag"))}`}
        </button>
        <button type="button" id="submitExamBtn" class="btn btn-primary btn-sm">${escapeHtml(t("exam.submitExam"))}</button>
      </div>
    </div>

    <div class="exam-layout">
      <div class="card question-card">
        <div class="question-meta">
          <strong>${escapeHtml(t("quiz.questionOf", { idx: session.index + 1, total: session.questions.length }))}</strong>
          <span class="pill pill-primary">${escapeHtml(topic?.code || q.topicId)}</span>
          ${q.difficulty ? `<span class="pill">${escapeHtml(q.difficulty)}</span>` : ""}
          ${isFlagged ? `<span class="pill pill-warning">${escapeHtml(t("exam.flaggedForReview"))}</span>` : ""}
        </div>

        <div class="question-prompt">${renderMathText(q.prompt)}</div>
        ${renderVisualFigure(q.visual, "Question diagram")}

        <div id="examInteractiveHost">
          ${renderQuestionInteractiveHtml(q, {
            answer: chosen,
            isAnswered: false,
            immediateSubmit: false,
            LETTERS,
            escapeHtml,
            renderMathText,
            t,
          })}
        </div>

        <div style="display:flex; justify-content:space-between; gap:10px; padding-top:8px; border-top:1px solid var(--border);">
          <button type="button" id="examPrevBtn" class="btn btn-outline" ${session.index === 0 ? "disabled" : ""}>&larr; ${escapeHtml(t("exam.previous"))}</button>
          <button type="button" id="examNextBtn" class="btn btn-primary">
            ${session.index + 1 < session.questions.length ? `${escapeHtml(t("exam.next"))} &rarr;` : escapeHtml(t("exam.reviewSubmit"))}
          </button>
        </div>
      </div>

      <aside class="card card-compact">
        <strong style="font-size:14px;">${escapeHtml(t("exam.palette"))}</strong>
        <div class="palette-grid">
          ${session.questions.map((pq, i) => {
            const cls = [
              "palette-btn",
              i === session.index ? "current" : "",
              session.answers[pq.id] !== undefined ? "answered" : "",
              session.flagged.has(pq.id) ? "flagged" : "",
            ].filter(Boolean).join(" ");
            return `<button type="button" class="${cls}" data-palette-idx="${i}">${i + 1}</button>`;
          }).join("")}
        </div>
        <div class="muted-xs" style="margin-top:12px; display:flex; flex-direction:column; gap:3px;">
          <span>${escapeHtml(t("exam.paletteAnswered"))}</span>
          <span>${escapeHtml(t("exam.paletteFlagged"))}</span>
        </div>
      </aside>
    </div>
  `;

  document.getElementById("openDrawerBtn").addEventListener("click", openFormulaDrawer);
  document.getElementById("examToolsBtn")?.addEventListener("click", () => toolsHandle?.openToolsDrawer());
  document.getElementById("toggleFlagBtn").addEventListener("click", () => {
    if (session.flagged.has(q.id)) session.flagged.delete(q.id);
    else session.flagged.add(q.id);
    renderCurrentView();
  });
  document.getElementById("submitExamBtn").addEventListener("click", () => {
    const unanswered = session.questions.length - Object.keys(session.answers).length;
    if (unanswered > 0 && !confirm(`You have ${unanswered} unanswered question(s). Submit exam now?`)) {
      return;
    }
    submitTimedExam(false);
  });

  bindQuestionInteractive(document.getElementById("examInteractiveHost"), q, {
    answer: chosen,
    isAnswered: false,
    immediateSubmit: false,
    onChange: (val, { redraw } = {}) => {
      if (val === undefined) delete session.answers[q.id];
      else session.answers[q.id] = val;
      if (redraw) {
        renderCurrentView();
      } else {
        const palBtn = main.querySelector(`[data-palette-idx="${session.index}"]`);
        if (palBtn) palBtn.classList.toggle("answered", val !== undefined);
      }
    },
  });

  document.getElementById("examPrevBtn").addEventListener("click", () => {
    if (session.index > 0) {
      session.index -= 1;
      renderCurrentView();
    }
  });
  document.getElementById("examNextBtn").addEventListener("click", () => {
    if (session.index + 1 < session.questions.length) {
      session.index += 1;
      renderCurrentView();
    } else {
      document.getElementById("submitExamBtn").click();
    }
  });
  main.querySelectorAll("[data-palette-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      session.index = parseInt(btn.dataset.paletteIdx, 10);
      renderCurrentView();
    });
  });
}

// --- View 4: Formulas & Flashcards ---

function filteredFormulas() {
  const q = state.formulas.search.trim().toLowerCase();
  const topicId = state.formulas.topicId;
  return state.study.formulas.filter((f) => {
    if (topicId !== "all" && f.topicId !== topicId) return false;
    if (!q) return true;
    const hay = `${f.name || ""} ${f.latex || ""} ${f.code || ""} ${f.variables || ""} ${f.whenToUse || ""} ${f.pitfall || ""}`.toLowerCase();
    return hay.includes(q);
  });
}

function filteredFlashcards() {
  const sp = getSubjectProgress();
  return state.study.flashcards.filter((fc) => {
    if (state.flashcards.topicId !== "all" && fc.topicId !== state.flashcards.topicId) return false;
    if (state.flashcards.mode === "review") {
      return sp.flashcards[fc.id]?.rating !== 3;
    }
    return true;
  });
}

function renderStudyView(main) {
  const sub = state.studySubTab;
  const headerHtml = `
    <div class="section-head no-print">
      <div>
        <h1 class="page-title">${escapeHtml(t("nav.study"))}</h1>
        <p class="page-subtitle">${escapeHtml(t("study.subtitle"))}</p>
      </div>
      <div class="subtabs">
        <button type="button" class="subtab-btn ${sub === "formulas" ? "active" : ""}" data-subtab="formulas">${escapeHtml(t("study.formulaSheetCount", { n: state.study.formulas.length }))}</button>
        <button type="button" class="subtab-btn ${sub === "flashcards" ? "active" : ""}" data-subtab="flashcards">${escapeHtml(t("study.flashcardsCount", { n: state.study.flashcards.length }))}</button>
      </div>
    </div>
  `;

  if (sub === "formulas") {
    const items = filteredFormulas();
    main.innerHTML = `
      ${headerHtml}
      <div class="card card-compact no-print" style="margin-bottom:16px;">
        <div class="filter-bar">
          <div>
            <label for="formulaSearch" class="field-label">${escapeHtml(t("study.search"))}</label>
            <input id="formulaSearch" class="input" type="search" value="${escapeHtml(state.formulas.search)}" placeholder="${escapeHtml(t("study.searchPlaceholder"))}">
          </div>
          <div>
            <label for="formulaTopicSel" class="field-label">${escapeHtml(t("quiz.topic"))}</label>
            <select id="formulaTopicSel" class="input-select">
              <option value="all">${escapeHtml(t("quiz.allTopics"))}</option>
              ${state.study.topics.map((topicItem) => `<option value="${escapeHtml(topicItem.id)}">${escapeHtml(topicItem.code || topicItem.id)} — ${escapeHtml(topicItem.title)}</option>`).join("")}
            </select>
          </div>
          <div style="display:flex; justify-content:flex-end;">
            <button type="button" id="printFormulasBtn" class="btn btn-outline">${escapeHtml(t("study.printFormulas"))}</button>
          </div>
        </div>
      </div>

      <div id="formulaGridMount" class="formula-grid">
        ${renderFormulaCardsHtml(items)}
      </div>
    `;

    document.getElementById("formulaTopicSel").value = state.formulas.topicId;
    document.getElementById("formulaSearch").addEventListener("input", (e) => {
      state.formulas.search = e.target.value;
      document.getElementById("formulaGridMount").innerHTML = renderFormulaCardsHtml(filteredFormulas());
    });
    document.getElementById("formulaTopicSel").addEventListener("change", (e) => {
      state.formulas.topicId = e.target.value;
      document.getElementById("formulaGridMount").innerHTML = renderFormulaCardsHtml(filteredFormulas());
    });
    document.getElementById("printFormulasBtn").addEventListener("click", () => window.print());
  } else {
    const deck = filteredFlashcards();
    if (state.flashcards.index >= deck.length) state.flashcards.index = 0;
    const fc = deck[state.flashcards.index] || null;
    const sp = getSubjectProgress();
    const rating = fc ? sp.flashcards[fc.id]?.rating : null;
    const ratingLabels = { 1: [t("study.again"), "pill-danger"], 2: [t("study.good"), "pill-warning"], 3: [t("study.mastered"), "pill-success"] };
    const topic = fc ? getTopicById(fc.topicId) : null;

    main.innerHTML = `
      ${headerHtml}
      <div class="card card-compact" style="margin-bottom:18px;">
        <div class="filter-bar">
          <div>
            <label for="fcTopicSel" class="field-label">${escapeHtml(t("quiz.topic"))}</label>
            <select id="fcTopicSel" class="input-select">
              <option value="all">${escapeHtml(t("quiz.allTopics"))}</option>
              ${state.study.topics.map((topicItem) => `<option value="${escapeHtml(topicItem.id)}">${escapeHtml(topicItem.code || topicItem.id)} — ${escapeHtml(topicItem.title)}</option>`).join("")}
            </select>
          </div>
          <div>
            <label for="fcModeSel" class="field-label">${escapeHtml(t("study.deckMode"))}</label>
            <select id="fcModeSel" class="input-select">
              <option value="all">${escapeHtml(t("study.allCards"))}</option>
              <option value="review">${escapeHtml(t("study.needReview"))}</option>
            </select>
          </div>
          <div style="display:flex; justify-content:flex-end; align-items:end;">
            <span class="muted-xs">${escapeHtml(t("study.deckHelp", { n: deck.length }))}</span>
          </div>
        </div>
      </div>

      ${fc ? `
        <div class="flashcard-wrap">
          <div class="flashcard-scene">
            <div id="flashcardCard" class="flashcard-card ${state.flashcards.flipped ? "is-flipped" : ""}" tabindex="0" role="button" aria-label="Flashcard, press Space or click to flip">
              <div class="flashcard-face flashcard-front">
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
                  <span class="pill pill-primary">${escapeHtml(topic?.code || fc.topicId)}</span>
                  ${rating && ratingLabels[rating] ? `<span class="pill ${ratingLabels[rating][1]}">${escapeHtml(ratingLabels[rating][0])}</span>` : `<span class="pill">${escapeHtml(t("study.unrated"))}</span>`}
                </div>
                <div class="flashcard-body">${renderMathText(fc.front)}</div>
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
                  ${fc.hint ? `<button type="button" id="fcHintBtn" class="btn btn-sm btn-ghost">${escapeHtml(state.flashcards.hintOpen ? t("quiz.hideHint") : t("quiz.showHint"))}</button>` : `<span></span>`}
                  <span class="muted-xs">${escapeHtml(t("study.showAnswer"))}</span>
                </div>
                ${state.flashcards.hintOpen && fc.hint ? `<div class="hint-box" style="margin-top:8px;">${renderMathText(fc.hint)}</div>` : ""}
              </div>

              <div class="flashcard-face flashcard-back">
                <div style="display:flex; justify-content:space-between; align-items:center;">
                  <span class="pill pill-primary">${escapeHtml(topic?.code || fc.topicId)} &middot; ${escapeHtml(t("study.answer"))}</span>
                  <span class="muted-xs">${escapeHtml(t("study.flipBack"))}</span>
                </div>
                <div class="flashcard-body">${renderMathText(fc.back)}</div>
                <div class="muted-xs" style="text-align:center;">${escapeHtml(t("study.rateConfidence"))}</div>
              </div>
            </div>
          </div>

          <div class="flashcard-controls">
            <div style="display:flex; align-items:center; gap:8px;">
              <button type="button" id="fcPrevBtn" class="btn btn-outline btn-sm">&larr; ${escapeHtml(t("exam.previous"))}</button>
              <span class="pill">${state.flashcards.index + 1} / ${deck.length}</span>
              <button type="button" id="fcNextBtn" class="btn btn-outline btn-sm">${escapeHtml(t("exam.next"))} &rarr;</button>
            </div>
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <button type="button" class="btn btn-sm btn-danger" data-fc-rate="1">1 · ${escapeHtml(t("study.again"))}</button>
              <button type="button" class="btn btn-sm btn-warning" data-fc-rate="2">2 · ${escapeHtml(t("study.good"))}</button>
              <button type="button" class="btn btn-sm btn-success" data-fc-rate="3">3 · ${escapeHtml(t("study.mastered"))}</button>
            </div>
          </div>
        </div>
      ` : `<div class="card empty-state">${escapeHtml(state.flashcards.mode === "review" ? t("study.allMastered") : t("study.noFlashcards"))}</div>`}
    `;

    document.getElementById("fcTopicSel").value = state.flashcards.topicId;
    document.getElementById("fcModeSel").value = state.flashcards.mode;
    document.getElementById("fcTopicSel").addEventListener("change", (e) => {
      state.flashcards.topicId = e.target.value;
      state.flashcards.index = 0;
      state.flashcards.flipped = false;
      state.flashcards.hintOpen = false;
      renderCurrentView();
    });
    document.getElementById("fcModeSel").addEventListener("change", (e) => {
      state.flashcards.mode = e.target.value;
      state.flashcards.index = 0;
      state.flashcards.flipped = false;
      state.flashcards.hintOpen = false;
      renderCurrentView();
    });

    const cardEl = document.getElementById("flashcardCard");
    cardEl?.addEventListener("click", (e) => {
      if (e.target.closest("#fcHintBtn")) return;
      state.flashcards.flipped = !state.flashcards.flipped;
      cardEl.classList.toggle("is-flipped", state.flashcards.flipped);
    });
    document.getElementById("fcHintBtn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      state.flashcards.hintOpen = !state.flashcards.hintOpen;
      renderCurrentView();
    });
    document.getElementById("fcPrevBtn")?.addEventListener("click", () => stepFlashcard(-1, deck.length));
    document.getElementById("fcNextBtn")?.addEventListener("click", () => stepFlashcard(1, deck.length));
    main.querySelectorAll("[data-fc-rate]").forEach((btn) => {
      btn.addEventListener("click", () => rateFlashcard(fc, parseInt(btn.dataset.fcRate, 10), deck.length));
    });
  }

  main.querySelectorAll("[data-subtab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.studySubTab = btn.dataset.subtab;
      renderCurrentView();
    });
  });
}

function renderFormulaCardsHtml(items) {
  if (!items.length) {
    return `<div class="card empty-state" style="grid-column:1/-1;">${escapeHtml(t("drawer.noFormulas"))}</div>`;
  }
  return items.map((f) => {
    const topic = getTopicById(f.topicId);
    return `
      <article class="card formula-card">
        <div class="question-meta">
          <span class="pill pill-primary">${escapeHtml(topic?.code || f.topicId || "Formula")}</span>
          <strong style="font-size:16px;">${escapeHtml(f.name)}</strong>
        </div>
        ${renderFormulaMain(f)}
        ${f.variables ? `<p class="formula-detail"><strong>${escapeHtml(t("hb.variables"))}</strong> ${renderMathText(f.variables)}</p>` : ""}
        ${f.whenToUse ? `<p class="formula-detail"><strong>${escapeHtml(t("hb.whenToUse"))}</strong> ${renderMathText(f.whenToUse)}</p>` : ""}
        ${f.pitfall ? `<div class="formula-pitfall"><strong>${escapeHtml(t("hb.pitfall"))}</strong> ${renderMathText(f.pitfall)}</div>` : ""}
      </article>
    `;
  }).join("");
}

function stepFlashcard(delta, len) {
  if (!len) return;
  state.flashcards.index = (state.flashcards.index + delta + len) % len;
  state.flashcards.flipped = false;
  state.flashcards.hintOpen = false;
  renderCurrentView();
}

async function rateFlashcard(fc, rating, len) {
  if (!fc) return;
  const sp = getSubjectProgress();
  const prev = sp.flashcards[fc.id] || { reviews: 0 };
  sp.flashcards[fc.id] = {
    rating,
    reviews: (prev.reviews || 0) + 1,
    lastAt: new Date().toISOString(),
  };
  if (state.flashcards.mode === "review" && rating === 3) {
    state.flashcards.index = Math.min(state.flashcards.index, Math.max(0, len - 2));
  } else {
    state.flashcards.index = len ? (state.flashcards.index + 1) % len : 0;
  }
  state.flashcards.flipped = false;
  state.flashcards.hintOpen = false;
  renderCurrentView();
  await persistProgress();
}

// --- View 5: Concept Graph ---

async function renderGraphView(main) {
  if (!state.activeSubjectId) {
    main.innerHTML = `<div class="card empty-state">Select a subject first.</div>`;
    return;
  }

  main.innerHTML = `<div class="card empty-state">Loading Graphify knowledge graph…</div>`;
  let graphData = state.graphCache.get(state.activeSubjectId);
  if (!graphData) {
    try {
      graphData = await apiJson(`/api/subjects/${encodeURIComponent(state.activeSubjectId)}/graph`);
      state.graphCache.set(state.activeSubjectId, graphData);
    } catch (err) {
      main.innerHTML = `<div class="card empty-state">Error loading graph: ${escapeHtml(err.message)}</div>`;
      return;
    }
  }

  if (state.tab !== "graph") return;

  const nodes = Array.isArray(graphData?.nodes) ? graphData.nodes : [];
  const edges = Array.isArray(graphData?.links)
    ? graphData.links
    : Array.isArray(graphData?.edges)
      ? graphData.edges
      : [];

  const commSet = new Set(nodes.map((n) => n.community).filter((c) => c !== undefined && c !== null));
  const degreeMap = new Map(nodes.map((n) => [String(n.id), 0]));
  edges.forEach((e) => {
    const s = typeof e.source === "object" && e.source !== null ? String(e.source.id) : String(e.source);
    const t = typeof e.target === "object" && e.target !== null ? String(e.target.id) : String(e.target);
    if (degreeMap.has(s)) degreeMap.set(s, degreeMap.get(s) + 1);
    if (degreeMap.has(t)) degreeMap.set(t, degreeMap.get(t) + 1);
  });
  const topGods = [...nodes]
    .sort((a, b) => (degreeMap.get(String(b.id)) || 0) - (degreeMap.get(String(a.id)) || 0))
    .slice(0, 5);

  main.innerHTML = `
    <div class="section-head" style="margin-bottom:14px;">
      <div>
        <h1 class="page-title">${escapeHtml(t("nav.graph"))}</h1>
        <p class="page-subtitle">${escapeHtml(t("graph.subtitle", { nodes: nodes.length, edges: edges.length, comms: commSet.size }))}</p>
      </div>
      <div style="display:flex; gap:8px; align-items:center;">
        <label class="btn btn-outline btn-sm" style="cursor:pointer;">
          ${escapeHtml(t("graph.uploadBtn"))}
          <input type="file" id="quickGraphUpload" accept=".json,application/json" hidden>
        </label>
      </div>
    </div>

    ${topGods.length ? `
      <div class="chip-row" style="margin-bottom:14px; align-items:center;">
        <span class="muted-xs" style="font-weight:700;">${escapeHtml(t("graph.topGodNodes"))}</span>
        ${topGods.map((g) => `
          <button type="button" class="file-chip" data-god-id="${escapeHtml(g.id)}" style="cursor:pointer;">
            ${escapeHtml(g.label || g.id)} (${degreeMap.get(String(g.id)) || 0})
          </button>
        `).join("")}
      </div>
    ` : ""}

    <div id="graphMount"></div>
  `;

  document.getElementById("quickGraphUpload").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await uploadGraphJsonFile(file);
  });

  if (!nodes.length) {
    document.getElementById("graphMount").innerHTML = `
      <div class="card empty-state">
        <h3 style="margin-top:0;">No graph.json for this subject yet</h3>
        <p>Import a Graphify <code>graph.json</code> (NetworkX node-link JSON) using the upload button above or in Materials &amp; Data.</p>
      </div>
    `;
    return;
  }

  const mount = document.getElementById("graphMount");
  const summary = activeSubjectSummary();
  if (state.graphHandle) state.graphHandle.destroy();
  state.graphHandle = mountGraphViewer(mount, graphData, {
    subjectFiles: summary?.files || [],
    topics: state.study.topics || [],
    onPracticeTopic: (topicId) => {
      state.quiz.filters.topicId = topicId;
      state.quiz.session = null;
      setActiveTab("quiz");
      startQuizSession("quiz");
    },
  });

  main.querySelectorAll("[data-god-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.graphHandle?.selectNode(btn.dataset.godId);
    });
  });
}

// --- View 6: Mistake Bank ---

function renderMistakeBank(main) {
  const sp = getSubjectProgress();
  const mistakes = activeMistakeQuestions();

  main.innerHTML = `
    <div class="section-head">
      <div>
        <h1 class="page-title">${escapeHtml(t("nav.mistakes"))}</h1>
        <p class="page-subtitle">${escapeHtml(t("mistakes.subtitle"))}</p>
      </div>
      <button type="button" id="startAllDrillBtn" class="btn btn-warning" ${mistakes.length === 0 ? "disabled" : ""}>
        ${escapeHtml(t("mistakes.startAll", { n: mistakes.length }))}
      </button>
    </div>

    ${mistakes.length ? `
      <div class="table-list">
        ${mistakes.map((q) => {
          const info = sp.mistakes[q.id];
          const topic = getTopicById(q.topicId);
          return `
            <div class="card card-compact">
              <div class="question-meta" style="margin-bottom:8px;">
                <span class="pill pill-primary">${escapeHtml(topic?.code || q.topicId)}</span>
                ${q.difficulty ? `<span class="pill">${escapeHtml(q.difficulty)}</span>` : ""}
                <span class="pill pill-danger">${escapeHtml(t("mistakes.missedTimes", { n: info.missCount || 1 }))}</span>
                <span class="pill pill-warning">${escapeHtml(t("quiz.streakToGraduate", { streak: info.streak || 0 }))}</span>
              </div>
              <div style="margin-bottom:10px;">${renderMathText(q.prompt)}</div>
              ${renderVisualFigure(q.visual, "Question diagram")}
              <div style="display:flex; gap:8px; flex-wrap:wrap; justify-content:flex-end;">
                <button type="button" class="btn btn-sm btn-outline" data-drill-one="${escapeHtml(q.id)}">${escapeHtml(t("mistakes.drillOne"))}</button>
                <button type="button" class="btn btn-sm btn-success" data-graduate="${escapeHtml(q.id)}">${escapeHtml(t("mistakes.markMastered"))}</button>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    ` : `
      <div class="card empty-state">
        <h3 style="margin-top:0;">${escapeHtml(t("mistakes.emptyTitle"))}</h3>
        <p>${escapeHtml(t("mistakes.emptySub"))}</p>
      </div>
    `}
  `;

  document.getElementById("startAllDrillBtn").addEventListener("click", () => {
    setActiveTab("quiz");
    startQuizSession("drill");
  });

  main.querySelectorAll("[data-drill-one]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const q = state.study.questions.find((item) => item.id === btn.dataset.drillOne);
      if (!q) return;
      setActiveTab("quiz");
      startQuizSession("drill", [q]);
    });
  });

  main.querySelectorAll("[data-graduate]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      delete sp.mistakes[btn.dataset.graduate];
      updateHeaderAndBadges();
      renderCurrentView();
      await persistProgress();
      showToast("Marked as mastered and removed from Mistake Bank.", "success");
    });
  });
}

// --- View 7: Materials & Data ---

async function uploadMaterialFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length || !state.activeSubjectId) return;
  if (staticMode) {
    let importedJson = 0;
    for (const file of files) {
      if (file.name.toLowerCase().endsWith(".json")) {
        try {
          const parsed = JSON.parse(await file.text());
          if (Array.isArray(parsed?.nodes)) {
            await uploadGraphJsonFile(file);
          } else {
            await importStudyJsonFile(file, "merge");
          }
          importedJson += 1;
        } catch (err) {
          showToast(`${file.name}: ${err.message}`, "error");
        }
      } else {
        showToast(`${file.name}: Static GitHub Pages mode saves JSON/content in browser storage. Add PDFs/images via the Git repo or local server.py.`, "info");
      }
    }
    if (importedJson > 0) showToast(`Imported ${importedJson} JSON file(s) into browser storage.`, "success");
    return;
  }
  let uploaded = 0;
  for (const file of files) {
    try {
      const url = `./api/subjects/${encodeURIComponent(state.activeSubjectId)}/upload?filename=${encodeURIComponent(file.name)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": file.type || "application/octet-stream" },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `Upload failed (${res.status})`);
      uploaded += 1;
    } catch (err) {
      showToast(`${file.name}: ${err.message}`, "error");
    }
  }
  if (uploaded > 0) {
    await refreshSubjectsList();
    updateHeaderAndBadges();
    renderCurrentView();
    showToast(`Uploaded ${uploaded} file(s).`, "success");
  }
}

async function importStudyJsonFile(file, mode) {
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    await apiJson(`/api/subjects/${encodeURIComponent(state.activeSubjectId)}/import`, {
      method: "POST",
      body: JSON.stringify({ mode, data: parsed }),
    });
    await refreshSubjectsList();
    state.study = await apiJson(studyApiUrl(state.activeSubjectId));
    updateHeaderAndBadges();
    renderCurrentView();
    showToast(`Imported study data (${mode} mode).`, "success");
  } catch (err) {
    showToast(`Study import failed: ${err.message}`, "error");
  }
}

async function uploadGraphJsonFile(file) {
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const res = await apiJson(`/api/subjects/${encodeURIComponent(state.activeSubjectId)}/graph`, {
      method: "PUT",
      body: JSON.stringify(parsed),
    });
    state.graphCache.delete(state.activeSubjectId);
    await refreshSubjectsList();
    updateHeaderAndBadges();
    renderCurrentView();
    showToast(`Saved graph.json (${res.counts?.nodes ?? 0} nodes).`, "success");
  } catch (err) {
    showToast(`Graph import failed: ${err.message}`, "error");
  }
}

function downloadJson(filename, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function saveUpdatedStudy(updatedStudy, toastMsg) {
  await apiJson(`/api/subjects/${encodeURIComponent(state.activeSubjectId)}/study`, {
    method: "PUT",
    body: JSON.stringify(updatedStudy),
  });
  state.study = updatedStudy;
  await refreshSubjectsList();
  updateHeaderAndBadges();
  populateDrawerTopicOptions();
  renderCurrentView();
  showToast(toastMsg, "success");
}

function renderAddContentForm() {
  const tab = state.materials.addTab;
  const topicOptions = state.study.topics
    .map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.code || t.id)} — ${escapeHtml(t.title)}</option>`)
    .join("");

  if (tab === "topic") {
    return `
      <form id="addTopicForm" class="form-grid">
        <div class="form-row-2">
          <div class="form-field">
            <label class="field-label" for="addTopicTitle">Topic Title *</label>
            <input id="addTopicTitle" class="input" required placeholder="e.g. Thermodynamics">
          </div>
          <div class="form-field">
            <label class="field-label" for="addTopicCode">Code</label>
            <input id="addTopicCode" class="input" placeholder="e.g. EP11">
          </div>
        </div>
        <div class="form-row-2">
          <div class="form-field">
            <label class="field-label" for="addTopicId">Topic ID (auto if blank)</label>
            <input id="addTopicId" class="input" placeholder="e.g. ep11">
          </div>
          <div class="form-field">
            <label class="field-label" for="addTopicFiles">Source Files (comma-separated)</label>
            <input id="addTopicFiles" class="input" placeholder="lecture1.pdf, notes.md">
          </div>
        </div>
        <div class="form-field">
          <label class="field-label" for="addTopicSummary">Summary</label>
          <textarea id="addTopicSummary" class="textarea" rows="2"></textarea>
        </div>
        <div class="form-field">
          <label class="field-label" for="addTopicPoints">Key Points (one per line)</label>
          <textarea id="addTopicPoints" class="textarea" rows="3"></textarea>
        </div>
        <div><button type="submit" class="btn btn-primary">Add Topic</button></div>
      </form>
    `;
  }

  if (tab === "question") {
    return `
      <form id="addQuestionForm" class="form-grid">
        <div class="form-row-2">
          <div class="form-field">
            <label class="field-label" for="addQTopic">Topic ID *</label>
            ${topicOptions ? `<select id="addQTopic" class="input-select">${topicOptions}</select>` : `<input id="addQTopic" class="input" required placeholder="e.g. ep1">`}
          </div>
          <div class="form-field">
            <label class="field-label" for="addQSource">Source File</label>
            <input id="addQSource" class="input" placeholder="optional PDF filename">
          </div>
        </div>
        <div class="form-row-2">
          <div class="form-field">
            <label class="field-label" for="addQDiff">Difficulty</label>
            <select id="addQDiff" class="input-select">
              <option value="easy">Easy</option>
              <option value="medium" selected>Medium</option>
              <option value="hard">Hard</option>
            </select>
          </div>
          <div class="form-field">
            <label class="field-label" for="addQCat">Category</label>
            <select id="addQCat" class="input-select">
              <option value="conceptual">Conceptual</option>
              <option value="calculation">Calculation</option>
            </select>
          </div>
        </div>
        <div class="form-field">
          <label class="field-label" for="addQPrompt">Question Prompt (supports $math$) *</label>
          <textarea id="addQPrompt" class="textarea" rows="2" required></textarea>
        </div>
        <div class="form-row-2">
          <div class="form-field"><label class="field-label" for="addQC0">Choice A *</label><input id="addQC0" class="input" required></div>
          <div class="form-field"><label class="field-label" for="addQC1">Choice B *</label><input id="addQC1" class="input" required></div>
          <div class="form-field"><label class="field-label" for="addQC2">Choice C *</label><input id="addQC2" class="input" required></div>
          <div class="form-field"><label class="field-label" for="addQC3">Choice D *</label><input id="addQC3" class="input" required></div>
        </div>
        <div class="form-row-2">
          <div class="form-field">
            <label class="field-label" for="addQAns">Correct Choice *</label>
            <select id="addQAns" class="input-select">
              <option value="0">A</option>
              <option value="1">B</option>
              <option value="2">C</option>
              <option value="3">D</option>
            </select>
          </div>
          <div class="form-field">
            <label class="field-label" for="addQFormulas">Formula IDs (comma-separated)</label>
            <input id="addQFormulas" class="input" placeholder="e.g. f-ep7-01">
          </div>
        </div>
        <div class="form-field">
          <label class="field-label" for="addQHint">Hint</label>
          <input id="addQHint" class="input">
        </div>
        <div class="form-field">
          <label class="field-label" for="addQSol">Worked Solution (supports $math$)</label>
          <textarea id="addQSol" class="textarea" rows="2"></textarea>
        </div>
        <div><button type="submit" class="btn btn-primary">Add Question</button></div>
      </form>
    `;
  }

  if (tab === "formula") {
    return `
      <form id="addFormulaForm" class="form-grid">
        <div class="form-row-2">
          <div class="form-field">
            <label class="field-label" for="addFTopic">Topic ID *</label>
            ${topicOptions ? `<select id="addFTopic" class="input-select">${topicOptions}</select>` : `<input id="addFTopic" class="input" required placeholder="e.g. ep1">`}
          </div>
          <div class="form-field">
            <label class="field-label" for="addFName">Formula Name *</label>
            <input id="addFName" class="input" required placeholder="e.g. Ideal Gas Law">
          </div>
        </div>
        <div class="form-field">
          <label class="field-label" for="addFLatex">LaTeX Expression (no outer $) *</label>
          <input id="addFLatex" class="input" required placeholder="PV = nRT">
        </div>
        <div class="form-field">
          <label class="field-label" for="addFVars">Variables &amp; Units</label>
          <input id="addFVars" class="input" placeholder="P: pressure (Pa), V: volume (m^3)...">
        </div>
        <div class="form-row-2">
          <div class="form-field">
            <label class="field-label" for="addFUse">When to Use</label>
            <input id="addFUse" class="input">
          </div>
          <div class="form-field">
            <label class="field-label" for="addFPitfall">Exam Pitfall</label>
            <input id="addFPitfall" class="input">
          </div>
        </div>
        <div><button type="submit" class="btn btn-primary">Add Formula</button></div>
      </form>
    `;
  }

  return `
    <form id="addFlashcardForm" class="form-grid">
      <div class="form-field">
        <label class="field-label" for="addFcTopic">Topic ID *</label>
        ${topicOptions ? `<select id="addFcTopic" class="input-select">${topicOptions}</select>` : `<input id="addFcTopic" class="input" required placeholder="e.g. ep1">`}
      </div>
      <div class="form-field">
        <label class="field-label" for="addFcFront">Front Prompt (supports $math$) *</label>
        <textarea id="addFcFront" class="textarea" rows="2" required></textarea>
      </div>
      <div class="form-field">
        <label class="field-label" for="addFcBack">Back Answer (supports $math$) *</label>
        <textarea id="addFcBack" class="textarea" rows="2" required></textarea>
      </div>
      <div class="form-field">
        <label class="field-label" for="addFcHint">Memory Hint</label>
        <input id="addFcHint" class="input">
      </div>
      <div><button type="submit" class="btn btn-primary">Add Flashcard</button></div>
    </form>
  `;
}

function renderGeneratorSection() {
  const g = state.generator;
  const savedKey = getSavedApiKey();
  const isAi = g.mode === "ai";
  const fileChips = g.files.map((f, idx) => `
    <span class="file-chip">
      ${escapeHtml(f.name)} (${formatBytes(f.size)})
      <button type="button" data-gen-remove-file="${idx}" aria-label="Remove file" style="border:none;background:transparent;cursor:pointer;padding:0 2px;font-weight:700;">&times;</button>
    </span>
  `).join("");

  const previewHtml = g.preview ? `
    <div class="gen-preview-box" id="genPreviewBox">
      <div style="display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px;">
        <div>
          <span class="pill pill-primary">${escapeHtml(g.preview.engine)}</span>
          <strong style="margin-left:6px; font-size:15px;">${escapeHtml(g.preview.topic.title)}</strong>
        </div>
        <div class="chip-row">
          <span class="pill pill-success">${g.preview.questions.length} MCQs</span>
          <span class="pill">${g.preview.formulas.length} Formulas</span>
          <span class="pill">${g.preview.flashcards.length} Flashcards</span>
        </div>
      </div>
      ${g.preview.questions[0] ? `
        <div class="card card-compact" style="background:var(--surface);">
          <div class="muted-xs" style="margin-bottom:4px;">Sample Generated Question:</div>
          <div>${renderMathText(g.preview.questions[0].prompt)}</div>
        </div>
      ` : ""}
      <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px;">
        <select id="genSaveModeSel" class="input-select" style="max-width:170px;">
          <option value="merge" ${g.saveMode === "merge" ? "selected" : ""}>Merge into Subject</option>
          <option value="replace" ${g.saveMode === "replace" ? "selected" : ""}>Replace Subject Data</option>
        </select>
        <button type="button" id="genSaveOnlyBtn" class="btn btn-outline">Save to Subject</button>
        <button type="button" id="genSaveQuizBtn" class="btn btn-primary">Save &amp; Start Topic Quiz</button>
        <button type="button" id="genSaveExamBtn" class="btn btn-success">Save &amp; Start Mock Exam</button>
      </div>
    </div>
  ` : "";

  return `
    <section class="card generator-card" id="autoGeneratorCard">
      <div class="gen-header">
        <div>
          <span class="pill pill-primary" style="margin-bottom:6px;">&#10022; Auto Quiz &amp; Mock Generator</span>
          <h2 class="page-title" style="font-size:24px;">Generate Study Pack from Notes or PDFs</h2>
          <p class="muted-xs" style="margin-top:4px;">Automatically create a new topic, MCQs, timed mock exam pool, formulas, and flashcards for ${escapeHtml(state.study.name)}.</p>
        </div>
        <div class="subtabs" role="tablist" aria-label="Generator engine">
          <button type="button" class="subtab-btn ${isAi ? "active" : ""}" data-gen-mode="ai">AI (Gemini)</button>
          <button type="button" class="subtab-btn ${!isAi ? "active" : ""}" data-gen-mode="offline">Offline Note Parser</button>
        </div>
      </div>

      ${isAi ? `
        <div class="gen-key-bar">
          <div style="flex:1; min-width:220px;">
            <label for="genApiKeyInput" class="field-label">Gemini API Key (saved only in your browser)</label>
            <input id="genApiKeyInput" type="password" class="input" value="${escapeHtml(savedKey)}" placeholder="Paste AIza... key from Google AI Studio">
          </div>
          <div style="display:flex; gap:8px; align-items:flex-end; padding-top:18px;">
            <button type="button" id="genSaveKeyBtn" class="btn btn-outline btn-sm">Save Key</button>
            <a class="btn btn-ghost btn-sm" href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Get Free Key &nearr;</a>
          </div>
        </div>
      ` : `
        <div class="gen-key-bar">
          <span class="muted-xs"><strong>Offline Smart Parser:</strong> No API key needed. Best with Markdown headings (<code># Topic</code>), <code>Term: Definition</code> bullets, <code>Q:/A:</code> pairs, or equations (<code>$...$</code>).</span>
        </div>
      `}

      <div class="gen-controls-grid">
        <div>
          <label for="genTopicTitle" class="field-label">Topic / Chapter Title (optional)</label>
          <input id="genTopicTitle" class="input" value="${escapeHtml(g.topicTitle)}" placeholder="Auto-detect from material">
        </div>
        <div>
          <label for="genQuestionCount" class="field-label">Questions to Generate</label>
          <select id="genQuestionCount" class="input-select">
            ${[10, 15, 20, 30].map((n) => `<option value="${n}" ${Number(g.questionCount) === n ? "selected" : ""}>${n} Questions</option>`).join("")}
          </select>
        </div>
        <div>
          <label for="genStyleSel" class="field-label">Question Focus</label>
          <select id="genStyleSel" class="input-select">
            <option value="balanced" ${g.examStyle === "balanced" ? "selected" : ""}>Balanced Mix</option>
            <option value="conceptual" ${g.examStyle === "conceptual" ? "selected" : ""}>Conceptual Focus</option>
            <option value="calculation" ${g.examStyle === "calculation" ? "selected" : ""}>Calculation Heavy</option>
          </select>
        </div>
        <div>
          <label for="genLangSel" class="field-label">Language</label>
          <select id="genLangSel" class="input-select">
            <option value="auto" ${g.language === "auto" ? "selected" : ""}>Match Material</option>
            <option value="english" ${g.language === "english" ? "selected" : ""}>English</option>
            <option value="thai" ${g.language === "thai" ? "selected" : ""}>Thai</option>
          </select>
        </div>
      </div>

      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(260px, 1fr)); gap:12px; margin-bottom:14px;">
        <div>
          <label class="field-label">Source Files (${isAi ? ".pdf, images, .md, .txt" : ".md, .txt"})</label>
          <div id="genDropzone" class="dropzone" tabindex="0" role="button" style="padding:16px;">
            <strong>Attach PDFs, slides, or notes</strong>
            <p class="muted-xs" style="margin-top:4px;">${isAi ? "AI reads image-based PDFs directly" : "Text / Markdown files"}</p>
            <input type="file" id="genFileInput" multiple accept="${isAi ? ".pdf,.md,.txt,.png,.jpg,.jpeg,.webp" : ".md,.txt"}" hidden>
          </div>
          ${g.files.length ? `<div class="chip-row" style="margin-top:8px;">${fileChips}</div>` : ""}
        </div>

        <div>
          <label for="genNotesTextarea" class="field-label">Or Paste Lecture Notes / Outline</label>
          <textarea id="genNotesTextarea" class="textarea" rows="5" placeholder="# Chapter 1: Enzyme Kinetics&#10;- Michaelis-Menten Equation: $v = \\frac{V_{max}[S]}{K_m + [S]}$&#10;- Competitive Inhibition: Inhibitor binds active site, increasing apparent $K_m$...">${escapeHtml(g.notesText)}</textarea>
        </div>
      </div>

      ${g.error ? `<p class="form-error" style="margin-bottom:10px;">${escapeHtml(g.error)}</p>` : ""}

      <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
        <button type="button" id="genRunBtn" class="btn btn-primary" ${g.busy ? "disabled" : ""}>
          ${g.busy ? "Generating Study Pack…" : "Generate Study Pack"}
        </button>
        ${g.preview ? `<button type="button" id="genDiscardBtn" class="btn btn-ghost btn-sm">Clear Preview</button>` : ""}
      </div>

      ${previewHtml}
    </section>
  `;
}

async function applyGeneratedPack(launchTarget = "stay") {
  const pack = state.generator.preview;
  if (!pack || !state.activeSubjectId) return;
  const mode = state.generator.saveMode || "merge";
  const payload = {
    name: state.study.name,
    code: state.study.code,
    description: state.study.description,
    topics: [pack.topic],
    formulas: pack.formulas,
    flashcards: pack.flashcards,
    questions: pack.questions,
  };
  await apiJson(`/api/subjects/${encodeURIComponent(state.activeSubjectId)}/import`, {
    method: "POST",
    body: JSON.stringify({ mode, data: payload }),
  });
  await refreshSubjectsList();
  state.study = await apiJson(studyApiUrl(state.activeSubjectId));
  state.generator.preview = null;
  state.generator.error = "";
  updateHeaderAndBadges();
  populateDrawerTopicOptions();
  showToast(`Saved ${pack.questions.length} questions, ${pack.formulas.length} formulas, ${pack.flashcards.length} flashcards!`, "success");

  if (launchTarget === "quiz") {
    state.quiz.filters.topicId = pack.topic.id;
    state.quiz.session = null;
    setActiveTab("quiz");
    startQuizSession("quiz");
    return;
  }
  if (launchTarget === "exam") {
    const qList = state.study.questions.filter((q) => q.topicId === pack.topic.id);
    const pool = qList.length ? qList : state.study.questions;
    const count = Math.min(25, pool.length);
    const mins = Math.max(10, Math.round(count * 1.5));
    state.exam.filters.selectedTopics = new Set([pack.topic.id]);
    setActiveTab("exam");
    startTimedExam(count, mins, `${state.study.code || state.study.name} — ${pack.topic.title}`);
    return;
  }
  renderCurrentView();
}

function renderMaterials(main) {
  if (!state.activeSubjectId) {
    main.innerHTML = `<div class="card empty-state">Create or select a subject first.</div>`;
    return;
  }

  const summary = activeSubjectSummary();
  const files = summary?.files || [];

  main.innerHTML = `
    <div class="section-head">
      <div>
        <h1 class="page-title">${escapeHtml(t("nav.materials"))}</h1>
        <p class="page-subtitle">${escapeHtml(t("materials.subtitle", { name: state.study.name }))}</p>
      </div>
      <button type="button" id="matNewSubjBtn" class="btn btn-outline">${escapeHtml(t("sidebar.newSubject"))}</button>
    </div>

    ${renderGeneratorSection()}

    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(340px, 1fr)); gap:16px; margin-bottom:20px;">
      <section class="card">
        <h2 style="margin:0 0 10px; font-size:17px;">Upload Study Materials</h2>
        <div id="fileDropzone" class="dropzone" tabindex="0" role="button" aria-label="Drop files here or click to upload">
          <strong>Drop files here or click to browse</strong>
          <p class="muted-xs" style="margin-top:4px;">Supports .pdf, .md, .txt, .json, .png, .jpg, .jpeg, .webp (max 50 MB local)</p>
          <input type="file" id="materialFileInput" multiple accept=".pdf,.md,.txt,.json,.png,.jpg,.jpeg,.webp" hidden>
        </div>

        <h3 style="margin:16px 0 8px; font-size:15px;">Subject Files (${files.length})</h3>
        ${files.length ? `
          <div class="table-list">
            ${files.map((f) => `
              <div class="list-row">
                <div style="min-width:0; flex:1;">
                  <a href="${escapeHtml(f.url)}" target="_blank" rel="noopener" style="font-weight:600; word-break:break-all;">${escapeHtml(f.name)}</a>
                  <div class="muted-xs">${escapeHtml(f.ext || "file")} &middot; ${formatBytes(f.size)}</div>
                </div>
                <div style="display:flex; gap:6px;">
                  <a class="btn btn-sm btn-outline" href="${escapeHtml(f.url)}" target="_blank" rel="noopener">Open</a>
                  <button type="button" class="btn btn-sm btn-danger" data-del-file="${escapeHtml(f.name)}">Delete</button>
                </div>
              </div>
            `).join("")}
          </div>
        ` : `<p class="muted-xs">No files uploaded to this subject yet.</p>`}
      </section>

      <section class="card">
        <h2 style="margin:0 0 10px; font-size:17px;">Import &amp; Export JSON</h2>
        <div style="display:flex; flex-direction:column; gap:14px;">
          <div>
            <label for="importModeSel" class="field-label">Study Pack Import Mode</label>
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <select id="importModeSel" class="input-select" style="max-width:170px;">
                <option value="merge">Merge by ID</option>
                <option value="replace">Replace All</option>
              </select>
              <label class="btn btn-primary" style="cursor:pointer;">
                Import Study Pack JSON
                <input type="file" id="importStudyInput" accept=".json,application/json" hidden>
              </label>
            </div>
          </div>

          <div style="padding-top:12px; border-top:1px solid var(--border); display:flex; flex-wrap:wrap; gap:8px;">
            <label class="btn btn-outline" style="cursor:pointer;">
              Import Graphify graph.json
              <input type="file" id="importGraphInput" accept=".json,application/json" hidden>
            </label>
            <button type="button" id="exportStudyBtn" class="btn btn-outline">Export study.json</button>
            <button type="button" id="downloadTemplateBtn" class="btn btn-ghost">Download Blank Template JSON</button>
          </div>
        </div>
      </section>
    </div>

    <section class="card">
      <div class="section-head" style="margin-bottom:14px;">
        <h2 style="margin:0; font-size:17px;">Add Content Manually</h2>
        <div class="subtabs">
          <button type="button" class="subtab-btn ${state.materials.addTab === "topic" ? "active" : ""}" data-add-tab="topic">Topic</button>
          <button type="button" class="subtab-btn ${state.materials.addTab === "question" ? "active" : ""}" data-add-tab="question">Question</button>
          <button type="button" class="subtab-btn ${state.materials.addTab === "formula" ? "active" : ""}" data-add-tab="formula">Formula</button>
          <button type="button" class="subtab-btn ${state.materials.addTab === "flashcard" ? "active" : ""}" data-add-tab="flashcard">Flashcard</button>
        </div>
      </div>
      ${renderAddContentForm()}
    </section>
  `;

  // Auto-Generator listeners
  main.querySelectorAll("[data-gen-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.generator.mode = btn.dataset.genMode;
      state.generator.error = "";
      renderCurrentView();
    });
  });

  document.getElementById("genSaveKeyBtn")?.addEventListener("click", () => {
    const val = document.getElementById("genApiKeyInput")?.value || "";
    saveApiKey(val);
    showToast(val.trim() ? "Gemini API key saved in this browser." : "Cleared Gemini API key.", "success");
  });

  document.getElementById("genTopicTitle")?.addEventListener("input", (e) => { state.generator.topicTitle = e.target.value; });
  document.getElementById("genQuestionCount")?.addEventListener("change", (e) => { state.generator.questionCount = parseInt(e.target.value, 10) || 15; });
  document.getElementById("genStyleSel")?.addEventListener("change", (e) => { state.generator.examStyle = e.target.value; });
  document.getElementById("genLangSel")?.addEventListener("change", (e) => { state.generator.language = e.target.value; });
  document.getElementById("genNotesTextarea")?.addEventListener("input", (e) => { state.generator.notesText = e.target.value; });

  const genDrop = document.getElementById("genDropzone");
  const genFileIn = document.getElementById("genFileInput");
  genDrop?.addEventListener("click", () => genFileIn.click());
  genDrop?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      genFileIn.click();
    }
  });
  genDrop?.addEventListener("dragover", (e) => { e.preventDefault(); genDrop.classList.add("dragover"); });
  genDrop?.addEventListener("dragleave", () => genDrop.classList.remove("dragover"));
  genDrop?.addEventListener("drop", (e) => {
    e.preventDefault();
    genDrop.classList.remove("dragover");
    state.generator.files = [...state.generator.files, ...Array.from(e.dataTransfer?.files || [])];
    renderCurrentView();
  });
  genFileIn?.addEventListener("change", () => {
    state.generator.files = [...state.generator.files, ...Array.from(genFileIn.files || [])];
    renderCurrentView();
  });
  main.querySelectorAll("[data-gen-remove-file]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = parseInt(btn.dataset.genRemoveFile, 10);
      state.generator.files.splice(idx, 1);
      renderCurrentView();
    });
  });

  document.getElementById("genDiscardBtn")?.addEventListener("click", () => {
    state.generator.preview = null;
    state.generator.error = "";
    renderCurrentView();
  });

  document.getElementById("genRunBtn")?.addEventListener("click", async () => {
    state.generator.busy = true;
    state.generator.error = "";
    const keyVal = document.getElementById("genApiKeyInput")?.value || getSavedApiKey();
    if (state.generator.mode === "ai" && keyVal.trim()) saveApiKey(keyVal);
    renderCurrentView();
    try {
      const pack = state.generator.mode === "ai"
        ? await generateWithGemini({
            apiKey: keyVal,
            files: state.generator.files,
            notesText: state.generator.notesText,
            subjectName: state.study.name || state.activeSubjectId,
            topicTitle: state.generator.topicTitle,
            questionCount: state.generator.questionCount,
            examStyle: state.generator.examStyle,
            language: state.generator.language,
          })
        : await generateOfflineFromNotes({
            files: state.generator.files,
            notesText: state.generator.notesText,
            subjectName: state.study.name || state.activeSubjectId,
            topicTitle: state.generator.topicTitle,
            questionCount: state.generator.questionCount,
          });
      state.generator.preview = pack;
      showToast(`Generated ${pack.questions.length} MCQs and ${pack.flashcards.length} flashcards!`, "success");
    } catch (err) {
      state.generator.error = err.message;
      showToast(err.message, "error");
    } finally {
      state.generator.busy = false;
      renderCurrentView();
    }
  });

  document.getElementById("genSaveModeSel")?.addEventListener("change", (e) => { state.generator.saveMode = e.target.value; });
  document.getElementById("genSaveOnlyBtn")?.addEventListener("click", () => applyGeneratedPack("stay"));
  document.getElementById("genSaveQuizBtn")?.addEventListener("click", () => applyGeneratedPack("quiz"));
  document.getElementById("genSaveExamBtn")?.addEventListener("click", () => applyGeneratedPack("exam"));

  document.getElementById("matNewSubjBtn").addEventListener("click", openNewSubjectDialog);

  const dropzone = document.getElementById("fileDropzone");
  const fileInput = document.getElementById("materialFileInput");
  dropzone.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInput.click();
    }
  });
  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    uploadMaterialFiles(e.dataTransfer?.files);
  });
  fileInput.addEventListener("change", () => uploadMaterialFiles(fileInput.files));

  main.querySelectorAll("[data-del-file]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const filename = btn.dataset.delFile;
      if (!confirm(`Delete '${filename}' permanently?`)) return;
      try {
        await apiJson(`/api/subjects/${encodeURIComponent(state.activeSubjectId)}/files/${encodeURIComponent(filename)}`, {
          method: "DELETE",
        });
        await refreshSubjectsList();
        updateHeaderAndBadges();
        renderCurrentView();
        showToast(`Deleted ${filename}.`, "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  const modeSel = document.getElementById("importModeSel");
  modeSel.value = state.materials.importMode;
  modeSel.addEventListener("change", () => { state.materials.importMode = modeSel.value; });

  document.getElementById("importStudyInput").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (file) importStudyJsonFile(file, state.materials.importMode);
  });
  document.getElementById("importGraphInput").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (file) uploadGraphJsonFile(file);
  });
  document.getElementById("exportStudyBtn").addEventListener("click", () => {
    downloadJson(`${state.activeSubjectId}-study.json`, state.study);
  });
  document.getElementById("downloadTemplateBtn").addEventListener("click", () => {
    downloadJson("study-template.json", {
      id: state.activeSubjectId || "subject-slug",
      name: "Course Name",
      code: "COURSE101",
      description: "Course overview",
      topics: [{ id: "topic-1", code: "CH1", title: "Chapter 1", summary: "...", sourceFiles: [], keyPoints: ["Key point 1"] }],
      formulas: [{ id: "f-01", topicId: "topic-1", name: "Formula Name", latex: "E = mc^2", variables: "E: energy (J)", whenToUse: "...", pitfall: "..." }],
      flashcards: [{ id: "fc-01", topicId: "topic-1", front: "Prompt", back: "Answer", hint: "Cue" }],
      questions: [{ id: "q-01", topicId: "topic-1", type: "mcq", difficulty: "medium", category: "conceptual", sourceFile: "", prompt: "Question?", choices: ["A", "B", "C", "D"], answerIndex: 0, hint: "...", solution: "...", formulaIds: ["f-01"] }],
    });
  });

  main.querySelectorAll("[data-add-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.materials.addTab = btn.dataset.addTab;
      renderCurrentView();
    });
  });

  // Inline Create Handlers
  document.getElementById("addTopicForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = document.getElementById("addTopicTitle").value.trim();
    const code = document.getElementById("addTopicCode").value.trim() || title.slice(0, 8).toUpperCase();
    const id = slugify(document.getElementById("addTopicId").value || code || title) || `topic-${Date.now()}`;
    const sourceFiles = document.getElementById("addTopicFiles").value.split(",").map((s) => s.trim()).filter(Boolean);
    const summaryText = document.getElementById("addTopicSummary").value.trim();
    const keyPoints = document.getElementById("addTopicPoints").value.split("\n").map((s) => s.trim()).filter(Boolean);

    const next = structuredClone(state.study);
    next.topics.push({ id, code, title, summary: summaryText, sourceFiles, keyPoints });
    await saveUpdatedStudy(next, `Added topic '${title}'.`);
  });

  document.getElementById("addQuestionForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const topicId = document.getElementById("addQTopic").value.trim();
    const next = structuredClone(state.study);
    next.questions.push({
      id: `q-${topicId || "custom"}-${Date.now()}`,
      topicId,
      type: "mcq",
      difficulty: document.getElementById("addQDiff").value,
      category: document.getElementById("addQCat").value,
      sourceFile: document.getElementById("addQSource").value.trim(),
      prompt: document.getElementById("addQPrompt").value.trim(),
      choices: [
        document.getElementById("addQC0").value.trim(),
        document.getElementById("addQC1").value.trim(),
        document.getElementById("addQC2").value.trim(),
        document.getElementById("addQC3").value.trim(),
      ],
      answerIndex: parseInt(document.getElementById("addQAns").value, 10),
      hint: document.getElementById("addQHint").value.trim(),
      solution: document.getElementById("addQSol").value.trim(),
      formulaIds: document.getElementById("addQFormulas").value.split(",").map((s) => s.trim()).filter(Boolean),
    });
    await saveUpdatedStudy(next, "Added question.");
  });

  document.getElementById("addFormulaForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const topicId = document.getElementById("addFTopic").value.trim();
    const next = structuredClone(state.study);
    next.formulas.push({
      id: `f-${topicId || "custom"}-${Date.now()}`,
      topicId,
      name: document.getElementById("addFName").value.trim(),
      latex: document.getElementById("addFLatex").value.trim(),
      variables: document.getElementById("addFVars").value.trim(),
      whenToUse: document.getElementById("addFUse").value.trim(),
      pitfall: document.getElementById("addFPitfall").value.trim(),
    });
    await saveUpdatedStudy(next, "Added formula.");
  });

  document.getElementById("addFlashcardForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const topicId = document.getElementById("addFcTopic").value.trim();
    const next = structuredClone(state.study);
    next.flashcards.push({
      id: `fc-${topicId || "custom"}-${Date.now()}`,
      topicId,
      front: document.getElementById("addFcFront").value.trim(),
      back: document.getElementById("addFcBack").value.trim(),
      hint: document.getElementById("addFcHint").value.trim(),
    });
    await saveUpdatedStudy(next, "Added flashcard.");
  });
}

// --- New Subject Dialog ---

function openNewSubjectDialog() {
  const dlg = document.getElementById("newSubjectDialog");
  document.getElementById("newSubjectForm").reset();
  document.getElementById("newSubjError").hidden = true;
  dlg.showModal();
}

// --- Render Dispatcher ---

const raceCtx = {
  getState: () => state,
  selectSubject,
  renderMathText,
  renderVisualFigure,
  escapeHtml,
  shuffleArray,
  pickFreshQuestions,
  getQuestionType,
  gradeQuestionAnswer,
  formatCorrectAnswerHtml,
  formatUserAnswerHtml,
  renderQuestionInteractiveHtml,
  bindQuestionInteractive,
  t,
  showToast,
  LETTERS,
  getInitialRoomCode: () => pendingRaceCode,
  clearInitialRoomCode: () => { pendingRaceCode = ""; },
};

function renderCurrentView() {
  const main = document.getElementById("mainContent");
  if (!main) return;
  switch (state.tab) {
    case "dashboard": renderDashboard(main); break;
    case "handbook": renderHandbook(main); break;
    case "quiz": renderQuiz(main); break;
    case "race": renderRaceView(main, raceCtx); break;
    case "exam": renderExam(main); break;
    case "study": renderStudyView(main); break;
    case "graph": renderGraphView(main); break;
    case "mistakes": renderMistakeBank(main); break;
    case "materials": renderMaterials(main); break;
    default: renderDashboard(main);
  }
}

// --- Bootstrapping & Global Listeners ---

async function boot() {
  applyTheme(localStorage.getItem("studyflow.theme") || "light");
  applyLanguage(state.lang);

  const rawRaceParam = new URLSearchParams(location.search).get("race");
  if (rawRaceParam) {
    pendingRaceCode = rawRaceParam.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  }

  document.getElementById("langToggleBtn")?.addEventListener("click", () => {
    switchLanguage(state.lang === "en" ? "th" : "en");
  });

  document.getElementById("themeToggleBtn").addEventListener("click", () => {
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    applyTheme(isDark ? "light" : "dark");
  });

  document.getElementById("openSidebarBtn").addEventListener("click", () => {
    document.getElementById("sidebar").classList.add("open");
    document.getElementById("sidebarBackdrop").hidden = false;
  });
  document.getElementById("closeSidebarBtn").addEventListener("click", closeMobileSidebar);
  document.getElementById("sidebarBackdrop").addEventListener("click", closeMobileSidebar);

  document.querySelectorAll(".nav-item[data-tab], .mbn-item[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => setActiveTab(btn.dataset.tab));
  });

  document.getElementById("subjectSelect").addEventListener("change", (e) => {
    if (!e.target.value) return;
    if (hasActiveRace()) {
      e.target.value = state.activeSubjectId;
      showToast(t("race.leaveBeforeSwitch"), "error");
      return;
    }
    selectSubject(e.target.value);
  });

  document.getElementById("closeDrawerBtn").addEventListener("click", closeFormulaDrawer);
  document.getElementById("drawerBackdrop").addEventListener("click", closeFormulaDrawer);
  document.getElementById("drawerSearchInput").addEventListener("input", renderFormulaDrawerBody);
  document.getElementById("drawerTopicSelect").addEventListener("change", renderFormulaDrawerBody);

  // New Subject Modal
  const dlg = document.getElementById("newSubjectDialog");
  const nameIn = document.getElementById("newSubjName");
  const idIn = document.getElementById("newSubjId");
  let idTouched = false;

  document.getElementById("openNewSubjectBtn").addEventListener("click", () => {
    idTouched = false;
    openNewSubjectDialog();
  });
  idIn.addEventListener("input", () => { idTouched = idIn.value.trim().length > 0; });
  nameIn.addEventListener("input", () => {
    if (!idTouched) idIn.placeholder = slugify(nameIn.value) || "auto-generated";
  });
  document.getElementById("cancelNewSubjectBtn").addEventListener("click", () => dlg.close());
  document.getElementById("cancelNewSubjectX").addEventListener("click", () => dlg.close());

  document.getElementById("newSubjectForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("newSubjError");
    errEl.hidden = true;
    const payload = {
      name: nameIn.value.trim(),
      code: document.getElementById("newSubjCode").value.trim(),
      description: document.getElementById("newSubjDesc").value.trim(),
    };
    if (idIn.value.trim()) payload.id = idIn.value.trim();

    try {
      const created = await apiJson("/api/subjects", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      dlg.close();
      state.generator.preview = null;
      state.generator.error = "";
      state.generator.topicTitle = "";
      await refreshSubjectsList();
      await selectSubject(created.id);
      setActiveTab("materials");
      showToast(`Created subject '${created.name}'. Paste notes or drop PDFs to auto-generate quizzes!`, "success");
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  });

  // Global keyboard shortcuts (Flashcards + Escape for drawers/popovers)
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!document.getElementById("formulaDrawer").hidden) closeFormulaDrawer();
      toolsHandle?.closeToolsDrawer();
      toolsHandle?.closePomoPopover();
      return;
    }
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || dlg.open) return;
    if (state.tab !== "study" || state.studySubTab !== "flashcards") return;

    const deck = filteredFlashcards();
    if (!deck.length) return;
    const fc = deck[state.flashcards.index];

    if (e.code === "Space") {
      e.preventDefault();
      state.flashcards.flipped = !state.flashcards.flipped;
      document.getElementById("flashcardCard")?.classList.toggle("is-flipped", state.flashcards.flipped);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      stepFlashcard(-1, deck.length);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      stepFlashcard(1, deck.length);
    } else if (e.key === "1" || e.key === "2" || e.key === "3") {
      e.preventDefault();
      rateFlashcard(fc, parseInt(e.key, 10), deck.length);
    }
  });

  toolsHandle = initStudyTools({
    onPomoComplete: () => {
      showToast("Focus session complete! Time for a short break.", "success");
      if (state.tab === "dashboard") renderCurrentView();
    },
  });

  // Load initial data (discover subjects first so static GitHub Pages mode activates before progress read)
  try {
    await refreshSubjectsList();
    const progressData = await apiJson("/api/progress").catch(() => ({ subjects: {} }));
    state.progress = progressData && typeof progressData.subjects === "object"
      ? progressData
      : { subjects: {} };

    const validIds = new Set(state.subjects.map((s) => s.id));
    const initialId = validIds.has(state.activeSubjectId)
      ? state.activeSubjectId
      : (validIds.has("physic") ? "physic" : (state.subjects[0]?.id || ""));

    await selectSubject(initialId);
    if (pendingRaceCode) {
      setActiveTab("race");
    }
  } catch (err) {
    document.getElementById("mainContent").innerHTML = `
      <div class="card empty-state">Failed to connect to StudyFlow backend: ${escapeHtml(err.message)}</div>
    `;
  }

  // Re-render math if deferred KaTeX finishes loading slightly after initial render
  window.addEventListener("load", () => {
    if (window.katex && state.tab !== "graph") {
      renderCurrentView();
      renderFormulaDrawerBody();
    }
  });
}

boot();
