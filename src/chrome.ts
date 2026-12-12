// Pull the character.ai auth token out of a running Chrome via the DevTools protocol.
// Chrome must be started with --remote-debugging-port and be logged in to character.ai.
import WebSocket from "ws";
import { NotLoggedInError, normaliseToken } from "./config.js";

interface CdpCookie {
  name: string;
  value: string;
  domain: string;
}

export async function tokenFromChrome(endpoint = "http://127.0.0.1:9222"): Promise<string> {
  let version: { webSocketDebuggerUrl: string };
  try {
    version = (await (await fetch(`${endpoint}/json/version`)).json()) as typeof version;
  } catch {
    throw new NotLoggedInError(
      `Couldn't reach Chrome's DevTools at ${endpoint}. Chrome must be started with remote debugging — run \`cai browser\` first (a normal Chrome window won't work).`,
    );
  }
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise<void>((res, rej) => {
    ws.once("open", () => res());
    ws.once("error", rej);
  });
  const cookies = await new Promise<CdpCookie[]>((res, rej) => {
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (m.id !== 1) return;
      if (m.error) rej(new Error(m.error.message));
      else res(m.result.cookies);
    });
    ws.send(JSON.stringify({ id: 1, method: "Storage.getCookies" }));
  });
  ws.close();
  const c = cookies.find((c) => c.name === "HTTP_AUTHORIZATION" && c.domain.endsWith("character.ai"));
  if (!c) {
    throw new NotLoggedInError(
      "That Chrome isn't logged in to character.ai yet. Log in at https://character.ai in the window `cai browser` opened, then run `cai login --from-chrome` again.",
    );
  }
  return normaliseToken(c.value);
}
