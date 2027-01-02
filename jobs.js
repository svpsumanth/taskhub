// A job is a short list of steps the app runs in Termux on this phone: setting
// up a server over SSH, or something the assistant proposes. The Android app
// asks for permission in its own dialog before anything runs; this file draws
// the window that shows what is happening, step by step, in plain words. The
// commands and their output stay folded away under "Show details".

import { isNative, call, on } from "./native.js";

const WORDS = { waiting: "Waiting", running: "Working…", ok: "Done", failed: "Didn't work", timeout: "Took too long", "no-response": "No answer from Termux", skipped: "Not run" };

export function createJobs(app) {
  const { $, esc, ic } = app;
  const dlg = $("#jobDlg"), body = $("#jobBody"), head = $("#jobTitle");
  const closeBtn = $("#jobClose"), askBtn = $("#jobAsk"), againBtn = $("#jobAgain");
  let job = null; // { key, spec, steps: [{ title, run, interactive, state, result }], phase, error }
  let seq = 0;

  const busy = () => Boolean(job && (job.phase === "asking" || job.phase === "running"));

  function stepHTML(s, i) {
    const r = s.result;
    const mark = s.state === "ok" ? ic("check") : s.state === "running" ? `<span class="spin" aria-hidden="true"></span>` : s.state === "waiting" || s.state === "skipped" ? "" : ic("x");
    const why = r && s.state !== "ok" ? r.reason || (r.exit_code != null ? `It ended with code ${r.exit_code}.` : "") : "";
    const hint = s.state === "running" && s.interactive ? "Termux is open for this step. Do what it asks there, then come back here." : "";
    return `<li class="job-step ${esc(s.state)}">
      <div class="job-line"><span class="job-mark">${mark}</span><span class="job-text"><b>${esc(s.title)}</b>
        <span class="job-state">${esc(WORDS[s.state] || s.state)}</span></span></div>
      ${hint ? `<p class="status">${esc(hint)}</p>` : ""}
      ${why ? `<p class="status bad">${esc(why)}</p>` : ""}
      <details class="adv" ${job.open.has(i) ? "open" : ""} data-step="${i}"><summary>Show details</summary>
        <pre class="out">${esc(s.run)}</pre>
        ${r?.output ? `<pre class="out">${esc(r.output)}</pre>` : ""}</details></li>`;
  }

  function draw() {
    if (!job) return;
    head.textContent = job.spec.title;
    const top = {
      asking: "Waiting for your OK. Nothing runs until you press Allow.",
      running: "",
      done: job.spec.doneText || "All done.",
      failed: "It stopped at the step marked below. Nothing after it was run.",
      declined: "You chose not to allow this, so nothing was run.",
      error: job.error || "It couldn't be started.",
    }[job.phase];
    const kind = job.phase === "done" ? "good" : job.phase === "failed" || job.phase === "error" ? "bad" : "";
    body.innerHTML = `${top ? `<p class="status ${kind}" role="status">${esc(top)}</p>` : ""}
      <ol class="job-steps">${job.steps.map(stepHTML).join("")}</ol>`;
    closeBtn.textContent = busy() ? "Hide" : "Close";
    const failed = job.phase === "failed";
    askBtn.hidden = !(failed && app.hasAI() && job.spec.origin !== "assistant");
    againBtn.hidden = !(failed || job.phase === "declined") || job.spec.origin === "assistant";
  }

  // Remember which details the user opened, so a redraw doesn't shut them.
  body.addEventListener("toggle", (e) => {
    const d = e.target.closest?.("details[data-step]");
    if (!d || !job) return;
    if (d.open) job.open.add(Number(d.dataset.step)); else job.open.delete(Number(d.dataset.step));
  }, true);

  on("job", (e) => {
    if (!job || e.key !== job.key) return;
    const s = job.steps[e.index];
    if (!s) return;
    job.phase = "running";
    s.state = e.state;
    if (e.result) s.result = e.result;
    draw();
  });

  // Runs the steps after the user allows them. Resolves with
  // { allowed, ok, failedAt, steps: [results] }; rejects only if nothing could start.
  async function run(spec) {
    if (!isNative()) throw new Error("This only works in the Android app.");
    if (busy()) throw new Error("Something is already running. Wait for it to finish.");
    job = {
      key: `j${Date.now()}-${++seq}`, spec, phase: "asking", error: "", open: new Set(),
      steps: spec.steps.map((s) => ({ title: s.title, run: s.run, interactive: Boolean(s.interactive), state: "waiting", result: null })),
    };
    const mine = job;
    draw();
    if (!dlg.open) dlg.showModal();
    try {
      const r = await call("phone.job", {
        key: mine.key, title: spec.title, hidden: spec.hidden || {},
        steps: spec.steps.map((s) => ({ title: s.title, run: s.run, timeout: s.timeout || 120, interactive: Boolean(s.interactive) })),
      });
      if (!r.allowed) { mine.phase = "declined"; mine.steps.forEach((x) => { x.state = "skipped"; }); }
      else {
        (r.steps || []).forEach((res, i) => { mine.steps[i].result = res; mine.steps[i].state = res.status; });
        mine.steps.forEach((s) => { if (s.state === "waiting" || s.state === "running") s.state = "skipped"; });
        mine.phase = r.ok ? "done" : "failed";
      }
      if (job === mine) draw();
      return r;
    } catch (err) {
      mine.phase = "error";
      mine.error = err.message;
      if (job === mine) draw();
      throw err;
    }
  }

  // What went wrong, as text for the assistant.
  function failureText() {
    const i = job.steps.findIndex((s) => s.result && s.state !== "ok");
    const s = job.steps[i];
    if (!s) return "";
    return `I was doing this in Termux on my phone: ${job.spec.title}\n` +
      `Step ${i + 1} of ${job.steps.length} didn't work: ${s.title}\n` +
      `Command: ${s.run}\nResult: ${s.state}${s.result.exit_code != null ? `, exit code ${s.result.exit_code}` : ""}${s.result.reason ? `. ${s.result.reason}` : ""}\n` +
      `Output:\n${(s.result.output || "(none)").slice(-2500)}\n\n` +
      "Tell me in plain words what went wrong. If you can fix it from the phone, propose the steps and I'll allow them.";
  }

  closeBtn.addEventListener("click", () => dlg.close());
  againBtn.addEventListener("click", () => { if (job && !busy()) run(job.spec).then((r) => job.spec.after?.(r)).catch(() => {}); });
  askBtn.addEventListener("click", () => {
    const text = failureText();
    if (!text) return;
    dlg.close();
    app.askAssistant(text);
  });

  return { run, busy, isOpen: () => dlg.open, show: () => { if (job && !dlg.open) { draw(); dlg.showModal(); } }, _job: () => job };
}
