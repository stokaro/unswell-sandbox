// Drives the real page in headless Chrome and asserts by reading the DOM.
//
// The node suites in test/ prove the engine and the contract; nothing there
// opens a browser, so nothing there can tell whether the page is wired to the
// engine at all. This one loads index.html, waits for the runtime, clicks the
// controls a visitor clicks, and checks what the page actually rendered.
//
//   node web/scripts/ui-probe.mjs --base http://127.0.0.1:8790/ [--shots DIR]
//
// It needs `make serve` in another shell, and Chrome on the PATH or in $CHROME.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";

const CHROME =
  process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = Number(process.env.CDP_PORT ?? 9455);

function arg(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1];
}

const base = arg("base", "http://127.0.0.1:8790/");
const shots = arg("shots", null);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    `--remote-debugging-port=${PORT}`,
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "--window-size=1560,1100",
    `--user-data-dir=/tmp/unswell-ui-probe-${PORT}`,
    "about:blank",
  ],
  { stdio: "ignore" },
);

const getJSON = (path) =>
  new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port: PORT, path }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(err);
          }
        });
      })
      .on("error", reject);
  });

async function connect() {
  for (let i = 0; i < 80; i++) {
    try {
      const page = (await getJSON("/json/list")).find((t) => t.type === "page");
      if (page) return page;
    } catch {
      // Chrome has not opened the port yet.
    }
    await sleep(250);
  }
  throw new Error("Chrome never answered on the DevTools port");
}

const checks = [];
function check(ok, name, detail = "") {
  checks.push({ ok, name, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
}

async function main() {
  const target = await connect();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const logs = [];

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      pending.set(n, { resolve, reject });
      ws.send(JSON.stringify({ id: n, method, params }));
    });

  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) {
      const { resolve, reject } = pending.get(d.id);
      pending.delete(d.id);
      if (d.error) reject(new Error(d.error.message));
      else resolve(d.result);
      return;
    }
    if (d.method === "Runtime.consoleAPICalled") {
      logs.push(
        `[${d.params.type}] ` +
          d.params.args.map((a) => a.value ?? a.description ?? a.type).join(" "),
      );
    }
    if (d.method === "Runtime.exceptionThrown") {
      logs.push(
        `[exception] ${d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text}`,
      );
    }
  };

  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  await send("Runtime.enable");
  await send("Page.enable");
  // The profile directory outlives a run, and so does its HTTP cache. A page
  // kept from an earlier run beside the script of this one is not the site
  // under test.
  await send("Network.enable");
  await send("Network.setCacheDisabled", { cacheDisabled: true });

  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    }
    return r.result?.value;
  };

  await send("Page.navigate", { url: `${base}index.html` });
  await sleep(600);

  /* ---------- The page is meaningful before the runtime loads ---------- */

  check(
    (await evaluate('document.querySelector("h1").textContent.trim()')) ===
      "Paste a paragraph. Watch the residue surface.",
    "the headline is in the HTML, not painted by script",
  );
  check(
    (await evaluate('document.getElementById("input") !== null')) === true,
    "the editor exists before any WebAssembly arrives",
  );

  /* ---------- The runtime boots ---------- */

  const until = Date.now() + 180_000;
  let state = "";
  for (;;) {
    state = await evaluate('document.getElementById("engine")?.dataset.state');
    if (state === "ready" || state === "failed" || Date.now() > until) break;
    await sleep(400);
  }
  const detail = await evaluate('document.getElementById("engine-detail").textContent');
  check(state === "ready", "the engine reaches ready", `state=${state} detail=${detail}`);
  check(
    /ready in \d+ ms · offline/.test(detail),
    "the engine strip reports a measured boot time",
    detail,
  );
  const manifestResponse = await fetch(new URL("vendor/unswell/manifest.json", base));
  if (!manifestResponse.ok) throw new Error(`manifest: HTTP ${manifestResponse.status}`);
  const manifest = await manifestResponse.json();
  const expectedFooter = `unswell ${manifest.unswellVersion} · ${manifest.rules.length} rules · ${manifest.goVersion} · MIT · offline`;
  check(
    (await evaluate('document.getElementById("footer-tag").textContent')) === expectedFooter,
    "the footer states the build that is actually running",
    await evaluate('document.getElementById("footer-tag").textContent'),
  );

  /* ---------- Loading a sample analyzes it ---------- */

  await runAndWaitForReport(evaluate, 'document.getElementById("load-sample").click()');

  const report = await evaluate(`JSON.stringify({
    marks: document.querySelectorAll("#report .mark").length,
    notes: document.querySelectorAll(".note").length,
    paras: document.querySelectorAll(".para").length,
    gate: document.querySelector(".stat-value").textContent,
    index: document.querySelectorAll(".stat-value")[1].textContent,
    count: document.getElementById("rail-count").textContent,
    button: document.getElementById("analyze").textContent,
    firstNote: document.querySelector(".note-rule")?.textContent ?? "",
    firstMeta: document.querySelector(".note-meta")?.textContent ?? "",
    bands: [...document.querySelectorAll(".para")].map(p => p.dataset.band),
    stretch: document.querySelectorAll("#report .mark.is-stretch").length,
    indices: [...document.querySelectorAll(".mark-index")].map(s => s.textContent),
  })`);
  const r = JSON.parse(report);

  check(r.marks > 0, "the AI-flavored sample is marked in the document", `${r.marks} mark element(s)`);
  check(r.notes >= 12, "every finding has a note in the rail", `${r.notes} note(s)`);
  check(r.paras >= 5, "the document is segmented into paragraphs", `${r.paras} paragraph(s)`);
  check(r.gate === "FAIL", "the gate card reports the engine's decision", r.gate);
  check(/\d+(\.\d)? \/ 100/.test(r.index), "the highest-score card shows a score out of 100", r.index);
  check(/^\d+ · technical$/.test(r.count), "the rail header counts the findings", r.count);
  check(r.button.trim() === "Edit text", "the primary action becomes Edit text", r.button);
  check(r.firstNote.includes("."), "a note names its rule", r.firstNote);
  check(
    /(forbid|warning|info).*pts/.test(r.firstMeta),
    "a note's meta line carries the severity and the points",
    r.firstMeta,
  );
  check(
    r.bands.some((b) => b === "high" || b === "mid"),
    "at least one paragraph is banded above green",
    r.bands.join(","),
  );
  check(r.stretch > 0, "a stretch finding is underlined rather than filled", `${r.stretch}`);
  check(
    r.indices.length > 0 && r.indices.every((i) => /^\d+$/.test(i)),
    "every mark carries a superscript index",
    r.indices.join(","),
  );

  /* ---------- Hovering a note focuses its mark, and the other way ---------- */

  const linked = await evaluate(`(() => {
    const note = document.querySelector(".note");
    note.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    const id = note.dataset.finding;
    const mark = document.querySelector('#report .mark[data-finding="' + id + '"]');
    return JSON.stringify({
      noteActive: note.classList.contains("is-active"),
      markActive: mark ? mark.classList.contains("is-active") : null,
    });
  })()`);
  const link = JSON.parse(linked);
  check(link.noteActive === true, "hovering a note activates it");
  check(link.markActive === true, "hovering a note activates its mark in the document");

  /* ---------- Hovering never moves the page; clicking does ---------- */

  // A pointer crossing the rail on its way somewhere else must not throw the
  // reader's place away. Only a deliberate click scrolls. The scrollers are the
  // document pane and the rail body, not the elements the findings sit in.
  const scrolling = await evaluate(`(() => {
    const pane = document.querySelector(".pane");
    const rail = document.getElementById("rail-body");
    const notes = [...document.querySelectorAll(".note")];
    const marks = [...document.querySelectorAll("#report .mark")];
    const lastMark = marks[marks.length - 1];
    const note = document.querySelector('.note[data-finding="' + lastMark.dataset.finding + '"]');
    pane.scrollTop = 0;
    rail.scrollTop = 0;
    note.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    return JSON.stringify({
      notes: notes.length,
      paneScrollable: pane.scrollHeight > pane.clientHeight,
      finding: lastMark.dataset.finding,
    });
  })()`);
  const scroll = JSON.parse(scrolling);

  // The scroll is smooth unless the visitor asked otherwise, so it lands a few
  // frames after the event rather than during it. Both readings wait, or the
  // hover reading would report zero whatever the page does.
  await sleep(700);
  scroll.hovered = Number(await evaluate('String(document.querySelector(".pane").scrollTop)'));
  await evaluate(
    `document.querySelector('.note[data-finding="${scroll.finding}"]')` +
      `.dispatchEvent(new MouseEvent("click", { bubbles: true }))`,
  );
  await sleep(700);
  scroll.clicked = Number(await evaluate('String(document.querySelector(".pane").scrollTop)'));
  check(
    scroll.notes > 1 && scroll.paneScrollable,
    "the sample is long enough for the document pane to scroll",
    `${scroll.notes} note(s), scrollable=${scroll.paneScrollable}`,
  );
  check(
    scroll.hovered === 0,
    "hovering a note leaves the document pane where it was",
    `scrollTop=${scroll.hovered}`,
  );
  check(
    scroll.clicked > 0,
    "clicking a note brings its mark into view",
    `scrollTop=${scroll.clicked}`,
  );

  /* ---------- The origin channel reaches the page ---------- */

  // The pack abstains outside 25 to 89 words, which is most paragraphs, so the
  // check is that the channel runs at all and labels what it produces.
  const origin = await evaluate(`(() => {
    const badges = [...document.querySelectorAll(".para-origin")];
    const paras = document.querySelectorAll(".para").length;
    return JSON.stringify({
      paras,
      badges: badges.length,
      texts: badges.map(b => b.textContent),
      titled: badges.every(b => (b.title || "").includes("not a quality judgment")),
      levels: [...new Set(badges.map(b => b.dataset.level))],
      notice: document.querySelectorAll(".note-origin").length,
    });
  })()`);
  const o = JSON.parse(origin);
  check(o.badges > 0, "the origin channel estimates at least one paragraph",
    `${o.badges} of ${o.paras} paragraph(s)`);
  check(o.texts.every(t => /^\d+%$/.test(t)), "each estimate reads as a percentage",
    o.texts.join(","));
  check(o.titled, "each estimate says it is not a quality judgment");
  check(o.levels.every(l => l === "high" || l === "low"), "each estimate carries a level",
    o.levels.join(","));
  check(o.notice === 0, "a run that estimates does not also claim the channel is unavailable",
    `${o.notice} notice(s)`);
  console.log(`      AI-flavored sample origin: ${o.texts.join(", ") || "none in band"}`);

  /* ---------- The AI-sounding index, its marks, and the fix ---------- */

  // The numbers and the words are compared with the published CLI in
  // test/ai-sounding.mjs. Here the question is whether the page shows them,
  // and whether the button puts the CLI's fixed text into the box.
  const sampleText = await (await fetch(new URL("samples/ai-flavored.md", base))).text();
  const cliFixed = readFileSync(
    new URL("../../test/fixtures/cli-pin/ai-flavored.fixed.md", import.meta.url), "utf8");
  const indexState = `JSON.stringify({
    level: document.querySelector(".index-card")?.dataset.level ?? "",
    value: document.querySelector(".index-value")?.textContent ?? "",
    details: [...document.querySelectorAll(".index-detail")].map(e => e.textContent),
    readings: document.querySelector(".index-readings")?.textContent ?? "",
    stretches: document.querySelectorAll("#report .mark-ai.is-stretch").length,
    about: document.querySelector(".index-about")?.textContent ?? "",
    button: document.querySelector('[data-action="fix"]')?.textContent ?? "",
    undo: document.querySelector('[data-action="undo-fix"]') !== null,
    fixNote: document.querySelector(".note-fix")?.textContent ?? "",
    // One mark can be drawn in two pieces, on both sides of a paragraph's start.
    marks: Object.values([...document.querySelectorAll("#report .mark-ai")].reduce((by, e) => {
      (by[e.dataset.finding] ??= []).push(e.textContent);
      return by;
    }, {})).map(pieces => pieces.join("")),
    notes: [...document.querySelectorAll(".note-ai .note-ai-text")].map(e => e.textContent),
    places: [...document.querySelectorAll(".note-ai .note-rule")].map(e => e.textContent),
    section: [...document.querySelectorAll(".rail-section")].find(el => el.textContent.startsWith("Marks of the index"))?.textContent ?? "",
    numbered: document.querySelectorAll("#report .mark-ai > .mark-index").length,
    text: document.getElementById("input").value,
  })`;
  const marked = JSON.parse(await evaluate(indexState));
  check(marked.level === "high", "the AI-flavored sample has a high AI-sounding index", marked.level);
  check(/^\d+ \/ 100$/.test(marked.value), "the index card shows a number out of 100", marked.value);
  check(/^marks \d+ · rhythm \d+ · wording \d+$/.test(marked.readings), "the index card shows its three readings", marked.readings);
  check(/^\d+ prose words: .*em dashes.*stock words/.test(marked.details[0] ?? ""),
    "the index card counts the marks in the CLI's words", marked.details[0]);
  check(marked.about.includes("not a probability"),
    "the index card says it is not a probability", marked.about);
  check(/^Fix \d+ marks$/.test(marked.button), "the index card offers the fix", marked.button);
  check(["—", "→", "✨", "🚀", "**Retries:**", "landscape"].every((m) => marked.marks.includes(m)),
    "every kind of mark of the index is drawn in the document", marked.marks.join(" "));
  check(marked.numbered === 0, "a mark of the index carries no finding number");
  check(marked.notes.length === marked.marks.length && marked.notes.length > 0,
    "every mark of the index has its line in the rail",
    `${marked.notes.length} line(s), ${marked.marks.length} mark(s)`);
  check([
    "em dash; write a comma",
    "em dash; write a colon",
    "em dash; write a period and start the next word with a capital letter",
    'arrow; write "->"',
    "emoji in a heading; remove it",
    'stock word "landscape"; say what the thing does, or drop the word',
  ].every((n) => marked.notes.includes(n)), "each line says what the CLI says to do at the mark");
  check(marked.places.every((place) => /^\d+:\d+$/.test(place)),
    "each line names the line and column of its mark");
  check(marked.section === `Marks of the index · ${marked.marks.length}`,
    "the rail counts the marks of the index", marked.section);

  const wordingLinked = await evaluate(`(() => {
    const prompt = document.querySelector('.note-prompt[data-finding="wording-0"]');
    if (!prompt) return false;
    prompt.click();
    return !!document.querySelector('#report .mark-prompt.is-active[data-finding="wording-0"]');
  })()`);
  check(wordingLinked, "a wording prompt selects the associated phrase in the text");

  const aiLink = JSON.parse(await evaluate(`(() => {
    const note = document.querySelector(".note-ai");
    note.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    const mark = document.querySelector('#report .mark[data-finding="' + note.dataset.finding + '"]');
    return JSON.stringify({
      note: note.classList.contains("is-active"),
      mark: mark ? mark.classList.contains("is-active") : null,
    });
  })()`));
  check(aiLink.note === true && aiLink.mark === true,
    "hovering a line of the index activates its mark in the document");

  await runAndWaitForReport(evaluate, `document.querySelector('[data-action="fix"]').click()`);
  const fixed = JSON.parse(await evaluate(indexState));
  check(fixed.text === cliFixed, "the fix puts the text of unswell fix into the box");
  check(["—", "→", "✨", "🚀", "**"].every((m) => !fixed.text.includes(m)),
    "the fixed text has none of the replaced marks");
  const summary = /^unswell fix AI-sounding index (\d+) -> (\d+); removed .*\. Left for you: 7 stock words[,.]/
    .exec(fixed.fixNote);
  check(summary !== null, "the rail reports the fix in the line of unswell fix", fixed.fixNote.slice(0, 160));
  check(summary !== null && `${summary[1]} / 100` === marked.value && `${summary[2]} / 100` === fixed.value,
    "the line names the index before and the index now on screen", `${marked.value} then ${fixed.value}`);
  check(Number.parseInt(fixed.value, 10) < Number.parseInt(marked.value, 10),
    "the index is lower after the fix", `${marked.value} then ${fixed.value}`);
  check(fixed.fixNote.includes("A replacement is mechanical."),
    "the rail repeats the caution of unswell fix");
  check(fixed.button === "" && fixed.undo === true,
    "with nothing left to replace the fix is gone and the undo is offered");
  check(fixed.notes.filter((n) => n.startsWith("stock word ")).length === 7 &&
    fixed.notes.every((n) => n.startsWith("stock word ") || / in a row/.test(n)),
    "the marks that remain are the stock words and the runs of sentences", fixed.notes.length + " line(s)");

  await runAndWaitForReport(evaluate, `document.querySelector('[data-action="undo-fix"]').click()`);
  const undone = JSON.parse(await evaluate(indexState));
  check(undone.text === sampleText, "undoing the fix puts the original text back");
  check(undone.value === marked.value && undone.fixNote === "" && /^Fix \d+ marks$/.test(undone.button),
    "after the undo the page reports the original text again", undone.value);

  /* ---------- A page without the marks is read by its rhythm ---------- */

  await runAndWaitForReport(evaluate, `(() => {
    document.getElementById("clear").click();
    const input = document.getElementById("input");
    const sentence = "The server reads the request and sends the response to the client. ";
    input.value = ["# Client", "", sentence.repeat(16).trim(), ""].join(String.fromCharCode(10));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("analyze").click();
  })()`);
  const even = JSON.parse(await evaluate(indexState));
  const evenReadings = /^marks (\d+) · rhythm (\d+) · wording (\d+)$/.exec(even.readings);
  check(even.level === "high" && evenReadings !== null && Number(evenReadings[1]) < 40 && Number(evenReadings[2]) >= 70,
    "a page of even sentences is high by its rhythm and low by its marks", even.readings);
  check(even.stretches > 0 && even.notes.some((n) => /^16 plain sentences in a row; /.test(n)),
    "the run is underlined in the document and listed with its remedy", `${even.stretches} piece(s)`);
  check(even.button === "" && (await evaluate(`document.querySelector('[data-action="fix-low"]') === null`)) === true,
    "a page with nothing to replace offers no fix");
  check(even.details.some((d) => d.startsWith("A run of sentences has no replacement")),
    "the card says that a run has no mechanical replacement");

  /* ---------- An unavailable channel says why ---------- */

  // A missing badge cannot distinguish "the model abstained here" from "the
  // model could not run at all". Short prose produces the second, and the rail
  // has to put it in words rather than leaving the strip blank.
  await runAndWaitForReport(evaluate, `(() => {
    document.getElementById("clear").click();
    const input = document.getElementById("input");
    input.value = ["# Title", "", "Short line here.", ""].join(String.fromCharCode(10));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("analyze").click();
  })()`);
  const silent = JSON.parse(await evaluate(`(() => {
    const notice = document.querySelector(".note-origin");
    return JSON.stringify({
      shown: Boolean(notice),
      status: notice?.querySelector("strong")?.textContent ?? "",
      text: notice?.textContent ?? "",
      badges: document.querySelectorAll(".para-origin").length,
      indexLevel: document.querySelector(".index-card")?.dataset.level ?? "",
      indexText: document.querySelector(".index-card")?.textContent ?? "",
    });
  })()`));
  check(silent.indexLevel === "none" && /prose words\. The index covers a Markdown or MDX page of 150/.test(silent.indexText),
    "a page too short for the index says so", silent.indexText.slice(0, 120));
  check(silent.shown, "the rail says why the origin channel produced nothing");
  check(silent.badges === 0, "no estimate is drawn while the channel is unavailable",
    `${silent.badges} badge(s)`);
  check(/[a-z]\.$/.test(silent.text.trim()),
    "the reason reads as a sentence", silent.text.trim().slice(-60));
  console.log(`      unavailable status: ${silent.status}`);

  /* ---------- The revision is clean ---------- */

  await runAndWaitForReport(evaluate, 'document.getElementById("load-revision").click()');
  const revised = JSON.parse(await evaluate(`JSON.stringify(
    [...document.querySelectorAll(".para-origin")].map(b => b.textContent))`));
  console.log(`      revision origin: ${revised.join(", ") || "none in band"}`);
  const clean = await evaluate(`JSON.stringify({
    marks: document.querySelectorAll("#report .mark").length,
    gate: document.querySelector(".stat-value").textContent,
    clean: document.querySelector(".note-clean") !== null,
    count: document.getElementById("rail-count").textContent,
    indexLevel: document.querySelector(".index-card")?.dataset.level ?? "",
    wordingMarks: document.querySelectorAll('#report .mark-prompt[data-finding^="wording-"]').length,
    indexMarks: document.querySelectorAll("#report .mark-ai, .note-ai").length,
    fix: document.querySelector('[data-action="fix"], [data-action="fix-low"]') !== null,
  })`);
  const c = JSON.parse(clean);
  check(c.indexLevel === "high" && c.wordingMarks > 0 && c.indexMarks === 0 && c.fix === false,
    "the revision has high wording, no counted marks and nothing to fix",
    `level=${c.indexLevel} marks=${c.indexMarks} fix=${c.fix}`);
  check(c.marks === c.wordingMarks, "only advisory wording highlights remain", `${c.marks}`);
  check(c.gate === "PASS", "the revision passes the gate", c.gate);
  check(c.clean === true, "the rail says so in words rather than showing an empty list");
  check(c.count.startsWith("0 · "), "the rail header counts zero", c.count);

  /* ---------- MDX mode excludes imports and component syntax ---------- */

  await evaluate('document.querySelector(\'#format-control button[data-value="mdx"]\').click()');
  check((await evaluate("document.body.dataset.format")) === "mdx",
    "the format control selects MDX");
  check((await evaluate('document.getElementById("load-sample").textContent')) ===
    "Load AI-flavored MDX sample", "the sample button names the MDX sample");
  check((await evaluate('document.getElementById("legend-code").hidden')) === false,
    "MDX mode shows the excluded-code legend");
  await runAndWaitForReport(evaluate, 'document.getElementById("load-sample").click()');
  const mdx = JSON.parse(await evaluate(`JSON.stringify({
    rules: [...document.querySelectorAll(".note-rule")].map(e => e.textContent),
    dim: [...document.querySelectorAll("#report .code-dim")].map(e => e.textContent).join(""),
    marks: [...document.querySelectorAll("#report .mark")].map(e => e.textContent).join(""),
    font: getComputedStyle(document.getElementById("report")).fontFamily,
  })`));
  check(mdx.rules.length === 1 && mdx.rules[0] === "filler.announced-importance",
    "the MDX sample is marked in its prose and not in its code", mdx.rules.join(","));
  check(mdx.dim.includes("import TracePreview") && mdx.dim.includes("<TracePreview"),
    "MDX imports and JSX syntax are dimmed");
  check(mdx.font.includes("Crimson Pro"), "MDX retains the prose font", mdx.font);
  check(/prose words\. The index covers a Markdown or MDX page of 150/.test(
    await evaluate('document.querySelector(".index-card")?.textContent ?? ""')),
    "a short MDX page says how many prose words the index needs");

  // The purpose diagnosis comes from a rule that ships off; strict keeps it.
  // Picking the other profile analyzes the same text again without a press.
  await runAndWaitForReport(evaluate,
    'document.querySelector(\'#profile-control button[data-value="strict"]\').click()');
  const strictMdx = JSON.parse(await evaluate(`JSON.stringify({
    rules: [...document.querySelectorAll(".note-rule")].map(e => e.textContent),
    marks: [...document.querySelectorAll("#report .mark")].map(e => e.textContent).join(""),
    count: document.getElementById("rail-count").textContent,
    tags: [...document.querySelectorAll(".note")].filter(n => n.querySelector(".note-profile"))
      .map(n => n.querySelector(".note-rule").textContent + ": " + n.querySelector(".note-profile").textContent),
    note: document.getElementById("profile-note").textContent,
  })`));
  check(/^\d+ · strict$/.test(strictMdx.count), "picking strict analyzes the text again under strict", strictMdx.count);
  check(strictMdx.rules.includes("filler.instruction-scaffolding"),
    "the strict profile delivers the complete purpose diagnosis", strictMdx.rules.join(","));
  check(strictMdx.tags.includes("filler.instruction-scaffolding: only in strict"),
    "a finding of a rule that technical leaves off says so on its card", strictMdx.tags.join(" | "));
  check(/^strict: \d+ rules, \d+ of them fails? the gate on one match\. .*technical has \d+ rules? fewer.*findings here (is|are) absent in technical\.$/
    .test(strictMdx.note),
    "the line under the toolbar says what strict runs and how many findings it added", strictMdx.note);
  check(strictMdx.marks.includes("café messages") && strictMdx.marks.includes("tracing purposes"),
    "the MDX source mark retains both clauses and Unicode text");
  await runAndWaitForReport(evaluate,
    'document.querySelector(\'#profile-control button[data-value="technical"]\').click()');
  const backToTechnical = JSON.parse(await evaluate(`JSON.stringify({
    count: document.getElementById("rail-count").textContent,
    tags: document.querySelectorAll(".note-profile").length,
    note: document.getElementById("profile-note").textContent,
  })`));
  check(/^\d+ · technical$/.test(backToTechnical.count) && backToTechnical.tags === 0,
    "picking technical analyzes again and no card carries a profile tag", JSON.stringify(backToTechnical));
  check(/^technical: \d+ rules, \d+ of them fails? the gate on one match\. .*strict adds \d+ rules?/.test(backToTechnical.note),
    "the line under the toolbar says what technical runs and what strict adds", backToTechnical.note);

  /* ---------- Python mode dims the code ---------- */

  await evaluate(
    'document.querySelector(\'#format-control button[data-value="python"]\').click()',
  );
  check(
    (await evaluate("document.body.dataset.format")) === "python",
    "the format control switches the page into Python mode",
  );
  check(
    (await evaluate('document.getElementById("load-sample").textContent')) ===
      "Load AI-flavored retry_client.py",
    "the sample button renames itself in Python mode",
  );
  check(
    (await evaluate('document.getElementById("legend-code").hidden')) === false,
    "the legend gains its code line in Python mode",
  );

  await runAndWaitForReport(evaluate, 'document.getElementById("load-sample").click()');
  const python = await evaluate(`JSON.stringify({
    marks: document.querySelectorAll("#report .mark").length,
    dim: document.querySelectorAll("#report .code-dim").length,
    dimText: [...document.querySelectorAll("#report .code-dim")].map(e => e.textContent).join(""),
    font: getComputedStyle(document.getElementById("report")).fontFamily,
  })`);
  const p = JSON.parse(python);
  check(p.marks > 0, "the Python sample is marked inside its docstrings", `${p.marks} mark(s)`);
  check(p.dim > 0, "the code between the docstrings is rendered dimmed", `${p.dim} region(s)`);
  check(
    p.dimText.includes("import random") && p.dimText.includes("def send_with_retry"),
    "the dimmed regions are the code, not the prose",
  );
  check(p.font.includes("IBM Plex Mono"), "the document pane uses the mono face in Python mode", p.font);

  /* ---------- Editing drops the report ---------- */

  await evaluate(`(() => {
    document.getElementById("analyze").click();
    const input = document.getElementById("input");
    input.value = input.value + "\\n# one more line\\n";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  check(
    (await evaluate('document.getElementById("report").hidden')) === true,
    "editing the text puts the page back into edit mode",
  );
  check(
    (await evaluate('document.getElementById("rail-count").textContent')).startsWith("—"),
    "the rail stops claiming a count for text that changed",
  );

  /* ---------- Keyboard ---------- */

  await runAndWaitForReport(evaluate,
    `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }))`);
  check(
    (await evaluate('document.getElementById("report").hidden')) === false,
    "Cmd/Ctrl + Enter analyzes",
  );

  /* ---------- Every clause of a grouped frame is visible ---------- */

  const frameText = "Café 🙂. Backups are not a checkbox. They are your last line of defense. " +
    "Monitoring is not a dashboard. It is the foundation of operational confidence.\n\n" +
    "Testing is not a phase. It is a commitment to quality.";
  await runAndWaitForReport(evaluate, `(() => {
    document.querySelector('#format-control button[data-value="markdown"]').click();
    document.getElementById("clear").click();
    const input = document.getElementById("input");
    input.value = ${JSON.stringify(frameText)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("analyze").click();
  })()`);
  const frames = JSON.parse(await evaluate(`(() => {
    const note = document.querySelector(".note");
    note.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    const marks = [...document.querySelectorAll("#report .mark")];
    return JSON.stringify({
      rules: [...document.querySelectorAll(".note-rule")].map(n => n.textContent),
      meta: document.querySelector(".note-meta").textContent,
      marks: marks.length,
      active: marks.every(m => m.classList.contains("is-active")),
      units: new Set(marks.map(m => m.closest(".para").dataset.unit)).size,
      badges: document.querySelectorAll(".mark-index").length,
      gate: document.querySelector(".stat-value").textContent,
    });
  })()`));
  check(frames.rules.length === 1 && frames.rules[0] === "syntax.repeated-reframing",
    "the whole construction produces one grouped note", frames.rules.join(", "));
  check(frames.marks === 6 && frames.units === 2 && frames.badges === 1,
    "all six clauses are marked across two paragraphs with one finding number", JSON.stringify(frames));
  check(frames.active, "hovering the grouped note activates every related clause");
  check(frames.meta.includes("6 text locations") && frames.gate === "PASS",
    "the note exposes its evidence locations without forbidding the text", frames.meta);

  /* ---------- Real Ptah wording and its reviewed revision ---------- */

  const casebook = JSON.parse(readFileSync(new URL("../../test/fixtures/ptah-rhetoric.json", import.meta.url), "utf8"));
  const ptah = casebook.cases.find((row) => row.id === "purpose-echo");
  const paste = (text) => `(() => {
    document.getElementById("clear").click();
    const input = document.getElementById("input");
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("analyze").click();
  })()`;
  await runAndWaitForReport(evaluate, paste(ptah.text));
  const rhetoric = JSON.parse(await evaluate(`(() => {
    const note = [...document.querySelectorAll(".note")].find(
      n => n.querySelector(".note-rule").textContent === "filler.evaluative-closure");
    if (!note) return JSON.stringify({ found: false });
    note.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    const marks = [...document.querySelectorAll("#report .mark")].filter(m => m.dataset.finding === note.dataset.finding);
    return JSON.stringify({ found: true,
      suggestion: note.querySelector(".note-suggestion")?.textContent,
      text: marks.map(m => m.textContent).join(""),
      active: marks.length > 0 && marks.every(m => m.classList.contains("is-active")),
      meta: note.querySelector(".note-meta").textContent,
      aligned: note.querySelector(".note-meta").getBoundingClientRect().left >=
        note.querySelector(".note-message").getBoundingClientRect().left,
    });
  })()`));
  check(rhetoric.found && rhetoric.text.includes(ptah.expected[0].text),
    "the Ptah purpose restatement is marked as a complete clause", rhetoric.text);
  check(rhetoric.suggestion?.includes("Keep the behavior") && rhetoric.meta.includes("+12 pts"),
    "the Ptah finding shows editing guidance and its real contribution", rhetoric.suggestion);
  check(rhetoric.active, "the Ptah note activates its source mark");
  check(rhetoric.aligned, "editing guidance keeps the note metadata in the text column");
  await runAndWaitForReport(evaluate, paste(ptah.revision));
  check(await evaluate(`![...document.querySelectorAll(".note-rule")].some(n => n.textContent === "filler.evaluative-closure")`),
    "the reviewed Ptah revision removes the targeted construction");

  /* ---------- Renders ---------- */

  if (shots) {
    mkdirSync(shots, { recursive: true });
    for (const [name, width, height] of [
      ["desktop", 1560, 1100],
      ["narrow", 390, 900],
    ]) {
      await send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: width < 700,
      });
      await send("Page.navigate", { url: `${base}index.html` });
      const deadline = Date.now() + 180_000;
      for (;;) {
        const s = await evaluate('document.getElementById("engine")?.dataset.state');
        if (s === "ready" || s === "failed" || Date.now() > deadline) break;
        await sleep(400);
      }
      await runAndWaitForReport(evaluate, 'document.getElementById("load-sample").click()');
      await sleep(900);
      const metrics = await send("Page.getLayoutMetrics");
      const full = Math.min(Math.ceil(metrics.cssContentSize.height), 6000);
      await send("Emulation.setDeviceMetricsOverride", {
        width,
        height: full,
        deviceScaleFactor: 1,
        mobile: width < 700,
      });
      await sleep(300);
      const shot = await send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(shots, `${name}.png`), Buffer.from(shot.data, "base64"));
      console.log(`shot: ${join(shots, `${name}.png`)} (${width}x${full})`);
    }
  }

  const failed = checks.filter((c) => !c.ok).length;
  if (logs.length) console.error(`\n--- console ---\n${logs.join("\n")}`);
  console.log(`\n${checks.length - failed} passed, ${failed} failed`);
  chrome.kill();
  process.exit(failed > 0 ? 1 : 0);
}

/** Runs an action and waits for its new report, including an asynchronous fetch. */
async function runAndWaitForReport(evaluate, action) {
  // A remote sample can still be loading while the previous report is visible.
  // Keep its DOM identity: even identical results must replace the old root.
  await evaluate(`(() => {
    globalThis.__unswellProbePreviousReport = document.getElementById("report").firstElementChild;
    ${action};
  })()`);
  const deadline = Date.now() + 60_000;
  for (;;) {
    const shown = await evaluate(`(() => {
      const report = document.getElementById("report");
      return !report.hidden && report.firstElementChild !== null &&
        report.firstElementChild !== globalThis.__unswellProbePreviousReport;
    })()`);
    if (shown) {
      // One more frame, so the rail has been written too.
      await sleep(120);
      await evaluate("delete globalThis.__unswellProbePreviousReport");
      return;
    }
    if (Date.now() > deadline) throw new Error("no new report appeared within 60 s");
    await sleep(200);
  }
}

main().catch((err) => {
  console.error(err);
  chrome.kill();
  process.exit(1);
});
