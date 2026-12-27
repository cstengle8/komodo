/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Small shared pieces: elements, icons, menus, dialogs and toasts. */

const { isMedia, KomodoVideo, momentOf } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoVideo.sys.mjs");
const { ICONS } = ChromeUtils.importESModule("chrome://browser/content/komodo/icons.sys.mjs");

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
            onclick: () => { closeMenu(); it.run(); } }, it.swatch && h("i", { class: "swatch", style: `background: ${it.swatch}` }), it.label, it.checked && h("span", { class: "check" }, "✓"))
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
export function ask({ title, text, fields = [], ok = "OK", danger = false, wide = false, pairs = false, check = null }) {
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
      } else if (f.type == "pick") {
        // One that's there, or a new one.
        const own = h("input", { type: "text", placeholder: f.placeholder, "aria-label": f.fresh, hidden: true });
        const list = h("select", { onchange: () => { own.hidden = list.value != "\n"; own.hidden || own.focus(); } }, [...f.options, ["\n", f.fresh]].map(([v, l]) => h("option", { value: v, selected: v == f.value }, l)));
        const box = h("label", { class: f.full ? "full" : "" }, f.label, list, own);
        inputs[f.name] = { get value() { return list.value == "\n" ? own.value : list.value; }, set value(v) { list.value = v; } };
        list.dataset.name = f.name;
        return box;
      } else {
        input = h("input", { type: "text", value: f.value ?? "", placeholder: f.placeholder });
      }
      inputs[f.name] = input;
      input.dataset.name = f.name;
      const chips = f.chips?.length ? h("span", { class: "chips" }, "or", f.chips.map(c => h("button", { type: "button", onclick: () => Object.entries(c.set).forEach(([k, v]) => inputs[k] && (inputs[k].value = v)) }, c.label))) : null;
      return h("label", { class: f.full ? "full" : "" }, f.label, input, chips);
    });
    const values = () => Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.type == "checkbox" ? i.checked : i.value]));
    let result = null;
    const dialog = h(
      "dialog", { class: `${wide ? "two" : ""}${pairs ? " pairs" : ""}` },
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

const PDF = /^file:\/\/\/[^?#]+\.pdf(#.*)?$/i;

/** The only files on this computer that a link in a note opens. */
export const opens = url => PDF.test(url) || isMedia(url);

export function openLink(url, event) {
  const back = event && (event.button == 1 || event.ctrlKey || event.metaKey);
  if (momentOf(url)) {
    KomodoVideo.jump(topWindow(), url, back ? "tabshifted" : "tab").catch(fail);
    return;
  }
  if (isMedia(url)) {
    topWindow().openTrustedLinkIn(url, back ? "tabshifted" : "tab");
    return;
  }
  if (PDF.test(url)) {
    ChromeUtils.importESModule("chrome://browser/content/komodo/Komodo.sys.mjs").Komodo.openPdf(topWindow(), url, back ? "tabshifted" : "tab");
    return;
  }
  if (!/^(https?|mailto):/i.test(url)) {
    return;
  }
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
