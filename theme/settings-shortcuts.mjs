/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Settings > Shortcuts: every key Komodo adds. The ones that work anywhere can be changed. */

import { Preferences } from "chrome://global/content/preferences/Preferences.mjs";
import { SettingGroupManager } from "chrome://browser/content/preferences/config/SettingGroupManager.mjs";

const { CustomKeys } = ChromeUtils.importESModule("moz-src:///browser/components/customkeys/CustomKeys.sys.mjs");
const { ShortcutUtils } = ChromeUtils.importESModule("resource://gre/modules/ShortcutUtils.sys.mjs");

/** In a set of keys, "," is "or" and " to " is a range. */
const GROUPS = {
  Anywhere: {
    keys: [
      { id: "key_komodo", what: "Open or close the Komodo sidebar" },
      { id: "key_komodoPen", what: "Pen on or off, on websites and in notes" },
    ],
  },
  Video: {
    keys: [
      { id: "key_komodoTime", what: "Write the video’s time into your notes" },
      { id: "key_komodoPlay", what: "Play or pause" },
      { id: "key_komodoBack", what: "Skip back" },
      { id: "key_komodoForward", what: "Skip forward" },
      ["Click", "On a time in a note: back to that moment"],
    ],
  },
  Pen: {
    keys: [
      ["P", "Pen"],
      ["H", "Highlighter"],
      ["E", "Eraser"],
      ["Right button", "Erase without switching"],
      ["1 to 5", "Color"],
      ["[, ]", "Thinner, thicker"],
      ["Shift", "Hold for a straight line"],
      ["Ctrl+Z, Ctrl+Y", "Undo, redo"],
      ["N", "Type a note about the page (websites only)"],
      ["Esc", "Put the pen away"],
    ],
  },
  Notes: {
    keys: [
      ["Ctrl+N", "New note"],
      ["Ctrl+E", "Switch between editing and reading"],
      ["Ctrl+M", "Equation in the text"],
      ["Ctrl+Shift+M", "Equation on its own line"],
      ["$", "Start an equation by typing it"],
      ["[[", "Link to another note"],
      ["#", "Tag"],
      ["Ctrl+B, Ctrl+I", "Bold, italic"],
      ["Ctrl+K", "Web link"],
      ["Tab, Shift+Tab", "Move a list item in or out"],
      ["Ctrl+F", "Find in the note"],
      ["Ctrl+Click", "Follow a link while editing"],
      ["Ctrl+S", "Save now (notes also save themselves)"],
    ],
  },
  Tables: {
    keys: [
      ["Enter, F2", "Edit the cell"],
      ["Tab, Shift+Tab", "Next or previous cell"],
      ["Shift+Arrows", "Select more cells"],
      ["Ctrl+Arrows", "Jump to the edge"],
      ["Ctrl+A", "Select everything"],
      ["Ctrl+C, Ctrl+V", "Copy and paste, also with Excel"],
      ["=", "Start a formula, like =Qty*Price or =SUM(B1:B9)"],
      ["Tab", "In a formula: take the first suggestion"],
      ["F4", "In a formula: keep a cell fixed when copied ($)"],
      ["Ctrl+D, Ctrl+R", "Fill down, fill right"],
      ["Delete", "Empty the cells"],
      ["Space", "Tick a box"],
      ["Ctrl+Z", "Undo"],
      ["Ctrl+Enter", "Run the SQL"],
    ],
  },
  Plotter: {
    keys: [
      ["Enter", "New line"],
      ["Up, Down", "Previous or next line"],
      ["Wheel", "Zoom in and out"],
      ["Shift+Wheel, Alt+Wheel", "Zoom only across, or only up"],
      ["Arrows", "Move the plot, once you click it"],
      ["+, −, 0", "Zoom in, zoom out, back to the start"],
    ],
  },
  Projects: {
    keys: [
      ["Enter, F2", "Edit the cell"],
      ["Insert", "Add a task above"],
      ["Alt+Shift+Right", "Make part of the task above"],
      ["Alt+Shift+Left", "Move out of the group"],
      ["Alt+Up, Alt+Down", "Move the task"],
      ["Space", "Mark done"],
      ["Delete", "Delete the task, or empty the cell"],
      ["Shift+Up, Shift+Down", "Select more tasks"],
      ["Ctrl+V", "Paste a list as tasks (indented lines go inside)"],
      ["Ctrl+Z, Ctrl+Y", "Undo, redo"],
      ["Ctrl+Scroll", "Zoom the chart"],
      ["Esc", "Cancel a drag"],
    ],
  },
  Graph: {
    keys: [
      ["Arrows", "Move around"],
      ["+, -", "Zoom in or out"],
      ["0", "Show all of it"],
      ["Esc", "Leave a close-up"],
    ],
  },
};

const HTML = "http://www.w3.org/1999/xhtml";
const el = (tag, cls = "", text = "") => {
  const e = document.createElementNS(HTML, tag);
  cls && (e.className = cls);
  text && (e.textContent = text);
  return e;
};

const CSS = `
  komodo-shortcuts { display: block; }
  komodo-shortcuts .row { display: flex; align-items: center; gap: 12px; min-height: 32px; padding: 3px 0; }
  komodo-shortcuts .row + .row { border-top: 1px solid color-mix(in srgb, currentColor 10%, transparent); }
  komodo-shortcuts .what { flex: 1; }
  komodo-shortcuts kbd { display: inline-block; min-width: 1.6em; padding: 2px 7px; border-radius: 6px; text-align: center; font: inherit; font-size: .9em; background: color-mix(in srgb, currentColor 9%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 14%, transparent); }
  komodo-shortcuts .or { opacity: .6; padding: 0 5px; font-size: .9em; }
  komodo-shortcuts button.key { appearance: none; border: 0; padding: 0; margin: 0; background: none; color: inherit; font: inherit; cursor: pointer; min-width: 0; min-height: 0;
    &:hover > kbd { background: color-mix(in srgb, currentColor 18%, transparent); }
    &:focus-visible { outline: 2px solid var(--color-accent-primary, currentColor); outline-offset: 2px; border-radius: 6px; }
    &.wait > kbd { outline: 2px solid var(--color-accent-primary, currentColor); } }
  komodo-shortcuts .reset { appearance: none; border: 0; padding: 0 4px; margin: 0; background: none; color: inherit; opacity: .7; font: inherit; font-size: .9em; text-decoration: underline; cursor: pointer; min-width: 0; min-height: 0; }
  komodo-shortcuts .problem { color: var(--text-color-error, #d70022); font-size: .9em; padding-bottom: 6px; }
  komodo-shortcuts .problem:empty { display: none; }
`;

const NAMES = { " ": "VK_SPACE", ArrowUp: "VK_UP", ArrowDown: "VK_DOWN", ArrowLeft: "VK_LEFT", ArrowRight: "VK_RIGHT", PageUp: "VK_PAGE_UP", PageDown: "VK_PAGE_DOWN", Home: "VK_HOME", End: "VK_END", Insert: "VK_INSERT", Delete: "VK_DELETE", Enter: "VK_RETURN" };

class KomodoShortcuts extends HTMLElement {
  connectedCallback() {
    if (!document.getElementById("komodo-shortcuts-style")) {
      const style = el("style", "", CSS);
      style.id = "komodo-shortcuts-style";
      document.head ? document.head.append(style) : document.documentElement.append(style);
    }
    this.draw();
  }

  get browser() {
    return window.browsingContext.topChromeWindow.document;
  }

  draw() {
    const { keys } = GROUPS[this.getAttribute("group")];
    this.replaceChildren(...keys.map(k => (Array.isArray(k) ? this.row(k[1], this.keys(k[0])) : this.changeable(k))));
  }

  row(what, keys) {
    const r = el("div", "row");
    r.append(el("span", "what", what), keys);
    return r;
  }

  keys(text) {
    const box = el("span");
    text.split(/(, | to )/).forEach((part, i) => box.append(i % 2 ? el("span", "or", part == ", " ? "or" : "to") : el("kbd", "", part)));
    return box;
  }

  changeable({ id, what }) {
    const key = this.browser.getElementById(id);
    const b = el("button", "key");
    b.type = "button";
    b.title = "Change it";
    b.append(el("kbd", "", (key && ShortcutUtils.prettifyShortcut(key)) || "None"));
    const problem = el("div", "problem");
    problem.setAttribute("role", "alert");
    b.addEventListener("click", () => this.listen(b, id, problem));
    const box = el("span");
    if (CustomKeys.getDefaultKey(id)) {
      const reset = el("button", "reset", "Reset");
      reset.type = "button";
      reset.addEventListener("click", () => {
        CustomKeys.resetKey(id);
        this.draw();
      });
      box.append(reset);
    }
    box.append(b);
    const out = el("div");
    out.append(this.row(what, box), problem);
    out.classList.add("change");
    return out;
  }

  /** Waits for the new key. Esc or clicking away leaves it as it was. */
  listen(b, id, problem) {
    problem.textContent = "";
    b.classList.add("wait");
    b.firstChild.textContent = "Press the new keys";
    const stop = () => {
      window.removeEventListener("keydown", press, true);
      b.removeEventListener("blur", give);
      b.classList.remove("wait");
    };
    const give = () => {
      stop();
      this.draw();
    };
    const press = e => {
      if (["Control", "Alt", "Shift", "Meta", "AltGraph"].includes(e.key)) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (e.key == "Escape") {
        give();
        return;
      }
      const modifiers = [e.ctrlKey && "accel", e.altKey && "alt", e.shiftKey && "shift"].filter(Boolean).join(",");
      const keycode = /^F\d+$/.test(e.key) ? `VK_${e.key}` : NAMES[e.key];
      const key = keycode ? "" : e.key.length == 1 ? e.key.toUpperCase() : "";
      const bare = !e.ctrlKey && !e.altKey;
      let wrong = "";
      if ((!key && !keycode) || (bare && !/^VK_F\d+$/.test(keycode ?? ""))) {
        wrong = "Use Ctrl or Alt with a key, or one of the F keys.";
      } else {
        const same = k => k.id != id && !k.hasAttribute("disabled") && norm(k.getAttribute("modifiers")) == norm(modifiers) && (keycode ? k.getAttribute("keycode") == keycode : (k.getAttribute("key") ?? "").toUpperCase() == key);
        const other = [...this.browser.querySelectorAll("key")].find(same);
        wrong = other ? `${ShortcutUtils.prettifyShortcut(other)} already does something else in the browser. Try another.` : "";
      }
      stop();
      if (wrong) {
        b.firstChild.textContent = ShortcutUtils.prettifyShortcut(this.browser.getElementById(id));
        problem.textContent = wrong;
        return;
      }
      CustomKeys.changeKey(id, { modifiers, ...(keycode ? { keycode } : { key }) });
      this.draw();
    };
    window.addEventListener("keydown", press, true);
    b.addEventListener("blur", give);
  }
}
const norm = m => (m ?? "").replace("control", "accel").split(/[,\s]+/).filter(Boolean).sort().join();
customElements.define("komodo-shortcuts", KomodoShortcuts);

SettingGroupManager.registerGroups(Object.fromEntries(Object.keys(GROUPS).map(name => [`komodoKeys${name}`, {
  l10nId: `komodo-keys-${name.toLowerCase()}`,
  headingLevel: 2,
  items: [
    { id: `komodoKeys${name}`, control: "komodo-shortcuts", controlAttrs: { group: name } },
    ...(name == "Anywhere" ? [{ id: "komodoKeysAll", l10nId: "komodo-keys-all", control: "moz-box-button" }] : []),
  ],
}])));
Object.keys(GROUPS).forEach(name => Preferences.addSetting({ id: `komodoKeys${name}` }));
Preferences.addSetting({ id: "komodoKeysAll", onUserClick: () => window.browsingContext.topChromeWindow.openTrustedLinkIn("about:keyboard", "tab") });
