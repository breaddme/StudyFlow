# StudyFlow — Project Handoff

**Repository:** `https://github.com/breaddme/StudyFlow`  
**Live GitHub Pages:** `https://breaddme.github.io/StudyFlow/`  
**Workspace:** `C:\learning web`  
**Last Updated:** 2026-11-28

---

## 1. Architecture & Design Philosophy

StudyFlow is a **zero-dependency, Ponytail-lean** multi-subject university exam prep web app that runs identically in **two modes**:
1. **Local Server Mode (`python server.py` → `http://127.0.0.1:8765`)**: Pure Python 3.11 stdlib HTTP server with JSON persistence (`progress.json`), PDF file serving, SVG diagram serving, and subject creation/editing APIs.
2. **Static GitHub Pages Mode (`./index.html`)**: Auto-detects when `/api/subjects` is unavailable and seamlessly loads `./subjects.json`, `./<subject>/study.json` (or `study.th.json`), `./<subject>/graph.json`, `./<subject>/diagrams/*.svg`, and stores progress in `localStorage`.

> **Important:** GitHub Pages runs on Linux (case-sensitive). Folder names (`physic`, `EGCO`, `SCMA`) must match exact casing in `subjects.json` and all asset paths.

### Visual System
- **Theme:** *Warm Atelier / Swiss Notebook* — Light (*Atelier Parchment* `#f4efe6` dot-grid, `#fffdf9` cards, terracotta `#c2410c`, forest `#1b5e43`) & Dark (*Warm Charcoal Studio* `#141210`, burnt sienna `#e86f3c`).
- **Typography:** `Instrument Serif` (EN display) + `Plus Jakarta Sans` (EN UI) + **`Noto Sans Thai`** (TH UI & bold TH headings, generous `1.78`–`1.92` line-height) + `JetBrains Mono` (code/math/LCD).
- **Math & Code Rendering (`renderMathText` in `app/app.js`):** Parses fenced code blocks (```` ```...``` ````) first, then KaTeX display (`$$...$$`) and inline (`$...$`), then inline `` `code` ``, then `**bold**`. Wraps KaTeX/code in `translate="no" class="notranslate"`.

---

## 2. File Map

| Path | Purpose |
|---|---|
| `index.html` | Root SPA shell, sidebar/topbar/mobile bottom nav, `EN / ไทย` toggle, Pomodoro popover, Formula Drawer, Scientific Calculator + `Graph f(x)` + Scratchpad Drawer, New Subject dialog |
| `server.py` | Python 3.11 stdlib server (`127.0.0.1:8765`); handles `/api/subjects`, `/api/subjects/<id>/study?lang=en\|th`, `/api/subjects/<id>/graph`, `/api/progress`, `/files/<id>/<file>`, and `/<id>/diagrams/<file>.svg` |
| `subjects.json` | Static subject registry for GitHub Pages (`physic`, `EGCO`, `SCMA`) |
| `progress.json` | Local user mastery & exam history (keep clean `{"subjects": {}}` without UTF-8 BOM before committing) |
| `app/app.js` | Core SPA state, bilingual `I18N` dictionary & `EN / ไทย` switcher, Dashboard (Exam Countdown, Daily Goal, Weakest-Topic Spotlight), **Learning Handbook / Textbook Reader** (with auto-fallback), Topic Quiz, Timed Mock Exam, Formulas & Flashcards, Mistake Bank, Visual Figure renderer |
| `app/styles.css` | Complete Warm Atelier Light/Dark theme, Handbook monograph layout + `@media print`, Calculator keypad & Graph canvas styles, mobile `390x844` responsive rules |
| `app/tools.js` | Pomodoro Timer (Web Audio chime + rain noise), Casio-style Scientific Calculator (`2nd` shift, memory `MC/MR/M+/M-`, implicit mult, factorials, `DEG/RAD`), Interactive HTML5 `<canvas>` `Graph f(x)` plotter (3 functions, pan/zoom, crosshair readout, presets), per-subject auto-saved Scratchpad |
| `app/graph.js` | Interactive Graphify Concept Knowledge Graph canvas renderer |
| `app/generator.js` | Gemini AI + Offline Smart Note Parser study pack generator |

---

## 3. Current Subjects & Content Inventory

Every subject has **100% parity between English (`study.json`) and natural Thai (`study.th.json`)**, **0 missing hints/categories/formulaIds/solutions**, **0 `.katex-error`**, and custom textbook SVG diagrams:

| Subject Folder | Course & Scope | Chapters (Handbooks) | Formulas / Syntax | Flashcards | Questions | Concept Graph | SVG Diagrams |
|---|---|---:|---:|---:|---:|---|---|
| `physic/` | **SCPY130 Fundamental Physics 1** (`EP7` Oscillations, `EP8` Waves, `EP9` Fluid Mechanics, `EP10` Thermodynamics + `Exercise 07–10`) | 4 (20 worked examples) | 56 | 55 | 90 | `physic/graph.json` (101 nodes, 179 edges, 6 communities) | 10 SVGs (`physic/diagrams/`) |
| `EGCO/` | **EGCO Computer Programming (C) — Final Scope Only** (`Ch 08` String, `Ch 09` Pointer, `Ch 10` Function, `Ch 11` File, `Ch 12` Structure; Ex 22–31) | 5 (15 worked examples) | 30 | 36 | 58 | `EGCO/graph.json` (57 nodes, 95 edges, 6 communities) | 6 SVGs (`EGCO/diagrams/`) |
| `SCMA/` | **SCMA115 Calculus — Final Scope** (`Calc Apps` + `V01–V12` + all 35 Sample Final problems; **V13 Double Integrals excluded**) | 6 (24 worked examples) | 47 | 42 | 60 | `SCMA/graph.json` (70 nodes, 111 edges, 6 communities) | 10 SVGs (`SCMA/diagrams/`) |

---

## 4. Study Pack JSON Schema (`<subject>/study.json` & `study.th.json`)

```json
{
  "id": "SCMA",
  "name": "SCMA115 Calculus (Final & Vector Calculus)",
  "code": "SCMA115",
  "description": "...",
  "topics": [
    {
      "id": "v01-04",
      "code": "V1–V4",
      "title": "...",
      "summary": "...",
      "keyPoints": ["..."],
      "sourceFiles": ["V01_Intro_handout.pdf"],
      "handbook": {
        "subtitle": "...",
        "readTime": "10 min read",
        "bigPicture": "...",
        "sections": [
          {
            "heading": "...",
            "body": "... (supports KaTeX $...$/$$...$$ and fenced ```c ... ```)",
            "callout": { "type": "intuition|rule|warning", "title": "...", "text": "..." }
          }
        ],
        "workedExamples": [
          {
            "title": "...",
            "source": "Sample Final #15",
            "problem": "...",
            "visual": "./SCMA/diagrams/vec-projection.svg",
            "steps": ["Step 1...", "Step 2..."],
            "answer": "..."
          }
        ],
        "examTips": ["..."]
      }
    }
  ],
  "formulas": [
    { "id": "...", "topicId": "...", "name": "...", "latex": "..." /* or "code": "..." */, "variables": "...", "whenToUse": "...", "pitfall": "..." }
  ],
  "flashcards": [
    { "id": "...", "topicId": "...", "front": "...", "back": "...", "hint": "..." }
  ],
  "questions": [
    {
      "id": "...",
      "topicId": "...",
      "type": "mcq",
      "difficulty": "easy|medium|hard",
      "category": "...",
      "prompt": "...",
      "visual": "./SCMA/diagrams/fprime-graph.svg",
      "choices": ["A", "B", "C", "D"],
      "answerIndex": 0,
      "hint": "...",
      "solution": "...",
      "sourceFile": "...",
      "formulaIds": ["..."]
    }
  ]
}
```

---

## 5. Developer Workflows & Known Gotchas

### Running Locally
```powershell
cd "C:\learning web"
python server.py
# Open http://127.0.0.1:8765
```
*(In agent sessions on Windows, start `python server.py` with `BypassSandbox: true, IsDaemon: true` so browsers can reach `127.0.0.1:8765`.)*

### Publishing to GitHub Pages
Run from PowerShell (Windows Git Credential Manager handles auth interactively):
```powershell
cd "C:\learning web"
git status
git push
```

### Adding a New Subject
1. Drop source PDFs into `C:\learning web\<Slug>\`.
2. Build `<Slug>/study.json` (EN) + `<Slug>/study.th.json` (TH) matching the schema above (ensure `prompt`, `solution`, `hint`, `category`, `sourceFile`, `formulaIds`, and `handbook` are populated).
3. Optional: add `<Slug>/diagrams/*.svg` and `<Slug>/graph.json` (using Graphify at `C:\Users\XGach\AppData\Roaming\uv\tools\graphifyy\Scripts\python.exe`).
4. Add the subject entry to `subjects.json`.

### Known Gotchas (Already Solved — Don't Regress)
- **JSON Control Characters in LaTeX:** Never write unescaped `\alpha`, `\beta`, `\vec`, `\frac`, `\nabla`, `\times`, `\theta` in non-raw Python strings (they become `\u0007`, `\u0008`, `\u000b`, `\u000c`, `\n`, `\t`). Always audit JSON text for `\\u0007`, `\\u0008`, `\\u000b`, `\\u000c` and verify `0` `.katex-error` in the browser.
- **No UTF-8 BOM in `progress.json`:** PowerShell `Set-Content -Encoding UTF8` writes a BOM that breaks `json.loads` in `server.py`. Always write `progress.json` with Python (`encoding="utf-8"`).
- **Stale `server.py` on Windows:** When modifying `server.py`, stop any existing Python process listening on port `8765` before starting a new one.
- **Keep `question` vs `prompt` Consistent:** Always use `prompt` and `solution` on every question object.

---

## 6. Suggested Next Ideas (If Resuming Later)
- **Spaced-Repetition Flashcard Scheduling (SM-2)** using the existing `Again / Good / Mastered` buttons.
- **Keyboard Shortcuts** in Quiz/Exam (`1–4` to pick choice, `Enter` for next, `H` for hint) and Flashcards (`Space` to flip).
- **Export / Import Progress JSON** so mastery & mistake bank can sync between laptop and phone on GitHub Pages.
