import { randomUUID, sign, type KeyObject } from "node:crypto";
import {
  CHECKPOINT,
  digest,
  object,
  isId,
  checkKey,
  summary,
  type Call,
  type Context,
  type Receipt,
} from "./verifier.mjs";
export { CHECKPOINT, verifyReceipt, type Receipt } from "./verifier.mjs";
import type { Vault } from "./vault.js";

export class Recorder {
  private readonly session = randomUUID();
  private calls: Call[] = [];
  private pending = new Map<string | number, Call>();
  private context: Context;
  constructor(
    context: Context,
    private readonly changed?: () => void,
    private readonly vault?: Vault,
  ) {
    this.context = { ...context };
  }
  get allCallsSettled() {
    return this.calls.length > 0 && this.pending.size === 0;
  }
  private capture(data: unknown) {
    return this.context.raw ? structuredClone(data) : { sha256: digest(data) };
  }
  observe(direction: "client" | "server", message: unknown) {
    if (!object(message) || message.jsonrpc !== "2.0")
      throw Error("Invalid JSON-RPC message");
    const { id, params, method } = message;
    if (direction === "client") {
      if (
        method === "notifications/cancelled" &&
        object(params) &&
        isId(params.requestId)
      ) {
        const call = this.pending.get(params.requestId);
        if (call) {
          call.cancelRequested = true;
          call.status = "cancel-requested";
          this.changed?.();
        }
      }
      if (method !== "tools/call") return;
      if (
        !isId(id) ||
        !object(params) ||
        typeof params.name !== "string" ||
        !params.name ||
        this.pending.has(id)
      )
        throw Error("Invalid or duplicate tool request");
      const call: Call = {
        id,
        tool: params.name,
        arguments: this.capture(params.arguments ?? {}),
        startedAt: new Date().toISOString(),
        finishedAt: null,
        output: null,
        status: "incomplete",
        cancelRequested: false,
      };
      this.calls.push(call);
      this.pending.set(id, call);
      this.changed?.();
      return;
    }
    if (method !== undefined || !isId(id)) return;
    const call = this.pending.get(id);
    if (!call) return;
    if ("result" in message === "error" in message)
      throw Error("Invalid tool response");
    call.output = this.capture(
      "error" in message ? message.error : message.result,
    );
    call.status =
      "error" in message
        ? "rpc-error"
        : object(message.result) && message.result.isError === true
          ? "tool-error"
          : "ok";
    call.finishedAt = new Date().toISOString();
    this.pending.delete(id);
    this.changed?.();
  }
  // Preserve the v1 all-raw or all-hashed contract even if a tool echoes a token.
  protectCredentials(secrets: ReadonlySet<string>) {
    const contains = (value: unknown) => {
      const text = JSON.stringify(value);
      return Array.from(secrets).some((secret) =>
        text.includes(JSON.stringify(secret).slice(1, -1)),
      );
    };
    if (
      contains([
        this.context.actor,
        this.context.scope,
        ...this.calls.map((c) => [c.id, c.tool]),
      ])
    )
      throw Error(
        "Credential in visible receipt metadata. Refusing to record this change.",
      );
    if (
      !this.context.raw ||
      !this.calls.some((c) => contains([c.arguments, c.output]))
    )
      return false;
    this.context.raw = false;
    for (const call of this.calls) {
      call.arguments = this.capture(call.arguments);
      if (call.finishedAt !== null) call.output = this.capture(call.output);
    }
    return true;
  }
  finish(key: KeyObject, exitCode: number): Receipt {
    checkKey(key, "private");
    const session = this.session;
    const redact = exitCode === CHECKPOINT && this.context.raw;
    const selective =
      !!this.vault &&
      this.context.raw &&
      (this.calls.length > 0 || exitCode !== CHECKPOINT);
    let root = digest({ session });
    const events = this.calls.map((call, index) => {
      const entry = { ...call, previous: root };
      if (selective) {
        entry.arguments = this.vault!.commit(
          session,
          index,
          "arguments",
          call.arguments,
        );
        if (call.finishedAt !== null)
          entry.output = this.vault!.commit(
            session,
            index,
            "output",
            call.output,
          );
      } else if (redact) {
        entry.arguments = { sha256: digest(call.arguments) };
        if (call.finishedAt !== null)
          entry.output = { sha256: digest(call.output) };
      }
      root = digest(entry);
      return { ...entry, hash: root };
    });
    const data = {
      ...this.context,
      raw: this.context.raw && !redact && !selective,
      ...(this.context.identity || selective
        ? { format: "mcp-receipt/v2" as const, selective }
        : { format: "mcp-receipt/v1" as const }),
      session,
      exitCode,
      events,
      root,
    };
    return {
      ...data,
      signature: sign(null, summary(data), key).toString("base64"),
    };
  }
}
