// Offline preview: renders the TUI with mock data into a virtual terminal and prints frames.
// Usage: npx tsx src/tui/preview.tsx [cols] [rows]
import { render } from "ink";
import { PassThrough, Writable } from "node:stream";
import React from "react";
import type { CaiApi } from "../api.js";
import type { CharacterInfo, Chat, Turn } from "../types.js";
import { App } from "./app.js";
import { Store } from "./store.js";

const cols = Number(process.argv[2] ?? 110);
const rows = Number(process.argv[3] ?? 32);

const now = Date.now();
const iso = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
const charId = "mock-char-0000000000000000000000000001";
const chatId = "mock-chat-1";

function turn(id: string, human: boolean, text: string, minAgo: number, extra: Partial<Turn> = {}): Turn {
  return {
    turn_key: { chat_id: chatId, turn_id: id },
    create_time: iso(minAgo),
    last_update_time: iso(minAgo),
    state: "STATE_OK",
    author: human ? { author_id: "1", name: "you", is_human: true } : { author_id: charId, name: "Captain Mira Voss" },
    candidates: [{ candidate_id: id + "-c1", raw_content: text, is_final: true }],
    primary_candidate_id: id + "-c1",
    ...extra,
  };
}

const character: CharacterInfo = {
  external_id: charId,
  name: "Captain Mira Voss",
  title: "Weary starship captain on the edge of the known map",
  description: "Commands the salvage cruiser *Lantern* with a crew of misfits.",
  greeting: "*The bridge lights flicker as Mira turns her chair toward you.* \"You're late, navigator.\"",
  visibility: "VISIBILITY_PUBLIC",
  avatar_file_name: "",
  user__username: "someone",
  participant__num_interactions: 182345,
};

const turns: Turn[] = [
  turn("t1", false, character.greeting, 30),
  turn("t2", true, "Sorry, the docking clamps on deck 3 jammed again. What did I miss?", 29),
  turn(
    "t3",
    false,
    '*Mira sighs and taps the holo-map, which blooms into a lattice of blue lines.*\n\n"Only the part where our fuel cells started reading **forty percent** and falling. We need a refuel before the Drift, and the nearest depot is run by people who don\'t like us much."\n\n- Option one: bargain\n- Option two: sneak in',
    28,
    {
      candidates: [
        { candidate_id: "t3-c0", raw_content: "An earlier draft of the reply.", is_final: true },
        { candidate_id: "t3-c1", raw_content: "", is_final: true },
      ],
    },
  ),
  turn("t4", true, "Let's try bargaining first. What do we have to trade?", 2),
  turn("t4b", false, "*Mira pulls up the cargo manifest and scrolls through it, frowning.*", 1),
  {
    ...turn("t5", false, '*She leans back, considering.* "We have spare reactor coils, a crate of', 1),
    candidates: [
      {
        candidate_id: "t5-c1",
        raw_content: '*She leans back, considering.* "We have spare reactor coils, a crate of',
        is_final: false,
      },
    ],
  },
];
turns[2].candidates[1].raw_content =
  '*Mira sighs and taps the holo-map, which blooms into a lattice of blue lines.*\n\n"Only the part where our fuel cells started reading **forty percent** and falling. We need a refuel before the Drift, and the nearest depot is run by people who don\'t like us much."\n\n- Option one: bargain\n- Option two: sneak in';
turns[2].primary_candidate_id = "t3-c1";

const recent: Chat[] = [
  { chat_id: chatId, character_id: charId, character_name: "Captain Mira Voss", create_time: iso(30) },
  { chat_id: "c2", character_id: "x2", character_name: "Librarian of the Sunken Archive", create_time: iso(60 * 5) },
  { chat_id: "c3", character_id: "x3", character_name: "Pip the Clockwork Fox", create_time: iso(60 * 30) },
  { chat_id: "c4", character_id: "x4", character_name: "Detective Rowan Hale", create_time: iso(60 * 24 * 3) },
  { chat_id: "c5", character_id: "x5", character_name: "Language Tutor (Spanish)", create_time: iso(60 * 24 * 20) },
].map((c) => ({ state: "STATE_ACTIVE", type: "TYPE_ONE_ON_ONE", visibility: "VISIBILITY_PRIVATE", creator_id: "1", ...c }));

class MockStore extends Store {
  constructor() {
    const found = [
      { external_id: "x6", name: "Orbital Gardener", title: "Tends a greenhouse ring around a gas giant", user__username: "fern", participant__num_interactions: 48211 },
      { external_id: "x7", name: "Retired Dragon Accountant", title: "Audits hoards. Very strict about receipts.", user__username: "ledger", participant__num_interactions: 1203554 },
      { external_id: "x8", name: "Night Train Conductor", title: "The train only stops for people who are lost", user__username: "rails", participant__num_interactions: 902113 },
    ];
    const api = { search: async () => ({ characters: found }), trending: async () => ({ trending_characters: found }) };
    super(api as unknown as CaiApi, "", { mode: "auto", cdp: "" });
    this.state = {
      me: { userId: "1", name: "you" },
      recent,
      recentLoading: false,
      conn: "online",
      transport: "chrome",
      generating: false,
      streaming: true,
      active: { characterId: charId, character, chatId, turns, hasMore: true, loadingOlder: false, loading: false },
    };
  }
  override async init() {}
  override async loadOlder() {}
}

let last = "";
const stdout = new Writable({
  write(chunk, _enc, cb) {
    last = chunk.toString();
    cb();
  },
}) as unknown as NodeJS.WriteStream;
Object.assign(stdout, { columns: cols, rows, isTTY: true });
const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
Object.assign(stdin, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });

const app = render(<App store={new MockStore()} />, { stdout, stdin, debug: true, exitOnCtrlC: false, patchConsole: false });
const show = (label: string) => {
  process.stdout.write(`\n===== ${label} (${cols}x${rows}) =====\n${last}\n`);
};
const keys = (s: string) => (stdin as unknown as PassThrough).write(s);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

await wait(200);
show("chat view, streaming reply");
keys("Hello *there*, this is a long draft message that should wrap inside the composer box nicely");
await wait(150);
show("typing in composer");
keys("\x7f"); // Backspace (DEL) should delete one char, not open help
await wait(100);
show("after Backspace (last char removed)");
keys("\x08"); // Ctrl+H with text in the composer
await wait(150);
show("help overlay via Ctrl+H");
keys("\x08"); // Ctrl+H again closes it
await wait(150);
show("help closed via Ctrl+H");
keys("\x15"); // ctrl+u clear
await wait(100);
await wait(300);
keys("\t");
await wait(100);
keys("\x1b[B");
await wait(150);
show("sidebar focused");
keys("\x0b"); // ctrl+k
await wait(150);
show("search overlay (trending)");
app.unmount();
process.exit(0);
