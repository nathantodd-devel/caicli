// Websocket chat client for wss://neo.character.ai/ws/.
//
// Protocol (recovered from the web bundle's chat socket module):
//   client -> server: { command, request_id, payload, origin_id }
//     commands: create_chat, create_and_generate_turn, generate_turn_candidate,
//               edit_turn_candidate, remove_turn, abort_generation, update_primary_candidate, ...
//   server -> client: { command, request_id, turn | chat | comment/error_code/sub_code }
//     commands: create_chat_response, add_turn, update_turn, neo_error, ok, filter_user_input, ...
// Replies are correlated by request_id. The candidate's raw_content is resent in full on each
// update_turn; the last one has candidates[].is_final === true.
import { randomUUID } from "node:crypto";
import { log } from "./log.js";
import { openTransport, type Transport, type TransportMode } from "./transport.js";
import type { Chat, Turn, WsMessage } from "./types.js";

export interface Identity {
  userId: string;
  name: string;
}

type Listener = (msg: WsMessage) => void;

/** A turn is finished unless its primary candidate is explicitly marked is_final: false. */
function isDone(t: Turn): boolean {
  const c = t.candidates.find((c) => c.candidate_id === t.primary_candidate_id) ?? t.candidates.at(-1);
  return !!c && c.is_final !== false;
}

const GENERATION_COMMANDS = new Set(["create_and_generate_turn", "generate_turn", "generate_turn_candidate"]);

export class CaiSocket {
  private t?: Transport;
  private listeners = new Map<string, Listener>();
  private generationRequestId?: string;
  /** Per-chat turn hooks, for turns that arrive without (or with someone else's) request_id. */
  private chatWatchers = new Map<string, (turn: Turn) => void>();
  private opened?: Promise<void>;
  /** Set CAI_DEBUG_WS=1 to dump every frame to stderr. */
  private debug = !!process.env.CAI_DEBUG_WS;
  /** Called when the underlying socket drops (it is reopened lazily on the next request). */
  onDisconnect?: (reason: string) => void;

  constructor(
    private token: string,
    private me: Identity,
    private opts: { mode?: TransportMode; cdp?: string } = {},
  ) {}

  get transportName() {
    return this.t?.name ?? "none";
  }

  connect(): Promise<void> {
    if (this.opened) return this.opened;
    this.opened = (async () => {
      // A reconnect replaces the transport: drop the old one (its close must not count as a new disconnect).
      const old = this.t;
      this.t = undefined;
      if (old) void old.close().catch(() => {});
      const t = await openTransport(this.token, this.opts.mode ?? "auto", this.opts.cdp ?? "http://127.0.0.1:9222");
      this.t = t;
      log("ws", `connected via ${t.name}`);
      t.onMessage((text) => {
        log("<<", text);
        if (this.debug) process.stderr.write(`<< ${text}\n`);
        let msg: WsMessage;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        // A reply can be several turns, and turns can keep arriving after the request resolved
        // (or with no request of ours at all), so the live feed is not tied to listeners.
        if (msg.turn && (msg.command === "add_turn" || msg.command === "update_turn")) {
          this.onTurn?.(msg.turn);
          this.chatWatchers.get(msg.turn.turn_key.chat_id)?.(msg.turn);
        }
        if (msg.request_id) this.listeners.get(msg.request_id)?.(msg);
      });
      let gone = false;
      t.onClose((reason) => {
        if (gone || this.t !== t) return; // reported twice, or a replaced / deliberately closed transport
        gone = true;
        log("ws", `closed: ${reason}`);
        const err: WsMessage = { command: "neo_error", comment: `socket closed (${reason})` };
        for (const l of [...this.listeners.values()]) l(err);
        this.listeners.clear();
        this.opened = undefined;
        this.onDisconnect?.(reason);
      });
    })();
    this.opened.catch(() => (this.opened = undefined));
    return this.opened;
  }

  async close() {
    const t = this.t;
    this.t = undefined; // closing on purpose: not a disconnect
    this.opened = undefined;
    await t?.close();
  }

  private send(command: string, payload: unknown, requestId = randomUUID()): string {
    const frame = { command, request_id: requestId, payload, origin_id: "web-next" };
    log(">>", frame);
    if (this.debug) process.stderr.write(`>> ${JSON.stringify(frame)}\n`);
    this.t!.send(JSON.stringify(frame));
    return requestId;
  }

  /**
   * Send a command and feed every reply for its request_id to `onMsg` until `isDone` returns true.
   */
  private async exchange<T>(
    command: string,
    payload: unknown,
    onMsg: (msg: WsMessage) => T | undefined,
    timeoutMs = 120_000,
  ): Promise<T> {
    await this.connect();
    const requestId = randomUUID();
    const isGeneration = GENERATION_COMMANDS.has(command);
    if (isGeneration) this.generationRequestId = requestId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(requestId);
        log("ERROR", `${command} timed out after ${timeoutMs}ms (request ${requestId})`);
        reject(new Error(`timed out waiting for ${command} reply`));
      }, timeoutMs);
      const finish = (fn: () => void) => {
        clearTimeout(timer);
        this.listeners.delete(requestId);
        fn();
      };
      this.listeners.set(requestId, (msg) => {
        if (msg.command === "neo_error" || msg.command?.startsWith("filter_user_input")) {
          const detail = msg.comment ?? msg.command;
          const code = msg.error_code ? ` [${msg.error_code}${msg.sub_code ? "/" + msg.sub_code : ""}]` : "";
          log("ERROR", `${command} failed: ${detail}${code}`);
          return finish(() => reject(new Error(`${detail}${code}`)));
        }
        try {
          const r = onMsg(msg);
          if (r !== undefined) finish(() => resolve(r));
        } catch (e) {
          finish(() => reject(e));
        }
      });
      this.send(command, payload, requestId);
    });
  }

  private author() {
    return { author_id: this.me.userId, is_human: true, name: this.me.name };
  }

  /**
   * Create a new 1:1 chat. Like the web client, the chat counts as created on create_chat_response;
   * the greeting then arrives as an ordinary add_turn (not necessarily under our request_id), so we
   * wait up to `greetingMs` for it and resolve without it if it doesn't come.
   */
  async createChat(characterId: string, opts: { greeting?: boolean; greetingMs?: number } = {}) {
    const withGreeting = opts.greeting ?? true;
    const chat = await this.exchange<Chat>(
      "create_chat",
      {
        chat_type: "TYPE_ONE_ON_ONE",
        chat: {
          chat_id: randomUUID(),
          creator_id: this.me.userId,
          visibility: "VISIBILITY_PRIVATE",
          character_id: characterId,
          type: "TYPE_ONE_ON_ONE",
        },
        with_greeting: withGreeting,
        with_pre_generated_history: false,
      },
      (msg) => {
        if (msg.command === "create_chat_response" && msg.chat) return msg.chat;
        // Some servers skip create_chat_response and just send the greeting for the new chat.
        if ((msg.command === "add_turn" || msg.command === "update_turn") && msg.turn) {
          this.earlyGreeting = msg.turn;
          return { chat_id: msg.turn.turn_key.chat_id, character_id: characterId } as Chat;
        }
        return undefined;
      },
      30_000,
    );
    let greeting: Turn | undefined = this.earlyGreeting?.turn_key.chat_id === chat.chat_id ? this.earlyGreeting : undefined;
    this.earlyGreeting = undefined;
    if (withGreeting && !(greeting && isDone(greeting))) {
      greeting = await new Promise<Turn | undefined>((resolve) => {
        let last = greeting;
        const timer = setTimeout(() => {
          this.chatWatchers.delete(chat.chat_id);
          resolve(last);
        }, opts.greetingMs ?? 5000);
        this.chatWatchers.set(chat.chat_id, (t) => {
          if (t.author.is_human) return;
          last = t;
          if (isDone(t)) {
            clearTimeout(timer);
            this.chatWatchers.delete(chat.chat_id);
            resolve(t);
          }
        });
      });
    }
    log("chat", `created ${chat.chat_id} for ${characterId}${greeting ? " (greeting received)" : " (no greeting yet)"}`);
    return { chat, greeting };
  }
  private earlyGreeting?: Turn;

  /**
   * Send a user message and stream the character's reply.
   * `onText` receives the full candidate text each time it grows.
   */
  sendMessage(
    characterId: string,
    chatId: string,
    text: string,
    onText?: (full: string, turn: Turn) => void,
    turnId: string = randomUUID(),
  ): Promise<Turn> {
    const candidateId = randomUUID();
    return this.exchange<Turn>(
      "create_and_generate_turn",
      {
        chat_type: "TYPE_ONE_ON_ONE",
        num_candidates: 1,
        tts_enabled: false,
        selected_language: "",
        character_id: characterId,
        user_name: this.me.name,
        turn: {
          turn_key: { turn_id: turnId, chat_id: chatId },
          author: this.author(),
          candidates: [{ candidate_id: candidateId, raw_content: text }],
          primary_candidate_id: candidateId,
        },
        previous_annotations: {},
        generate_comparison: false,
      },
      (msg) => this.handleGeneration(msg, onText),
      180_000,
    );
  }

  /** Let the character speak again without a new user message (web client's generateTurn). */
  continueTurn(characterId: string, chatId: string, onText?: (full: string, turn: Turn) => void) {
    return this.exchange<Turn>(
      "generate_turn",
      { chat_type: "TYPE_ONE_ON_ONE", chat_id: chatId, character_id: characterId },
      (msg) => this.handleGeneration(msg, onText),
      180_000,
    );
  }

  /** Ask for an alternative reply ("swipe") to an existing character turn. */
  regenerate(characterId: string, turnKey: { chat_id: string; turn_id: string }, onText?: (full: string, turn: Turn) => void) {
    return this.exchange<Turn>(
      "generate_turn_candidate",
      {
        chat_type: "TYPE_ONE_ON_ONE",
        character_id: characterId,
        turn_key: turnKey,
        tts_enabled: false,
        selected_language: "",
        user_name: this.me.name,
        previous_annotations: {},
      },
      (msg) => this.handleGeneration(msg, onText),
      180_000,
    );
  }

  /** Every add_turn/update_turn the server sends on this socket (user echoes included), for live UIs. */
  onTurn?: (turn: Turn) => void;

  private handleGeneration(msg: WsMessage, onText?: (full: string, turn: Turn) => void): Turn | undefined {
    const turn = msg.turn;
    if (!turn || (msg.command !== "add_turn" && msg.command !== "update_turn")) return undefined;
    if (turn.author.is_human) return undefined; // echo of our own message
    const cand = turn.candidates.find((c) => c.candidate_id === turn.primary_candidate_id) ?? turn.candidates.at(-1);
    if (!cand) return undefined;
    onText?.(cand.raw_content ?? "", turn);
    return cand.is_final ? turn : undefined;
  }

  /**
   * Replace the text of one candidate of a turn (yours or the character's). The server answers with an
   * update_turn for the edited turn under our request_id.
   */
  editTurn(turnKey: { chat_id: string; turn_id: string }, candidateId: string, text: string): Promise<Turn> {
    return this.exchange<Turn>(
      "edit_turn_candidate",
      {
        chat_type: "TYPE_ONE_ON_ONE",
        turn_key: turnKey,
        current_candidate_id: candidateId,
        new_candidate_raw_content: text,
      },
      (msg) => ((msg.command === "update_turn" || msg.command === "add_turn") && msg.turn ? msg.turn : undefined),
      30_000,
    );
  }

  /** Choose which candidate ("swipe") of a turn is kept in the conversation. Fire-and-forget. */
  async setPrimaryCandidate(turnKey: { chat_id: string; turn_id: string }, candidateId: string) {
    await this.connect();
    this.send("update_primary_candidate", {
      chat_type: "TYPE_ONE_ON_ONE",
      candidate_id: candidateId,
      turn_key: turnKey,
      is_pref_pair_selection: false,
    });
  }

  /**
   * Stop the in-flight generation: the web client sends the generation's request_id, no payload.
   * The id is kept after the request resolves because more turns may still be streaming for it.
   */
  abort() {
    const id = this.generationRequestId;
    if (!id || !this.t) return false;
    this.t.send(JSON.stringify({ command: "abort_generation", request_id: id, origin_id: "web-next" }));
    return true;
  }
}
