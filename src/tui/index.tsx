import { render } from "ink";
import React from "react";
import { CaiApi } from "../api.js";
import type { TransportMode } from "../transport.js";
import { App } from "./app.js";
import { Store } from "./store.js";

export async function runTui(opts: { token: string; character?: string; transport: TransportMode; cdp: string }) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("the TUI needs an interactive terminal (use `cai send` for scripts)");
  }
  const api = new CaiApi(opts.token);
  await api.me(); // throws NotLoggedInError (with instructions) before we take over the screen
  const store = new Store(api, opts.token, { mode: opts.transport, cdp: opts.cdp });

  // Alternate screen + hidden cursor; always restored on exit.
  const restore = () => process.stdout.write("\x1b[?25h\x1b[?1049l\x1b]0;\x07");
  process.stdout.write("\x1b[?1049h\x1b[H\x1b[?25l");
  process.on("exit", restore);

  const app = render(<App store={store} initialCharacter={opts.character} />, {
    exitOnCtrlC: false,
    patchConsole: true,
  });
  store.init().catch(() => {
    /* surfaced as a toast */
  });
  await app.waitUntilExit();
  restore();
  // A half-dead socket, reconnect or toast timer must not keep the process alive after quitting.
  process.exit(0);
}
