"use strict";
const byId = (id) => document.getElementById(id);
const el = (tag, css = "", text) => {
  const node = document.createElement(tag);
  node.className = css;
  if (text !== undefined) node.textContent = text;
  return node;
};
function button(css, label, click) {
  const b = el("button", css);
  b.setAttribute("aria-label", label);
  b.addEventListener("click", click);
  return b;
}
const number = (i) => String(i + 1).padStart(2, "0");
const emptyDemo = () => ({ crashed: false, tampered: null, paths: [] });
let state,
  demo = emptyDemo(),
  selected = 0,
  jsonView = false,
  pending = false,
  notification;
function toast(message) {
  clearTimeout(notification);
  byId("toast").textContent = message;
  notification = setTimeout(() => (byId("toast").textContent = ""), 2400);
}
function copy(value, label) {
  const b = button("icon-btn", "Copy " + label, async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast("Copied " + label);
    } catch {
      toast("Clipboard unavailable");
    }
  });
  b.title = "Copy " + label;
  b.textContent = "Copy";
  return b;
}
async function request(url, body) {
  const options = body
    ? {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }
    : {};
  const response = await fetch(url, options);
  if (!response.ok) throw Error();
  return response.json();
}
async function runDemo(next, index = selected, focusPath = null) {
  if (pending) return;
  pending = true;
  const initial = !state;
  byId("problem").hidden = true;
  try {
    const data = await request("/api/demo", initial ? undefined : next);
    state = data;
    demo = next;
    if (index < 0 || state.receipt.events.length <= index)
      index = state.receipt.events.length - 1;
    selected = index;
    jsonView = false;
    render();
    if (focusPath) {
      const control = [...byId("details").querySelectorAll(".reveal")].find(
        (b) => b.dataset.path === focusPath,
      );
      control?.focus({ preventScroll: true });
    }
  } catch {
    byId("problem").textContent =
      "Could not verify the demo. Check that the local server is running, then refresh this page.";
    byId("problem").hidden = false;
  } finally {
    byId("loading").hidden = true;
    pending = false;
  }
}

function status(e, i) {
  if (demo?.tampered === i) return "Edited";
  return (
    {
      ok: "Success",
      incomplete: "Incomplete",
      "cancel-requested": "Cancel requested",
      "tool-error": "Tool error",
      "rpc-error": "RPC error",
    }[e.status] ?? "Unknown"
  );
}
function choose(i) {
  if (pending || !state.receipt.events[i]) return;
  selected = i;
  renderDetail();
}
byId("calls").onchange = (e) => choose(e.target.selectedIndex);
byId("prev").onclick = () => choose(selected - 1);
byId("next").onclick = () => choose(selected + 1);
function jsonTree(value, key = "", depth = 0) {
  const prefix = key ? JSON.stringify(key) + ": " : "";
  if (value === null || typeof value !== "object")
    return el("div", "leaf", prefix + JSON.stringify(value));
  const node = el("details");
  const entries = Object.entries(value);
  node.append(
    el(
      "summary",
      "",
      prefix +
        (Array.isArray(value) ? "Array" : "Object") +
        " (" +
        entries.length +
        ")",
    ),
  );
  node.addEventListener("toggle", () => {
    if (node.open && node.childElementCount === 1)
      for (const [name, item] of entries)
        node.append(jsonTree(item, name, depth + 1));
  });
  node.open = depth === 0;
  return node;
}
function hash(label, value) {
  const node = el("div", "hash");
  const text = el("div", "hash-value");
  text.title = value;
  text.append(el("code", "", value), copy(value, label.toLowerCase()));
  node.append(el("div", "label", label), text);
  return node;
}
function field(path, label, side) {
  const row = el("div", "field");
  const opening = state.disclosed.find((item) => item.path === path);
  row.append(el("span", "field-name", side + " / " + label));
  if (opening) row.append(el("code", "", JSON.stringify(opening.value)));
  else row.append(el("span", "missing", "Hidden"));
  row.title = path;
  if (demo) {
    const action = opening ? "Hide" : "Reveal";
    const control = button("reveal", action + " " + label, () => {
      const paths = opening
        ? demo.paths.filter((p) => p !== path)
        : [...demo.paths, path];
      runDemo({ ...demo, paths }, selected, path);
    });
    control.dataset.path = path;
    control.disabled = !state.verified;
    control.textContent = action;
    row.append(control);
  }
  return row;
}
function renderDetail() {
  const r = state.receipt;
  const e = r.events[selected];
  byId("detail").hidden = !e;

  if (!e) {
    for (const id of ["details", "json", "tool", "result"])
      byId(id).replaceChildren();
    return;
  }
  byId("calls").selectedIndex = selected;
  byId("prev").disabled = selected === 0;
  byId("next").disabled = selected === r.events.length - 1;
  byId("tool").textContent = e.tool;
  byId("result").textContent = status(e, selected);
  const details = byId("details");
  details.hidden = jsonView;
  byId("json").hidden = !jsonView;
  byId("show-json").textContent = jsonView ? "Show details" : "Show JSON";
  byId("json").replaceChildren();
  if (jsonView) byId("json").append(jsonTree(e));
  const chain = el("details");
  chain.append(
    el("summary", "", "SHA-256 hashes"),
    hash(selected ? "Previous hash" : "Session seed", e.previous),
    hash("Event hash", e.hash),
  );
  const timing = el("dl", "timing");
  for (const [name, value] of [
    ["Started", e.startedAt],
    ["Finished", e.finishedAt ?? "No final reply"],
    [
      "Duration",
      e.finishedAt
        ? Date.parse(e.finishedAt) - Date.parse(e.startedAt) + " ms"
        : "Unknown",
    ],
  ])
    timing.append(el("dt", "", name), el("dd", "", value));
  details.replaceChildren(timing);
  const available = state.fields.filter((f) =>
    f.path.startsWith("/" + selected + "/"),
  );
  const list = el("div", "fields");
  for (const [side, name] of [
    ["arguments", "Argument"],
    ["output", "Result"],
  ]) {
    const matches = available.filter(
      (item) =>
        item.path.startsWith("/" + selected + "/" + side + "/") ||
        item.path === "/" + selected + "/" + side,
    );
    if (matches.length) {
      for (const item of matches)
        list.append(field(item.path, item.label, name));
    } else {
      const missing = side === "output" && !e.finishedAt;
      const line = el("div", "field");
      line.append(
        el("div", "field-name", name),
        el(
          "span",
          "missing",
          missing
            ? "No final reply"
            : r.raw
              ? "View in JSON"
              : r.selective
                ? "No fields disclosed"
                : "Hash only",
        ),
      );
      list.append(line);
    }
  }
  details.append(list, chain);
}
function render() {
  const { receipt: r, verified, crashed } = state;
  const events = r.events;
  byId("inspector").hidden = false;
  byId("loading").hidden = true;
  byId("heading").textContent = !verified
    ? "Tampering detected"
    : crashed
      ? "Checkpoint verified"
      : "Receipt verified";
  byId("metadata").textContent = r.actor + " / " + r.scope;
  const note = byId("summary-text");
  note.textContent = !verified
    ? "Chain mismatch at call " +
      number(demo.tampered) +
      ". Restore the call before trusting this receipt."
    : !events.length
      ? "No tool calls recorded."
      : crashed
        ? "Session unfinished. Check the server before retrying an incomplete call."
        : r.exitCode !== 0
          ? "Server exit " + r.exitCode + "."
          : "";
  note.hidden = !note.textContent;
  byId("calls").replaceChildren(
    ...events.map((e, i) =>
      el(
        "option",
        "",
        "Call " +
          number(i) +
          " of " +
          events.length +
          " — " +
          e.tool +
          " (" +
          status(e, i) +
          ")",
      ),
    ),
  );
  byId("mode").textContent = demo ? "Demo" : "Local file";
  byId("tamper").hidden = byId("interrupt").hidden = !demo;
  byId("tamper").textContent =
    demo?.tampered != null ? "Restore call" : "Tamper with call";
  byId("interrupt").textContent = demo?.crashed
    ? "Full session"
    : "Simulate crash";
  byId("reset").textContent = demo ? "Reset" : "Back to demo";
  renderDetail();
}
function about() {
  const { receipt: r, verified, anchored, certified } = state;
  const d = byId("verification-details");
  d.replaceChildren();
  function block(title, description, value) {
    d.append(el("h3", "", title), el("p", "", description));
    if (value) d.append(el("p", "mono", value));
  }
  block(
    "Hash chain and signature",
    verified
      ? "The verifier recomputed the ordered SHA-256 chain and checked its root, call count and session metadata against the Ed25519 signature."
      : "The recomputed event hash differs from the signed record. Restore the call before trusting this session.",
    r.root,
  );
  d.append(hash("Session ID", r.session));
  block(
    "Workload identity",
    certified
      ? "An authority certified this actor, scope and signing key. This identifies a workload, not the person using it."
      : verified
        ? "The actor and scope are labels supplied by the operator."
        : "Identity verification is unavailable for this edited receipt.",
    certified ? r.identity?.signer : null,
  );
  block(
    "Witness proof",
    anchored
      ? "A separate witness signed the digest of this exact receipt. The public proof can be verified offline."
      : verified
        ? "No witness proof was provided."
        : "The modified receipt cannot be validated against its original proof.",
  );
  if (demo)
    block(
      "About this demo",
      "The local server creates two signed examples. Simulate crash loads the checkpoint saved when the wrapper was killed during call 04. Tampering edits an in-memory copy. Neither action reruns a tool.",
    );
  else block("Session", r.format, r.session);
  byId("explanation").showModal();
}
byId("checks").onclick = about;
byId("show-json").onclick = () => {
  jsonView = !jsonView;
  renderDetail();
};
byId("tamper").onclick = () => {
  const i = demo.tampered ?? selected;
  runDemo(
    { ...demo, tampered: demo.tampered === null ? i : null, paths: [] },
    i,
  );
};
byId("interrupt").onclick = () =>
  runDemo({ ...emptyDemo(), crashed: !demo.crashed }, demo.crashed ? 0 : -1);
byId("reset").onclick = () => {
  if (pending) return;

  runDemo(emptyDemo(), 0);
};
const importer = byId("importer");
byId("open").onclick = () => {
  if (pending) return;
  byId("file-error").hidden = true;
  byId("import-form").reset();
  importer.showModal();
};
for (const b of document.querySelectorAll(".close"))
  b.onclick = () => b.closest("dialog").close();
byId("import-form").onsubmit = async (event) => {
  event.preventDefault();
  if (pending) return;
  const form = event.currentTarget;
  pending = true;
  const error = byId("file-error");
  error.hidden = true;
  try {
    const data = {};
    for (const [field, file] of new FormData(form)) {
      if (!file.name) continue;
      if (file.size > 2 * 1024 * 1024) throw Error();
      const text = await file.text();
      if (field === "receipt" || field === "anchor")
        data[field] = JSON.parse(text);
      else {
        if (
          !text.startsWith("-----BEGIN PUBLIC KEY-----") ||
          text.includes("PRIVATE KEY")
        )
          throw Error();
        data[field] = text;
      }
    }
    const verified = await request("/api/verify", data);
    if (!importer.open) return;
    state = verified;

    const open = verified.receipt.events.findIndex((e) => !e.finishedAt);
    selected = Math.max(0, open);
    demo = null;
    jsonView = false;
    render();
    importer.close();
    form.reset();
  } catch {
    error.textContent =
      "Could not verify. Check the JSON, trusted public keys and any witness proof. Keep the upload below 2 MiB.";
    error.hidden = false;
  } finally {
    pending = false;
  }
};
document.addEventListener("keydown", (e) => {
  if (
    pending ||
    !state ||
    e.ctrlKey ||
    e.altKey ||
    e.metaKey ||
    document.querySelector("dialog[open]")
  )
    return;
  if (e.target.tagName === "SELECT") return;
  const key = e.key.toLowerCase();
  if (key === "arrowup" || key === "arrowdown") {
    e.preventDefault();
    choose(selected + (key === "arrowup" ? -1 : 1));
    return;
  }
  const id = {
    o: "open",
    j: "show-json",
    r: "reset",
    t: "tamper",
    c: "interrupt",
  }[key];
  if (id && !byId(id).hidden && !e.repeat) byId(id).click();
});
runDemo(emptyDemo());
