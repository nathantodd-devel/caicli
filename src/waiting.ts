// Detects character.ai's virtual queue, a Cloudflare Waiting Room with a custom template
// (saved copy: test/fixtures/waiting-room.html).

/** The title of the queue page. Matched exactly: a character or chat could be called "Waiting Room". */
export const WAITING_TITLE = "Waiting Room powered by Cloudflare";

export interface WaitingRoom {
  /** Estimated wait, when the page gives one. */
  minutes?: number;
}

export class WaitingRoomError extends Error {
  constructor(public room: WaitingRoom) {
    super(`character.ai is busy and has put you in its waiting room (${formatWait(room)})`);
    this.name = "WaitingRoomError";
  }
}

export function formatWait({ minutes }: WaitingRoom): string {
  if (minutes === undefined) return "wait time unknown";
  if (minutes < 1) return "under a minute";
  const h = Math.floor(minutes / 60);
  const m = Math.ceil(minutes % 60);
  return "about " + [h && `${h} h`, m && `${m} min`].filter(Boolean).join(" ");
}

/** Recognise the queue in a response body: the HTML page, or Cloudflare's JSON form of it. */
export function parseWaitingRoom(body: string): WaitingRoom | undefined {
  if (/^\s*</.test(body)) {
    if (/<title>([^<]*)<\/title>/i.exec(body)?.[1].trim() !== WAITING_TITLE) return undefined;
    const wait = /estimated wait time is([^<]*)/i.exec(body)?.[1] ?? "";
    const hours = /(\d+)\s*hour/i.exec(wait)?.[1];
    const mins = /(\d+)\s*min/i.exec(wait)?.[1];
    return hours || mins ? { minutes: Number(hours ?? 0) * 60 + Number(mins ?? 0) } : {};
  }
  if (!body.includes('"cfWaitingRoom"')) return undefined;
  try {
    const r = JSON.parse(body)?.cfWaitingRoom;
    if (r?.inWaitingRoom !== true) return undefined;
    return r.waitTimeKnown !== false && typeof r.waitTime === "number" ? { minutes: r.waitTime } : {};
  } catch {
    return undefined;
  }
}
