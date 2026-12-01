// Shared renderer, binder, and grader for StudyFlow question types:
// "mcq" (default), "fill" (type output/keyword), "drag" (drag/tap chips into blanks), "bug" (spot faulty line).

export function getQuestionType(q) {
  const t = q?.type;
  if (t === "fill" || t === "drag" || t === "bug") return t;
  return "mcq";
}

function normalizeFill(val, q) {
  let s = String(val ?? "").trim();
  if (!q?.preserveWhitespace) {
    s = s.replace(/\s+/g, " ");
  }
  if (!q?.caseSensitive) {
    s = s.toLowerCase();
  }
  return s;
}

export function gradeQuestionAnswer(q, answer) {
  if (!q || answer === undefined || answer === null) return false;
  const type = getQuestionType(q);

  if (type === "fill") {
    const norm = normalizeFill(answer, q);
    if (!norm) return false;
    const accepted = Array.isArray(q.acceptedAnswers) ? q.acceptedAnswers : [];
    return accepted.some((acc) => normalizeFill(acc, q) === norm);
  }

  if (type === "drag") {
    const blanks = Array.isArray(q.blanks) ? q.blanks : [];
    if (!blanks.length || !Array.isArray(answer) || answer.length !== blanks.length) return false;
    return blanks.every((expected, i) => String(answer[i] ?? "").trim() === String(expected ?? "").trim());
  }

  if (type === "bug") {
    return Number(answer) === Number(q.bugLine);
  }

  return Number(answer) === Number(q.answerIndex);
}

export function formatCorrectAnswerText(q, { LETTERS = ["A", "B", "C", "D"], t } = {}) {
  const type = getQuestionType(q);
  const label = (key, fb) => (t ? t(key) : fb);

  if (type === "fill") {
    return String(q?.acceptedAnswers?.[0] ?? "—");
  }
  if (type === "drag") {
    return (q?.blanks || []).join(" , ") || "—";
  }
  if (type === "bug") {
    const ln = Number(q?.bugLine || 1);
    const code = q?.codeLines?.[ln - 1] ?? "";
    const prefix = t ? t("qtype.lineN", { n: ln }) : `${label("qtype.line", "Line")} ${ln}`;
    return `${prefix}: ${code.trim()}`;
  }

  const idx = Number(q?.answerIndex);
  const text = q?.choices?.[idx] ?? "";
  return `${LETTERS[idx] || idx + 1}. ${text}`;
}

export function formatCorrectAnswerHtml(q, { LETTERS = ["A", "B", "C", "D"], escapeHtml, renderMathText, t } = {}) {
  const type = getQuestionType(q);
  if (type === "fill") {
    return `<code class="inline-code notranslate" translate="no">${escapeHtml(q?.acceptedAnswers?.[0] ?? "—")}</code>`;
  }
  if (type === "drag") {
    return (q?.blanks || [])
      .map((tok) => `<code class="inline-code notranslate" translate="no">${escapeHtml(tok)}</code>`)
      .join(" <span class=\"muted-xs\">&rarr;</span> ");
  }
  if (type === "bug") {
    const ln = Number(q?.bugLine || 1);
    const code = (q?.codeLines?.[ln - 1] ?? "").trim();
    const prefix = t ? t("qtype.lineN", { n: ln }) : `Line ${ln}`;
    return `<strong>${escapeHtml(prefix)}:</strong> <code class="inline-code notranslate" translate="no">${escapeHtml(code)}</code>`;
  }

  const idx = Number(q?.answerIndex);
  const choice = q?.choices?.[idx] ?? "";
  return `${LETTERS[idx] || idx + 1}. ${renderMathText ? renderMathText(choice) : escapeHtml(choice)}`;
}

export function formatUserAnswerHtml(q, answer, { LETTERS = ["A", "B", "C", "D"], escapeHtml, renderMathText, t } = {}) {
  if (answer === undefined || answer === null || answer === "") return "—";
  const type = getQuestionType(q);

  if (type === "fill") {
    return `<code class="inline-code notranslate" translate="no">${escapeHtml(String(answer))}</code>`;
  }
  if (type === "drag") {
    if (!Array.isArray(answer)) return "—";
    return answer
      .map((tok) => `<code class="inline-code notranslate" translate="no">${escapeHtml(tok || "___")}</code>`)
      .join(" <span class=\"muted-xs\">&rarr;</span> ");
  }
  if (type === "bug") {
    const ln = Number(answer);
    const code = (q?.codeLines?.[ln - 1] ?? "").trim();
    const prefix = t ? t("qtype.lineN", { n: ln }) : `Line ${ln}`;
    return `${escapeHtml(prefix)}${code ? `: <code class="inline-code notranslate" translate="no">${escapeHtml(code)}</code>` : ""}`;
  }

  const idx = Number(answer);
  const choice = q?.choices?.[idx] ?? "";
  return `${LETTERS[idx] || idx + 1}. ${renderMathText ? renderMathText(choice) : escapeHtml(choice)}`;
}

export function renderQuestionInteractiveHtml(
  q,
  {
    answer,
    isAnswered = false,
    immediateSubmit = true,
    LETTERS = ["A", "B", "C", "D"],
    escapeHtml,
    renderMathText,
    t,
  } = {},
) {
  const type = getQuestionType(q);
  const tr = (key, fb, vars) => {
    const v = t ? t(key, vars) : key;
    return v && v !== key ? v : fb;
  };

  if (type === "fill") {
    const val = answer !== undefined && answer !== null ? String(answer) : "";
    const ok = isAnswered ? gradeQuestionAnswer(q, val) : false;
    const stateCls = isAnswered ? (ok ? "correct" : "incorrect") : "";
    const placeholder = q.placeholder || tr("qtype.typePlaceholder", "Type your answer…");
    return `
      <div class="q-fill-box" data-qtype-root="fill">
        <input
          type="text"
          class="input q-fill-input notranslate ${stateCls}"
          translate="no"
          autocomplete="off"
          spellcheck="false"
          value="${escapeHtml(val)}"
          placeholder="${escapeHtml(placeholder)}"
          ${isAnswered ? "disabled" : ""}
        >
        ${immediateSubmit && !isAnswered ? `
          <button type="button" class="btn btn-primary q-submit-btn" ${val.trim() ? "" : "disabled"}>
            ${escapeHtml(tr("qtype.checkAnswer", "Check Answer"))}
          </button>
        ` : ""}
      </div>
    `;
  }

  if (type === "drag") {
    const blanks = Array.isArray(q.blanks) ? q.blanks : [];
    const wordBank = Array.isArray(q.wordBank) && q.wordBank.length ? q.wordBank : blanks;
    const placed = Array.isArray(answer) ? [...answer] : new Array(blanks.length).fill("");
    while (placed.length < blanks.length) placed.push("");

    // Consume 1 chip per placed token so duplicate tokens in wordBank behave accurately
    const usedChipIdx = new Set();
    placed.forEach((tok) => {
      if (!tok) return;
      const idx = wordBank.findIndex((w, i) => w === tok && !usedChipIdx.has(i));
      if (idx !== -1) usedChipIdx.add(idx);
    });

    const escapedTemplate = escapeHtml(q.codeTemplate || "");
    const renderedCode = escapedTemplate.replace(/\{\{(\d+)\}\}/g, (_, rawIdx) => {
      const i = Number(rawIdx);
      const tok = placed[i] || "";
      let slotCls = "q-blank-slot notranslate";
      if (tok) slotCls += " is-filled";
      if (isAnswered) {
        slotCls += String(tok).trim() === String(blanks[i] ?? "").trim() ? " correct" : " incorrect";
      }
      return `<button type="button" class="${slotCls}" translate="no" data-blank-idx="${i}" ${isAnswered ? "disabled" : ""}>${tok ? escapeHtml(tok) : "___"}</button>`;
    });

    const allFilled = placed.length === blanks.length && placed.every((v) => String(v || "").trim().length > 0);
    const anyFilled = placed.some((v) => String(v || "").trim().length > 0);

    return `
      <div class="q-drag-wrap" data-qtype-root="drag">
        <p class="muted-xs q-type-hint">${escapeHtml(tr("qtype.dragHint", "Drag or tap tokens to fill each blank. Tap a filled blank to remove it."))}</p>
        <pre class="code-block q-drag-code notranslate" translate="no"><code>${renderedCode}</code></pre>
        ${!isAnswered ? `
          <div class="q-chip-bank" role="group" aria-label="Answer tokens">
            ${wordBank.map((tok, ci) => `
              <button
                type="button"
                class="q-chip notranslate ${usedChipIdx.has(ci) ? "is-used" : ""}"
                translate="no"
                draggable="${usedChipIdx.has(ci) ? "false" : "true"}"
                data-chip-idx="${ci}"
                data-chip-val="${escapeHtml(tok)}"
                ${usedChipIdx.has(ci) ? "disabled" : ""}
              >${escapeHtml(tok)}</button>
            `).join("")}
          </div>
          <div class="q-drag-actions">
            <button type="button" class="btn btn-sm btn-outline q-clear-btn" ${anyFilled ? "" : "disabled"}>
              ${escapeHtml(tr("qtype.clearBlanks", "Clear"))}
            </button>
            ${immediateSubmit ? `
              <button type="button" class="btn btn-sm btn-primary q-submit-btn" ${allFilled ? "" : "disabled"}>
                ${escapeHtml(tr("qtype.checkAnswer", "Check Answer"))}
              </button>
            ` : ""}
          </div>
        ` : ""}
      </div>
    `;
  }

  if (type === "bug") {
    const lines = Array.isArray(q.codeLines) ? q.codeLines : [];
    const chosenLine = answer !== undefined && answer !== null ? Number(answer) : 0;
    const bugLine = Number(q.bugLine || 0);
    return `
      <div class="q-bug-wrap" data-qtype-root="bug">
        <p class="muted-xs q-type-hint">${escapeHtml(tr("qtype.bugHint", "Click the line that contains the bug or error."))}</p>
        <div class="q-bug-code notranslate" translate="no" role="group" aria-label="Code lines">
          ${lines.map((line, i) => {
            const ln = i + 1;
            let cls = "q-bug-line";
            if (isAnswered) {
              if (ln === bugLine) cls += " correct";
              else if (ln === chosenLine) cls += " incorrect";
            } else if (ln === chosenLine) {
              cls += " selected";
            }
            return `
              <button type="button" class="${cls}" data-bug-line="${ln}" ${isAnswered ? "disabled" : ""}>
                <span class="q-bug-lineno">${ln}</span>
                <span class="q-bug-text">${escapeHtml(line) || "&nbsp;"}</span>
              </button>
            `;
          }).join("")}
        </div>
      </div>
    `;
  }

  // Default: MCQ
  return `
    <div class="choices-list" data-qtype-root="mcq">
      ${(q.choices || []).map((choice, idx) => {
        let cls = "choice-btn";
        if (isAnswered) {
          if (idx === Number(q.answerIndex)) cls += " correct";
          else if (idx === Number(answer)) cls += " incorrect";
        } else if (answer !== undefined && Number(answer) === idx) {
          cls += " selected";
        }
        return `
          <button type="button" class="${cls}" data-choice-idx="${idx}" ${isAnswered ? "disabled" : ""}>
            <span class="choice-letter">${LETTERS[idx] || idx + 1}</span>
            <span class="choice-text">${renderMathText(choice)}</span>
          </button>
        `;
      }).join("")}
    </div>
  `;
}

export function bindQuestionInteractive(
  container,
  q,
  { answer, isAnswered = false, immediateSubmit = true, onChange, onSubmit } = {},
) {
  if (!container || !q || isAnswered) return;
  const type = getQuestionType(q);

  if (type === "mcq") {
    container.querySelectorAll("[data-choice-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.choiceIdx);
        if (immediateSubmit) onSubmit?.(idx);
        else onChange?.(idx, { redraw: true });
      });
    });
    return;
  }

  if (type === "bug") {
    container.querySelectorAll("[data-bug-line]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ln = Number(btn.dataset.bugLine);
        if (immediateSubmit) onSubmit?.(ln);
        else onChange?.(ln, { redraw: true });
      });
    });
    return;
  }

  if (type === "fill") {
    const input = container.querySelector(".q-fill-input");
    const submitBtn = container.querySelector(".q-submit-btn");
    if (!input) return;

    const commitSubmit = () => {
      const val = input.value.trim();
      if (!val) return;
      onSubmit?.(input.value);
    };

    input.addEventListener("input", () => {
      const hasVal = input.value.trim().length > 0;
      if (submitBtn) submitBtn.disabled = !hasVal;
      if (!immediateSubmit) {
        onChange?.(hasVal ? input.value : undefined, { redraw: false });
      }
    });

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && immediateSubmit) {
        e.preventDefault();
        commitSubmit();
      }
    });

    submitBtn?.addEventListener("click", commitSubmit);
    return;
  }

  if (type === "drag") {
    const blanks = Array.isArray(q.blanks) ? q.blanks : [];
    const wordBank = Array.isArray(q.wordBank) && q.wordBank.length ? q.wordBank : blanks;
    const placed = Array.isArray(answer) ? [...answer] : new Array(blanks.length).fill("");
    while (placed.length < blanks.length) placed.push("");

    let activeSlot = placed.findIndex((v) => !v);
    if (activeSlot === -1) activeSlot = 0;

    const slots = () => Array.from(container.querySelectorAll("[data-blank-idx]"));
    const chips = () => Array.from(container.querySelectorAll("[data-chip-idx]"));
    const clearBtn = container.querySelector(".q-clear-btn");
    const submitBtn = container.querySelector(".q-submit-btn");

    const syncUi = () => {
      const usedChipIdx = new Set();
      placed.forEach((tok) => {
        if (!tok) return;
        const idx = wordBank.findIndex((w, i) => w === tok && !usedChipIdx.has(i));
        if (idx !== -1) usedChipIdx.add(idx);
      });

      slots().forEach((slotEl) => {
        const bi = Number(slotEl.dataset.blankIdx);
        const tok = placed[bi] || "";
        slotEl.textContent = tok || "___";
        slotEl.classList.toggle("is-filled", Boolean(tok));
        slotEl.classList.toggle("is-target", bi === activeSlot && !tok);
      });

      chips().forEach((chipEl) => {
        const ci = Number(chipEl.dataset.chipIdx);
        const used = usedChipIdx.has(ci);
        chipEl.disabled = used;
        chipEl.draggable = !used;
        chipEl.classList.toggle("is-used", used);
      });

      const anyFilled = placed.some((v) => Boolean(v));
      const allFilled = placed.length === blanks.length && placed.every((v) => Boolean(v));
      if (clearBtn) clearBtn.disabled = !anyFilled;
      if (submitBtn) submitBtn.disabled = !allFilled;

      if (!immediateSubmit) {
        onChange?.(anyFilled ? [...placed] : undefined, { redraw: false });
      }
    };

    const placeToken = (slotIdx, tok) => {
      if (slotIdx < 0 || slotIdx >= blanks.length || !tok) return;
      placed[slotIdx] = tok;
      const nextEmpty = placed.findIndex((v) => !v);
      activeSlot = nextEmpty !== -1 ? nextEmpty : slotIdx;
      syncUi();
    };

    chips().forEach((chipEl) => {
      chipEl.addEventListener("click", () => {
        if (chipEl.disabled) return;
        const targetIdx = placed[activeSlot] ? placed.findIndex((v) => !v) : activeSlot;
        const idx = targetIdx !== -1 ? targetIdx : activeSlot;
        placeToken(idx, chipEl.dataset.chipVal || "");
      });

      chipEl.addEventListener("dragstart", (e) => {
        if (chipEl.disabled) return;
        e.dataTransfer?.setData("text/plain", chipEl.dataset.chipVal || "");
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      });
    });

    slots().forEach((slotEl) => {
      const bi = Number(slotEl.dataset.blankIdx);
      slotEl.addEventListener("click", () => {
        if (placed[bi]) {
          placed[bi] = "";
          activeSlot = bi;
          syncUi();
        } else {
          activeSlot = bi;
          syncUi();
        }
      });

      slotEl.addEventListener("dragover", (e) => {
        e.preventDefault();
        slotEl.classList.add("is-over");
      });
      slotEl.addEventListener("dragleave", () => {
        slotEl.classList.remove("is-over");
      });
      slotEl.addEventListener("drop", (e) => {
        e.preventDefault();
        slotEl.classList.remove("is-over");
        const tok = e.dataTransfer?.getData("text/plain");
        if (tok) placeToken(bi, tok);
      });
    });

    clearBtn?.addEventListener("click", () => {
      for (let i = 0; i < placed.length; i += 1) placed[i] = "";
      activeSlot = 0;
      syncUi();
    });

    submitBtn?.addEventListener("click", () => {
      if (placed.every((v) => Boolean(v))) {
        onSubmit?.([...placed]);
      }
    });

    syncUi();
  }
}
