import type { CaiSocket } from "./socket.js";
import type { Turn } from "./types.js";

/**
 * Run a generation and stream *every* character turn it produces to stdout. A reply can be several
 * turns in a row, and later turns may arrive after the request itself resolved, so we keep
 * listening until nothing is still being written and no new turn showed up for a moment.
 */
export async function streamReply(
  sock: CaiSocket,
  chatId: string,
  name: string,
  run: () => Promise<Turn>,
  opts: { settleMs?: number; maxWaitMs?: number } = {},
): Promise<Turn[]> {
  const settleMs = opts.settleMs ?? 1500;
  const maxWaitMs = opts.maxWaitMs ?? 20_000;
  const shown = new Map<string, string>(); // turn_id -> text already printed
  const turns = new Map<string, Turn>();
  let current: string | undefined; // turn currently being printed
  let lastActivity = Date.now();
  const tty = process.stdout.isTTY;
  const label = tty ? `\x1b[1m${name}\x1b[0m: ` : "";
  const cont = tty ? "\x1b[2m  ┊ \x1b[0m" : "";

  const textOf = (t: Turn) =>
    (t.candidates.find((c) => c.candidate_id === t.primary_candidate_id) ?? t.candidates.at(-1))?.raw_content ?? "";
  const isFinal = (t: Turn) =>
    (t.candidates.find((c) => c.candidate_id === t.primary_candidate_id) ?? t.candidates.at(-1))?.is_final !== false;

  const prevOnTurn = sock.onTurn;
  sock.onTurn = (t) => {
    prevOnTurn?.(t);
    if (t.turn_key.chat_id !== chatId || t.author.is_human) return;
    lastActivity = Date.now();
    const id = t.turn_key.turn_id;
    turns.set(id, t);
    const full = textOf(t);
    if (current !== id) {
      if (current !== undefined) process.stdout.write("\n");
      // first turn gets the name, follow-up turns in the same reply get a continuation mark
      process.stdout.write(current === undefined ? label : cont);
      current = id;
    }
    const before = shown.get(id) ?? "";
    process.stdout.write(full.startsWith(before) ? full.slice(before.length) : "\n" + full);
    shown.set(id, full);
  };

  try {
    await run();
    const deadline = Date.now() + maxWaitMs;
    for (;;) {
      const writing = [...turns.values()].some((t) => !isFinal(t));
      if (!writing && Date.now() - lastActivity >= settleMs) break;
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    sock.onTurn = prevOnTurn;
    if (current !== undefined) process.stdout.write("\n");
  }
  return [...turns.values()];
}
