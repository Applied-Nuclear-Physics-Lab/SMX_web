// SMX Sandbox copilot: a chat agent that answers questions about SMX and works the notebook through
// window.SMXSandbox (notebook.js). The model runs behind the SMX_llm_worker (Cloudflare Worker, MiniMax); its
// tool calls run here, in the visitor's Pyodide. Nothing appears unless that worker answers /health, so the
// Sandbox works as before without it.
(() => {
  const API = window.SMX_COPILOT_URL || "https://smx-llm-worker.clicnet-com-br.workers.dev";
  const MAX_STEPS = 16;           // model calls per question
  const TOOL_OUT = 6000;          // characters of a tool result sent back to the model
  const CELL_OUT = 1500;          // characters of one cell's outputs in the notebook snapshot
  const HISTORY = 60000;          // characters of conversation kept (oldest questions dropped first)
  const UPLOAD_TYPES = ".csv,.tsv,.txt,.zip,text/csv,application/zip";

  // ---- guard: the copilot may only run SMX / data code -----------------------------------
  // ponytail: a pattern check, not a sandbox. The code runs in the visitor's own browser (Pyodide), so this only
  // keeps the copilot on task; a parser-based check would be the upgrade if it ever matters more.
  const MODULES = new Set(["numpy", "pandas", "scipy", "sklearn", "smx", "smx_sandbox", "plotly", "matplotlib", "math",
    "statistics", "re", "warnings", "itertools", "collections", "functools", "typing", "dataclasses", "random", "io", "json"]);
  const BANNED = [
    [/(?<![\w.])(exec|eval|compile|open|input|breakpoint|globals|locals|vars|getattr|setattr|delattr|__import__)\s*\(/, "dynamic code, attribute tricks or file access"],
    [/__(import|builtins|globals|subclasses|class|bases|mro|dict|code|loader|spec)__/, "dunder introspection"],
    [/(?<![\w.])(os|sys|subprocess|socket|shutil|pathlib|importlib|ctypes|js|pyodide|micropip|urllib|requests|http|asyncio)\s*\./, "system, network or browser access"],
  ];
  function guard(code) {
    if (typeof code !== "string") throw new Error("code must be a string");
    const roots = [];
    for (const m of code.matchAll(/^\s*from\s+(\.*[\w.]*)\s+import\b/gm)) roots.push(m[1].split(".")[0] || ".");
    for (const m of code.matchAll(/^\s*import\s+([^\n#]+)/gm)) for (const part of m[1].split(",")) roots.push(part.trim().split(/[\s.]/)[0]);
    const bad = roots.filter((r) => !MODULES.has(r));
    if (bad.length) throw new Error(`rejected: import ${bad.join(", ")}; only ${[...MODULES].join(", ")} may be imported`);
    for (const [re, what] of BANNED) if (re.test(code)) throw new Error(`rejected: ${what} is not allowed in the Sandbox copilot`);
  }

  // ---- what the model sees of the notebook ------------------------------------------------
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n * 0.4)}\n…\n${s.slice(-n * 0.6)}` : s);
  function outText(outs) {
    return outs.map((o) => {
      switch (o.kind) {
        case "stream": case "text": case "markdown": return o.text;
        case "error": return `ERROR ${o.ename}: ${o.evalue}${o.traceback ? `\n${clip(o.traceback, 1200)}` : ""}`;
        case "table": return `table${o.caption ? ` "${o.caption}"` : ""}, ${o.total} rows: ${o.columns.join(" | ")}\n${o.rows.slice(0, 8).map((r) => r.join(" | ")).join("\n")}`;
        case "dataset": return `dataset: ${o.rows} spectra × ${o.points} points, axis ${o.range[0]}–${o.range[1]}, classes ${JSON.stringify(o.classes)}${o.positive ? `, explaining ${o.positive}` : ""}`;
        case "metrics": return Object.entries(o.metrics).map(([k, v]) => `${k}: ${(+v).toFixed(3)}`).join(", ");
        case "faithfulness": return `faithfulness: ${o.level}, AUC ${o.auc}, normalised AUC ${o.aucNormalized}, beats ${o.percentile}% of random zone orders`;
        case "plotly": { const t = o.fig?.layout?.title; return `[figure${t ? `: ${t.text ?? t}` : ""}]`; }
        case "zones": return `[zone editor: ${o.cuts.map(([n, a, b]) => `${n} ${a}–${b}`).join(", ")}]`;
        case "graph": return `[predicate graph: ${o.data.nodes.length} nodes]`;
        default: return `[${o.kind}]`;
      }
    }).join("\n").trim();
  }
  const cellStatus = (c) => (c.state === "error" ? "failed" : c.state === "done" ? (c.stale ? "ran, changed since" : "ran") : c.state || "not run");
  function snapshot() {
    const sb = window.SMXSandbox;
    const parts = sb.cells().map((c, i) => {
      if (c.type === "markdown") return `## Cell ${i} · markdown: ${c.source.trim().split("\n")[0].slice(0, 100)}`;
      const out = clip(outText(c.outs), CELL_OUT);
      return `## Cell ${i} · code${c.form ? " · parameter form" : ""} · ${cellStatus(c)}\n\`\`\`python\n${c.source}\n\`\`\`${out ? `\nOutput:\n${out}` : ""}`;
    });
    parts.push(`Datasets in the form: ${sb.datasets().join(", ")}. Uploaded to the working directory: ${uploads.length ? `${uploads.join(", ")} (${READ_HINT})` : "nothing"}.`);
    return clip(parts.join("\n\n"), 38000);
  }

  // ---- tools -------------------------------------------------------------------------------
  const ranReport = (ran) => {
    const cells = window.SMXSandbox.cells();
    return ran.map((i) => `Cell ${i}: ${cells[i].state === "error" ? "FAILED" : "ok"}\n${clip(outText(cells[i].outs), 1500)}`).join("\n\n") || "no code cells in that range";
  };
  async function runTool(name, args, act) {
    const sb = window.SMXSandbox;
    switch (name) {
      case "set_params": {
        // report the old values: the next snapshot already shows the new ones
        const form = sb.cells().find((c) => c.form).source;
        const was = Object.keys(args.params || {}).map((k) =>
          `${k} was ${form.match(new RegExp(`^\\s*${k.replace(/\W/g, "")}\\s*=\\s*(.*?)\\s*#\\s*@param`, "m"))?.[1] ?? "unset"}`);
        const i = sb.setParams(args.params || {});
        act.done(`Set ${Object.entries(args.params || {}).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(", ")}`);
        return `ok: set in cell ${i} (${was.join(", ")}); run from cell ${i} to apply`;
      }
      case "edit_cell":
        guard(args.code);
        sb.editCell(args.cell, args.code);
        act.done(`Edited cell ${args.cell}`, args.code);
        return `ok: cell ${args.cell} replaced; run it to apply`;
      case "add_cell": {
        guard(args.code);
        const i = sb.addCell(args.after, args.code);
        act.done(`Added cell ${i}`, args.code);
        return `ok: new cell ${i} (cells after it moved down by one)`;
      }
      case "run_cells": {
        act.update(`Running cells ${args.start}${args.end != null ? `–${args.end}` : "…"}`);
        const ran = await sb.runCells(args.start, args.end ?? undefined);
        const failed = ran.find((i) => sb.cells()[i].state === "error");
        act.done(failed != null ? `Ran cells ${ran[0]}–${ran.at(-1)}: cell ${failed} failed` : `Ran cells ${ran[0]}–${ran.at(-1)}`, null, failed != null);
        return ranReport(ran);
      }
      case "run_python": {
        guard(args.code);
        act.update("Running analysis code…");
        const r = await sb.runPython(args.code);
        const out = outText(r.outs);
        act.done(r.ok ? "Ran analysis code" : "Analysis code failed", args.code, !r.ok, out);
        return `${r.ok ? "ok" : "failed"}\n${out}`;
      }
      case "use_dataset": {
        act.update(`Loading ${args.file} into the notebook…`);
        const ran = await sb.useDataset(args.file, { target: args.target_column || "", positive: args.positive_class || "" });
        act.done(`Made ${args.file} the dataset and ran the notebook`);
        return ranReport(ran);
      }
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }

  // ---- conversation --------------------------------------------------------------------------
  const history = [];                   // OpenAI-style messages, as the worker relays them
  const uploads = [];
  let busy = false;

  function trimHistory() {               // drop the oldest questions (with their tool steps) when too long
    while (history.length > 2 && (JSON.stringify(history).length > HISTORY || history.length > 70)) {
      history.shift();
      while (history.length && history[0].role !== "user") history.shift();
    }
  }

  async function callModel() {
    trimHistory();
    controller = new AbortController();
    const r = await fetch(API, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: history, notebook: snapshot() }), signal: controller.signal,
    });
    const d = await r.json().catch(() => ({}));
    if (r.status === 429) throw new Error("The copilot's daily limit is reached. Please try again tomorrow.");
    if (!r.ok) throw new Error(typeof d.error === "string" ? d.error : d.error?.message || `HTTP ${r.status}`);
    if (d.base_resp?.status_code) throw new Error(d.base_resp.status_msg || "the model returned an error");
    const m = d.choices?.[0]?.message;
    if (!m) throw new Error("the model returned no answer");
    return {
      role: "assistant",
      content: (m.content || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim(),
      ...(m.tool_calls?.length && { tool_calls: m.tool_calls.map(({ id, function: f }) => ({ id, type: "function", function: { name: f.name, arguments: f.arguments || "{}" } })) }),
    };
  }

  // Stop: the model call in flight is aborted and no further tool or cell starts. Python can't be interrupted
  // mid-cell (that needs cross-origin isolation, which GitHub Pages can't give), so a running cell finishes first.
  let stopping = false, controller = null;
  function stop() {
    if (!busy || stopping) return;
    stopping = true;
    controller?.abort();
    window.SMXSandbox.stop();
    ui.status("Stopping after the current step…");
  }

  async function ask(text, shown = text) {
    if (busy || !text.trim()) return;
    busy = true;
    ui.setBusy(true);
    ui.user(shown);
    history.push({ role: "user", content: text });
    let answered = false;                 // the history ends with an assistant or tool message, not this question
    try {
      for (let step = 0; step < MAX_STEPS && !stopping; step++) {
        ui.status("Thinking…");
        const msg = await callModel();
        history.push(msg);
        answered = true;
        if (msg.content) ui.assistant(msg.content, !!msg.tool_calls);
        if (!msg.tool_calls) return;
        for (const call of msg.tool_calls) {
          // every tool call needs a result in the history, also the ones Stop skipped
          if (stopping) { history.push({ role: "tool", tool_call_id: call.id, content: "cancelled: the visitor pressed Stop" }); continue; }
          const act = ui.activity(call.function.name);
          let result;
          try {
            result = await runTool(call.function.name, JSON.parse(call.function.arguments), act);
          } catch (err) {
            result = `error: ${err.message}`;
            act.done(`${call.function.name}: ${err.message}`, null, true);
          }
          history.push({ role: "tool", tool_call_id: call.id, content: clip(result, TOOL_OUT) });
        }
      }
      if (!stopping) ui.note(`I stopped after ${MAX_STEPS} steps. Say "continue" if you want me to go on.`);
    } catch (err) {
      if (!stopping) ui.error(err.message);
    } finally {
      if (stopping) {
        if (!answered) history.push({ role: "assistant", content: "(Stopped by the visitor before I answered.)" });
        ui.note("Stopped.");
      }
      busy = stopping = false;
      controller = null;
      ui.setBusy(false);
    }
  }

  const kB = (n) => `${(n / 1024).toFixed(0)} kB`;
  const UPLOADABLE = /\.(csv|tsv|txt|zip)$/i;
  // how the model may read files: os and open() are refused by guard()
  const READ_HINT = "read them with pandas (pd.read_csv(name, sep=r\"\\s+\", header=None) for whitespace-separated files, " +
    "sep=\",\" or sep=\"\\t\" otherwise), smx_sandbox.peek(name) or smx_sandbox.files(); os and open() are not available";
  // Files from the paperclip or a drop (one or several, archives too) go to Python's working directory. The model
  // gets what it needs to describe them (sniffed in Python) and offers what to do; nothing is prepared or loaded
  // until the visitor picks.
  async function upload(list) {
    list = [...list];
    if (!list.length) return;
    if (busy) return ui.error("Please wait until I've finished, then upload again.");
    const bad = list.filter((f) => !UPLOADABLE.test(f.name));
    if (bad.length) ui.error(`Skipped ${bad.map((f) => f.name).join(", ")}: I take .csv, .tsv and .txt files with one spectrum per row, or a .zip of them.`);
    const names = [], from = {}, shown = [], tooLarge = [];
    for (const f of list.filter((f) => UPLOADABLE.test(f.name))) {
      const buf = await f.arrayBuffer();
      const name = window.SMXSandbox.addFile(f.name, buf);
      if (/\.zip$/i.test(name)) {
        const r = await python(`_unpack_zip(${JSON.stringify(name)})`, `I couldn't unpack ${name}`, `Unpacking ${name}…`);
        if (!r) continue;
        if (!r.files.length) { ui.error(`${name} holds no files I can use.`); continue; }
        r.files.forEach((n) => { names.push(n); from[n] = name; });
        tooLarge.push(...r.skipped);
        shown.push(`${name} (${kB(buf.byteLength)}, ${r.files.length} file${r.files.length === 1 ? "" : "s"})`);
      } else {
        names.push(name);
        shown.push(`${name} (${kB(buf.byteLength)})`);
      }
    }
    if (!names.length) return;
    const got = await python(`_describe(${JSON.stringify(names)})`, "I couldn't read the uploaded files");
    if (!got) return;
    got.forEach((f) => uploads.includes(f.name) || uploads.push(f.name));
    const facts = (f) => [kB(f.size), from[f.name] && `from ${from[f.name]}`, !f.text && "binary",
      f.lines != null && `${f.lines} line${f.lines === 1 ? "" : "s"}`,
      f.fields != null && `first data line: ${f.fields} ${f.separator}-separated fields`].filter(Boolean).join(", ");
    const listing = got.map((f) => `- ${f.name} (${facts(f)})`).join("\n");
    const heads = got.filter((f) => f.text).slice(0, 10).map((f) => `--- ${f.name}\n${f.head.join("\n")}`).join("\n");
    ask(`I uploaded ${shown.join(", ")}. These files are now in the working directory:\n${listing}` +
      `${tooLarge.length ? `\nToo large to unpack: ${tooLarge.join(", ")}.` : ""}\n\nFirst lines (cut to 240 characters):\n${heads}\n\n` +
      "Describe them to me in a short list: what each file contains and how the files relate (e.g. a train and a test " +
      "split of the same data, a description, the same data in another format), and whether they suit SMX. The facts " +
      `above are usually enough; if you need more, ${READ_HINT}. Do not prepare, convert or load anything yet and do ` +
      "not change the notebook: end by asking what I want to do, with the options as suggestions that fit these files.",
    `Uploaded ${shown.join(", ")}`);
  }

  // Run one of smx_sandbox's upload helpers and parse the JSON it prints; null (and an error shown) if it fails.
  async function python(call, failure, note) {
    if (note) ui.note(note);
    const r = await window.SMXSandbox.runPython(`import smx_sandbox; smx_sandbox.${call}`);
    const printed = r.outs.filter((o) => o.kind === "stream").map((o) => o.text).join("");
    try { if (r.ok) return JSON.parse(printed); } catch { /* reported below */ }
    ui.error(`${failure}: ${r.outs.find((o) => o.kind === "error")?.evalue || "unexpected output"}.`);
    return null;
  }

  // ---- interface -----------------------------------------------------------------------------
  // Kay, the copilot's character: named after Kα, an element's main X-ray fluorescence line; it is that tall peak,
  // with the smaller Kβ beside it
  const KAY = `<svg class="cp-kay" viewBox="0 0 64 56" aria-hidden="true">
    <path class="cp-body" d="M3 50C12 50 15 7 25 7S38 50 47 50Z"/>
    <path class="cp-beta" d="M42 50C47 50 48.5 37 52 37S57 50 62 50Z"/>
    <g class="cp-eyes"><circle cx="20.5" cy="31" r="4.4"/><circle cx="29.5" cy="31" r="4.4"/>
      <circle class="cp-pupil" cx="21.4" cy="31.6" r="2.2"/><circle class="cp-pupil" cx="30.4" cy="31.6" r="2.2"/></g>
    <path class="cp-smile" d="M22 39q3 2.6 6 0"/>
    <path class="cp-base" d="M2 50H62"/>
  </svg>`;
  const STARTERS = ["What does SMX explain?", "Why is the top zone ranked first?",
    "Use quantiles 0.2, 0.4, 0.6, 0.8 and rerun", "Switch to the CWRU bearings"];
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const md = (s) => (window.marked && window.DOMPurify ? DOMPurify.sanitize(marked.parse(s)) : `<p>${esc(s)}</p>`);
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };

  const ui = {};
  function mount() {
    const link = el("link");
    link.rel = "stylesheet";
    link.href = "copilot.css";
    document.head.append(link);

    const fab = el("button", "cp-fab", KAY);
    fab.type = "button";
    fab.title = "SMX copilot";
    fab.setAttribute("aria-label", "Open the SMX copilot");
    const tip = el("div", "cp-tip");
    tip.hidden = true;
    const panel = el("section", "cp-panel", `
      <header class="cp-head">${KAY}<div><strong>Kay</strong><span>SMX copilot</span></div>
        <button type="button" class="cp-close" aria-label="Close the copilot">×</button></header>
      <div class="cp-log" role="log" aria-live="polite"></div>
      <div class="cp-chips"></div>
      <form class="cp-form">
        <button type="button" class="cp-attach" title="Upload data for me to look at: CSV, TSV or TXT files (several at once) or a zip" aria-label="Upload data files"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11.5 12.3 19.2a5 5 0 0 1-7.1-7.1l8-8a3.3 3.3 0 0 1 4.7 4.7l-8 8a1.7 1.7 0 0 1-2.4-2.4l7.3-7.3"/></svg></button>
        <input type="file" accept="${UPLOAD_TYPES}" multiple hidden>
        <textarea rows="1" placeholder="Ask about SMX or tell me what to change…" aria-label="Message"></textarea>
        <button type="submit" class="cp-send" aria-label="Send">➤</button>
      </form>
      <p class="cp-foot">Answers come from an AI model and can be wrong. Files stay in your browser; your messages, the notebook's code and outputs, and what I read of an uploaded file go to the model.</p>`);
    panel.hidden = true;
    panel.setAttribute("aria-label", "SMX copilot");
    document.body.append(fab, tip, panel);

    const log = panel.querySelector(".cp-log"), chips = panel.querySelector(".cp-chips");
    const form = panel.querySelector(".cp-form"), input = form.querySelector("textarea"), file = form.querySelector("input");
    let statusEl = null, greeted = false;
    const scroll = () => { log.scrollTop = log.scrollHeight; };
    const add = (node) => { (statusEl ? log.insertBefore(node, statusEl) : log.append(node)); scroll(); return node; };
    const setChips = (items) => {
      chips.innerHTML = "";
      for (const text of items) {
        const b = el("button", "cp-chip", esc(text));
        b.type = "button";
        b.onclick = () => ask(text);
        chips.append(b);
      }
    };
    // docking narrows the page: tell resize-aware outputs (Plotly figures) to refit
    const dock = (on) => { document.body.classList.toggle("cp-docked", on); window.dispatchEvent(new Event("resize")); };
    const open = () => {
      panel.hidden = false;
      fab.hidden = true;
      tip.hidden = true;
      dock(true);
      if (!greeted) {
        greeted = true;
        add(el("div", "cp-msg cp-bot", md("Hi, I'm **Kay**. Ask me about SMX, or tell me what to change in the notebook: " +
          "I can set parameters, edit and run cells, explain the results and check a dataset you upload with the paperclip before it goes into the Sandbox.")));
        setChips(STARTERS);
      }
      input.focus();
    };
    fab.onclick = open;
    panel.querySelector(".cp-close").onclick = () => { panel.hidden = true; fab.hidden = false; dock(false); };
    const send = form.querySelector(".cp-send");
    form.onsubmit = (e) => {
      e.preventDefault();
      if (busy) return stop();
      const t = input.value; input.value = ""; input.style.height = ""; ask(t);
    };
    // Esc stops, wherever the focus is (the message box is disabled while working)
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && busy && !panel.hidden) { e.preventDefault(); stop(); } });
    input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
    input.addEventListener("input", () => { input.style.height = ""; input.style.height = `${Math.min(input.scrollHeight, 140)}px`; });
    form.querySelector(".cp-attach").onclick = () => file.click();
    file.onchange = () => { const picked = [...file.files]; file.value = ""; upload(picked); };
    panel.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); });
    panel.addEventListener("drop", (e) => { e.preventDefault(); upload(e.dataTransfer.files); });

    Object.assign(ui, {
      setBusy(on) {
        form.querySelectorAll("button, textarea").forEach((b) => (b.disabled = on));
        // while working, Send turns into Stop
        send.disabled = false;
        send.classList.toggle("cp-stop", on);
        send.textContent = on ? "" : "➤"; // the Stop square is drawn in CSS
        send.setAttribute("aria-label", on ? "Stop" : "Send");
        send.title = on ? "Stop (Esc)" : "";
        if (on) send.focus();
        if (on) { setChips([]); statusEl = log.appendChild(el("div", "cp-status", `<span class="cp-dots"><i></i><i></i><i></i></span><span></span>`)); }
        else { statusEl?.remove(); statusEl = null; input.focus(); }
        scroll();
      },
      status(text) { if (statusEl) statusEl.lastChild.textContent = text; },
      user(text) { add(el("div", "cp-msg cp-user", esc(text).replace(/\n/g, "<br>"))); },
      assistant(text, interim) {
        const suggestions = [...text.matchAll(/^\s*>>\s*(.+?)\s*$/gm)].map((m) => m[1]);
        const body = text.replace(/^\s*>>.*$/gm, "").trim();
        if (body) add(el("div", `cp-msg cp-bot${interim ? " cp-interim" : ""}`, md(body)));
        if (!interim) setChips(suggestions.slice(0, 3));
      },
      activity(name) {
        const row = add(el("details", "cp-act", `<summary><span class="cp-act-icon">⋯</span><span class="cp-act-text">${esc(name)}</span></summary>`));
        const text = row.querySelector(".cp-act-text"), icon = row.querySelector(".cp-act-icon");
        return {
          update(t) { text.textContent = t; ui.status(t); },
          done(t, code, failed, out) {
            text.textContent = t;
            icon.textContent = failed ? "✗" : "✓";
            row.classList.toggle("cp-fail", !!failed);
            if (code) row.append(el("pre", "cp-code", esc(code)));
            if (out) row.append(el("pre", "cp-out", esc(clip(out, 3000))));
            if (!code && !out) row.classList.add("cp-plain");
            scroll();
          },
        };
      },
      note(text) { add(el("div", "cp-note", esc(text))); },
      error(text) { add(el("div", "cp-note cp-err", esc(text))); },
      // a cell failed while the copilot was idle: offer to fix it
      offerFix(index, ename) {
        const prompt = `Cell ${index} failed (${ename}). Find the cause and fix it.`;
        if (!panel.hidden) return setChips([prompt, ...[...chips.children].map((c) => c.textContent)].slice(0, 3));
        tip.innerHTML = `<span>Cell ${index} failed with <b>${esc(ename)}</b>. Want me to look?</span><button type="button" class="cp-chip">Fix it</button><button type="button" class="cp-x" aria-label="Dismiss">×</button>`;
        tip.hidden = false;
        tip.querySelector(".cp-chip").onclick = () => { open(); ask(prompt); };
        tip.querySelector(".cp-x").onclick = () => { tip.hidden = true; };
      },
    });

    window.addEventListener("smx:cell-done", (e) => {
      if (e.detail.ok || busy) return;
      const cell = window.SMXSandbox.cells()[e.detail.index];
      const err = cell?.outs.find((o) => o.kind === "error");
      ui.offerFix(e.detail.index, err ? err.ename : "an error");
    });
  }

  fetch(`${API}/health`, { signal: AbortSignal.timeout(5000) })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => { if (d?.ok && window.SMXSandbox) mount(); })
    .catch(() => { /* no copilot: the Sandbox stays as it is */ });
})();
