import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import { CaiApi, primaryText } from "./api.js";
import { tokenFromChrome } from "./chrome.js";
import { getToken, loadConfig, LOGIN_HELP, normaliseToken, saveConfig } from "./config.js";
import { CaiSocket, type Identity } from "./socket.js";
import { streamReply } from "./reply.js";
import type { TransportMode } from "./transport.js";
import type { Turn } from "./types.js";

const HELP = `cai - unofficial character.ai CLI

First time? Run \`cai browser\`, log in to character.ai in the window it opens,
then \`cai login --from-chrome\`. (\`cai login\` alone shows all the ways to get a token.)

Usage:
  cai [tui] [characterId]                                 full-screen chat app (default)
  cai browser                                             launch Chrome for login / chat relay
  cai logs [-n 20]                                        show the debug log (~/.local/state/caitools/cai.log)
  cai login --from-chrome [--cdp http://127.0.0.1:9222]   grab token from a logged-in Chrome
  cai login --token <token>                               save a token manually
  cai login                                               how to get a token
  cai whoami
  cai search <query>                                      find characters
  cai trending
  cai info <characterId>
  cai recent                                              your recent chats
  cai history <characterId> [--chat <chatId>] [-n 20]     show recent messages
  cai export <characterId> [--chat <chatId>] [-o file.md] whole chat as Markdown (stdout without -o)
  cai send <characterId> <message...> [--chat <chatId>] [--new]   prints every turn of the reply
  cai chat <characterId> [--chat <chatId>] [--new]        interactive chat (REPL)

Options:
  --json        print raw JSON where applicable
  --new         start a new chat instead of continuing the latest one
  --chat <id>   use a specific chat id
  --transport auto|direct|chrome   websocket transport (default auto: direct, then Chrome)
  --cdp <url>   Chrome DevTools endpoint (default http://127.0.0.1:9222)

Env: CAI_TOKEN overrides the saved token; CAI_DEBUG_WS=1 dumps websocket frames to stderr;
     CAI_LOG=<path> moves the debug log, CAI_LOG=off disables it.

In the REPL: /regen (new reply for the last message), /continue (let the character
take another turn), /new (new chat), /quit
`;

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "from-chrome": { type: "boolean" },
    cdp: { type: "string", default: "http://127.0.0.1:9222" },
    transport: { type: "string", default: "auto" },
    token: { type: "string" },
    chat: { type: "string" },
    new: { type: "boolean" },
    json: { type: "boolean" },
    n: { type: "string", short: "n", default: "20" },
    out: { type: "string", short: "o" },
    help: { type: "boolean", short: "h" },
  },
});

const [cmd, ...args] = positionals;
// Exit quietly when piped into `head` etc.
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EPIPE") process.exit(0);
  throw e;
});
const out = (s = "") => process.stdout.write(s + "\n");
const dim = (s: string) => (process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s);
const bold = (s: string) => (process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s);

function need(v: string | undefined, what: string): string {
  if (!v) throw new Error(`missing ${what}\n\n${HELP}`);
  return v;
}

async function identity(api: CaiApi): Promise<Identity> {
  const u = (await api.me()).user;
  return { userId: String(u.user.id), name: u.name || u.user.account?.name || u.user.username };
}

/** Resolve which chat to use: explicit --chat, else most recent for the character, else create one. */
async function resolveChat(api: CaiApi, sock: CaiSocket, characterId: string): Promise<{ chatId: string; greeting?: Turn }> {
  if (opts.chat) return { chatId: opts.chat };
  if (!opts.new) {
    const chats = await api.chatsForCharacter(characterId);
    if (chats.length) return { chatId: chats[0].chat_id };
  }
  const { chat, greeting } = await sock.createChat(characterId);
  return { chatId: chat.chat_id, greeting };
}

function printTurn(t: Turn) {
  const who = t.author.is_human ? bold("you") : bold(t.author.name);
  out(`${who}: ${primaryText(t)}\n`);
}

async function main() {
  if (opts.help) return out(HELP);

  if (cmd === "browser") return launchBrowser();

  if (cmd === "logs") {
    const { logPath } = await import("./log.js");
    const fs = await import("node:fs");
    if (!fs.existsSync(logPath)) return out(`No log yet (${logPath}).`);
    const lines = fs.readFileSync(logPath, "utf8").trimEnd().split("\n");
    out(dim(`${logPath} (last ${Math.min(+opts.n!, lines.length)} lines)`));
    return out(lines.slice(-Number(opts.n)).join("\n"));
  }

  if (!cmd || cmd === "tui" || (/^[\w-]{20,}$/.test(cmd) && args.length === 0)) {
    const { runTui } = await import("./tui/index.js");
    const character = cmd === "tui" ? args[0] : cmd;
    return runTui({ token: getToken(), character, transport: opts.transport as TransportMode, cdp: opts.cdp! });
  }

  if (cmd === "login") {
    const token = opts.token ? normaliseToken(opts.token) : opts["from-chrome"] ? await tokenFromChrome(opts.cdp) : undefined;
    if (!token) return out(LOGIN_HELP);
    const me = await identity(new CaiApi(token));
    const file = saveConfig({ ...loadConfig(), token });
    return out(`Logged in as ${me.name} (id ${me.userId}). Token saved to ${file}`);
  }

  const token = getToken();
  const api = new CaiApi(token);

  switch (cmd) {
    case "whoami": {
      const u = await api.me();
      if (opts.json) return out(JSON.stringify(u, null, 2));
      return out(`${u.user.name} (@${u.user.user.username}, id ${u.user.user.id})`);
    }

    case "search": {
      const r = await api.search(need(args.join(" "), "query"));
      if (opts.json) return out(JSON.stringify(r, null, 2));
      for (const c of r.characters) {
        out(`${bold(c.name)} ${dim(c.external_id)}`);
        const blurb = (c.title || c.description || "").replace(/\s+/g, " ").slice(0, 120);
        if (blurb) out(`  ${blurb}`);
        out(dim(`  by @${c.user__username ?? "?"} · ${c.participant__num_interactions ?? 0} chats`));
      }
      return;
    }

    case "trending": {
      const r = await api.trending();
      if (opts.json) return out(JSON.stringify(r, null, 2));
      for (const c of r.trending_characters ?? r.characters ?? []) out(`${bold(c.name)} ${dim(c.external_id)}  ${c.title ?? ""}`);
      return;
    }

    case "info": {
      const c = await api.characterInfo(need(args[0], "characterId"));
      if (opts.json) return out(JSON.stringify(c, null, 2));
      out(`${bold(c.name)} — ${c.title}`);
      out(dim(`by @${c.user__username} · ${c.participant__num_interactions} chats · ${c.visibility}`));
      if (c.description) out(`\n${c.description}`);
      if (c.greeting) out(`\n${dim("greeting:")} ${c.greeting}`);
      return;
    }

    case "recent": {
      const chats = await api.recentChats();
      if (opts.json) return out(JSON.stringify(chats, null, 2));
      for (const c of chats) out(`${bold(c.character_name ?? "?")} ${dim(c.character_id)}  chat ${dim(c.chat_id)}  ${dim(c.create_time)}`);
      return;
    }

    case "history": {
      const characterId = need(args[0], "characterId");
      const chatId = opts.chat ?? (await api.chatsForCharacter(characterId))[0]?.chat_id;
      if (!chatId) return out("No chats with that character yet.");
      const { turns } = await api.turns(chatId);
      const n = Number(opts.n);
      const shown = turns.slice(0, n).reverse();
      if (opts.json) return out(JSON.stringify(shown, null, 2));
      out(dim(`chat ${chatId}\n`));
      shown.forEach(printTurn);
      return;
    }

    case "export": {
      const characterId = need(args[0], "characterId");
      const chatId = opts.chat ?? (await api.chatsForCharacter(characterId))[0]?.chat_id;
      if (!chatId) return out("No chats with that character yet.");
      const { chatToMarkdown, exportChatFile, fetchAllTurns } = await import("./export.js");
      const character = await api.characterInfo(characterId).catch(() => undefined);
      if (opts.out) return out(`Saved ${await exportChatFile(api, chatId, character, opts.out)}`);
      const turns = await fetchAllTurns(api, chatId);
      if (opts.json) return out(JSON.stringify(turns, null, 2));
      return out(chatToMarkdown(turns, { chatId, character }));
    }

    case "send":
    case "chat": {
      const characterId = need(args[0], "characterId");
      const me = await identity(api);
      const sock = new CaiSocket(token, me, { mode: opts.transport as TransportMode, cdp: opts.cdp });
      try {
        await sock.connect();
        const info = await api.characterInfo(characterId);
        let { chatId, greeting } = await resolveChat(api, sock, characterId);

        if (cmd === "send") {
          const text = need(args.slice(1).join(" "), "message");
          const turns = await streamReply(sock, chatId, info.name, () => sock.sendMessage(characterId, chatId, text));
          if (opts.json) out(JSON.stringify(turns, null, 2));
          return;
        }

        // Interactive REPL
        out(dim(`Chatting with ${info.name} — chat ${chatId}. /regen, /continue, /new, /quit\n`));
        if (greeting) printTurn(greeting);
        else {
          const { turns } = await api.turns(chatId);
          turns.slice(0, 4).reverse().forEach(printTurn);
        }
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        let lastCharTurn: Turn | undefined;
        for (;;) {
          let line: string;
          try {
            line = (await rl.question(bold("you") + ": ")).trim();
          } catch {
            break; // EOF / Ctrl-D
          }
          if (!line) continue;
          if (line === "/quit" || line === "/exit") break;
          try {
            if (line === "/new") {
              const r = await sock.createChat(characterId);
              chatId = r.chat.chat_id;
              out(dim(`new chat ${chatId}`));
              if (r.greeting) printTurn(r.greeting);
              continue;
            }
            if (line === "/regen") {
              const target = lastCharTurn ?? (await api.turns(chatId)).turns.find((t) => !t.author.is_human);
              if (!target) {
                out(dim("nothing to regenerate"));
                continue;
              }
              const t = target;
              const got = await streamReply(sock, chatId, info.name, () => sock.regenerate(characterId, t.turn_key));
              lastCharTurn = got.at(-1) ?? lastCharTurn;
            } else if (line === "/continue" || line === "/c") {
              const got = await streamReply(sock, chatId, info.name, () => sock.continueTurn(characterId, chatId));
              lastCharTurn = got.at(-1) ?? lastCharTurn;
            } else {
              const got = await streamReply(sock, chatId, info.name, () => sock.sendMessage(characterId, chatId, line));
              lastCharTurn = got.at(-1) ?? lastCharTurn;
            }
            out();
          } catch (e) {
            out(dim(`error: ${(e as Error).message}`));
          }
        }
        rl.close();
      } finally {
        await sock.close();
      }
      return;
    }

    default:
      out(HELP);
      process.exitCode = 1;
  }
}

/** Start Chrome with a dedicated profile and DevTools port, for `login --from-chrome` and the chat relay. */
async function launchBrowser() {
  const { spawn } = await import("node:child_process");
  const os = await import("node:os");
  const path = await import("node:path");
  const fs = await import("node:fs");
  const candidates = [
    process.env.CAI_CHROME,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean) as string[];
  const bin = candidates.find((c) => fs.existsSync(c));
  if (!bin) throw new Error("Chrome not found; set CAI_CHROME to its path");
  const port = new URL(opts.cdp!).port || "9222";
  const profile = path.join(os.homedir(), ".config", "caitools", "chrome-profile");
  const child = spawn(bin, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "https://character.ai/"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  out(`Started Chrome (DevTools on port ${port}, profile ${profile}).`);
  out("Log in to character.ai there, then run: cai login --from-chrome");
}

main().catch((e) => {
  process.stderr.write(`cai: ${(e as Error).message}\n`);
  process.exit(1);
});
