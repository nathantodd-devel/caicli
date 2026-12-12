import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Config {
  token?: string;
}

const dir = process.env.CAITOOLS_HOME ?? path.join(os.homedir(), ".config", "caitools");
const file = path.join(dir, "config.json");

export function loadConfig(): Config {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Config;
  } catch {
    return {};
  }
}

export function saveConfig(cfg: Config): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

/** Normalise any of: `abc`, `Token abc`, `"Token abc"`, `%22Token%20abc%22` to `abc`. */
export function normaliseToken(raw: string): string {
  let t = raw.trim();
  try {
    t = decodeURIComponent(t);
  } catch {
    /* leave as-is */
  }
  t = t.replace(/^"+|"+$/g, "").trim();
  t = t.replace(/^Token\s+/i, "").trim();
  return t;
}

export const LOGIN_HELP = `How to get a token:

  Option A — let caicli grab it (recommended)
    1. cai browser                 opens Chrome with DevTools enabled
    2. Log in to https://character.ai in that Chrome window
    3. cai login --from-chrome

  Option B — copy it by hand from any browser
    1. Log in to https://character.ai
    2. Open DevTools (F12 / Ctrl+Shift+I) → Network tab, then reload the page
    3. Click any request to neo.character.ai (e.g. "user/" or "ping/")
    4. Under Request Headers, copy the value after "Authorization: Token "
    5. cai login --token <paste-it-here>

  Or set it for one run:  CAI_TOKEN=<token> cai ...

The token is saved to ${file} (readable only by you).
Keep it secret: it gives full access to your character.ai account.`;

/** Thrown when there is no token, or character.ai rejects the one we have. Carries LOGIN_HELP. */
export class NotLoggedInError extends Error {
  constructor(reason: string) {
    super(`${reason}\n\n${LOGIN_HELP}`);
    this.name = "NotLoggedInError";
  }
}

export function getToken(): string {
  const env = process.env.CAI_TOKEN;
  const tok = env ? normaliseToken(env) : loadConfig().token;
  if (!tok) throw new NotLoggedInError("You're not logged in to character.ai yet.");
  return tok;
}
