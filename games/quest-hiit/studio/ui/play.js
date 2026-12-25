// Play in game: the web export (../play/, same origin) in a split pane or a
// separate window. Protocol: docs/STUDIO.md "Game handoff". The game says
// qh:hello when it boots with ?studio=1; we answer with qh:load.

import { bufferOf, trackJsonText } from "./core.js";
import { playBuildPresent } from "./storage.js";
import { h, clear } from "./dom.js";

const GAME_URL = "../play/index.html?studio=1";

export function createPlay(store, preview, timeline, els) {
  const g = {
    target: null,       // Window we talk to
    frame: null,
    win: null,
    ready: false,
    pending: false,     // send a load when the game says hello
    lastRecord: null,
    log: [],
  };

  function setStatus(msg, kind = "info") {
    els.status.textContent = msg;
    els.status.className = "play-status " + kind;
  }
  function log(line) {
    g.log.push(new Date().toLocaleTimeString() + "  " + line);
    if (g.log.length > 200) g.log.shift();
  }

  window.addEventListener("message", (ev) => {
    if (ev.origin !== location.origin) return;
    if (!g.target || ev.source !== g.target) return;
    const m = ev.data || {};
    if (typeof m.type !== "string" || !m.type.startsWith("qh:")) return;
    if (m.type !== "qh:time") log(m.type + (m.message ? ": " + m.message : ""));
    switch (m.type) {
      case "qh:hello":
        g.ready = true;
        setStatus("Game ready.", "good");
        if (g.pending) send();
        break;
      case "qh:loaded":
        setStatus(`Loaded ${m.id || ""} — playing (${store.diff}).`, "good");
        break;
      case "qh:error":
        setStatus("Game error: " + (m.message || "unknown"), "bad");
        break;
      case "qh:time":
        timeline.setGameTime(typeof m.t === "number" ? m.t : null);
        break;
      case "qh:finished":
        g.lastRecord = m.record || null;
        timeline.setGameTime(null);
        setStatus("Run finished.", "good");
        showRecord(m.record);
        break;
    }
  });

  function showRecord(rec) {
    if (!rec) return clear(els.record);
    const rows = Object.entries(rec).filter(([, v]) => typeof v !== "object").map(([k, v]) => h("tr", h("th", k), h("td", String(v))));
    clear(els.record, h("table.kv", rows), h("details", h("summary", "raw"), h("pre", JSON.stringify(rec, null, 2))));
  }

  async function ensureBuild() {
    if (await playBuildPresent()) return true;
    setStatus("The web build isn't present at /play/ — run `npm run build:quest-hiit` (or python3 quest-hiit/buildtools/build_web.py), then try again.", "bad");
    els.pane.hidden = false;
    document.body.classList.add("with-game");
    return false;
  }

  // Open (or reuse) the game and send the current track.
  g.open = async (mode = "pane") => {
    if (!store.build) return setStatus("Nothing to play: the track doesn't build.", "bad");
    if (!(await ensureBuild())) return;
    g.pending = true;
    if (mode === "window") {
      if (!g.win || g.win.closed) {
        g.ready = false;
        g.win = window.open(GAME_URL, "qh-game");
        if (!g.win) return setStatus("Popup blocked — allow popups or use the split pane.", "bad");
      }
      g.target = g.win;
      setStatus("Waiting for the game window…");
      if (g.ready) send();
      return;
    }
    els.pane.hidden = false;
    document.body.classList.add("with-game");
    if (!g.frame) {
      g.ready = false;
      g.frame = h("iframe", { src: GAME_URL, allow: "xr-spatial-tracking; autoplay; fullscreen", title: "Quest HIIT Beat" });
      els.host.append(g.frame);
      setStatus("Starting the game…");
    }
    g.target = g.frame.contentWindow;
    if (g.ready) send();
    timeline.resize();
  };

  g.close = () => {
    if (g.frame) { g.frame.remove(); g.frame = null; }
    g.target = null;
    g.ready = false;
    els.pane.hidden = true;
    document.body.classList.remove("with-game");
    timeline.setGameTime(null);
    timeline.resize();
  };

  async function send() {
    g.pending = false;
    setStatus("Rendering backing…");
    const b = store.build;
    let wav = null;
    try { wav = await preview.backingWav(); } catch (e) { log("backing render failed: " + e.message); }
    const msg = {
      type: "qh:load",
      id: store.project.meta.id,
      chart: bufferOf(b.chartMid),
      track: trackJsonText(b.trackJson),
      backing: wav ? bufferOf(wav) : null,
      backingExt: "wav",
      difficulty: store.diff,
      autostart: true,
    };
    g.target.postMessage(msg, location.origin, [msg.chart, msg.backing].filter(Boolean));
    setStatus(`Sent ${msg.id} (${store.diff}) to the game…`);
  }
  g.resend = () => (g.target && g.ready ? send() : g.open());
  g.state = () => ({ ready: g.ready, open: !!g.target, lastRecord: g.lastRecord, log: g.log.slice() });
  return g;
}
