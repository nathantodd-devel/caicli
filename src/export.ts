// Export a whole chat as Markdown (used by the TUI's /export and `cai export`).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CaiApi, primaryText } from "./api.js";
import type { CharacterInfo, Turn } from "./types.js";

/** Every turn of a chat, oldest first (follows next_token through all pages). */
export async function fetchAllTurns(api: CaiApi, chatId: string): Promise<Turn[]> {
  const all: Turn[] = [];
  const seen = new Set<string>();
  let nextToken: string | undefined;
  for (let page = 0; page < 1000; page++) {
    const r = await api.turns(chatId, { nextToken });
    const fresh = r.turns.filter((t) => !seen.has(t.turn_key.turn_id));
    for (const t of fresh) seen.add(t.turn_key.turn_id);
    all.push(...fresh);
    nextToken = r.meta?.next_token;
    if (!nextToken || !fresh.length) break;
  }
  return all.reverse();
}

function stamp(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function chatToMarkdown(turns: Turn[], opts: { chatId: string; character?: CharacterInfo }): string {
  const c = opts.character;
  const name = (c?.name ?? turns.find((t) => !t.author.is_human)?.author.name ?? "").trim() || "character";
  const out: string[] = [`# Chat with ${name}`, ""];
  const meta = [c?.title && `*${c.title.replace(/\s+/g, " ").trim()}*`, c && `character \`${c.external_id}\``, `chat \`${opts.chatId}\``]
    .filter(Boolean)
    .join(" · ");
  out.push(meta, `Exported ${stamp(new Date().toISOString())} · ${turns.length} messages`, "", "---", "");
  for (const t of turns) {
    const author = (t.author.name ?? "").trim();
    const who = t.author.is_human ? `${author || "You"} (you)` : author || name;
    const when = stamp(t.create_time);
    out.push(`**${who}**${when ? ` · ${when}` : ""}`, "", primaryText(t).trim() || "*(empty)*", "");
  }
  return out.join("\n");
}

function slug(s: string): string {
  return s.normalize("NFKD").replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "chat";
}

/** Fetch, format and write a chat. Default file: ./<character>-<chat id prefix>.md */
export async function exportChatFile(api: CaiApi, chatId: string, character?: CharacterInfo, file?: string): Promise<string> {
  const turns = await fetchAllTurns(api, chatId);
  const md = chatToMarkdown(turns, { chatId, character });
  if (file?.startsWith("~/")) file = path.join(os.homedir(), file.slice(2));
  const target = path.resolve(file || `${slug(character?.name ?? "chat")}-${chatId.slice(0, 8)}.md`);
  fs.writeFileSync(target, md);
  return target;
}
