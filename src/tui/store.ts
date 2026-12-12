// Application state for the TUI. Plain class + subscribe(), consumed by React via useSyncExternalStore.
import { randomUUID } from "node:crypto";
import { CaiApi } from "../api.js";
import { log, logError } from "../log.js";
import { exportChatFile } from "../export.js";
import { CaiSocket, type Identity } from "../socket.js";
import type { TransportMode } from "../transport.js";
import { formatWait, WaitingRoomError, type WaitingRoom } from "../waiting.js";
import type { Candidate, CharacterInfo, Chat, Turn } from "../types.js";

export type ConnState = "idle" | "connecting" | "online" | "offline";

export interface ActiveChat {
  characterId: string;
  character?: CharacterInfo;
  chatId?: string;
  turns: Turn[]; // oldest -> newest
  nextToken?: string;
  hasMore: boolean;
  loadingOlder: boolean;
  loading: boolean;
}

export interface Toast {
  text: string;
  kind: "info" | "error" | "ok";
  at: number;
}

export interface State {
  me?: Identity;
  recent: Chat[];
  recentLoading: boolean;
  conn: ConnState;
  transport: string;
  active?: ActiveChat;
  /** A request of ours is waiting for its first finished reply. */
  generating: boolean;
  /** Some character turn in the open chat is still being written (a reply can be several turns). */
  streaming: boolean;
  toast?: Toast;
  /** While offline: when the next automatic reconnect attempt happens (ms epoch). */
  retryAt?: number;
  /** Set while character.ai has us queued; kept during the retries that check the queue. */
  waiting?: WaitingRoom;
}

const PENDING = "pending:";
/** Waits between automatic reconnect attempts; the last one repeats. */
const RETRY_DELAYS = [1000, 2000, 5000, 10_000, 20_000, 30_000];
/** How often to check whether we are through the waiting room. */
const WAITING_ROOM_DELAY = 15_000;

function isFinal(t: Turn): boolean {
  const c = t.candidates.find((c) => c.candidate_id === t.primary_candidate_id) ?? t.candidates.at(-1);
  return c?.is_final !== false;
}

export class Store {
  state: State = { recent: [], recentLoading: true, conn: "idle", transport: "", generating: false, streaming: false };
  private subs = new Set<() => void>();
  private sock?: CaiSocket;
  private toastTimer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private retries = 0;
  private closing = false;

  constructor(
    public api: CaiApi,
    private token: string,
    private transportOpts: { mode: TransportMode; cdp: string },
  ) {}

  subscribe = (fn: () => void) => {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  };
  getState = () => this.state;

  private set(patch: Partial<State>) {
    const next = { ...this.state, ...patch };
    next.streaming = !!next.active?.turns.some((t) => !t.author.is_human && !isFinal(t));
    this.state = next;
    for (const s of this.subs) s();
  }
  private setActive(patch: Partial<ActiveChat>) {
    if (!this.state.active) return;
    this.set({ active: { ...this.state.active, ...patch } });
  }

  toast(text: string, kind: Toast["kind"] = "info", ms = 4000) {
    log("toast", `[${kind}] ${text}`);
    clearTimeout(this.toastTimer);
    this.set({ toast: { text, kind, at: Date.now() } });
    this.toastTimer = setTimeout(() => this.set({ toast: undefined }), ms);
  }

  private fail(e: unknown, what: string) {
    logError(what, e);
    if (e instanceof Error && e.name === "NotLoggedInError") {
      return this.toast("Your character.ai login expired — quit (Ctrl+C) and run `cai login` for instructions", "error", 60_000);
    }
    const msg = e instanceof Error ? e.message : String(e);
    this.toast(`${what}: ${msg.split("\n")[0].slice(0, 200)}`, "error", 8000);
  }

  // ---------------------------------------------------------------- lifecycle

  async init() {
    try {
      const u = (await this.api.me()).user;
      const me = { userId: String(u.user.id), name: u.name || u.user.account?.name || u.user.username };
      this.sock = new CaiSocket(this.token, me, this.transportOpts);
      this.sock.onTurn = (t) => this.upsertTurn(t);
      this.sock.onDisconnect = (reason) => this.onDisconnect(reason);
      this.set({ me });
    } catch (e) {
      this.fail(e, "login failed");
      throw e;
    }
    void this.refreshRecent();
    void this.connect();
  }

  /**
   * Open the chat socket. `auto` attempts come from the retry timer: they don't toast every failure,
   * and they schedule the next attempt. A manual call (/reconnect, sending while offline) retries now.
   */
  async connect(opts: { auto?: boolean } = {}) {
    if (!this.sock || this.closing) return;
    if (this.state.conn === "connecting") return this.waitForConn();
    clearTimeout(this.retryTimer);
    const wasDown = this.state.conn === "offline";
    this.set({ conn: "connecting", retryAt: undefined });
    try {
      await this.sock.connect();
      this.retries = 0;
      this.set({ conn: "online", transport: this.sock.transportName, waiting: undefined });
      log("conn", `online via ${this.sock.transportName}`);
      if (wasDown) {
        this.toast("Reconnected", "ok");
        void this.reloadActive(); // pick up anything that happened while we were away
      }
    } catch (e) {
      if (e instanceof WaitingRoomError) {
        const alreadyWaiting = !!this.state.waiting;
        this.set({ conn: "offline", waiting: e.room });
        log("conn", e.message);
        if (!alreadyWaiting || !opts.auto) {
          this.toast(`You're in character.ai's waiting room (${formatWait(e.room)}). Keep its Chrome tab open; chat connects when it's your turn.`, "info", 10_000);
        }
        this.retries = 0;
        this.scheduleReconnect(WAITING_ROOM_DELAY);
        return;
      }
      this.set({ conn: "offline", waiting: undefined });
      if (!opts.auto || this.retries === 0) this.fail(e, "chat connection");
      else logError("reconnect", e);
      this.scheduleReconnect();
    }
  }

  /** Resolves once an in-flight connect attempt settles. */
  private waitForConn() {
    return new Promise<void>((resolve) => {
      const unsub = this.subscribe(() => {
        if (this.state.conn !== "connecting") {
          unsub();
          resolve();
        }
      });
    });
  }

  private scheduleReconnect(fixedDelay?: number) {
    if (this.closing) return;
    clearTimeout(this.retryTimer);
    const delay = fixedDelay ?? RETRY_DELAYS[Math.min(this.retries, RETRY_DELAYS.length - 1)];
    if (fixedDelay === undefined) this.retries++;
    this.set({ retryAt: Date.now() + delay });
    this.retryTimer = setTimeout(() => void this.connect({ auto: true }), delay);
    this.retryTimer.unref?.();
  }

  /** /reconnect: try right away and restart the backoff. */
  reconnectNow() {
    this.retries = 0;
    return this.connect();
  }

  private onDisconnect(reason: string) {
    if (this.closing) return;
    log("conn", `disconnected: ${reason}`);
    // A reply that was still streaming will never finish now: stop showing it as in progress.
    const a = this.state.active;
    if (a?.turns.some((t) => !isFinal(t))) {
      this.setActive({
        turns: a.turns.map((t) =>
          isFinal(t) ? t : { ...t, candidates: t.candidates.map((c) => ({ ...c, is_final: true })) },
        ),
      });
    }
    this.set({ conn: "offline", generating: false });
    this.toast("Connection lost — reconnecting…", "error");
    this.scheduleReconnect();
  }

  /** Re-fetch the newest page of the open chat, keeping older pages already loaded. */
  private async reloadActive() {
    const a = this.state.active;
    if (!a?.chatId || a.loading) return;
    try {
      const r = await this.api.turns(a.chatId);
      const cur = this.state.active;
      if (cur?.chatId !== a.chatId) return;
      const fresh = [...r.turns].reverse();
      const freshIds = new Set(fresh.map((t) => t.turn_key.turn_id));
      const oldestFresh = fresh[0]?.create_time ?? "";
      // Older pages stay; everything in the newest page's time range comes from the server.
      const older = cur.turns.filter(
        (t) => !freshIds.has(t.turn_key.turn_id) && !t.turn_key.turn_id.startsWith(PENDING) && t.create_time < oldestFresh,
      );
      this.setActive({ turns: [...older, ...fresh] });
    } catch (e) {
      logError("reloading chat", e);
    }
  }

  async shutdown() {
    this.closing = true;
    clearTimeout(this.retryTimer);
    // Never let a wedged transport block quitting.
    await Promise.race([this.sock?.close().catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
  }

  async refreshRecent() {
    this.set({ recentLoading: true });
    try {
      this.set({ recent: await this.api.recentChats(), recentLoading: false });
    } catch (e) {
      this.set({ recentLoading: false });
      this.fail(e, "loading chats");
    }
  }

  // ---------------------------------------------------------------- chats

  async openChat(characterId: string, chatId?: string, opts: { forceNew?: boolean } = {}) {
    log("chat", `open ${characterId}${chatId ? ` chat ${chatId}` : ""}${opts.forceNew ? " (new)" : ""}`);
    this.set({
      active: { characterId, chatId, turns: [], hasMore: false, loadingOlder: false, loading: true },
    });
    try {
      const [character, chats] = await Promise.all([
        this.api.characterInfo(characterId),
        chatId || opts.forceNew ? Promise.resolve([] as Chat[]) : this.api.chatsForCharacter(characterId),
      ]);
      if (this.state.active?.characterId !== characterId) return;
      this.setActive({ character });
      const id = opts.forceNew ? undefined : chatId ?? chats[0]?.chat_id;
      if (!id) return await this.newChat();
      this.setActive({ chatId: id });
      const r = await this.api.turns(id);
      if (this.state.active?.chatId !== id) return;
      this.setActive({
        turns: [...r.turns].reverse(),
        nextToken: r.meta?.next_token,
        hasMore: !!r.meta?.next_token,
        loading: false,
      });
    } catch (e) {
      this.setActive({ loading: false });
      this.fail(e, "opening chat");
    }
  }

  async newChat() {
    const a = this.state.active;
    if (!a || !this.sock) return;
    this.setActive({ loading: true, turns: [], chatId: undefined, hasMore: false, nextToken: undefined });
    try {
      await this.ensureOnline();
      log("chat", `creating new chat with ${a.characterId}`);
      const { chat, greeting } = await this.sock.createChat(a.characterId);
      if (this.state.active?.characterId !== a.characterId) return; // user moved on meanwhile
      // Keep anything that streamed in for this chat while we waited (e.g. the greeting).
      const cur = this.state.active.turns.filter((t) => t.turn_key.chat_id === chat.chat_id);
      const turns = greeting && !cur.some((t) => t.turn_key.turn_id === greeting.turn_key.turn_id) ? [...cur, greeting] : cur;
      this.setActive({ chatId: chat.chat_id, turns, loading: false });
      this.toast("Started a new chat", "ok");
      void this.refreshRecent();
      // The greeting didn't come over the socket: it's in the chat's history anyway.
      if (!turns.length) {
        try {
          const r = await this.api.turns(chat.chat_id);
          if (this.state.active?.chatId === chat.chat_id && !this.state.active.turns.length) {
            this.setActive({ turns: [...r.turns].reverse() });
          }
        } catch (e) {
          logError("loading greeting", e);
        }
      }
    } catch (e) {
      this.setActive({ loading: false });
      this.fail(e, "new chat");
    }
  }

  async loadOlder() {
    const a = this.state.active;
    if (!a?.chatId || !a.hasMore || a.loadingOlder || !a.nextToken) return;
    this.setActive({ loadingOlder: true });
    try {
      const r = await this.api.turns(a.chatId, { nextToken: a.nextToken });
      const cur = this.state.active;
      if (cur?.chatId !== a.chatId) return;
      const known = new Set(cur.turns.map((t) => t.turn_key.turn_id));
      const older = [...r.turns].reverse().filter((t) => !known.has(t.turn_key.turn_id));
      this.setActive({
        turns: [...older, ...cur.turns],
        nextToken: r.meta?.next_token,
        hasMore: !!r.meta?.next_token && older.length > 0,
        loadingOlder: false,
      });
    } catch (e) {
      this.setActive({ loadingOlder: false });
      this.fail(e, "loading history");
    }
  }

  private async ensureOnline() {
    if (this.state.conn !== "online") await this.connect();
    if (this.state.conn !== "online") throw new Error("not connected");
  }

  // ---------------------------------------------------------------- turns

  private upsertTurn(turn: Turn) {
    const a = this.state.active;
    if (!a || turn.turn_key.chat_id !== a.chatId) return;
    let turns = a.turns;
    // Our optimistic copy of a human turn is replaced by the server's.
    if (turn.author.is_human) turns = turns.filter((t) => !t.turn_key.turn_id.startsWith(PENDING));
    const i = turns.findIndex((t) => t.turn_key.turn_id === turn.turn_key.turn_id);
    if (i === -1) {
      turns = [...turns, turn];
    } else {
      const prev = turns[i];
      const byId = new Map<string, Candidate>(prev.candidates.map((c) => [c.candidate_id, c]));
      for (const c of turn.candidates) byId.set(c.candidate_id, { ...byId.get(c.candidate_id), ...c });
      const merged: Turn = { ...prev, ...turn, candidates: [...byId.values()] };
      turns = turns.slice();
      turns[i] = merged;
    }
    this.setActive({ turns });
  }

  /** True while the character is replying (waiting for, or still writing, any of its turns). */
  get busy() {
    return this.state.generating || this.state.streaming;
  }

  async send(text: string) {
    const a = this.state.active;
    if (!a?.chatId || !this.sock || !this.state.me) return;
    if (this.busy) return this.toast("Still replying — Esc to stop", "info");
    const turnId = randomUUID();
    const candId = randomUUID();
    const now = new Date().toISOString();
    const pending: Turn = {
      turn_key: { chat_id: a.chatId, turn_id: PENDING + turnId },
      create_time: now,
      last_update_time: now,
      state: "STATE_OK",
      author: { author_id: this.state.me.userId, name: this.state.me.name, is_human: true },
      candidates: [{ candidate_id: candId, raw_content: text, is_final: true }],
      primary_candidate_id: candId,
    };
    this.setActive({ turns: [...a.turns, pending] });
    this.set({ generating: true });
    try {
      await this.ensureOnline();
      await this.sock.sendMessage(a.characterId, a.chatId, text, undefined, turnId);
    } catch (e) {
      this.fail(e, "send");
      // keep the user's text visible but mark it failed
      const cur = this.state.active;
      if (cur) {
        this.setActive({
          turns: cur.turns.map((t) => (t.turn_key.turn_id === PENDING + turnId ? { ...t, state: "STATE_FAILED" } : t)),
        });
      }
    } finally {
      this.set({ generating: false });
    }
  }

  /** Let the character take another turn on its own (no new user message). */
  async continueTurn() {
    const a = this.state.active;
    if (!a?.chatId || !this.sock) return;
    if (this.busy) return this.toast("Still replying — Esc to stop", "info");
    this.set({ generating: true });
    try {
      await this.ensureOnline();
      await this.sock.continueTurn(a.characterId, a.chatId);
    } catch (e) {
      this.fail(e, "continue");
    } finally {
      this.set({ generating: false });
    }
  }

  lastCharTurn(): Turn | undefined {
    const turns = this.state.active?.turns ?? [];
    for (let i = turns.length - 1; i >= 0; i--) if (!turns[i].author.is_human) return turns[i];
    return undefined;
  }

  async regenerate() {
    const a = this.state.active;
    const t = this.lastCharTurn();
    if (!a || !t || !this.sock) return this.toast("Nothing to regenerate");
    if (this.busy) return;
    if (a.turns.at(-1) !== t) return this.toast("Can only regenerate the latest reply");
    this.set({ generating: true });
    try {
      await this.ensureOnline();
      await this.sock.regenerate(a.characterId, t.turn_key);
    } catch (e) {
      this.fail(e, "regenerate");
    } finally {
      this.set({ generating: false });
    }
  }

  /** Swipe between alternative replies of the latest character turn. */
  async cycleCandidate(dir: -1 | 1) {
    const a = this.state.active;
    const t = this.lastCharTurn();
    if (!a || !t || !this.sock || this.busy) return;
    if (a.turns.at(-1) !== t) return;
    const finals = t.candidates.filter((c) => c.is_final !== false);
    const idx = finals.findIndex((c) => c.candidate_id === t.primary_candidate_id);
    const next = idx + dir;
    if (next >= finals.length && dir === 1) return void this.regenerate(); // swipe past the end = new reply
    if (next < 0 || next >= finals.length) return;
    const cand = finals[next];
    this.upsertTurn({ ...t, primary_candidate_id: cand.candidate_id });
    try {
      await this.sock.setPrimaryCandidate(t.turn_key, cand.candidate_id);
    } catch (e) {
      this.fail(e, "switch reply");
    }
  }

  /** Returns false when there was nothing we could stop (e.g. offline). */
  abort(): boolean {
    if (this.state.conn !== "online" || !this.sock?.abort()) return false;
    this.toast("Stopped");
    return true;
  }

  /**
   * Rewrite the shown text of a turn (yours or the character's). Updated locally right away and put
   * back if the server refuses.
   */
  async editTurn(turnId: string, text: string) {
    const a = this.state.active;
    const t = a?.turns.find((t) => t.turn_key.turn_id === turnId);
    if (!a?.chatId || !t || !this.sock) return;
    if (this.busy) return this.toast("Still replying — Esc to stop", "info");
    const cand = t.candidates.find((c) => c.candidate_id === t.primary_candidate_id) ?? t.candidates.at(-1);
    if (!cand) return;
    if ((cand.raw_content ?? "") === text) return;
    const replace = (turn: Turn) =>
      this.setActive({ turns: this.state.active!.turns.map((x) => (x.turn_key.turn_id === turnId ? turn : x)) });
    replace({ ...t, candidates: t.candidates.map((c) => (c === cand ? { ...c, raw_content: text } : c)) });
    try {
      await this.ensureOnline();
      const updated = await this.sock.editTurn(t.turn_key, cand.candidate_id, text);
      this.upsertTurn(updated);
      this.toast("Edited", "ok");
    } catch (e) {
      if (this.state.active?.chatId === a.chatId) replace(t);
      this.fail(e, "edit");
    }
  }

  /** Every chat you have with the open character, newest first. */
  async characterChats(): Promise<Chat[]> {
    const a = this.state.active;
    if (!a) return [];
    return this.api.chatsForCharacter(a.characterId);
  }

  /** Save the whole open chat as Markdown; returns the file path. */
  async exportActive(file?: string): Promise<string | undefined> {
    const a = this.state.active;
    if (!a?.chatId) {
      this.toast("Open a chat first");
      return;
    }
    this.toast("Exporting…", "info", 60_000);
    try {
      const path = await exportChatFile(this.api, a.chatId, a.character, file);
      this.toast(`Saved ${path}`, "ok", 10_000);
      return path;
    } catch (e) {
      this.fail(e, "export");
    }
  }

  /** Delete the latest exchange (your last message and the reply to it). */
  async undo() {
    const a = this.state.active;
    if (!a?.chatId || this.busy) return;
    const turns = a.turns.filter((t) => !t.turn_key.turn_id.startsWith(PENDING));
    const lastHuman = turns.map((t) => !!t.author.is_human).lastIndexOf(true);
    if (lastHuman === -1) return this.toast("Nothing to undo");
    const remove = turns.slice(lastHuman).map((t) => t.turn_key.turn_id);
    try {
      await this.api.removeTurns(a.chatId, remove);
      const gone = new Set(remove);
      this.setActive({ turns: this.state.active!.turns.filter((t) => !gone.has(t.turn_key.turn_id)) });
      this.toast(`Removed ${remove.length} message${remove.length > 1 ? "s" : ""}`, "ok");
    } catch (e) {
      this.fail(e, "undo");
    }
  }
}
