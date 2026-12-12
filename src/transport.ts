// Websocket transports for wss://neo.character.ai/ws/.
//
// - DirectTransport: plain Node websocket authenticated with the HTTP_AUTHORIZATION cookie.
//   Cloudflare currently rejects non-browser websocket upgrades (HTTP 403), so this usually fails.
// - ChromeTransport: opens the websocket *inside* a character.ai tab of the user's own logged-in
//   Chrome (via the DevTools protocol) and relays frames back. The browser sends its own cookies.
import WebSocket from "ws";
import { USER_AGENT, WS_URL } from "./api.js";
import { log } from "./log.js";
import { parseWaitingRoom, WAITING_TITLE, WaitingRoomError } from "./waiting.js";

export interface Transport {
  readonly name: string;
  open(): Promise<void>;
  send(text: string): void;
  onMessage(cb: (text: string) => void): void;
  onClose(cb: (reason: string) => void): void;
  close(): Promise<void>;
}

export class DirectTransport implements Transport {
  readonly name = "direct";
  private ws?: WebSocket;
  private msgCb: (t: string) => void = () => {};
  private closeCb: (r: string) => void = () => {};
  constructor(private token: string) {}

  open() {
    return new Promise<void>((resolve, reject) => {
      // CAI_WS_URL is for tests against a local fake server.
      const ws = new WebSocket(process.env.CAI_WS_URL ?? WS_URL, {
        headers: {
          Cookie: `HTTP_AUTHORIZATION="Token ${this.token}"`,
          Origin: "https://character.ai",
          "User-Agent": USER_AGENT,
        },
        handshakeTimeout: 10_000,
      });
      this.ws = ws;
      ws.once("open", () => resolve());
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        reject(new Error(`direct websocket rejected: HTTP ${res.statusCode}`));
      });
      ws.once("error", reject);
      ws.on("message", (d) => this.msgCb(d.toString()));
      ws.on("close", (code, reason) => this.closeCb(`${code} ${reason}`));
    });
  }
  send(text: string) {
    this.ws!.send(text);
  }
  onMessage(cb: (t: string) => void) {
    this.msgCb = cb;
  }
  onClose(cb: (r: string) => void) {
    this.closeCb = cb;
  }
  async close() {
    this.ws?.close();
  }
}

interface CdpTarget {
  targetId: string;
  type: string;
  url: string;
}

/** Minimal CDP client over the browser websocket (flattened sessions). */
class Cdp {
  private ws!: WebSocket;
  private id = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private handlers: ((method: string, params: any, sessionId?: string) => void)[] = [];

  async connect(endpoint: string) {
    let version: { webSocketDebuggerUrl: string };
    try {
      version = (await (await fetch(`${endpoint}/json/version`)).json()) as typeof version;
    } catch {
      throw new Error(
        `Can't reach Chrome DevTools at ${endpoint}. Start it with \`cai browser\` (or chrome --remote-debugging-port=9222) and log in to character.ai.`,
      );
    }
    this.ws = new WebSocket(version.webSocketDebuggerUrl, { perMessageDeflate: false });
    await new Promise<void>((res, rej) => {
      this.ws.once("open", () => res());
      this.ws.once("error", rej);
    });
    this.ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (m.id !== undefined) {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message));
        else p.resolve(m.result);
      } else if (m.method) {
        for (const h of this.handlers) h(m.method, m.params, m.sessionId);
      }
    });
    this.ws.on("close", () => {
      // Fail anything still waiting: otherwise callers (e.g. close() on quit) hang forever.
      for (const p of this.pending.values()) p.reject(new Error("devtools connection closed"));
      this.pending.clear();
      for (const h of this.handlers) h("__closed", {});
    });
  }

  call<T = any>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("devtools connection closed"));
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`devtools ${method} timed out`));
      }, 30_000);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
    });
  }

  on(h: (method: string, params: any, sessionId?: string) => void) {
    this.handlers.push(h);
  }

  close() {
    this.ws?.close();
  }
}

const BINDING = "__caitoolsRelay";

export class ChromeTransport implements Transport {
  readonly name = "chrome";
  private cdp = new Cdp();
  private sessionId?: string;
  private createdTarget?: string;
  private msgCb: (t: string) => void = () => {};
  private closeCb: (r: string) => void = () => {};
  private sockVar = `__caitoolsWs_${Math.random().toString(36).slice(2)}`;

  constructor(
    private endpoint = "http://127.0.0.1:9222",
    private token?: string,
  ) {}

  async open() {
    await this.cdp.connect(this.endpoint);
    const { targetInfos } = await this.cdp.call<{ targetInfos: CdpTarget[] }>("Target.getTargets");
    let target = targetInfos.find((t) => t.type === "page" && /^https:\/\/character\.ai\//.test(t.url));
    if (!target) {
      const { targetId } = await this.cdp.call<{ targetId: string }>("Target.createTarget", {
        url: "https://character.ai/",
        background: true,
      });
      this.createdTarget = targetId;
      target = { targetId, type: "page", url: "https://character.ai/" };
    }
    const { sessionId } = await this.cdp.call<{ sessionId: string }>("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true,
    });
    this.sessionId = sessionId;

    let opened: { resolve: () => void; reject: (e: Error) => void } | undefined;
    const openP = new Promise<void>((resolve, reject) => (opened = { resolve, reject }));

    this.cdp.on((method, params, sid) => {
      if (method === "__closed") return this.closeCb("devtools connection closed");
      if (sid !== this.sessionId || method !== "Runtime.bindingCalled" || params.name !== BINDING) return;
      const ev = JSON.parse(params.payload) as { v: string; type: string; data?: string; code?: number };
      if (ev.v !== this.sockVar) return;
      if (ev.type === "open") opened?.resolve();
      else if (ev.type === "msg") this.msgCb(ev.data!);
      else if (ev.type === "error") {
        opened?.reject(
          new Error("character.ai refused the chat socket in Chrome — your login may have expired: run `cai login --from-chrome`"),
        );
      }
      else if (ev.type === "close") {
        opened?.reject(new Error(`websocket closed inside Chrome (${ev.code})`));
        this.closeCb(`closed ${ev.code}`);
      }
    });

    await this.cdp.call("Runtime.enable", {}, sessionId);
    await this.cdp.call("Runtime.addBinding", { name: BINDING }, sessionId);
    // The tab may be new, or reloading itself in the waiting room: let it load the origin first.
    await this.waitForOrigin();
    // The queue page reloads itself, which would kill a socket opened inside it, so don't try.
    const html = (await this.eval(
      `document.title.trim() === ${JSON.stringify(WAITING_TITLE)} ? document.documentElement.outerHTML : ""`,
    )) as string;
    const room = parseWaitingRoom(html);
    if (room) throw new WaitingRoomError(room);
    // The socket handshake authenticates with the HTTP_AUTHORIZATION cookie on neo.character.ai,
    // which neo sets in response to /ping/ with the token. The web app pings before every socket
    // open (ChatSocket.authenticate), so do the same: the cookie may have expired or been cleared.
    if (this.token) {
      const r = (await this.eval(
        `fetch("https://neo.character.ai/ping/", { credentials: "include", headers: { Authorization: "Token " + ${JSON.stringify(this.token)} } })
           .then((r) => "ping " + r.status).catch((e) => "ping failed: " + e.message)`,
        true,
      )) as string;
      log("conn", `chrome ${r}`);
      if (/ 40[13]$/.test(r)) throw new Error("character.ai rejected the token (expired?) — run `cai login`");
    }
    await this.eval(`(() => {
      const v = ${JSON.stringify(this.sockVar)};
      const relay = (o) => window[${JSON.stringify(BINDING)}](JSON.stringify({ v, ...o }));
      const ws = new WebSocket(${JSON.stringify(WS_URL)});
      window[v] = ws;
      ws.onopen = () => relay({ type: "open" });
      ws.onmessage = (e) => relay({ type: "msg", data: typeof e.data === "string" ? e.data : "" });
      ws.onerror = () => relay({ type: "error" });
      ws.onclose = (e) => relay({ type: "close", code: e.code });
    })()`);
    await Promise.race([
      openP,
      new Promise((_, rej) => setTimeout(() => rej(new Error("timed out opening websocket in Chrome")), 20_000)),
    ]);
  }

  private async waitForOrigin() {
    for (let i = 0; i < 60; i++) {
      try {
        const r = await this.eval(`location.origin + "|" + document.readyState`);
        if (r === "https://character.ai|complete" || r === "https://character.ai|interactive") return;
      } catch {
        /* navigating */
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error("character.ai tab did not load in Chrome");
  }

  private async eval(expression: string, awaitPromise = false): Promise<unknown> {
    const r = await this.cdp.call<{ result: { value?: unknown }; exceptionDetails?: { text: string } }>(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise },
      this.sessionId,
    );
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value;
  }

  /** Disconnect from Chrome but leave the tab open. */
  detach() {
    this.cdp.close();
  }

  send(text: string) {
    void this.eval(`window[${JSON.stringify(this.sockVar)}]?.send(${JSON.stringify(text)})`);
  }
  onMessage(cb: (t: string) => void) {
    this.msgCb = cb;
  }
  onClose(cb: (r: string) => void) {
    this.closeCb = cb;
  }
  async close() {
    try {
      await this.eval(`(() => { const v = ${JSON.stringify(this.sockVar)}; window[v]?.close(); delete window[v]; })()`);
      if (this.createdTarget) await this.cdp.call("Target.closeTarget", { targetId: this.createdTarget });
    } catch {
      /* ignore */
    }
    this.cdp.close();
  }
}

export type TransportMode = "auto" | "direct" | "chrome";

export async function openTransport(token: string, mode: TransportMode, cdpEndpoint: string): Promise<Transport> {
  if (mode !== "chrome") {
    const d = new DirectTransport(token);
    try {
      await d.open();
      return d;
    } catch (e) {
      log("conn", `direct websocket failed: ${(e as Error).message}`);
      if (mode === "direct") throw e;
    }
  }
  const c = new ChromeTransport(cdpEndpoint, token);
  try {
    await c.open();
  } catch (e) {
    // The queue page has to stay open and keep refreshing to hold the user's place in line.
    if (e instanceof WaitingRoomError) c.detach();
    log("ERROR", `chrome relay failed: ${(e as Error).message}`);
    throw e;
  }
  return c;
}
