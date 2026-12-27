/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { button, closeMenu, fail, h, icon, topWindow } from "./ui.mjs";
import { NotesView } from "./notes.mjs";
import { TablesView } from "./tables.mjs";
import { RemindersView } from "./reminders.mjs";
import { GraphView } from "./graph.mjs";
import { PageView } from "./page.mjs";
import { ProjectsView } from "./projects.mjs";

const { Komodo } = ChromeUtils.importESModule("chrome://browser/content/komodo/Komodo.sys.mjs");
const { KomodoVideo } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVideo.sys.mjs");

const VIEWS = { notes: ["Notes", NotesView], page: ["Page", PageView], tables: ["Tables", TablesView], reminders: ["Reminders", RemindersView], projects: ["Projects", ProjectsView], graph: ["Graph", GraphView] };
const inTab = location.href.startsWith("about:");
const stage = document.getElementById("stage");
const made = {};
const tabs = {};
let current = null;

document.documentElement.classList.toggle("in-tab", inTab);

function show(name) {
  if (!VIEWS[name]) {
    name = "notes";
  }
  closeMenu();
  current = name;
  Services.prefs.setStringPref("komodo.sidebar.view", name);
  made[name] ??= new VIEWS[name][1]();
  stage.replaceChildren(made[name].el);
  Object.entries(made).forEach(([k, v]) => k != name && v.hidden?.());
  for (const [k, t] of Object.entries(tabs)) {
    t.setAttribute("aria-selected", String(k == name));
  }
  document.title = inTab ? `Komodo ${VIEWS[name][0]}` : "Komodo";
  made[name].shown?.();
  return made[name];
}

const nav = document.getElementById("views");
for (const [name, [label]] of Object.entries(VIEWS)) {
  tabs[name] = h("button", { type: "button", role: "tab", title: label, onclick: () => show(name) }, icon(name), h("span", {}, label));
  nav.append(tabs[name]);
}
nav.addEventListener("keydown", e => {
  if (e.key == "ArrowLeft" || e.key == "ArrowRight") {
    const names = Object.keys(VIEWS);
    const next = names[(names.indexOf(current) + (e.key == "ArrowRight" ? 1 : names.length - 1)) % names.length];
    show(next);
    tabs[next].focus();
  }
});
if (!inTab) {
  document.getElementById("bar").append(
    button("expand", "Open in a full tab", () => {
      const win = topWindow();
      win.switchToTabHavingURI("about:komodo", true);
      win.SidebarController.hide();
    })
  );
}

// The editor and the equation box use some of these letters themselves.
addEventListener("keydown", e => {
  const name = KomodoVideo.lately ? Komodo.videoKeyIn(e) : null;
  if (name && !document.querySelector("dialog[open]")) {
    e.preventDefault();
    e.stopImmediatePropagation();
    (e.repeat && !/back|forward/.test(name)) || Komodo.video(topWindow(), name);
  }
}, true);

/* The same water as the toolbar, lined up with it. */
function line() {
  const win = topWindow();
  const s = document.documentElement.style;
  if (!win) {
    return;
  }
  const box = window.browsingContext.embedderElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  s.setProperty("--w", `${win.innerWidth}px`);
  s.setProperty("--h", `${win.innerHeight}px`);
  s.setProperty("--x", `${-box.left}px`);
  s.setProperty("--y", `${-box.top}px`);
}
line();
addEventListener("resize", line);

function favicon() {
  const logo = Services.prefs.getStringPref("komodo.logo", "smoke");
  document.querySelector("link[rel=icon]").href = `chrome://browser/skin/komodo/icon-${logo}.png`;
}
favicon();

window.komodo = {
  /** request: {view, remind: {title, link}, note, tag, make, table, around, key, write, project} */
  go(request) {
    if (!request) {
      made[current]?.shown?.();
      return;
    }
    if (request.savePart) {
      const { url, raw } = request.savePart;
      import("./parts.mjs").then(P => P.savePart(url, raw)).catch(fail);
      return;
    }
    if (request.time) {
      window.komodo.time(request.time).catch(fail);
      return;
    }
    const v = show(request.view ?? current);
    v.go?.(request);
  },
  /** Writes where a video is into the note you're in, or else the one about its page. */
  async time(m, photo = false) {
    const { notes } = made;
    await (current == "notes" && notes?.writing ? notes : show("page")).time(m, photo);
  },
  show,
  views: made,
  parts: () => import("./parts.mjs"),
  viewers: () => import("./viewers.mjs"),
  msproject: () => import("./msproject.mjs"),
};

show(Services.prefs.getStringPref("komodo.sidebar.view", "notes"));
