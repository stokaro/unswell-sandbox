/**
 * The page.
 *
 * It owns the two modes -- editing and reading a report -- and the one rule
 * that keeps them honest: a report is only ever shown for the exact text it was
 * produced from. Any edit, any profile change, any format change returns the
 * page to editing, because a mark drawn at byte 412 of a string that no longer
 * exists is worse than no mark at all.
 *
 * There is no JavaScript implementation of any rule here, and there will not
 * be one. If the WebAssembly does not load, the page says so and stays
 * readable; it does not fall back to a second opinion that would drift from the
 * engine and quietly stop being the same answer the CLI gives.
 */

import { EngineStrip } from "./engine-strip.ts";
import { describeProfile, describeReport, profileDifference } from "./profiles.ts";
import type { FixResult, HostEvent, ProfilePolicy, Report, WorkerRequest } from "./protocol.ts";
import { ByteText, renderReport } from "./render.ts";
import { renderRail } from "./rail.ts";

type Format = "markdown" | "mdx" | "python";
type Profile = "technical" | "strict";

const SAMPLES: Record<Format, { flavored: string; revised: string; label: string }> = {
  markdown: {
    flavored: "samples/ai-flavored.md",
    revised: "samples/revised.md",
    label: "Load AI-flavored sample",
  },
  mdx: {
    flavored: "samples/correlate-messages.mdx",
    revised: "samples/revised.md",
    label: "Load AI-flavored MDX sample",
  },
  python: {
    flavored: "samples/retry_client.py",
    // There is one revision and it is prose. The Python sample's point is the
    // extraction boundary, not a second before-and-after, so the button loads
    // the same revision and the format switches with it.
    revised: "samples/revised.md",
    label: "Load AI-flavored retry_client.py",
  },
};

const element = <T extends HTMLElement>(id: string): T => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`the page is missing #${id}`);
  return found as T;
};

const input = element<HTMLTextAreaElement>("input");
const editView = element("edit");
const reportView = element("report");
const pane = element("pane");
const railBody = element("rail-body");
const railCount = element("rail-count");
// A browser can hold the page from before this line existed and fetch the
// script of today, so the script works without it.
const profileNote = document.getElementById("profile-note");
const wordcount = element("wordcount");
const analyzeButton = element<HTMLButtonElement>("analyze");
const sampleButton = element<HTMLButtonElement>("load-sample");
const revisionButton = element<HTMLButtonElement>("load-revision");
const clearButton = element<HTMLButtonElement>("clear");
const legendCode = element("legend-code");
const footerTag = element("footer-tag");
const strip = new EngineStrip(element("engine"));

let profile: Profile = "technical";
/** What each profile runs, as the engine announced it. Empty until it is ready. */
let policies: Record<string, ProfilePolicy> = {};
let format: Format = "markdown";
let engineReady = false;
let engineFailure = "";
let runId = 0;
let inFlight = 0;
/** What the analysis in flight was asked about. An answer to anything else is stale. */
let asked: { text: string; profile: Profile; format: Format } | null = null;
/** An analysis was wanted while another was in flight; it runs when that one answers. */
let queued = false;
/** The report on screen, and the exact text it describes. */
let current: { report: Report; source: ByteText } | null = null;
let activeFinding: string | null = null;
let marks = new Map<string, HTMLElement[]>();
let notes = new Map<string, HTMLElement>();
/**
 * The last fix, with the text it was asked about. The rail reports it for as
 * long as the box holds the text the fix produced, and that same condition is
 * what makes it undoable: any other text is not the one its numbers describe.
 */
let lastFix: { fix: FixResult; original: string } | null = null;

/* ---------------------------------------------------------------------------
 * The Worker
 * ------------------------------------------------------------------------ */

// dist/worker.js, resolved against dist/main.js. It is a separate esbuild
// entry point rather than an inlined blob: a blob: worker would need a CSP that
// allows blob: workers, and the Worker must inherit this page's policy so that
// 'wasm-unsafe-eval' reaches the module it compiles.
const worker = new Worker(new URL("worker.js", import.meta.url), { type: "module" });

function send(message: WorkerRequest): void {
  worker.postMessage(message);
}

worker.addEventListener("message", (event: MessageEvent<HostEvent>) => {
  const message = event.data;
  switch (message.type) {
    case "progress":
      strip.progress(message.phase, message.loaded, message.total);
      return;
    case "ready":
      engineReady = true;
      policies = message.info.policies ?? {};
      strip.ready(message.bootMs);
      footerTag.textContent =
        `unswell ${message.info.version} · ${message.info.rules.length} rules · ` +
        `${message.info.goVersion} · MIT · offline`;
      updateControls();
      return;
    case "report":
      if (message.runId !== inFlight) return;
      inFlight = 0;
      if (stale()) {
        // The text, the profile, or the format changed while this run was on
        // its way, so its answer describes something the page no longer holds.
        document.body.classList.remove("is-analyzing");
        strip.analyzed(message.report.durationMs);
        updateControls();
        runQueued();
        return;
      }
      queued = false;
      showReport(message.report);
      return;
    case "fixed":
      if (message.runId !== inFlight) return;
      inFlight = 0;
      applyFix(message.fix);
      runQueued();
      return;
    case "failed":
      if (message.runId !== inFlight) return;
      inFlight = 0;
      showRunFailure(message.message);
      runQueued();
      return;
    case "panic":
      // The engine is still running, but something in it faulted. Say so where
      // the visitor is looking rather than only in the console.
      showRunFailure(message.message);
      return;
    case "fatal":
      engineReady = false;
      engineFailure = message.message;
      strip.failed(message.message);
      updateControls();
      return;
  }
});

worker.addEventListener("error", (event) => {
  engineReady = false;
  engineFailure = event.message || "the Worker failed to start";
  strip.failed(engineFailure);
  updateControls();
});

strip.booting();
send({ type: "init", base: new URL(".", document.baseURI).href });

/* ---------------------------------------------------------------------------
 * Modes
 * ------------------------------------------------------------------------ */

function editing(): boolean {
  return current === null;
}

/** Drops any report and returns to the text. Called by every edit. */
function toEditing(): void {
  if (current === null) return;
  current = null;
  activeFinding = null;
  marks = new Map();
  notes = new Map();
  reportView.replaceChildren();
  reportView.hidden = true;
  editView.hidden = false;
  railBody.replaceChildren(emptyRail());
  railCount.textContent = `— · ${profile}`;
  updateControls();
}

function emptyRail(): HTMLElement {
  const empty = document.createElement("p");
  empty.className = "rail-empty";
  empty.textContent =
    "Nothing analyzed yet. Paste something, or load a sample, then press Analyze.";
  return empty;
}

function showReport(report: Report): void {
  const source = new ByteText(input.value);
  const rendered = renderReport(source, report);
  reportView.replaceChildren(rendered.root);
  marks = rendered.marks;
  reportView.hidden = false;
  editView.hidden = true;
  current = { report, source };

  // A fix is reported only beside the text it produced. Anything typed since
  // is a different text, and the line would describe a page that is gone.
  if (lastFix !== null && lastFix.fix.text !== input.value) lastFix = null;
  const fixNote = lastFix === null
    ? null
    : { fix: lastFix.fix, undoable: lastFix.fix.changed && lastFix.original !== input.value };
  notes = renderRail(railBody, report, fixNote, profileDifference(policies, report.profile), source).notes;
  railCount.textContent = `${report.findings.length} · ${report.profile}`;
  strip.analyzed(report.durationMs);
  document.body.classList.remove("is-analyzing");
  pane.scrollTop = 0;
  updateControls();
}

/**
 * Takes the answer to a fix.
 *
 * The fixed text replaces the text in the box and is analyzed at once, so the
 * report on screen is always a report of what the box holds. A fix that
 * replaced nothing leaves the text alone and only says so.
 */
function applyFix(fix: FixResult): void {
  document.body.classList.remove("is-analyzing");
  const original = input.value;
  lastFix = { fix, original };
  if (!fix.changed) {
    strip.analyzed(fix.durationMs);
    if (current !== null) showReport(current.report);
    else updateControls();
    return;
  }
  input.value = fix.text;
  toEditing();
  analyze();
}

/** Puts back the text the last fix was asked about, and analyzes it. */
function undoFix(): void {
  if (lastFix === null || inFlight !== 0) return;
  input.value = lastFix.original;
  lastFix = null;
  toEditing();
  analyze();
}

/** Asks the engine for the replacements `unswell fix` makes on the analyzed text. */
function requestFix(includeLow: boolean): void {
  if (!engineReady || inFlight !== 0 || current === null) return;
  inFlight = ++runId;
  document.body.classList.add("is-analyzing");
  strip.analyzing();
  send({ type: "fix", runId: inFlight, text: current.source.text, profile, format, includeLow });
}

function showRunFailure(message: string): void {
  document.body.classList.remove("is-analyzing");
  const failure = document.createElement("div");
  failure.className = "rail-error";
  failure.textContent = message === "canceled" ? "That analysis was canceled." : message;
  railBody.replaceChildren(failure);
  railCount.textContent = `— · ${profile}`;
  strip.analyzed(0);
  updateControls();
}

/* ---------------------------------------------------------------------------
 * Controls
 * ------------------------------------------------------------------------ */

function updateControls(): void {
  const hasText = input.value.trim() !== "";
  analyzeButton.replaceChildren();
  if (editing()) {
    analyzeButton.append(document.createTextNode("Analyze "));
    const key = document.createElement("kbd");
    key.textContent = "↵";
    analyzeButton.append(key);
    analyzeButton.disabled = !engineReady || !hasText || inFlight !== 0;
  } else {
    analyzeButton.textContent = "Edit text";
    analyzeButton.disabled = false;
  }
  if (!engineReady && engineFailure !== "") {
    analyzeButton.title = engineFailure;
  } else {
    analyzeButton.removeAttribute("title");
  }
  clearButton.disabled = !hasText;
  describeSelectedProfile();
  sampleButton.textContent = SAMPLES[format].label;
  legendCode.hidden = format === "markdown";
  countWords();
}

/**
 * Says under the toolbar what the selected profile runs, and, beside a report,
 * how many of its findings the other profile would not have reported.
 */
function describeSelectedProfile(): void {
  if (profileNote === null) return;
  const parts = [describeProfile(policies, profile)];
  if (current !== null && current.report.profile === profile) {
    parts.push(describeReport(profileDifference(policies, profile), current.report.findings));
  }
  profileNote.textContent = parts.filter((part) => part !== "").join(" ");
}

function countWords(): void {
  const words = input.value.trim() === "" ? 0 : input.value.trim().split(/\s+/).length;
  wordcount.textContent = `${words} word${words === 1 ? "" : "s"}`;
}

function segmented(id: string, onPick: (value: string) => void): void {
  const group = element(id);
  group.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-value]");
    if (!button || button.getAttribute("aria-pressed") === "true") return;
    for (const other of group.querySelectorAll("button[data-value]")) {
      other.setAttribute("aria-pressed", String(other === button));
    }
    onPick(button.dataset.value!);
  });
}

segmented("profile-control", (value) => {
  profile = value as Profile;
  // A report produced under one profile does not describe the other. The page
  // asks for the same text again under the new profile, so the difference
  // between the two shows at once and not after a second press.
  const wanted = current !== null || inFlight !== 0;
  toEditing();
  updateControls();
  if (wanted) analyze();
});

segmented("format-control", (value) => {
  format = value as Format;
  document.body.dataset.format = format;
  toEditing();
  updateControls();
});

analyzeButton.addEventListener("click", () => {
  if (editing()) analyze();
  else toEditing();
});

clearButton.addEventListener("click", () => {
  input.value = "";
  toEditing();
  updateControls();
  input.focus();
});

sampleButton.addEventListener("click", () => void loadSample(SAMPLES[format].flavored));
revisionButton.addEventListener("click", () => {
  // The revision is prose. Loading it while the page is in Python mode would
  // analyze Markdown as Python and find nothing, so the mode follows the text.
  if (format === "python") {
    format = "markdown";
    document.body.dataset.format = format;
    for (const button of element("format-control").querySelectorAll<HTMLElement>("button")) {
      button.setAttribute("aria-pressed", String(button.dataset.value === "markdown"));
    }
  }
  void loadSample(SAMPLES.markdown.revised);
});

async function loadSample(path: string): Promise<void> {
  try {
    const response = await fetch(new URL(path, document.baseURI).href);
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    input.value = await response.text();
  } catch (err) {
    showRunFailure(`could not load ${path}: ${String(err)}`);
    return;
  }
  toEditing();
  updateControls();
  input.focus();
  input.setSelectionRange(0, 0);
  if (engineReady) analyze();
}

/** Reports whether the answer in hand was asked about something the page has since changed. */
function stale(): boolean {
  return asked === null || asked.text !== input.value || asked.profile !== profile || asked.format !== format;
}

/** Runs the analysis that was wanted while another one was in flight. */
function runQueued(): void {
  if (!queued) return;
  queued = false;
  analyze();
}

function analyze(): void {
  if (!engineReady) return;
  if (inFlight !== 0) {
    queued = true;
    return;
  }
  const text = input.value;
  if (text.trim() === "") return;
  asked = { text, profile, format };
  inFlight = ++runId;
  document.body.classList.add("is-analyzing");
  strip.analyzing();
  updateControls();
  send({ type: "analyze", runId: inFlight, text, profile, format });
}

input.addEventListener("input", () => {
  if (!editing()) toEditing();
  updateControls();
});

/* ---------------------------------------------------------------------------
 * Keyboard
 * ------------------------------------------------------------------------ */

document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
    event.preventDefault();
    if (editing()) analyze();
    else toEditing();
    return;
  }
  if (event.key === "Escape" && activeFinding !== null) {
    focusFinding(null);
  }
});

/* ---------------------------------------------------------------------------
 * Marks and notes point at each other
 * ------------------------------------------------------------------------ */

/**
 * Makes one finding the active one, everywhere.
 *
 * Scrolling is asked for by the caller, not by this function, because only
 * some of the ways to reach a finding should move the page. A pointer moving
 * across the report highlights what it passes and leaves the scroll position
 * alone; a click, a key press, or focus arriving by keyboard brings the
 * counterpart into view. It is idempotent, so a hover that follows a click
 * does not fight it.
 */
function focusFinding(id: string | null, scroll: "mark" | "note" | "none" = "none"): void {
  if (activeFinding !== id) {
    if (activeFinding !== null) {
      for (const mark of marks.get(activeFinding) ?? []) mark.classList.remove("is-active");
      notes.get(activeFinding)?.classList.remove("is-active");
    }
    activeFinding = id;
    if (id !== null) {
      for (const mark of marks.get(id) ?? []) mark.classList.add("is-active");
      notes.get(id)?.classList.add("is-active");
    }
  }
  if (id === null || scroll === "none") return;

  // The scroll is not conditional on the finding having changed. A pointer
  // resting on a finding has already made it active, and the click that
  // follows still has to move the counterpart into view.
  const target = scroll === "mark" ? (marks.get(id) ?? [])[0] : notes.get(id);
  target?.scrollIntoView({ block: "nearest", behavior: motion() });
}

function motion(): ScrollBehavior {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}

function findingAt(target: EventTarget | null): string | null {
  const element = (target as HTMLElement | null)?.closest<HTMLElement>("[data-finding]");
  return element?.dataset.finding ?? null;
}

reportView.addEventListener("pointerover", (event) => focusFinding(findingAt(event.target)));
reportView.addEventListener("click", (event) => focusFinding(findingAt(event.target), "note"));
reportView.addEventListener("focusin", (event) => focusFinding(findingAt(event.target), "note"));
reportView.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const id = findingAt(event.target);
  if (id === null) return;
  event.preventDefault();
  focusFinding(id, "note");
});

railBody.addEventListener("pointerover", (event) => focusFinding(findingAt(event.target)));
railBody.addEventListener("click", (event) => {
  const action = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-action]")?.dataset.action;
  if (action === "fix") return requestFix(false);
  if (action === "fix-low") return requestFix(true);
  if (action === "undo-fix") return undoFix();
  focusFinding(findingAt(event.target), "mark");
});
railBody.addEventListener("focusin", (event) => focusFinding(findingAt(event.target), "mark"));

/* ---------------------------------------------------------------------------
 * Start
 * ------------------------------------------------------------------------ */

document.body.dataset.format = format;
updateControls();
