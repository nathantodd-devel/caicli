// REST client for character.ai. Endpoints recovered from the web bundle (_app chunk) and
// confirmed against live traffic: neo.character.ai is the main service, plus.character.ai
// hosts legacy /chat/* endpoints.
import { randomUUID } from "node:crypto";
import type { CharacterInfo, Chat, NeoUser, SearchCharacter, Turn } from "./types.js";
import { NotLoggedInError } from "./config.js";
import { parseWaitingRoom, WaitingRoomError } from "./waiting.js";

export const NEO = "https://neo.character.ai";
export const PLUS = "https://plus.character.ai";
export const WS_URL = "wss://neo.character.ai/ws/";

export const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

export class ApiError extends Error {
  constructor(
    public status: number,
    public url: string,
    public body: string,
  ) {
    super(`HTTP ${status} for ${url}: ${body.slice(0, 300)}`);
  }
}

export class CaiApi {
  constructor(private token: string) {}

  headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Token ${this.token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      Origin: "https://character.ai",
      Referer: "https://character.ai/",
      "request-id": randomUUID(),
      ...extra,
    };
  }

  async request<T>(method: string, url: string, body?: unknown): Promise<T> {
    const res = await fetch(url, {
      method,
      headers: this.headers(),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    // The queue page normally comes with HTTP 200, so look before trusting the status.
    const room = parseWaitingRoom(text);
    if (room) throw new WaitingRoomError(room);
    // 401/403 with a JSON (non-Cloudflare HTML) body means the token was rejected.
    if ((res.status === 401 || res.status === 403) && !/^\s*</.test(text)) {
      throw new NotLoggedInError(
        process.env.CAI_TOKEN
          ? "character.ai rejected the token in CAI_TOKEN (expired, or copied wrong)."
          : "character.ai rejected your saved token — it has probably expired (logging out of the website ends it).",
      );
    }
    if (!res.ok) throw new ApiError(res.status, url, text);
    return (text ? JSON.parse(text) : {}) as T;
  }

  get<T>(path: string, params?: Record<string, string | number | boolean | undefined>, base = NEO) {
    const u = new URL(path, base);
    for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined) u.searchParams.set(k, String(v));
    return this.request<T>("GET", u.toString());
  }

  post<T>(path: string, body: unknown, base = NEO) {
    return this.request<T>("POST", new URL(path, base).toString(), body);
  }

  // --- user ---
  me() {
    return this.get<NeoUser>("/user/");
  }

  ping() {
    return this.get<unknown>("/ping/");
  }

  // --- characters ---
  async characterInfo(externalId: string, lang = "en") {
    const r = await this.post<{ character: CharacterInfo; status: string }>("/character/v1/get_character_info", {
      external_id: externalId,
      lang,
    });
    return r.character;
  }

  async search(query: string, cursor?: string) {
    const r = await this.get<{ characters?: SearchCharacter[]; next_cursor?: string }>("/search/v1/character", {
      query,
      cursor,
    });
    return { characters: r.characters ?? [], next_cursor: r.next_cursor };
  }

  trending() {
    return this.get<{ trending_characters?: SearchCharacter[]; characters?: SearchCharacter[] }>(
      "/recommendation/v1/trending",
    );
  }

  // --- chats ---
  // neo omits empty lists entirely (e.g. `{"meta":{"next_token":""}}`), so default them to [].
  async recentChats() {
    const r = await this.get<{ chats?: Chat[] }>("/chats/recent/");
    return r.chats ?? [];
  }

  async chatsForCharacter(characterId: string) {
    const r = await this.get<{ chats?: Chat[] }>(`/chats/recent/${encodeURIComponent(characterId)}`);
    return r.chats ?? [];
  }

  async chat(chatId: string) {
    const r = await this.get<{ chat: Chat }>(`/chat/${chatId}/`, { load_metadata: true });
    return r.chat;
  }

  /** Turns are returned newest-first unless order_by_asc is set. */
  async turns(chatId: string, opts: { nextToken?: string; ascending?: boolean } = {}) {
    const r = await this.get<{ turns?: Turn[]; meta?: { next_token?: string } }>(`/turns/${chatId}/`, {
      next_token: opts.nextToken,
      order_by_asc: opts.ascending ? "true" : undefined,
    });
    return { turns: r.turns ?? [], meta: r.meta };
  }

  removeTurns(chatId: string, turnIds: string[]) {
    return this.post<unknown>(`/turns/${chatId}/remove`, { turn_ids: turnIds });
  }
}

export function primaryText(turn: Turn): string {
  const c = turn.candidates.find((c) => c.candidate_id === turn.primary_candidate_id) ?? turn.candidates.at(-1);
  return c?.raw_content ?? "";
}
