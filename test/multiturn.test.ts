// Offline test: a fake neo websocket that answers one message with TWO character turns,
// the second arriving after the request already resolved. Run: npm test
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import vm from "node:vm";
import { WebSocketServer } from "ws";
import { CaiApi as RealApi, type CaiApi } from "../src/api.js";
import { streamReply } from "../src/reply.js";
import { CaiSocket } from "../src/socket.js";
import { Store } from "../src/tui/store.js";
import { openTransport } from "../src/transport.js";
import { parseWaitingRoom, WaitingRoomError } from "../src/waiting.js";
import type { Turn } from "../src/types.js";

const CHAT = "chat-1";
const CHAR = "char-1";
const received: any[] = [];

const wss = new WebSocketServer({ port: 0 });
await new Promise((r) => wss.once("listening", r));
process.env.CAI_WS_URL = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/`;

const now = () => new Date().toISOString();
const aiTurn = (id: string, text: string, final: boolean): Turn => ({
  turn_key: { chat_id: CHAT, turn_id: id },
  create_time: now(),
  last_update_time: now(),
  state: "STATE_OK",
  author: { author_id: CHAR, name: "Test Bot" },
  candidates: [{ candidate_id: id + "-c", raw_content: text, is_final: final }],
  primary_candidate_id: id + "-c",
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let counter = 0;
wss.on("connection", (ws) => {
  ws.on("message", async (data) => {
    const msg = JSON.parse(data.toString());
    received.push(msg);
    const send = (command: string, turn: Turn) => ws.send(JSON.stringify({ command, request_id: msg.request_id, turn }));
    if (msg.command === "create_chat") {
      const chat = { ...msg.payload.chat, create_time: now(), state: "STATE_ACTIVE" };
      const greet = (requestId: string | undefined, final: boolean | undefined): Turn => ({
        ...aiTurn("greet-" + chat.chat_id, "Welcome aboard.", true),
        turn_key: { chat_id: chat.chat_id, turn_id: "greet-" + chat.chat_id },
        candidates: [{ candidate_id: "g", raw_content: "Welcome aboard.", ...(final === undefined ? {} : { is_final: final }) }],
        primary_candidate_id: "g",
        ...(requestId ? {} : {}),
      });
      const mode = chat.character_id as string;
      if (mode !== "no-response") ws.send(JSON.stringify({ command: "create_chat_response", request_id: msg.request_id, chat }));
      await sleep(30);
      // greeting under a *different* request id and without is_final (like a static greeting)
      if (mode === "other-reqid") ws.send(JSON.stringify({ command: "add_turn", request_id: "server-generated", turn: greet(undefined, undefined) }));
      if (mode === "no-response") ws.send(JSON.stringify({ command: "add_turn", request_id: msg.request_id, turn: greet(msg.request_id, true) }));
      // mode "no-greeting": nothing more
      return;
    }
    if (msg.command === "create_and_generate_turn") {
      const t = msg.payload.turn;
      send("add_turn", { ...t, create_time: now(), last_update_time: now(), state: "STATE_OK" });
    }
    if (msg.command === "create_and_generate_turn" || msg.command === "generate_turn") {
      const n = ++counter;
      const a = `a${n}`;
      const b = `b${n}`;
      send("add_turn", aiTurn(a, "Hel", false));
      await sleep(20);
      send("update_turn", aiTurn(a, "Hello", false));
      await sleep(20);
      send("update_turn", aiTurn(a, "Hello there.", true)); // the request resolves here
      if (msg.command === "generate_turn") return; // continue = one turn
      await sleep(300); // ...but the character keeps going
      send("add_turn", aiTurn(b, "And", false));
      await sleep(20);
      send("update_turn", aiTurn(b, "And another thing.", true));
    }
  });
});

const me = { userId: "1", name: "tester" };
let failures = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}\n     ${(e as Error).message}`);
  }
}

await test("store keeps every character turn of a multi-turn reply", async () => {
  const api = {
    me: async () => ({ user: { user: { id: 1, username: "tester", account: { name: "tester" } }, name: "tester" } }),
    recentChats: async () => [],
    characterInfo: async () => ({ external_id: CHAR, name: "Test Bot" }),
    turns: async () => ({ turns: [] }),
  } as unknown as CaiApi;
  const store = new Store(api, "tok", { mode: "direct", cdp: "" });
  await store.init();
  await store.openChat(CHAR, CHAT);
  const sawStreamingAfterResolve: boolean[] = [];
  await store.send("hi");
  // the request resolved after the first turn; the second is still on its way
  for (let i = 0; i < 15; i++) {
    sawStreamingAfterResolve.push(store.state.streaming);
    await sleep(50);
  }
  const turns = store.state.active!.turns;
  assert.deepEqual(
    turns.map((t) => [t.author.is_human ? "you" : "bot", t.candidates[0].raw_content]),
    [
      ["you", "hi"],
      ["bot", "Hello there."],
      ["bot", "And another thing."],
    ],
  );
  assert.ok(sawStreamingAfterResolve.includes(true), "streaming flag should be set while turn 2 is written");
  assert.equal(store.state.streaming, false, "streaming flag clears once every turn is final");
  assert.ok(!turns.some((t) => t.turn_key.turn_id.startsWith("pending:")), "optimistic turn replaced by server echo");
  await store.shutdown();
});

await test("streamReply (cai send) prints and returns both turns", async () => {
  const sock = new CaiSocket("tok", me, { mode: "direct" });
  await sock.connect();
  const chunks: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = (c: string) => (chunks.push(String(c)), true);
  let turns: Turn[];
  try {
    turns = await streamReply(sock, CHAT, "Test Bot", () => sock.sendMessage(CHAR, CHAT, "hi"), { settleMs: 500 });
  } finally {
    (process.stdout as any).write = write;
  }
  const printed = chunks.join("");
  assert.equal(turns.length, 2);
  assert.ok(printed.includes("Hello there."), printed);
  assert.ok(printed.includes("And another thing."), printed);
  assert.ok(printed.indexOf("Hello there.") < printed.indexOf("And another thing."));
  await sock.close();
});

await test("continue sends generate_turn with chat and character, no user turn", async () => {
  const sock = new CaiSocket("tok", me, { mode: "direct" });
  await sock.connect();
  const t = await sock.continueTurn(CHAR, CHAT);
  assert.equal(t.candidates[0].raw_content, "Hello there.");
  const sent = received.findLast((m) => m.command === "generate_turn");
  assert.deepEqual(sent.payload, { chat_type: "TYPE_ONE_ON_ONE", chat_id: CHAT, character_id: CHAR });
  await sock.close();
});

await test("abort still targets the generation after its request resolved", async () => {
  const sock = new CaiSocket("tok", me, { mode: "direct" });
  await sock.connect();
  await sock.sendMessage(CHAR, CHAT, "hi"); // resolves at turn 1; turn 2 still coming
  const gen = received.findLast((m) => m.command === "create_and_generate_turn");
  assert.equal(sock.abort(), true);
  await sleep(50);
  const abort = received.findLast((m) => m.command === "abort_generation");
  assert.equal(abort?.request_id, gen.request_id);
  assert.equal(abort.payload, undefined, "web client sends no payload with abort");
  await sock.close();
});

for (const mode of ["other-reqid", "no-response"]) {
  await test(`createChat resolves and gets greeting (${mode})`, async () => {
    const sock = new CaiSocket("tok", me, { mode: "direct" });
    await sock.connect();
    const started = Date.now();
    const { chat, greeting } = await sock.createChat(mode, { greetingMs: 2000 });
    assert.ok(chat.chat_id, "chat id");
    assert.equal(greeting?.candidates[0].raw_content, "Welcome aboard.");
    assert.ok(Date.now() - started < 1500, `took ${Date.now() - started}ms — should not wait for a timeout`);
    await sock.close();
  });
}

await test("createChat with no greeting resolves after the grace period, store loads it over REST", async () => {
  let restCalls = 0;
  const api = {
    me: async () => ({ user: { user: { id: 1, username: "tester", account: { name: "tester" } }, name: "tester" } }),
    recentChats: async () => [],
    characterInfo: async () => ({ external_id: "no-greeting", name: "Test Bot" }),
    chatsForCharacter: async () => [],
    turns: async (chatId: string) => {
      restCalls++;
      return { turns: [{ ...aiTurn("g-rest", "Hello from history.", true), turn_key: { chat_id: chatId, turn_id: "g-rest" } }] };
    },
  } as unknown as CaiApi;
  const store = new Store(api, "tok", { mode: "direct", cdp: "" });
  await store.init();
  // Picking a character with no existing chat from "Find a character" goes through openChat -> newChat.
  const sock = (store as any).sock as CaiSocket;
  const orig = sock.createChat.bind(sock);
  (sock as any).createChat = (id: string) => orig(id, { greetingMs: 300 });
  await store.openChat("no-greeting");
  const a = store.state.active!;
  assert.ok(a.chatId, "new chat id set");
  assert.equal(a.loading, false);
  assert.equal(restCalls, 1);
  assert.deepEqual(a.turns.map((t) => t.candidates[0].raw_content), ["Hello from history."]);
  assert.equal(store.state.toast?.kind, "ok", store.state.toast?.text);
  await store.shutdown();
});

await test("API treats omitted lists (never-chatted character) as empty", async () => {
  const realFetch = globalThis.fetch;
  // Exact body neo returned for a character with no chats: no "chats"/"turns"/"characters" key.
  globalThis.fetch = (async () => new Response('{"meta":{"next_token":""}}', { status: 200 })) as typeof fetch;
  try {
    const api = new RealApi("tok");
    assert.deepEqual(await api.chatsForCharacter("x"), []);
    assert.deepEqual(await api.recentChats(), []);
    assert.deepEqual((await api.turns("c")).turns, []);
    assert.deepEqual((await api.search("q")).characters, []);
  } finally {
    globalThis.fetch = realFetch;
  }
});

const queueHtml = fs.readFileSync(new URL("./fixtures/waiting-room.html", import.meta.url), "utf8");

await test("waiting room is recognised as HTML and JSON, and nothing else is", async () => {
  assert.deepEqual(parseWaitingRoom(queueHtml), { minutes: 2 });
  assert.deepEqual(parseWaitingRoom(queueHtml.replace("2 minutes", "1 hour and 5 minutes")), { minutes: 65 });
  assert.deepEqual(parseWaitingRoom(queueHtml.replace("2 minutes", "unavailable")), {});
  const json = (o: object) => JSON.stringify({ cfWaitingRoom: o });
  assert.deepEqual(parseWaitingRoom(json({ inWaitingRoom: true, waitTimeKnown: true, waitTime: 10 })), { minutes: 10 });
  assert.deepEqual(parseWaitingRoom(json({ inWaitingRoom: true, waitTimeKnown: false, waitTime: 0 })), {});
  assert.equal(parseWaitingRoom(json({ inWaitingRoom: false })), undefined);
  assert.equal(parseWaitingRoom("<html><title>Waiting Room | character.ai</title></html>"), undefined);
  assert.equal(parseWaitingRoom(JSON.stringify({ turns: [{ raw_content: queueHtml }] })), undefined);
});

await test("API reports the waiting room even with HTTP 200", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(queueHtml, { status: 200 })) as typeof fetch;
  try {
    await assert.rejects(new RealApi("tok").recentChats(), WaitingRoomError);
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test("Chrome relay stops at a queued tab and leaves it open", async () => {
  // Fake DevTools endpoint with one character.ai tab showing the saved page.
  const calls: string[] = [];
  const page = vm.createContext({
    location: { origin: "https://character.ai" },
    document: { title: "Waiting Room powered by Cloudflare", readyState: "complete", documentElement: { outerHTML: queueHtml } },
    fetch: () => assert.fail("pinged from the queue page"),
    WebSocket: class {
      constructor() {
        assert.fail("opened a socket in the queue page");
      }
    },
  });
  const server = http.createServer((_req, res) =>
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/` })),
  );
  const cdp = new WebSocketServer({ server });
  let detached!: () => void;
  const closed = new Promise<void>((r) => (detached = r));
  cdp.on("connection", (ws) => {
    ws.on("close", () => detached());
    ws.on("message", (d) => {
      const { id, method, params } = JSON.parse(d.toString());
      calls.push(method);
      const result =
        method === "Target.getTargets"
          ? { targetInfos: [{ targetId: "t", type: "page", url: "https://character.ai/" }] }
          : method === "Target.attachToTarget"
            ? { sessionId: "s" }
            : method === "Runtime.evaluate"
              ? { result: { value: vm.runInContext(params.expression, page) } }
              : {};
      ws.send(JSON.stringify({ id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(
      openTransport("tok", "chrome", `http://127.0.0.1:${(server.address() as AddressInfo).port}`),
      (e) => e instanceof WaitingRoomError && e.room.minutes === 2,
    );
    await closed;
    assert.ok(!calls.includes("Target.closeTarget"));
  } finally {
    cdp.close();
    server.close();
  }
});

await test("store shows the waiting room, then connects", async () => {
  const store = new Store({} as CaiApi, "tok", { mode: "direct", cdp: "" });
  let queued = true;
  (store as any).sock = {
    transportName: "fake",
    connect: async () => {
      if (queued) throw new WaitingRoomError({ minutes: 2 });
    },
    close: async () => {},
  };
  await store.connect();
  assert.equal(store.state.conn, "offline");
  assert.deepEqual(store.state.waiting, { minutes: 2 });
  assert.match(store.state.toast!.text, /waiting room \(about 2 min\)/);
  const wait = store.state.retryAt! - Date.now();
  assert.ok(wait > 13_000 && wait <= 15_000, `retry in ${wait}ms`);
  queued = false;
  await store.connect({ auto: true });
  assert.equal(store.state.conn, "online");
  assert.equal(store.state.waiting, undefined);
  await store.shutdown();
});

wss.close();
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
