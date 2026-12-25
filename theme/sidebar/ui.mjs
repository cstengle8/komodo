/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Small shared pieces: elements, icons, menus, dialogs and toasts. */

export function h(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) {
      continue;
    }
    if (k.startsWith("on")) {
      e.addEventListener(k.slice(2), v);
    } else if (k == "class") {
      e.className = v;
    } else if (k == "value" || k == "checked" || k == "selected" || k == "spellcheck") {
      e[k] = v;
    } else if (k == "data") {
      Object.assign(e.dataset, v);
    } else {
      e.setAttribute(k, v === true ? "" : v);
    }
  }
  e.append(...children.flat(3).filter(c => c != null && c !== false));
  return e;
}

const ICONS = {
  notes: "M5 3h7l3 3v11H5z M12 3v3h3 M7.5 9.5h5 M7.5 12.5h5",
  tables: "M3 4h14v12H3z M3 8h14 M3 12h14 M8 4v12",
  reminders: "M5 14V9a5 5 0 0 1 10 0v5l1.2 1.5H3.8z M8.5 17.5h3",
  plus: "M10 4v12 M4 10h12",
  back: "M12.5 4.5 7 10l5.5 5.5",
  more: "M4.5 10h.01 M10 10h.01 M15.5 10h.01",
  today: "M3.5 5h13v11.5h-13z M3.5 8.5h13 M7 3v3 M13 3v3 M8 12.5l1.5 1.5 3-3",
  search: "M9 4a5 5 0 1 0 0 10A5 5 0 0 0 9 4z M12.8 12.8 16.5 16.5",
  expand: "M11.5 3.5h5v5 M16.5 3.5 11 9 M8.5 16.5h-5v-5 M3.5 16.5 9 11",
  read: "M2.5 10s2.8-5 7.5-5 7.5 5 7.5 5-2.8 5-7.5 5-7.5-5-7.5-5z M10 8a2 2 0 1 0 0 4 2 2 0 0 0 0-4z",
  edit: "M4 16l.8-3.2L13.5 4 16 6.5 7.2 15.2z",
  folder: "M3 5.5h5l1.5 2H17v8H3z",
  chevron: "M7.5 5.5 12 10l-4.5 4.5",
  link: "M8.5 11.5a3 3 0 0 0 4.3 0l2.4-2.4a3 3 0 0 0-4.3-4.3l-1 1 M11.5 8.5a3 3 0 0 0-4.3 0l-2.4 2.4a3 3 0 0 0 4.3 4.3l1-1",
  repeat: "M4 9a5 5 0 0 1 5-4h5 M12 2.5 14.5 5 12 7.5 M16 11a5 5 0 0 1-5 4H6 M8 12.5 5.5 15 8 17.5",
  clock: "M10 3.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13z M10 6.5V10l2.5 1.5",
  sql: "M4 6l4 4-4 4 M10 14.5h6",
  math: "M14.5 5.5v-1.5H5l5 6-5 6h9.5v-1.5",
  pen: "M3 14.5c1.5-5 4-9.5 6-8.8s-2.7 7.2-.7 7.8S12 8.5 13.7 9s-.7 4.3 3.3 3.5",
  marker: "M5 13.5 12.5 4.5l3 2.5L8 16H5z M3 17.5h9",
  eraser: "M7.5 15.5 3.5 11.5 11 4l5.5 5.5-6 6z M7 8l5.5 5.5 M7.5 15.5H16",
  undo: "M7 4 3.5 7.5 7 11 M3.5 7.5H12a4 4 0 0 1 0 8H8",
  done: "M4.5 10.5 8.5 14.5 15.5 6",
  close: "M5.5 5.5l9 9 M14.5 5.5l-9 9",
};

export function icon(name) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(NS, "path");
  p.setAttribute("d", ICONS[name]);
  svg.append(p);
  return svg;
}

export function button(name, label, onclick, props = {}) {
  return h("button", { type: "button", class: "ib", title: label, "aria-label": label, onclick, ...props }, icon(name));
}

let openMenu = null;
export function closeMenu() {
  openMenu?.remove();
  openMenu = null;
}

/** items: [{label, run, danger, checked}] or null for a line. */
export function menu(anchor, items, at = null) {
  closeMenu();
  const list = h("div", { class: "menu", role: "menu" });
  for (const it of items) {
    list.append(
      it
        ? h("button", { type: "button", role: "menuitem", class: it.danger ? "danger" : null, "aria-checked": it.checked == null ? null : String(it.checked),
            onclick: () => { closeMenu(); it.run(); } }, it.label, it.checked && h("span", { class: "check" }, "✓"))
        : h("hr")
    );
  }
  document.body.append(list);
  openMenu = list;
  const r = at ? { left: at.x, right: at.x, top: at.y, bottom: at.y } : anchor.getBoundingClientRect();
  const m = list.getBoundingClientRect();
  const left = at ? r.left : r.right - m.width;
  list.style.left = `${Math.max(6, Math.min(left, innerWidth - m.width - 6))}px`;
  list.style.top = `${r.bottom + 4 + m.height > innerHeight ? Math.max(6, r.top - m.height - 4) : r.bottom + 4}px`;
  list.querySelector("button")?.focus();
  list.addEventListener("keydown", e => {
    const all = [...list.querySelectorAll("button")];
    const i = all.indexOf(document.activeElement);
    if (e.key == "ArrowDown" || e.key == "ArrowUp") {
      all[(i + (e.key == "ArrowDown" ? 1 : -1) + all.length) % all.length].focus();
      e.preventDefault();
    } else if (e.key == "Escape") {
      closeMenu();
      anchor?.focus?.();
      e.stopPropagation();
    }
  });
}
addEventListener("pointerdown", e => openMenu && !openMenu.contains(e.target) && closeMenu(), true);
addEventListener("blur", closeMenu);

/**
 * ask({title, text, fields: [{name, label, value, type, options, placeholder}], ok, danger})
 * resolves to the values, or null when cancelled. check(values) may throw.
 */
export function ask({ title, text, fields = [], ok = "OK", danger = false, check = null }) {
  return new Promise(resolve => {
    const inputs = {};
    const error = h("p", { class: "error", role: "alert" });
    const rows = fields.map(f => {
      let input;
      if (f.type == "select") {
        input = h("select", {}, f.options.map(([v, l]) => h("option", { value: v, selected: v == f.value }, l)));
      } else if (f.type == "checkbox") {
        input = h("input", { type: "checkbox", checked: !!f.value });
        inputs[f.name] = input;
        return h("label", { class: "tick" }, input, f.label);
      } else {
        input = h("input", { type: "text", value: f.value ?? "", placeholder: f.placeholder });
      }
      inputs[f.name] = input;
      return h("label", {}, f.label, input);
    });
    const values = () => Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.type == "checkbox" ? i.checked : i.value]));
    let result = null;
    const dialog = h(
      "dialog", {},
      h("form", {
        onsubmit: async e => {
          e.preventDefault();
          try {
            const v = values();
            result = (await check?.(v)) ?? v;
            dialog.close();
          } catch (err) {
            result = null;
            error.textContent = plain(err);
          }
        },
      },
      h("h2", {}, title), text && h("p", {}, text), rows, error,
      h("div", { class: "row end" },
        h("button", { type: "button", onclick: () => dialog.close() }, "Cancel"),
        h("button", { type: "submit", class: danger ? "danger solid" : "solid" }, ok)))
    );
    dialog.addEventListener("close", () => { dialog.remove(); resolve(result); });
    document.body.append(dialog);
    dialog.showModal();
    const first = Object.values(inputs)[0];
    first?.focus();
    first?.select?.();
  });
}

export function toast(message, action = null, { error = false, time = action ? 9000 : 3200 } = {}) {
  const box = document.getElementById("toasts");
  const t = h("div", { class: error ? "toast error" : "toast" }, h("span", {}, message),
    action && h("button", { type: "button", onclick: () => { t.remove(); action.run(); } }, action.label),
    error && button("close", "Dismiss", () => t.remove()));
  box.append(t);
  while (box.children.length > 3) {
    box.firstChild.remove();
  }
  if (!error) {
    setTimeout(() => t.remove(), time);
  }
}

/** Error text a person can read. */
export function plain(e) {
  const m = String(e?.errors?.[0]?.message ?? e?.message ?? e);
  return m.replace(/^Error(?:\(s\))? encountered during statement execution: /, "").replace(/^(?:Error: )+/, "");
}

export const fail = e => {
  console.error(e);
  toast(plain(e), null, { error: true });
};

export const topWindow = () => window.browsingContext.topChromeWindow;

export function openLink(url, event) {
  if (!/^(https?|mailto):/i.test(url)) {
    return;
  }
  const back = event && (event.button == 1 || event.ctrlKey || event.metaKey);
  topWindow().openWebLinkIn(url, back ? "tabshifted" : "tab", {});
}

export function pickFile({ title, mode = "open", name = "", filters = [] }) {
  return new Promise(resolve => {
    const fp = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
    fp.init(window.browsingContext, title, { open: Ci.nsIFilePicker.modeOpen, save: Ci.nsIFilePicker.modeSave, folder: Ci.nsIFilePicker.modeGetFolder }[mode]);
    for (const [label, pattern] of filters) {
      fp.appendFilter(label, pattern);
    }
    fp.defaultString = name;
    fp.open(r => resolve(r == Ci.nsIFilePicker.returnCancel ? null : fp.file.path));
  });
}

export const debounce = (fn, ms) => {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
};
