// Append-only debug log, so a failure in the full-screen TUI (which owns the terminal) leaves a
// trace. Default: ~/.local/state/caitools/cai.log. CAI_LOG=<path> moves it, CAI_LOG=off disables.
// Websocket frames are logged (truncated). They contain chat text but never the auth token.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_BYTES = 5 * 1024 * 1024;

export const logPath =
  process.env.CAI_LOG && process.env.CAI_LOG !== "off"
    ? path.resolve(process.env.CAI_LOG)
    : path.join(process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state"), "caitools", "cai.log");

const enabled = process.env.CAI_LOG !== "off";
let fd: number | undefined;

function open(): number | undefined {
  if (!enabled) return undefined;
  if (fd !== undefined) return fd;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    try {
      if (fs.statSync(logPath).size > MAX_BYTES) fs.renameSync(logPath, logPath + ".1");
    } catch {
      /* no log yet */
    }
    fd = fs.openSync(logPath, "a", 0o600);
    fs.writeSync(fd, `\n----- ${new Date().toISOString()} pid ${process.pid} ${process.argv.slice(2).join(" ")}\n`);
  } catch {
    fd = undefined;
  }
  return fd;
}

const redact = (s: string) => s.replace(/(Token\s+)[A-Za-z0-9._-]{8,}/g, "$1<redacted>");

export function log(kind: string, msg: string | object) {
  const f = open();
  if (f === undefined) return;
  let text = typeof msg === "string" ? msg : JSON.stringify(msg);
  if (text.length > 4000) text = text.slice(0, 4000) + `… (+${text.length - 4000} chars)`;
  try {
    fs.writeSync(f, `${new Date().toISOString().slice(11, 23)} ${kind.padEnd(6)} ${redact(text)}\n`);
  } catch {
    /* logging must never break the app */
  }
}

export function logError(context: string, e: unknown) {
  const err = e instanceof Error ? `${e.name}: ${e.message}${e.stack ? "\n" + e.stack.split("\n").slice(1, 6).join("\n") : ""}` : String(e);
  log("ERROR", `${context}: ${err}`);
}
