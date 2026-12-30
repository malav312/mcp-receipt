import { emitKeypressEvents, type Key } from "node:readline";
import { CHECKPOINT, readEvidence } from "./verifier.mjs";

type Evidence = ReturnType<typeof readEvidence>;
function overview({ receipt: r, anchored }: Evidence) {
  const checkpoint = r.exitCode === CHECKPOINT;
  const open = r.events.filter(pending).length;
  const session = checkpoint
    ? "CHECKPOINT   Unfinished"
    : "FINAL   Server exit " + r.exitCode;
  return {
    session:
      session +
      "   /   " +
      r.events.length +
      (r.events.length === 1 ? " call" : " calls"),
    warning: open ? open + " unresolved. Check server before retrying." : "",
    trust:
      (r.identity ? "Certified" : "Label only") +
      "   " +
      (anchored ? "Anchored" : "No proof"),
    context: safe(r.actor) + "  /  " + safe(r.scope),
  };
}
type Demo = (session: number, edit?: number) => Evidence;
type Tone = "plain" | "title" | "ok" | "warn" | "error" | "selected";
const styles = {
  plain: "0",
  title: "1",
  ok: "32",
  warn: "33",
  error: "31",
  selected: "7",
};

// Keep signed strings from controlling the terminal or changing column widths.
function safe(value: string) {
  return value.replace(
    /[^ -~]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}
const fit = (s: string, w: number) =>
  s.length > w ? s.slice(0, w - 1) + "…" : s.padEnd(w);
const number = (n: number) => String(n + 1).padStart(2, "0");
const rule = (w: number) => "─".repeat(w);
const short = (s: string) => s.slice(0, 12) + "…" + s.slice(-6);
const pending = (e: Evidence["receipt"]["events"][number]) =>
  e.status === "incomplete" || e.status === "cancel-requested";

export class Inspector {
  private selected = 0;
  private session = 0;
  private reveal = false;
  private json = false;
  private offset = 0;
  private lastOffset = 0;
  private failure = "";
  private evidence: Evidence;
  private demo?: Demo;
  constructor(input: Evidence | Demo) {
    if (typeof input === "function") this.demo = input;
    this.evidence = typeof input === "function" ? input(0) : input;
    this.focus();
  }
  private focus() {
    const calls = this.evidence.receipt.events;
    const open = calls.findIndex(pending);
    this.select(
      open >= 0
        ? open
        : Math.max(
            0,
            calls.findIndex((e) => e.status !== "ok"),
          ),
    );
  }
  private select(index: number) {
    this.selected = Math.max(
      0,
      Math.min(index, this.evidence.receipt.events.length - 1),
    );
    this.reveal = false;
    this.json = false;
    this.offset = 0;
  }
  key(k: string) {
    if (this.failure) {
      if (k === "r") this.failure = "";
      return;
    }
    switch (k) {
      case "up":
        this.select(this.selected - 1);
        break;
      case "down":
        this.select(this.selected + 1);
        break;
      case "home":
        this.select(0);
        break;
      case "end":
        this.select(this.evidence.receipt.events.length - 1);
        break;
      case "pageup":
        this.offset = Math.max(0, this.offset - 1);
        break;
      case "pagedown":
        this.offset = Math.min(this.lastOffset, this.offset + 1);
        break;
      case "j":
        this.json = !this.json;
        this.offset = 0;
        this.reveal = false;
        break;
      case "d":
        if (
          !this.evidence.fields.some((f) =>
            f.path.startsWith("/" + this.selected + "/"),
          )
        )
          break;
        this.reveal = !this.reveal;
        this.json = false;
        this.offset = 0;
        break;
      case "c":
        if (this.demo) {
          this.session = 1 - this.session;
          this.evidence = this.demo(this.session);
          this.focus();
        }
        break;
      case "t":
        if (this.demo) {
          this.reveal = false;
          try {
            this.demo(this.session, this.selected);
          } catch (err) {
            if (
              !(err instanceof Error) ||
              !/^Chain mismatch at step \d+$/.test(err.message)
            )
              throw err;
            this.failure = err.message;
          }
        }
    }
  }
  render(columns: number, rows: number, color: boolean) {
    const w = Math.max(1, Math.min(columns - 2, 140));
    const paint = (s: string, t: Tone) =>
      color && t !== "plain" ? "\x1b[" + styles[t] + "m" + s + "\x1b[0m" : s;
    const lines: string[] = [];
    const line = (s: string, t: Tone = "plain") =>
      lines.push(paint(fit(s, w).trimEnd(), t));
    const { receipt: r, fields } = this.evidence;
    const events = r.events;
    const e = events[this.selected];
    const checkpoint = r.exitCode === CHECKPOINT;
    if (columns < 46 || rows < 14)
      return ["Resize to 46x14 or larger. Q quits.".slice(0, w)];
    line(
      "mcp-receipt   /   " +
        (this.demo ? "pantry demo" : "inspect") +
        "   /   " +
        safe(r.session).slice(0, 12),
      "title",
    );
    line(rule(w));
    if (this.failure) {
      line("REJECTED   " + this.failure, "error");
      line("The edited tool name broke the signed chain.");
      line("The original receipt is unchanged.");
      line("R Restore original    Q Quit", "title");
      return lines;
    }
    const info = overview(this.evidence);
    line(info.session, checkpoint || r.exitCode !== 0 ? "warn" : "title");
    if (info.warning) line(info.warning, "warn");
    lines.push(paint("Signature verified", "ok") + "   " + info.trust);
    line(info.context);
    line(rule(w));
    if (!e) {
      line("No tool calls recorded.");
      line("Q Quit");
      return lines;
    }
    const wide = w >= 78;
    const left = wide ? Math.max(34, Math.min(42, Math.floor(w * 0.41))) : 0;
    const width = wide ? w - left - 3 : w;
    const height = rows - lines.length - (this.demo ? 4 : 3);
    const listHeight = wide
      ? height
      : Math.max(1, Math.min(5, Math.floor(height / 3)));
    const detailHeight = wide ? height : height - listHeight;
    const start = Math.max(
      0,
      Math.min(
        this.selected - Math.floor(listHeight / 2),
        events.length - listHeight,
      ),
    );
    const visible = events.slice(start, start + listHeight);
    const statusWidth = Math.min(
      16,
      Math.max(8, ...visible.map((e) => safe(e.status).length)),
    );
    const calls = visible.map((call, j) => {
      const i = start + j;
      const ms = call.finishedAt
        ? Date.parse(call.finishedAt) - Date.parse(call.startedAt)
        : NaN;
      const time = Number.isFinite(ms) && ms >= 0 ? ms + "ms" : "";
      const prefix = (i === this.selected ? "› " : "  ") + number(i) + " ";
      const size = wide ? left : w;
      return paint(
        fit(
          prefix +
            fit(
              safe(call.tool),
              Math.max(3, size - prefix.length - statusWidth - 6),
            ) +
            " " +
            fit(safe(call.status), statusWidth) +
            time.padStart(5),
          size,
        ),
        i === this.selected
          ? "selected"
          : call.status === "ok"
            ? "plain"
            : "warn",
      );
    });
    const details: string[] = [];
    function add(text: string) {
      for (let i = 0; i < text.length; i += width)
        details.push(text.slice(i, i + width));
    }
    const openings = fields.filter((f) =>
      f.path.startsWith("/" + this.selected + "/"),
    );
    if (this.json) {
      const {
        tool,
        status,
        startedAt,
        finishedAt,
        cancelRequested,
        previous,
        hash,
      } = e;
      for (const row of JSON.stringify(
        {
          tool,
          status,
          startedAt,
          finishedAt,
          cancelRequested,
          previous,
          hash,
        },
        null,
        2,
      ).split("\n"))
        add(safe(row));
    } else {
      if (!this.reveal)
        add(
          "Call " +
            number(this.selected) +
            "   " +
            safe(e.status) +
            "   " +
            safe(e.tool),
        );
      if (!this.reveal && pending(e)) add("No final reply. Outcome unknown.");
      if (!this.reveal && e.cancelRequested) add("Cancellation requested");
      if (openings.length) {
        if (!this.reveal)
          add(
            "D Show " +
              openings.length +
              (openings.length === 1
                ? " disclosed field"
                : " disclosed fields"),
          );
        if (this.reveal)
          for (const f of openings) {
            const path = safe(f.path.split("/").slice(2).join("/"));
            const value = safe(JSON.stringify(f.value));
            if (path.length + value.length + 3 <= width)
              add(path + " = " + value);
            else {
              add(path);
              add(value);
            }
          }
      } else
        add(
          r.raw
            ? "Raw payload hidden"
            : r.selective
              ? "No fields disclosed"
              : "Payload hashed",
        );
      add("Started    " + safe(e.startedAt));
      if (e.finishedAt) add("Finished   " + safe(e.finishedAt));
      add("Previous   " + short(e.previous));
      add("SHA-256    " + short(e.hash));
      add("Root       " + short(r.root));
    }
    this.lastOffset = Math.max(0, details.length - detailHeight);
    this.offset = Math.min(this.offset, this.lastOffset);
    const view = details.slice(this.offset, this.offset + detailHeight);
    if (wide) {
      for (let i = 0; i < height; i++)
        lines.push((calls[i] ?? " ".repeat(left)) + " │ " + (view[i] ?? ""));
    } else lines.push(...calls, ...view);
    while (lines.length < rows - (this.demo ? 4 : 3)) lines.push("");
    line(rule(w));
    line(
      "↑↓ Call  J " +
        (this.json ? "Details" : "JSON") +
        (openings.length ? "  D " + (this.reveal ? "Hide" : "Reveal") : "") +
        "  Q Quit" +
        (this.lastOffset ? "  PgUp/Dn" : ""),
      "title",
    );
    if (this.demo)
      line(
        "C " +
          (checkpoint ? "Full session" : "Crash session") +
          "   T Test tampering",
      );
    return lines;
  }
}

export function inspect(input: Evidence | Demo) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY || process.env.TERM === "dumb") {
    const info = overview(typeof input === "function" ? input(0) : input);
    console.log(
      [
        info.session,
        info.warning,
        "Signature verified   " + info.trust,
        info.context,
      ]
        .filter(Boolean)
        .join("\n"),
    );
    console.log("Use an interactive terminal to inspect calls.");
    return;
  }
  const ui = new Inspector(input);
  const raw = stdin.isRaw;
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  function stop() {
    stdin.off("keypress", press);
    stdout.off("resize", draw);
    for (const s of signals) process.off(s, stop);
    stdin.setRawMode(raw);
    stdin.pause();
    stdout.write("\x1b[0m\x1b[?25h\x1b[?1049l");
  }
  function draw() {
    try {
      const rows = ui.render(
        stdout.columns,
        stdout.rows,
        !process.env.NO_COLOR,
      );
      stdout.write("\x1b[H\x1b[2J" + rows.join("\r\n"));
    } catch {
      stop();
      console.error("Cannot display receipt.");
      process.exitCode = 1;
    }
  }
  function press(_: string, key: Key) {
    if (
      key.name === "q" ||
      key.name === "escape" ||
      (key.ctrl && ["c", "d"].includes(key.name ?? ""))
    )
      return stop();
    try {
      ui.key(key.name ?? "");
    } catch {
      stop();
      process.exitCode = 1;
      return;
    }
    draw();
  }
  emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.on("keypress", press);
  for (const s of signals) process.on(s, stop);
  stdout.on("resize", draw);
  stdout.write("\x1b[?1049h\x1b[?25l");
  draw();
}

export function inspectFile(args: string[]) {
  if (
    !args[0] ||
    !args.some((arg) => arg === "--public" || arg.startsWith("--public="))
  )
    throw Error(
      "Usage: inspect FILE --public KEY [--authority KEY] [--anchor PROOF --witness KEY]",
    );
  try {
    inspect(readEvidence(args));
  } catch (error) {
    if (
      error instanceof Error &&
      /^Chain mismatch at step \d+$/.test(error.message)
    )
      throw error;
    throw Error(
      "Cannot verify receipt. Check the document, public keys and proof.",
    );
  }
}
