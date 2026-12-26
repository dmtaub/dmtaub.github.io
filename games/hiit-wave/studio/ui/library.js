// Library: repo tracks (dev API or static tracks/index.json) and projects
// kept in this browser. New / open / duplicate / delete (browser ones only).

import { TRACK_ID_RE, newProject } from "./core.js";
import { h, clear, status } from "./dom.js";
import * as storage from "./storage.js";

export function createLibrary(store, el, hooks) {
  let repo = [];
  let user = [];
  let api = false;

  async function refresh() {
    api = await storage.hasApi();
    [repo, user] = await Promise.all([storage.listRepo(), storage.listUser()]);
    render();
  }

  async function askId(suggest) {
    for (;;) {
      const id = prompt("Track id (lowercase letters, digits, _):", suggest);
      if (id === null) return null;
      if (!TRACK_ID_RE.test(id)) { alert("Use only a-z, 0-9 and _"); continue; }
      const taken = repo.some((t) => t.id === id) || user.some((t) => t.id === id);
      if (taken && !confirm(`"${id}" already exists. Use it anyway (saving overwrites)?`)) continue;
      return id;
    }
  }

  const lib = {
    refresh,
    async newProject(id) {
      id = id || (await askId("my_workout"));
      if (!id) return;
      const p = newProject({ id, title: id.replace(/_/g, " ") });
      p.meta.id = id;
      store.open({ id, origin: "new", project: p, loops: new Map() });
      store.dirty = true;
      status(`New project ${id}`, "good");
      hooks.onOpened && hooks.onOpened();
    },
    async openRepo(id) {
      try {
        const { project, loops } = await storage.loadRepo(id, repo.find((t) => t.id === id));
        store.open({ id, origin: "repo", project, loops });
        status(`Opened ${id}`, "good");
        hooks.onOpened && hooks.onOpened();
      } catch (e) { status(e.message, "error"); }
    },
    async openUser(id) {
      try {
        const { project, loops } = await storage.loadUser(id);
        store.open({ id, origin: "user", project, loops });
        status(`Opened ${id} (browser)`, "good");
        hooks.onOpened && hooks.onOpened();
      } catch (e) { status(e.message, "error"); }
    },
    async duplicate(src, from) {
      const id = await askId(src + "_copy");
      if (!id) return;
      const { project, loops } = from === "repo" ? await storage.loadRepo(src, repo.find((t) => t.id === src)) : await storage.loadUser(src);
      project.meta = { ...project.meta, id, title: (project.meta?.title || src) + " (copy)" };
      await storage.saveUser(id, project, loops);
      await refresh();
      await lib.openUser(id);
    },
    async remove(id) {
      if (!confirm(`Delete "${id}" from this browser? This can't be undone.`)) return;
      await storage.deleteUser(id);
      if (store.doc && store.doc.origin === "user" && store.doc.id === id) store.doc.origin = "new";
      await refresh();
      status(`Deleted ${id}`);
    },
  };

  function row(t, from) {
    const cur = store.doc && store.doc.id === t.id && (store.doc.origin === from || (from === "user" && store.doc.origin === "new"));
    const canOpen = from === "user" || t.has_studio !== false;
    return h("div.item" + (cur ? ".cur" : ""), { dataset: { id: t.id, from } },
      h("div.name", h("div", t.title || t.id), h("div.sub", [t.id, t.license, t.sections ? t.sections + " sections" : "", from === "repo" && t.has_studio === false ? "chart only" : ""].filter(Boolean).join(" · "))),
      h("button", { disabled: !canOpen, title: canOpen ? "Open" : "No studio.json: chart-only tracks can't be edited", on: { click: () => (from === "repo" ? lib.openRepo(t.id) : lib.openUser(t.id)) } }, "Open"),
      h("button", { disabled: !canOpen, title: "Copy into a new browser project", on: { click: () => lib.duplicate(t.id, from) } }, "Dup"),
      from === "user" ? h("button.danger", { title: "Delete from this browser", on: { click: () => lib.remove(t.id) } }, "Del") : null);
  }

  function render() {
    clear(el,
      h("div.row",
        h("button.primary", { id: "btn-new", on: { click: () => lib.newProject() } }, "New project"),
        h("button", { on: { click: refresh } }, "Refresh"),
        h("span.muted", api ? "dev server: saves go to quest-hiit/tracks/" : "static: saves stay in this browser (use Zip)")),
      h("h3", api ? "Tracks (quest-hiit/tracks)" : "Tracks"),
      h("div.list#repo-list", repo.length ? repo.map((t) => row(t, "repo")) : h("div.empty", api ? "none yet" : "no tracks/index.json here")),
      h("h3", "In this browser"),
      h("div.list#user-list", user.length ? user.map((t) => row(t, "user")) : h("div.empty", "none")),
    );
  }

  store.on("open", render);
  refresh();
  return lib;
}
