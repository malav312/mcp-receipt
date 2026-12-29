"use strict";
const byId = (id) => document.getElementById(id);
const el = (tag, css = "", text) => {
  const node = document.createElement(tag);
  node.className = css;
  if (text !== undefined) node.textContent = text;
  return node;
};
function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const use = document.createElementNS(ns, "use");
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", "#" + name);
  svg.append(use);
  return svg;
}
function button(css, label, click) {
  const b = el("button", css);
  b.setAttribute("aria-label", label);
  b.addEventListener("click", click);
  return b;
}
const short = (value, n = 8) => value.slice(0, n) + "…" + value.slice(-5);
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
  b.append(icon("copy"));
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
    selected = index < 0 ? state.receipt.events.length - 1 : index;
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
function meta(name, symbol, value, full) {
  const m = el("div", "meta");
  const label = el("div", "label");
  label.append(icon(symbol), name);
  const row = el("div", "meta-value");
  row.append(el("span", "", value));
  row.title = full || value;
  if (full) row.append(copy(full, name.toLowerCase()));
  m.append(label, row);
  return m;
}
function check(label, yes, value, off) {
  const item = el("span", yes ? "check-item" : "check-item off");
  const verdict = el("span");
  verdict.append(
    icon(yes ? "check" : state.verified ? "info" : "x"),
    yes ? value : off,
  );
  item.append(el("b", "", label), verdict);
  return item;
}
function renderSummary() {
  const { receipt: r, verified, crashed, anchored, certified } = state;
  const n = r.events.length;
  const successes = r.events.filter((e) => e.status === "ok").length;
  const tampered = !verified;
  byId("summary").className =
    "summary" + (tampered ? " invalid" : crashed ? " checkpoint" : "");
  byId("seal-icon").setAttribute(
    "href",
    tampered ? "#x" : crashed ? "#alert" : "#check",
  );
  byId("heading").textContent = tampered
    ? "Tampering detected"
    : crashed
      ? "Checkpoint verified"
      : "Receipt verified";
  byId("summary-text").textContent = tampered
    ? "Chain mismatch at call " +
      number(demo.tampered) +
      ". The edited tool name invalidates this receipt."
    : crashed
      ? successes +
        " of " +
        n +
        " calls succeeded. The session was never finalized."
      : (n === 0
          ? "No tool calls recorded."
          : n === successes
            ? (n === 1
                ? "One tool call matches"
                : "All " + n + " tool calls match") + " the signed hash chain."
            : successes +
              " of " +
              n +
              " calls succeeded. The signed record is intact.") +
        (r.exitCode !== 0 ? " Exit code " + r.exitCode + "." : "");
  byId("checks").replaceChildren(
    check("Signature", verified, "Ed25519", "Invalid"),
    check(
      "Identity",
      certified,
      "Certified",
      verified ? "Label only" : "Unverified",
    ),
    check(
      "Witness",
      anchored,
      "Anchored",
      verified ? "Unchecked" : "Unverified",
    ),
    icon("next"),
  );
  byId("metadata").replaceChildren(
    meta("Actor", "user", r.actor),
    meta("Scope", "scope", r.scope),
    meta("Session ID", "receipt", short(r.session), r.session),
    meta("Root hash", "link", short(r.root), r.root),
  );
}
function status(event, i) {
  const broken = demo?.tampered === i;
  const ok = event.status === "ok" && !broken;
  const warn =
    !broken && ["incomplete", "cancel-requested"].includes(event.status);
  const s = el("span", "status" + (ok ? "" : warn ? " warn" : " bad"));
  s.append(
    icon(ok ? "check" : warn ? "clock" : "x"),
    broken
      ? "Edited"
      : ok
        ? "Success"
        : warn
          ? event.cancelRequested
            ? "Cancel requested"
            : "Incomplete"
          : event.status === "rpc-error"
            ? "RPC error"
            : "Tool error",
  );
  return s;
}
function renderTimeline() {
  const events = state.receipt.events;
  byId("count").textContent = events.length;
  const nav = byId("timeline");
  nav.replaceChildren();
  if (!events.length) nav.append(el("p", "empty", "No tool calls to inspect."));
  events.forEach((e, i) => {
    const row = button(
      "call" + (demo?.tampered === i ? " damaged" : ""),
      "Call " + number(i) + " · " + e.tool + " · " + e.status,
      () => {
        selected = i;
        for (const [j, each] of [...nav.children].entries())
          each.setAttribute("aria-pressed", j === selected);
        renderDetail();
      },
    );
    row.setAttribute("aria-pressed", i === selected);
    const body = el("div", "call-text");
    const head = el("div", "timeline-head");
    head.append(el("b", "", e.tool), status(e, i));
    const sub = el("div", "call-sub");
    sub.append(
      el("span", "", e.startedAt.slice(11, 23)),
      el("span", "", short(e.hash, 6)),
    );
    sub.title = e.startedAt + " UTC";
    body.append(head, sub);
    row.append(el("span", "node", number(i)), body, icon("next"));
    nav.append(row);
  });
}
function hash(label, value) {
  const node = el("div", "hash");
  const text = el("div", "hash-value");
  text.title = value;
  text.append(el("code", "", short(value)), copy(value, label.toLowerCase()));
  node.append(el("div", "label", label), text);
  return node;
}
function sectionTitle(label, symbol, caption) {
  const row = el("div", "heading-line");
  const name = el("div", "title");
  name.append(icon(symbol), label);
  row.append(name, el("div", "eyebrow", caption));
  return row;
}
function field(path, label, side) {
  const row = el("div", "field");
  const opening = state.disclosed.find((item) => item.path === path);
  const name = el("div", "field-name");
  const titles = el("div");
  titles.append(el("strong", "", label), el("small", "", side));
  name.append(titles);
  row.append(name);
  if (opening) row.append(el("code", "", JSON.stringify(opening.value)));
  else {
    const dots = el("span", "mask", "••••••••");
    dots.setAttribute("aria-label", "Hidden");
    row.append(dots);
  }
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
    control.append(icon(opening ? "hide" : "eye"), action);
    row.append(control);
  }
  return row;
}
function renderDetail() {
  const r = state.receipt;
  const e = r.events[selected];
  byId("detail").hidden = !e;
  if (!e) return;
  byId("call-index").textContent = "Call " + number(selected);
  byId("tool").textContent = e.tool;
  byId("result").replaceChildren(status(e, selected));
  const details = byId("details");
  details.hidden = jsonView;
  byId("json").hidden = !jsonView;
  byId("show-json").setAttribute("aria-pressed", jsonView);
  byId("show-detail").setAttribute("aria-pressed", !jsonView);
  byId("json").textContent = JSON.stringify(e, null, 2);
  const chain = el("div", "path");
  chain.append(
    hash(selected ? "Previous hash" : "Session seed", e.previous),
    icon("arrow"),
    hash("Event hash", e.hash),
  );
  details.replaceChildren(sectionTitle("Hash chain", "link", "SHA-256"), chain);
  const available = state.fields.filter((f) =>
    f.path.startsWith("/" + selected + "/"),
  );
  const opened = state.disclosed.filter((f) =>
    f.path.startsWith("/" + selected + "/"),
  );
  details.append(
    sectionTitle(
      r.selective ? "Selective disclosure" : "Call payload",
      "lock",
      r.selective
        ? opened.length + " of " + available.length + " revealed"
        : r.raw
          ? "Raw data"
          : "Hashed",
    ),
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
  details.append(list);
}
function render() {
  byId("inspector").hidden = false;
  byId("loading").hidden = true;
  renderSummary();
  byId("mode").textContent = demo ? "Interactive demo" : "Local file";
  byId("tamper").hidden = byId("interrupt").hidden = !demo;
  byId("tamper").setAttribute("aria-pressed", demo?.tampered != null);
  byId("tamper").querySelector("span").textContent =
    demo?.tampered != null ? "Restore call" : "Tamper with call";
  byId("interrupt").setAttribute("aria-pressed", !!demo?.crashed);
  byId("interrupt").querySelector("span").textContent = demo?.crashed
    ? "Full session"
    : "Simulate crash";
  byId("reset").querySelector("span").textContent = demo
    ? "Reset"
    : "Back to demo";
  byId("context").textContent = !state.verified
    ? "Disclosure is disabled until you restore the original call."
    : state.crashed
      ? "An incomplete call may have executed. Check its effects before retrying."
      : demo
        ? "Select a call to reveal individual fields or test a change to the signed data."
        : "Only fields already present in the imported file are available.";
  renderTimeline();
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
byId("about").onclick = byId("checks").onclick = about;
byId("show-detail").onclick = () => {
  jsonView = false;
  renderDetail();
};
byId("show-json").onclick = () => {
  jsonView = true;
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
byId("reset").onclick = () => runDemo(emptyDemo(), 0);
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
    selected = 0;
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
runDemo(emptyDemo());
