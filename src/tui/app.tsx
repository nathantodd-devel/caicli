import { Box, Text, useApp, useInput, useStdout } from "ink";
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { primaryText } from "../api.js";
import type { Chat, SearchCharacter, Turn } from "../types.js";
import * as ed from "./editor.js";
import { compactNumber, hardWrap, pad, renderBody, theme, timeLabel, truncate } from "./format.js";
import type { Store } from "./store.js";
import { formatWait } from "../waiting.js";
import stringWidth from "string-width";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SIDEBAR_W = 30;

type Focus = "composer" | "sidebar";

// Ctrl+H arrives as "\b", which Ink reports as key.backspace; the usual Backspace key is "\x7f"
// (key.delete). Some Windows consoles send "\b" for Backspace, so there we only treat "\b" as
// Ctrl+H once we've seen a real "\x7f" Backspace.
let seenDelBackspace = false;
function isCtrlH(key: { backspace: boolean; delete: boolean; meta: boolean }): boolean {
  if (key.delete) seenDelBackspace = true;
  return key.backspace && !key.meta && (process.platform !== "win32" || seenDelBackspace);
}
type Overlay = null | "search" | "help" | "info" | "chats";

function useDimensions() {
  const { stdout } = useStdout();
  const [dims, setDims] = useState({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
  useEffect(() => {
    const on = () => setDims({ cols: stdout.columns, rows: stdout.rows });
    stdout.on("resize", on);
    return () => void stdout.off("resize", on);
  }, [stdout]);
  return dims;
}

function useTicker(active: boolean, ms = 80) {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setN((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [active, ms]);
  return n;
}

// ------------------------------------------------------------------ transcript layout

interface TurnRender {
  key: string;
  lines: string[];
}

const turnCache = new Map<string, TurnRender>();

function renderTurn(
  t: Turn,
  width: number,
  opts: { isLast: boolean; continued: boolean; charName: string; spin: string },
): string[] {
  const cand = t.candidates.find((c) => c.candidate_id === t.primary_candidate_id) ?? t.candidates.at(-1);
  const text = cand?.raw_content ?? "";
  const streaming = cand ? cand.is_final === false : false;
  const failed = t.state === "STATE_FAILED";
  const pending = t.turn_key.turn_id.startsWith("pending:");
  const finals = t.candidates.filter((c) => c.is_final !== false);
  const idx = finals.findIndex((c) => c.candidate_id === t.primary_candidate_id);
  const cacheKey = [
    t.turn_key.turn_id,
    t.primary_candidate_id,
    text.length,
    streaming,
    failed,
    pending,
    width,
    opts.isLast,
    opts.continued,
    finals.length,
    streaming ? opts.spin : "",
  ].join("|");
  const hit = turnCache.get(t.turn_key.turn_id);
  if (hit && hit.key === cacheKey) return hit.lines;

  const human = !!t.author.is_human;
  const name = human ? theme.user(t.author.name || "you") : theme.char(t.author.name || opts.charName);
  // Consecutive turns by the same character are one "run": only the first gets the name header.
  let header = opts.continued
    ? `${theme.faint("┊")} ${theme.dim(timeLabel(t.create_time))}`
    : `${human ? theme.user("●") : theme.char("◆")} ${name}  ${theme.dim(timeLabel(t.create_time))}`;
  if (!human && opts.isLast && (finals.length > 1 || !streaming)) {
    const pos = finals.length > 1 ? `${idx + 1}/${finals.length}` : "1/1";
    header += "  " + theme.faint("‹ ") + theme.dim(pos) + theme.faint(" ›");
  }
  if (streaming) header += "  " + theme.accent(opts.spin);
  if (pending && !failed) header += "  " + theme.faint("sending…");
  if (failed) header += "  " + theme.error("✕ not sent");

  const bodyW = Math.max(10, width - 3);
  let body = text ? renderBody(text, bodyW) : streaming ? [theme.dim("…")] : [theme.faint("(empty)")];
  if (streaming && text) body = [...body.slice(0, -1), (body.at(-1) ?? "") + theme.accent("▍")];
  const lines = [header, ...body.map((l) => "  " + l), ""];
  turnCache.set(t.turn_key.turn_id, { key: cacheKey, lines });
  return lines;
}

// ------------------------------------------------------------------ App

export function App({ store, initialCharacter }: { store: Store; initialCharacter?: string }) {
  const s = useSyncExternalStore(store.subscribe, store.getState);
  const { exit } = useApp();
  const { cols, rows } = useDimensions();

  const [focus, setFocus] = useState<Focus>("composer");
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [editor, setEditor] = useState<ed.EditorState>(ed.empty);
  const [history, setHistory] = useState<string[]>([]);
  const [histIdx, setHistIdx] = useState<number | null>(null);
  const [scroll, setScroll] = useState(0); // lines from bottom
  const [sel, setSel] = useState(0); // sidebar selection
  const draftRef = useRef<string>("");
  /** Editing an existing message: which turn, and the composer is loaded with its text. */
  const [editing, setEditing] = useState<{ turnId: string; who: string } | null>(null);

  const replying = s.generating || s.streaming;
  const busy = replying || s.conn === "connecting" || !!s.active?.loading || s.recentLoading || !!s.retryAt;
  const tick = useTicker(busy);
  const spin = SPINNER[tick % SPINNER.length];

  useEffect(() => {
    if (initialCharacter) void store.openChat(initialCharacter);
  }, [initialCharacter, store]);

  // Terminal title
  useEffect(() => {
    const n = s.active?.character?.name;
    process.stdout.write(`\x1b]0;${n ? `${n} · caicli` : "caicli"}\x07`);
  }, [s.active?.character?.name]);

  // New chat → jump to bottom, drop any edit in progress
  useEffect(() => {
    setScroll(0);
    setEditing(null);
  }, [s.active?.chatId]);

  // ---------------------------------------------------------- geometry
  const sidebarW = cols >= 90 ? SIDEBAR_W : 0;
  const mainW = cols - sidebarW;
  const innerW = Math.max(20, mainW - 4); // composer inner width
  const composerLayout = ed.layout(editor, innerW - 2);
  const composerRows = Math.min(8, Math.max(1, composerLayout.rows.length));
  const composerH = composerRows + 2 + (editing ? 1 : 0);
  const transcriptH = Math.max(3, rows - 2 - composerH);
  const transcriptW = Math.max(20, mainW - 3);

  // ---------------------------------------------------------- transcript lines
  const turns = s.active?.turns ?? [];
  const charName = s.active?.character?.name ?? "";
  const allLines = useMemo(() => {
    const out: string[] = [];
    turns.forEach((t, i) => {
      const prev = turns[i - 1];
      const continued = !!prev && !t.author.is_human && !prev.author.is_human && prev.author.author_id === t.author.author_id;
      out.push(...renderTurn(t, transcriptW, { isLast: i === turns.length - 1, continued, charName, spin }));
    });
    return out;
  }, [turns, transcriptW, charName, spin]);

  const maxScroll = Math.max(0, allLines.length - transcriptH);
  const clampedScroll = Math.min(scroll, maxScroll);

  // Auto-load older turns when scrolled to the top
  useEffect(() => {
    if (s.active?.hasMore && !s.active.loadingOlder && allLines.length > 0 && clampedScroll >= maxScroll) {
      void store.loadOlder();
    }
  }, [clampedScroll, maxScroll, s.active?.hasMore, s.active?.loadingOlder, allLines.length, store]);

  // Keep viewport anchored when older lines are prepended
  const prevLen = useRef(allLines.length);
  const prevChat = useRef(s.active?.chatId);
  useEffect(() => {
    const grew = allLines.length - prevLen.current;
    if (prevChat.current === s.active?.chatId && grew > 0 && scroll > 0) setScroll((x) => x + grew);
    prevLen.current = allLines.length;
    prevChat.current = s.active?.chatId;
  }, [allLines.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------- sidebar items
  const chats = s.recent;
  const sidebarItems = 1 + chats.length; // 0 = search

  const openSidebarItem = useCallback(
    (i: number) => {
      if (i === 0) return setOverlay("search");
      const c = chats[i - 1];
      if (c) void store.openChat(c.character_id, c.chat_id);
      setFocus("composer");
    },
    [chats, store],
  );

  // ---------------------------------------------------------- editing
  const editableTurns = useCallback(
    () => (store.getState().active?.turns ?? []).filter((t) => !t.turn_key.turn_id.startsWith("pending:")),
    [store],
  );
  const startEdit = useCallback(
    (t: Turn | undefined) => {
      if (!t) return store.toast("Nothing to edit");
      if (store.busy) return store.toast("Still replying — Esc to stop", "info");
      const text = primaryText(t);
      setEditing({ turnId: t.turn_key.turn_id, who: t.author.is_human ? "your message" : `${t.author.name}'s message` });
      setEditor({ text, cursor: text.length });
      setHistIdx(null);
    },
    [store],
  );
  /** Move the edit to the previous (-1) or next (+1) message. */
  const shiftEdit = useCallback(
    (dir: -1 | 1) => {
      if (!editing) return;
      const ts = editableTurns();
      const i = ts.findIndex((t) => t.turn_key.turn_id === editing.turnId);
      const t = ts[i + dir];
      if (t) startEdit(t);
    },
    [editing, editableTurns, startEdit],
  );
  const cancelEdit = useCallback(() => {
    setEditing(null);
    setEditor(ed.empty);
  }, []);

  // ---------------------------------------------------------- commands
  const quitting = useRef(false);
  const quit = useCallback(async () => {
    if (quitting.current) process.exit(0); // second Ctrl+C while shutting down: force it
    quitting.current = true;
    await store.shutdown();
    exit();
  }, [exit, store]);

  const runSlash = useCallback(
    (line: string): boolean => {
      const [cmd, ...rest] = line.slice(1).split(/\s+/);
      const arg = rest.join(" ");
      switch (cmd) {
        case "new":
          void store.newChat();
          return true;
        case "regen":
        case "r":
          void store.regenerate();
          return true;
        case "continue":
        case "c":
          void store.continueTurn();
          return true;
        case "undo":
          void store.undo();
          return true;
        case "info":
          setOverlay("info");
          return true;
        case "help":
        case "?":
          setOverlay("help");
          return true;
        case "search":
        case "s":
          searchSeed.current = arg;
          setOverlay("search");
          return true;
        case "quit":
        case "q":
        case "exit":
          void quit();
          return true;
        case "reconnect":
          void store.reconnectNow();
          return true;
        case "edit":
        case "e": {
          const ts = editableTurns();
          const t = arg === "mine" || arg === "me" ? ts.findLast((t) => t.author.is_human) : ts.at(-1);
          startEdit(t);
          return false; // keep the composer: it now holds the message being edited
        }
        case "chats":
          if (!s.active) store.toast("Open a chat first");
          else setOverlay("chats");
          return true;
        case "export":
          void store.exportActive(arg || undefined);
          return true;
        default:
          store.toast(`Unknown command /${cmd} — try /help`, "error");
          return true;
      }
    },
    [quit, store, editableTurns, startEdit, s.active],
  );
  const searchSeed = useRef("");


  const submit = useCallback(() => {
    const text = editor.text.trim();
    if (editing) {
      if (!text) return store.toast("A message can't be empty — Esc to cancel");
      void store.editTurn(editing.turnId, editor.text.trim());
      setEditing(null);
      setEditor(ed.empty);
      return;
    }
    if (!text) return;
    if (text.startsWith("/") && !text.startsWith("//")) {
      if (!runSlash(text)) return;
    } else {
      if (!s.active?.chatId) return store.toast("Open a chat first — Ctrl+K to find a character", "info");
      if (replying) return store.toast("Still replying — Esc to stop", "info");
      void store.send(text.startsWith("//") ? text.slice(1) : text);
      setScroll(0);
    }
    setHistory((h) => (h.at(-1) === text ? h : [...h, text].slice(-100)));
    setHistIdx(null);
    setEditor(ed.empty);
  }, [editor.text, editing, runSlash, s.active?.chatId, replying, store]);

  // ---------------------------------------------------------- input
  useInput(
    (input, key) => {
      // Global keys
      if (key.ctrl && input === "c") {
        if (replying && store.abort()) return;
        return void quit();
      }
      if (key.escape) {
        if (editing) return cancelEdit();
        if (replying) return store.abort();
        if (focus === "sidebar") return setFocus("composer");
        return;
      }
      if (key.ctrl && input === "k") return setOverlay("search");
      if (key.ctrl && input === "n") return void store.newChat();
      if (key.ctrl && input === "r") return void store.regenerate();
      if (key.ctrl && input === "g") return void store.continueTurn();
      if (key.ctrl && input === "o") return setOverlay("info");
      if (key.ctrl && input === "x") return void store.undo();
      if (key.ctrl && input === "l") return void store.refreshRecent();
      if (isCtrlH(key)) return setOverlay("help");
      if (key.tab) return setFocus((f) => (f === "composer" && sidebarW ? "sidebar" : "composer"));

      // Scrolling (works in any focus)
      const page = Math.max(1, transcriptH - 3);
      if (key.pageUp) return setScroll((x) => Math.min(maxScroll, Math.min(x, maxScroll) + page));
      if (key.pageDown) return setScroll((x) => Math.max(0, Math.min(x, maxScroll) - page));
      if (key.meta && key.upArrow) return setScroll((x) => Math.min(maxScroll, Math.min(x, maxScroll) + 3));
      if (key.meta && key.downArrow) return setScroll((x) => Math.max(0, x - 3));
      if (key.meta && key.leftArrow) return void store.cycleCandidate(-1);
      if (key.meta && key.rightArrow) return void store.cycleCandidate(1);

      if (focus === "sidebar") {
        if (key.upArrow || input === "k") return setSel((x) => Math.max(0, x - 1));
        if (key.downArrow || input === "j") return setSel((x) => Math.min(sidebarItems - 1, x + 1));
        if (key.return || input === "l") return openSidebarItem(sel);
        if (input === "?") return setOverlay("help");
        if (input === "/") return setOverlay("search");
        if (input === "q") return void quit();
        return;
      }

      // Composer
      if (key.return && (key.meta || key.shift)) return setEditor((e) => ed.insert(e, "\n"));
      if (key.return) {
        if (!editing && !editor.text.trim() && s.active?.chatId) return void store.continueTurn(); // let them keep talking
        return submit();
      }
      if (input === "\n") return setEditor((e) => ed.insert(e, "\n")); // Ctrl+J
      if (key.backspace || key.delete) return setEditor((e) => (key.meta ? ed.deleteWordBack(e) : ed.backspace(e)));
      if (key.ctrl && input === "w") return setEditor(ed.deleteWordBack);
      if (key.ctrl && input === "u") return setEditor(ed.killToStart);
      if (key.ctrl && input === "a") return setEditor(ed.lineStart);
      if (key.ctrl && input === "e") {
        if (!editor.text && !editing && s.active?.chatId) return startEdit(editableTurns().at(-1));
        return setEditor(ed.lineEnd);
      }
      if (key.ctrl && input === "d") return setEditor(ed.deleteForward);
      if (key.meta && input === "b") return setEditor(ed.wordLeftS);
      if (key.meta && input === "f") return setEditor(ed.wordRightS);
      if (key.leftArrow) {
        if (!editor.text && !editing) return void store.cycleCandidate(-1);
        return setEditor(key.ctrl ? ed.wordLeftS : ed.left);
      }
      if (key.rightArrow) {
        if (!editor.text && !editing) return void store.cycleCandidate(1);
        return setEditor(key.ctrl ? ed.wordRightS : ed.right);
      }
      if (key.upArrow) {
        const moved = ed.vertical(editor, -1);
        if (moved) return setEditor(moved);
        if (editing) return shiftEdit(-1);
        if (!history.length) return;
        if (histIdx === null) draftRef.current = editor.text;
        const ni = histIdx === null ? history.length - 1 : Math.max(0, histIdx - 1);
        setHistIdx(ni);
        return setEditor({ text: history[ni], cursor: history[ni].length });
      }
      if (key.downArrow) {
        const moved = ed.vertical(editor, 1);
        if (moved) return setEditor(moved);
        if (editing) return shiftEdit(1);
        if (histIdx === null) return;
        const ni = histIdx + 1;
        if (ni >= history.length) {
          setHistIdx(null);
          return setEditor({ text: draftRef.current, cursor: draftRef.current.length });
        }
        setHistIdx(ni);
        return setEditor({ text: history[ni], cursor: history[ni].length });
      }
      if (key.ctrl || key.meta) return;
      if (input) setEditor((e) => ed.insert(e, input));
    },
    { isActive: overlay === null },
  );

  // ---------------------------------------------------------- render
  const header = renderHeader(s, cols, spin);
  const footer = renderFooter(s, cols, focus, overlay, !!editing);

  let main: React.ReactNode;
  if (overlay === "search") {
    main = (
      <SearchOverlay
        store={store}
        width={mainW}
        height={rows - 2}
        seed={searchSeed.current}
        onClose={() => {
          searchSeed.current = "";
          setOverlay(null);
        }}
        onPick={(c, fresh) => {
          searchSeed.current = "";
          setOverlay(null);
          setFocus("composer");
          void store.openChat(c.external_id, undefined, { forceNew: fresh });
        }}
      />
    );
  } else if (overlay === "help") {
    main = <HelpOverlay width={mainW} height={rows - 2} onClose={() => setOverlay(null)} />;
  } else if (overlay === "info") {
    main = (
      <InfoOverlay store={store} width={mainW} height={rows - 2} onClose={() => setOverlay(null)} onChats={() => setOverlay("chats")} />
    );
  } else if (overlay === "chats") {
    main = (
      <ChatsOverlay
        store={store}
        width={mainW}
        height={rows - 2}
        onClose={() => setOverlay(null)}
        onPick={(chatId) => {
          setOverlay(null);
          setFocus("composer");
          if (s.active && chatId !== s.active.chatId) void store.openChat(s.active.characterId, chatId);
        }}
        onNew={() => {
          setOverlay(null);
          setFocus("composer");
          void store.newChat();
        }}
      />
    );
  } else {
    main = (
      <Box flexDirection="column" width={mainW} height={rows - 2}>
        <Transcript
          s={s}
          lines={allLines}
          width={transcriptW}
          height={transcriptH}
          scroll={clampedScroll}
          maxScroll={maxScroll}
          spin={spin}
        />
        {editing && (
          <Text wrap="truncate">
            {theme.warn(" ✎ Editing " + editing.who) + theme.dim("  ·  Enter save · Esc cancel · ↑↓ at the edge: other messages")}
          </Text>
        )}
        <Composer
          editing={!!editing}
          layout={composerLayout}
          visibleRows={composerRows}
          width={mainW}
          focused={focus === "composer"}
          placeholder={
            s.active?.chatId
              ? `Message ${s.active.character?.name ?? ""}…  (Enter send · empty Enter = let them continue)`
              : "Ctrl+K to find a character, or pick a chat on the left"
          }
          disabled={replying}
        />
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={cols} height={rows}>
      <Text wrap="truncate">{header}</Text>
      <Box flexDirection="row" height={rows - 2}>
        {sidebarW > 0 && (
          <Sidebar
            chats={chats}
            loading={s.recentLoading}
            activeChatId={s.active?.chatId}
            sel={sel}
            focused={focus === "sidebar" && overlay === null}
            width={sidebarW}
            height={rows - 2}
            spin={spin}
          />
        )}
        {main}
      </Box>
      <Text wrap="truncate">{footer}</Text>
    </Box>
  );
}

// ------------------------------------------------------------------ header / footer

function renderHeader(s: ReturnType<Store["getState"]>, cols: number, spin: string): string {
  const left = theme.accentBg(" ✦ caicli ") + " ";
  const conn =
    s.conn === "online"
      ? theme.ok("● ") + theme.dim(`online${s.transport ? ` · ${s.transport}` : ""}`)
      : s.waiting
        ? theme.warn("● ") + theme.dim(`waiting room · ${formatWait(s.waiting)}`)
      : s.conn === "connecting"
        ? theme.warn(spin + " ") + theme.dim("connecting")
        : s.conn === "offline"
          ? theme.error("● ") +
            theme.dim(
              s.retryAt ? `offline · retrying in ${Math.max(1, Math.ceil((s.retryAt - Date.now()) / 1000))}s` : "offline · /reconnect",
            )
          : theme.dim("○");
  const user = s.me && cols >= 100 ? theme.dim(truncate(s.me.name, 20)) + "  " : "";
  const right = user + conn + " ";
  const room = cols - stringW(left) - stringW(right) - 1;
  const c = s.active?.character;
  let mid = "";
  if (c && room > 4) {
    const name = truncate(c.name, room);
    const titleRoom = room - stringW(name) - 2;
    const title = c.title && titleRoom > 8 ? "  " + truncate(c.title.replace(/\s+/g, " "), titleRoom) : "";
    mid = theme.char(name) + theme.dim(title);
  } else if (!c && room > 12) mid = theme.dim("no chat open");
  return left + mid + " ".repeat(Math.max(1, cols - stringW(left) - stringW(mid) - stringW(right))) + right;
}

function renderFooter(
  s: ReturnType<Store["getState"]>,
  cols: number,
  focus: Focus,
  overlay: Overlay,
  editing: boolean,
): string {
  if (s.toast) {
    const color = s.toast.kind === "error" ? theme.error : s.toast.kind === "ok" ? theme.ok : theme.warn;
    return " " + color(truncate(s.toast.text, cols - 2));
  }
  const k = (key: string, label: string) => theme.accent(key) + theme.dim(" " + label);
  let hints: string[];
  if (overlay) hints = [k("Esc", "close")];
  else if (editing) hints = [k("Enter", "save edit"), k("Esc", "cancel"), k("↑↓", "other messages")];
  else if (s.generating || s.streaming) hints = [k("Esc", "stop"), k("PgUp/PgDn", "scroll")];
  else if (focus === "sidebar") hints = [k("↑↓", "select"), k("Enter", "open"), k("Tab", "composer"), k("/", "search"), k("^H", "help")];
  else
    hints = [
      k("Enter", "send"),
      k("←→", "swipe"),
      k("^R", "regen"),
      k("^G", "continue"),
      k("^K", "search"),
      k("^N", "new chat"),
      k("^X", "undo"),
      k("Tab", "chats"),
      k("^H", "help"),
    ];
  let out = " ";
  for (const h of hints) {
    if (stringW(out + h) + 3 > cols) break;
    out += h + theme.faint("  ·  ");
  }
  return out.replace(/\s*\S*·\S*\s*$/, "");
}

function stringW(s: string) {
  return stringWidth(s);
}

// ------------------------------------------------------------------ sidebar

function Sidebar(props: {
  chats: Chat[];
  loading: boolean;
  activeChatId?: string;
  sel: number;
  focused: boolean;
  width: number;
  height: number;
  spin: string;
}) {
  const { chats, sel, focused, width, height, activeChatId } = props;
  const inner = width - 2;
  const listH = height - 3;
  const items: string[] = [];
  const searchLabel = pad(theme.accent(" ⌕ ") + "Find a character", inner);
  items.push(sel === 0 && focused ? theme.accentBg(pad(" ⌕ Find a character", inner)) : searchLabel);
  chats.forEach((c, i) => {
    const active = c.chat_id === activeChatId;
    const time = timeLabel(c.create_time);
    const nameW = inner - 3 - time.length - 1;
    const name = truncate(c.character_name ?? "?", nameW);
    const mark = active ? theme.accent("▸ ") : "  ";
    const plain = pad(` ${active ? "▸" : " "} ${name}`, inner - time.length - 1) + " " + time;
    if (sel === i + 1 && focused) items.push(theme.accentBg(pad(plain, inner)));
    else items.push(pad(" " + mark + (active ? theme.bold(name) : name), inner - time.length - 1) + " " + theme.dim(time));
  });
  const start = Math.max(0, Math.min(sel - Math.floor(listH / 2), items.length - listH));
  const view = items.slice(start, start + listH);
  return (
    <Box
      flexDirection="column"
      width={width}
      height={height}
      borderStyle="round"
      borderColor={focused ? "magenta" : "gray"}
    >
      <Text>{theme.heading(" Chats ") + (props.loading ? theme.dim(props.spin) : theme.dim(`${chats.length}`))}</Text>
      {view.map((l, i) => (
        <Text key={i} wrap="truncate">
          {l}
        </Text>
      ))}
    </Box>
  );
}

// ------------------------------------------------------------------ transcript

function Transcript(props: {
  s: ReturnType<Store["getState"]>;
  lines: string[];
  width: number;
  height: number;
  scroll: number;
  maxScroll: number;
  spin: string;
}) {
  const { s, lines, width, height, scroll, maxScroll, spin } = props;
  const a = s.active;

  if (!a) return <Welcome width={width + 3} height={height} />;
  if (a.loading && !a.turns.length) {
    return (
      <Box width={width + 3} height={height} justifyContent="center" alignItems="center">
        <Text>{theme.accent(spin) + theme.dim(" loading chat…")}</Text>
      </Box>
    );
  }

  const end = lines.length - scroll;
  const start = Math.max(0, end - height);
  const view = lines.slice(start, end);
  const topNote =
    start === 0
      ? a.loadingOlder
        ? theme.dim(`${spin} loading earlier messages…`)
        : a.hasMore
          ? theme.dim("↑ more history")
          : theme.faint("— start of conversation —")
      : null;
  const out = topNote && view.length >= height ? [topNote, ...view.slice(1)] : topNote ? [topNote, ...view] : view;
  while (out.length < height) out.unshift("");

  // scrollbar
  const bar: string[] = [];
  const total = lines.length;
  if (total > height) {
    const thumb = Math.max(1, Math.round((height * height) / total));
    const pos = Math.round(((maxScroll - scroll) / Math.max(1, maxScroll)) * (height - thumb));
    for (let i = 0; i < height; i++) bar.push(i >= pos && i < pos + thumb ? theme.dim("┃") : theme.faint("│"));
  }

  return (
    <Box flexDirection="row" width={width + 3} height={height}>
      <Box flexDirection="column" width={width + 1} paddingLeft={1}>
        {out.slice(-height).map((l, i) => (
          <Text key={i} wrap="truncate">
            {l || " "}
          </Text>
        ))}
      </Box>
      <Box flexDirection="column" width={2}>
        {bar.map((b, i) => (
          <Text key={i}>{b}</Text>
        ))}
        {scroll > 0 && bar.length === 0 ? <Text>{theme.dim("↓")}</Text> : null}
      </Box>
    </Box>
  );
}

function Welcome({ width, height }: { width: number; height: number }) {
  const lines = [
    theme.accent("✦  caicli"),
    "",
    theme.dim("a terminal client for character.ai"),
    "",
    theme.accent("Ctrl+K") + theme.dim("  find a character"),
    theme.accent("Tab   ") + theme.dim("  browse your chats"),
    theme.accent("Ctrl+H") + theme.dim("  all shortcuts"),
  ];
  return (
    <Box width={width} height={height} flexDirection="column" justifyContent="center" alignItems="center">
      {lines.map((l, i) => (
        <Text key={i}>{l || " "}</Text>
      ))}
    </Box>
  );
}

// ------------------------------------------------------------------ composer

function Composer(props: {
  layout: ReturnType<typeof ed.layout>;
  visibleRows: number;
  width: number;
  focused: boolean;
  placeholder: string;
  disabled: boolean;
  editing?: boolean;
}) {
  const { layout, visibleRows, width, focused, placeholder, disabled, editing } = props;
  const innerW = width - 4;
  const empty = layout.rows.length === 1 && layout.rows[0] === "";
  const first = Math.max(0, Math.min(layout.row - visibleRows + 1, layout.rows.length - visibleRows));
  const rows = layout.rows.slice(first, first + visibleRows);
  return (
    <Box borderStyle="round" borderColor={focused ? (editing ? "cyan" : disabled ? "yellow" : "magenta") : "gray"} width={width} paddingX={1}>
      <Box flexDirection="column" width={innerW}>
        {empty ? (
          <Text wrap="truncate">
            {focused ? theme.accentBg(" ") : " "}
            {theme.faint(truncate(placeholder, innerW - 2))}
          </Text>
        ) : (
          rows.map((r, i) => {
            const rowIdx = first + i;
            const prompt = rowIdx === 0 ? theme.accent("› ") : "  ";
            if (!focused || rowIdx !== layout.row) return <Text key={i}>{prompt + r}</Text>;
            const chars = [...r];
            // map column -> char index
            let w = 0;
            let ci = 0;
            while (ci < chars.length && w < layout.col) {
              w += stringW(chars[ci]);
              ci++;
            }
            const before = chars.slice(0, ci).join("");
            const at = chars[ci] ?? " ";
            const after = chars.slice(ci + 1).join("");
            return <Text key={i}>{prompt + before + theme.accentBg(at) + after}</Text>;
          })
        )}
      </Box>
    </Box>
  );
}

// ------------------------------------------------------------------ overlays

function OverlayFrame(props: { title: string; width: number; height: number; children: React.ReactNode }) {
  return (
    <Box flexDirection="column" width={props.width} height={props.height} borderStyle="round" borderColor="magenta" paddingX={1}>
      <Text>{theme.heading(props.title)}</Text>
      {props.children}
    </Box>
  );
}

function SearchOverlay(props: {
  store: Store;
  width: number;
  height: number;
  seed: string;
  onClose: () => void;
  onPick: (c: SearchCharacter, fresh: boolean) => void;
}) {
  const { store, width, height } = props;
  const [q, setQ] = useState<ed.EditorState>({ text: props.seed, cursor: props.seed.length });
  const [results, setResults] = useState<SearchCharacter[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string>();
  const [sel, setSel] = useState(0);
  const spin = SPINNER[useTicker(loading) % SPINNER.length];
  const seq = useRef(0);

  useEffect(() => {
    const id = ++seq.current;
    const query = q.text.trim();
    setLoading(true);
    const t = setTimeout(
      async () => {
        try {
          let r: SearchCharacter[];
          if (query) r = (await store.api.search(query)).characters ?? [];
          else {
            const tr = await store.api.trending();
            r = tr.trending_characters ?? tr.characters ?? [];
          }
          if (id !== seq.current) return;
          setResults(r);
          setErr(undefined);
          setSel(0);
        } catch (e) {
          if (id === seq.current) setErr((e as Error).message.split("\n")[0]);
        } finally {
          if (id === seq.current) setLoading(false);
        }
      },
      query ? 300 : 0,
    );
    return () => clearTimeout(t);
  }, [q.text, store]);

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c")) return props.onClose();
    if (key.upArrow) return setSel((x) => Math.max(0, x - 1));
    if (key.downArrow || key.tab) return setSel((x) => Math.min(results.length - 1, x + 1));
    if (key.return) {
      const c = results[sel];
      if (c) props.onPick(c, key.meta);
      return;
    }
    if (key.ctrl && input === "n") {
      const c = results[sel];
      if (c) props.onPick(c, true);
      return;
    }
    if (key.delete || key.backspace) return setQ(ed.backspace);
    if (key.ctrl && input === "w") return setQ(ed.deleteWordBack);
    if (key.ctrl && input === "u") return setQ(ed.empty);
    if (key.leftArrow) return setQ(ed.left);
    if (key.rightArrow) return setQ(ed.right);
    if (key.ctrl || key.meta) return;
    if (input) setQ((e) => ed.insert(e, input.replace(/\n/g, " ")));
  });

  const inner = width - 4;
  const per = 3;
  const listH = height - 6;
  const visible = Math.max(1, Math.floor(listH / per));
  const start = Math.max(0, Math.min(sel - Math.floor(visible / 2), results.length - visible));
  const before = q.text.slice(0, q.cursor);
  const at = q.text[q.cursor] ?? " ";
  const after = q.text.slice(q.cursor + 1);

  return (
    <OverlayFrame title={q.text.trim() ? "Search characters" : "Trending characters"} width={width} height={height}>
      <Text>
        {theme.accent("⌕ ") + before + theme.accentBg(at) + after}
        {loading ? "  " + theme.dim(spin) : ""}
      </Text>
      <Text>{theme.faint("─".repeat(Math.max(0, inner)))}</Text>
      {err ? <Text>{theme.error(err)}</Text> : null}
      {!loading && !err && results.length === 0 ? <Text>{theme.dim("No characters found")}</Text> : null}
      {results.slice(start, start + visible).map((c, i) => {
        const active = start + i === sel;
        const title = (c.title || c.description || "").replace(/\s+/g, " ");
        const meta = `@${c.user__username ?? "?"} · ${compactNumber(c.participant__num_interactions)} chats`;
        const nameLine = (active ? theme.accent("▸ ") : "  ") + (active ? theme.char(c.name) : theme.bold(c.name)) + "  " + theme.dim(meta);
        return (
          <Box key={c.external_id} flexDirection="column">
            <Text wrap="truncate">{nameLine}</Text>
            <Text wrap="truncate">{"  " + (active ? title : theme.dim(title)) || " "}</Text>
            <Text> </Text>
          </Box>
        );
      })}
      <Box flexGrow={1} />
      <Text>{theme.dim("↑↓ select · Enter open/continue · Ctrl+N new chat · Esc close")}</Text>
    </OverlayFrame>
  );
}

function HelpOverlay(props: { width: number; height: number; onClose: () => void }) {
  useInput((input, key) => {
    if (key.escape || key.return || input === "q" || input === "?" || isCtrlH(key) || (key.ctrl && input === "c")) {
      props.onClose();
    }
  });
  const rows: [string, string][] = [
    ["Enter", "send message"],
    ["Alt+Enter / Ctrl+J", "new line"],
    ["← → (empty input)", "swipe between alternative replies (→ past the last = new reply)"],
    ["Alt+← / Alt+→", "swipe, even while typing"],
    ["Ctrl+R", "regenerate the latest reply"],
    ["Ctrl+G / Enter on empty", "let the character continue (takes another turn)"],
    ["Esc / Ctrl+C", "stop a reply that is being written"],
    ["Ctrl+X", "undo: delete your last message and every reply after it"],
    ["Ctrl+E on empty input, /edit", "edit the latest message (↑↓ to pick another, Enter save, Esc cancel)"],
    ["/edit mine", "edit your own last message"],
    ["Ctrl+N", "start a new chat with this character"],
    ["Ctrl+K", "search characters (empty = trending)"],
    ["Ctrl+O", "character info (c there: all your chats with them)"],
    ["/chats", "all your chats with this character"],
    ["/export [file]", "save the whole chat as Markdown"],
    ["Tab", "switch between composer and chat list"],
    ["PgUp / PgDn, Alt+↑↓", "scroll the conversation (loads older history)"],
    ["↑ ↓", "move between lines / recall sent messages"],
    ["Ctrl+A/E, Ctrl+W/U, Alt+B/F", "line start/end, delete word/line, word jump"],
    ["Ctrl+L", "refresh chat list"],
    ["Ctrl+H or /help", "this help (? also works in the chat list)"],
    ["Ctrl+C", "quit"],
    ["", ""],
    ["/new /regen /continue /undo", "slash commands"],
    ["/info", ""],
    ["/search <q> /reconnect /quit", ""],
    ["//text", "send a message that starts with /"],
  ];
  const kw = Math.min(30, Math.floor(props.width * 0.38));
  return (
    <OverlayFrame title="Keyboard shortcuts" width={props.width} height={props.height}>
      <Text> </Text>
      {rows.map(([k, v], i) => (
        <Text key={i} wrap="truncate">
          {"  " + theme.accent(pad(truncate(k, kw - 1), kw)) + theme.dim(truncate(v, props.width - kw - 6))}
        </Text>
      ))}
      <Box flexGrow={1} />
      <Text>{theme.dim("Esc or Ctrl+H to close")}</Text>
    </OverlayFrame>
  );
}

function InfoOverlay(props: { store: Store; width: number; height: number; onClose: () => void; onChats: () => void }) {
  const s = props.store.getState();
  const c = s.active?.character;
  const [scroll, setScroll] = useState(0);
  const inner = props.width - 4;
  const lines = useMemo(() => {
    if (!c) return [theme.dim("No character selected.")];
    const out: string[] = [];
    out.push(theme.char(c.name) + "  " + theme.dim(c.title ?? ""));
    out.push(
      theme.dim(
        `by @${c.user__username} · ${compactNumber(c.participant__num_interactions)} chats · ${String(c.visibility).toLowerCase()}`,
      ),
    );
    out.push(theme.faint(c.external_id));
    if (s.active?.chatId) out.push(theme.faint("chat " + s.active.chatId));
    out.push("");
    if (c.description) {
      out.push(theme.heading("Description"));
      out.push(...renderBody(c.description, inner));
      out.push("");
    }
    if (c.greeting) {
      out.push(theme.heading("Greeting"));
      out.push(...renderBody(c.greeting, inner));
    }
    return out.flatMap((l) => hardWrap(l, inner));
  }, [c, inner, s.active?.chatId]);
  const h = props.height - 4;
  useInput((input, key) => {
    if (key.escape || key.return || input === "q" || (key.ctrl && (input === "c" || input === "o"))) return props.onClose();
    if (input === "c" && c) return props.onChats();
    if (key.downArrow || input === "j") setScroll((x) => Math.min(Math.max(0, lines.length - h), x + 1));
    if (key.upArrow || input === "k") setScroll((x) => Math.max(0, x - 1));
    if (key.pageDown) setScroll((x) => Math.min(Math.max(0, lines.length - h), x + h));
    if (key.pageUp) setScroll((x) => Math.max(0, x - h));
  });
  return (
    <OverlayFrame title="Character" width={props.width} height={props.height}>
      {lines.slice(scroll, scroll + h).map((l, i) => (
        <Text key={i} wrap="truncate">
          {l || " "}
        </Text>
      ))}
      <Box flexGrow={1} />
      <Text>{theme.dim("↑↓ scroll · c your chats with them · Esc close")}</Text>
    </OverlayFrame>
  );
}

/** Every chat you have with the open character, with a preview of how each one ends. */
function ChatsOverlay(props: {
  store: Store;
  width: number;
  height: number;
  onClose: () => void;
  onPick: (chatId: string) => void;
  onNew: () => void;
}) {
  const { store } = props;
  const s = store.getState();
  const name = s.active?.character?.name ?? "this character";
  const [chats, setChats] = useState<Chat[] | null>(null);
  const [err, setErr] = useState<string>();
  const [previews, setPreviews] = useState<Record<string, { text: string; who: string; when: string; } | null>>({});
  const [sel, setSel] = useState(0);
  const spin = SPINNER[useTicker(chats === null) % SPINNER.length];

  useEffect(() => {
    let live = true;
    store
      .characterChats()
      .then((cs) => {
        if (!live) return;
        setChats(cs);
        const cur = cs.findIndex((c) => c.chat_id === s.active?.chatId);
        if (cur > 0) setSel(cur);
        // Previews: the newest message of each chat, a few at a time.
        const queue = cs.slice(0, 40);
        const worker = async () => {
          for (let c = queue.shift(); c && live; c = queue.shift()) {
            const chatId = c.chat_id;
            try {
              const last = (await store.api.turns(chatId)).turns[0];
              if (!live) return;
              setPreviews((p) => ({
                ...p,
                [chatId]: last
                  ? { text: primaryText(last).replace(/\s+/g, " "), who: last.author.is_human ? "you" : last.author.name, when: last.create_time }
                  : null,
              }));
            } catch {
              if (live) setPreviews((p) => ({ ...p, [chatId]: null }));
            }
          }
        };
        void Promise.all([worker(), worker(), worker(), worker()]);
      })
      .catch((e) => live && setErr((e as Error).message.split("\n")[0]));
    return () => {
      live = false;
    };
  }, [store]); // eslint-disable-line react-hooks/exhaustive-deps

  const list = chats ?? [];
  useInput((input, key) => {
    if (key.escape || input === "q" || (key.ctrl && (input === "c" || input === "o"))) return props.onClose();
    if (key.upArrow || input === "k") return setSel((x) => Math.max(0, x - 1));
    if (key.downArrow || input === "j") return setSel((x) => Math.min(list.length - 1, x + 1));
    if (key.pageUp) return setSel((x) => Math.max(0, x - 5));
    if (key.pageDown) return setSel((x) => Math.min(list.length - 1, x + 5));
    if (key.ctrl && input === "n") return props.onNew();
    if (key.return && list[sel]) return props.onPick(list[sel].chat_id);
  });

  const inner = props.width - 4;
  const per = 2; // lines per chat
  const visible = Math.max(1, Math.floor((props.height - 4) / per));
  const first = Math.max(0, Math.min(sel - Math.floor(visible / 2), list.length - visible));
  const lines: string[] = [];
  if (err) lines.push(theme.error(err));
  else if (chats === null) lines.push(theme.dim(spin + " loading…"));
  else if (!list.length) lines.push(theme.dim("No chats yet — Ctrl+N starts one."));
  list.slice(first, first + visible).forEach((c, i) => {
    const idx = first + i;
    const on = idx === sel;
    const p = previews[c.chat_id];
    const current = c.chat_id === s.active?.chatId ? theme.ok(" ● open") : "";
    const head =
      (on ? theme.accent("› ") : "  ") +
      (on ? theme.char(timeLabel(p?.when ?? c.create_time) || "—") : theme.dim(timeLabel(p?.when ?? c.create_time) || "—")) +
      theme.faint(`  started ${timeLabel(c.create_time)} · ${c.chat_id.slice(0, 8)}`) +
      current;
    const body =
      p === undefined ? theme.faint("…") : p === null ? theme.faint("(empty)") : theme.dim(p.who + ": ") + p.text;
    lines.push(truncate(head, inner), "    " + truncate(body, inner - 4));
  });

  return (
    <OverlayFrame title={`Your chats with ${name}`} width={props.width} height={props.height}>
      {lines.map((l, i) => (
        <Text key={i} wrap="truncate">
          {l || " "}
        </Text>
      ))}
      <Box flexGrow={1} />
      <Text>{theme.dim(`↑↓ select · Enter open · Ctrl+N new chat · Esc close${list.length ? `  (${list.length})` : ""}`)}</Text>
    </OverlayFrame>
  );
}

export { primaryText };
