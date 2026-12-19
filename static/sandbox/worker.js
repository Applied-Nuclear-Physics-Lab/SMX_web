// Python kernel for the Sandbox: Pyodide in a (module) web worker, so long runs don't freeze the page.
// Pyodide 314+ only supports module workers, hence `new Worker(..., {type: "module"})` in notebook.js.
// Messages in:  {type: "run", id, code, count} | {type: "file", name, bytes} | {type: "read", id, name}
// Messages out: {type: "status", state, text} | {type: "output", id, out} | {type: "done", id, ok}
//               | {type: "file-read", id, bytes} or {type: "file-read", id, error}
import { loadPyodide } from "https://cdn.jsdelivr.net/pyodide/v314.0.7/full/pyodide.mjs";

let currentId = null, runCell = null;
const status = (state, text) => postMessage({ type: "status", state, text });

// Data files the notebook can use (smx_sandbox.data_file), fetched alongside Python and put next to the notebook.
// A file that fails to load only matters to the dataset that needs it, which then reports it.
const DATA_FILES = ["data/cwru_bearing.npz"];
const dataFiles = DATA_FILES.map((path) => fetch(path)
  .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))))
  .then((buf) => ({ path, buf }), (err) => ({ path, err })));

const ready = (async () => {
  status("loading", "Loading Python…");
  const py = await loadPyodide();
  py.registerJsModule("sandbox_bridge", { emit: (json) => postMessage({ type: "output", id: currentId, out: JSON.parse(json) }) });
  status("loading", "Installing SMX, scikit-learn and Plotly…");
  await py.loadPackage("micropip");
  // the [plotting] extra would also pull nbformat, which only matters for Jupyter's fig.show()
  await py.pyimport("micropip").install(["spectral-model-explainer", "plotly"]);
  // revalidated: a cached copy older than the page's scripts would lack helpers they call
  const helpers = await fetch("smx_sandbox.py", { cache: "no-cache" });
  if (!helpers.ok) throw new Error(`smx_sandbox.py: HTTP ${helpers.status}`);
  py.FS.writeFile("/home/pyodide/smx_sandbox.py", await helpers.text());
  for (const { path, buf, err } of await Promise.all(dataFiles)) {
    if (err) { console.warn(`${path}: ${err.message}`); continue; }
    py.FS.mkdirTree(`/home/pyodide/${path.replace(/\/[^/]*$/, "")}`);
    py.FS.writeFile(`/home/pyodide/${path}`, new Uint8Array(buf));
  }
  status("loading", "Importing libraries…");
  await py.runPythonAsync("import smx_sandbox; smx_sandbox._setup(); import smx, sklearn");
  runCell = py.pyimport("smx_sandbox").run_cell;
  const versions = py.runPython(
    "import sys, sklearn, smx; " +
    "f'Python {sys.version.split()[0]} · SMX {smx.__version__} · scikit-learn {sklearn.__version__}'");
  status("ready", versions);
  return py;
})();
ready.catch((err) => status("error", `Python failed to start: ${err.message || err}`));

// Run messages one at a time, in order.
let queue = Promise.resolve();
self.onmessage = (event) => {
  const msg = event.data;
  queue = queue.then(() => handle(msg)).catch(() => {});
};

async function handle(msg) {
  const py = await ready;
  if (msg.type === "file") {
    py.FS.writeFile(`/home/pyodide/${msg.name}`, new Uint8Array(msg.bytes));
    postMessage({ type: "file-saved", name: msg.name });
    return;
  }
  if (msg.type === "read") { // a file Python wrote (e.g. a dataset the copilot prepared), for the page to keep
    try {
      const bytes = py.FS.readFile(`/home/pyodide/${msg.name}`);
      postMessage({ type: "file-read", id: msg.id, bytes }, [bytes.buffer]);
    } catch {
      postMessage({ type: "file-read", id: msg.id, error: `no file ${msg.name} in the working directory` });
    }
    return;
  }
  if (msg.type === "run") {
    currentId = msg.id;
    status("busy", "Running…");
    let ok = false;
    try {
      ok = await runCell(msg.code, msg.count);
    } catch (err) {
      postMessage({ type: "output", id: msg.id, out: { kind: "error", ename: "SandboxError", evalue: String(err.message || err), traceback: "" } });
    }
    postMessage({ type: "done", id: msg.id, ok });
    status("ready");
    currentId = null;
  }
}
