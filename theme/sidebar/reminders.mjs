/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const { KomodoReminders: Store, parseReminder, toText, when, REPEATS } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoReminders.sys.mjs");
const { KomodoTables } = ChromeUtils.importESModule("chrome://browser/content/komodo/KomodoTables.sys.mjs");
import { ask, button, fail, h, icon, menu, openLink, toast } from "./ui.mjs";
import { lead } from "./live.mjs";

const EVERY = { daily: "Every day", weekdays: "Weekdays", weekly: "Every week", monthly: "Every month", yearly: "Every year" };

export class RemindersView {
  link = null;
  showDone = false;

  constructor() {
    this.input = h("input", { type: "text", placeholder: "Call the bank tomorrow 3pm", "aria-label": "New reminder", oninput: () => this.preview(),
      onkeydown: e => e.key == "Enter" && this.add() });
    this.hint = h("p", { class: "hint preview", "aria-live": "polite" });
    this.items = h("div", { class: "items" });
    this.el = h("div", { class: "single reminders" },
      h("div", { class: "tools" }, h("div", { class: "field" }, icon("reminders"), this.input), button("plus", "Add reminder", () => this.add())),
      this.hint, this.items);
    KomodoTables.listen(w => (w == "reminders" || w == "all") && this.draw());
    this.preview();
    this.draw();
    setInterval(() => this.el.isConnected && !document.hidden && this.draw(), 60000);
  }

  shown() {
    this.input.focus();
    this.draw();
  }

  go({ remind }) {
    if (remind) {
      this.link = remind.link;
      this.from = remind.title.replace(/\s+/g, " ").trim().slice(0, 120);
      this.input.value = `${this.from} ${remind.when ?? ""}`;
      this.input.focus();
      this.input.setSelectionRange(this.input.value.length, this.input.value.length);
      this.preview();
    }
  }

  /** A page's title shouldn't be read for dates, only what's typed after it. */
  parse() {
    const text = this.input.value;
    if (this.from && text.startsWith(this.from)) {
      const rest = text.slice(this.from.length).trim();
      return { title: this.from, due: null, repeat: "", ...(rest ? { ...parseReminder(`x ${rest}`), title: this.from } : {}) };
    }
    return parseReminder(text);
  }

  preview() {
    const text = this.input.value.trim();
    const parts = [];
    if (!text) {
      this.link = this.from = null;
      parts.push("Say when in plain words: “in 20 min”, “friday 5pm”, “every weekday at 9”.");
    } else {
      const p = this.parse();
      parts.push(p.due ? `${when(p.due)}${p.repeat ? `, ${EVERY[p.repeat].toLowerCase()}` : ""}` : "No time set. Add one, like “tomorrow 9am”.");
      if (this.link) {
        const what = this.link.startsWith("[[") ? "note" : "page";
        parts.push(p.due ? `, with a link to the ${what}` : ` It'll link to the ${what}.`);
      }
    }
    this.hint.replaceChildren(...parts);
  }

  async add() {
    if (!this.input.value.trim()) {
      this.input.focus();
      return;
    }
    const p = this.parse();
    const link = this.link;
    this.input.value = "";
    this.preview();
    try {
      await Store.add({ ...p, link });
    } catch (e) {
      fail(e);
    }
  }

  async draw() {
    const turn = (this.turn = {});
    let all;
    try {
      all = (await KomodoTables.exists()) ? await Store.list() : [];
    } catch (e) {
      this.items.replaceChildren(h("p", { class: "hint" }, `Couldn't open reminders. ${e.message ?? e}`));
      return;
    }
    if (turn != this.turn) {
      return;
    }
    const now = new Date();
    const text = toText(now);
    const today = text.slice(0, 10);
    const open = all.filter(r => !r.done_at);
    const done = all.filter(r => r.done_at);
    const groups = [
      ["Overdue", open.filter(r => r.due && r.due <= text), "late"],
      ["Today", open.filter(r => r.due > text && r.due.startsWith(today))],
      ["Upcoming", open.filter(r => r.due > text && !r.due.startsWith(today))],
      ["No date", open.filter(r => !r.due)],
    ];
    const out = [];
    for (const [name, list, cls] of groups) {
      if (list.length) {
        out.push(h("div", { class: `group ${cls ?? ""}` }, name), ...list.map(r => this.row(r, cls)));
      }
    }
    if (!open.length) {
      out.push(h("p", { class: "hint calm" }, done.length ? "All done." : "Nothing to remember yet."));
    }
    if (done.length) {
      out.push(h("button", { type: "button", class: "group fold", "aria-expanded": String(this.showDone), onclick: () => { this.showDone = !this.showDone; this.draw(); } }, icon("chevron"), `Done (${done.length})`));
      if (this.showDone) {
        out.push(...done.slice(0, 100).map(r => this.row(r)));
        out.push(h("button", { type: "button", class: "quiet", onclick: () => this.clear(done) }, "Clear done reminders"));
      }
    }
    const top = this.items.scrollTop;
    this.items.replaceChildren(...out);
    this.items.scrollTop = top;
  }

  row(r, cls) {
    const box = h("input", { type: "checkbox", checked: !!r.done_at, "aria-label": r.done_at ? `Not done: ${r.title}` : `Done: ${r.title}`,
      onchange: async () => {
        try {
          if (r.done_at) {
            await Store.undone(r.id);
          } else {
            await Store.done(r.id);
            toast(r.repeat ? "Done. See you next time." : "Done", { label: "Undo", run: () => Store.update(r.id, { done_at: null, due: r.due, notified: r.due }).catch(fail) });
          }
        } catch (e) {
          fail(e);
        }
      } });
    return h("div", { class: `reminder ${cls ?? ""} ${r.done_at ? "done" : ""}` },
      box,
      h("button", { type: "button", class: "what", title: "Change", onclick: () => this.edit(r) },
        h("span", { class: "name" }, r.title),
        (r.due || r.repeat) && h("span", { class: "sub" }, r.repeat && icon("repeat"), when(r.done_at ?? r.due), r.repeat && ` · ${EVERY[r.repeat] ?? r.repeat}`)),
      r.link && button("link", `Open ${r.link.replace(/^\[\[|\]\]$/g, "")}`, e => this.follow(r.link, e)),
      !r.done_at && button("clock", "Later", e => this.later(e.currentTarget, r)));
  }

  follow(link, e) {
    const note = /^\[\[(.+)\]\]$/.exec(link)?.[1];
    note ? lead({ note }, e) : openLink(link, e);
  }

  later(anchor, r) {
    const at = (days, hour) => {
      const d = new Date();
      d.setDate(d.getDate() + days);
      d.setHours(hour, 0, 0, 0);
      return { due: toText(d), notified: null };
    };
    const set = f => () => Store.update(r.id, f()).catch(fail);
    const plus = m => () => ({ due: toText(new Date(Date.now() + m * 60000)), notified: null });
    const monday = (8 - new Date().getDay()) % 7 || 7;
    menu(anchor, [
      { label: "In 20 minutes", run: set(plus(20)) },
      { label: "In an hour", run: set(plus(60)) },
      new Date().getHours() < 18 ? { label: "This evening", run: set(() => at(0, 19)) } : null,
      { label: "Tomorrow morning", run: set(() => at(1, 9)) },
      { label: "Next Monday", run: set(() => at(monday, 9)) },
      null,
      { label: "Delete", danger: true, run: () => this.remove(r) },
    ].filter((x, i, a) => x || (i && a[i - 1])));
  }

  async remove(r) {
    await Store.remove(r.id).catch(fail);
    toast("Reminder deleted", { label: "Undo", run: () => Store.add(r).catch(fail) });
  }

  async clear(done) {
    await KomodoTables.change(c => c.execute("DELETE FROM reminders WHERE done_at IS NOT NULL"), { what: "reminders", big: true }).catch(fail);
    toast(`Cleared ${done.length}`, { label: "Undo", run: () => KomodoTables.undo().catch(fail) });
  }

  async edit(r) {
    const v = await ask({
      title: "Reminder",
      ok: "Save",
      fields: [
        { name: "title", label: "What", value: r.title },
        { name: "due", label: "When", value: r.due ?? "", placeholder: "tomorrow 3pm, or 2027-01-05 09:00" },
        { name: "repeat", label: "Repeat", type: "select", value: r.repeat ?? "", options: REPEATS.map(x => [x, EVERY[x] ?? "Never"]) },
        { name: "link", label: "Link", value: r.link ?? "", placeholder: "A web address or a [[Note]]" },
      ],
      check: x => {
        const title = x.title.trim();
        if (!title) {
          throw new Error("It needs a title.");
        }
        let due = null;
        let repeat = x.repeat || null;
        if (x.due.trim()) {
          const p = parseReminder(x.due);
          if (!p.due) {
            throw new Error("I couldn't read that time. Try “tomorrow 3pm” or “2027-01-05 09:00”.");
          }
          due = p.due;
          repeat ??= p.repeat || null;
        } else if (repeat) {
          throw new Error("A repeating reminder needs a first time.");
        }
        const link = x.link.trim() || null;
        if (link && !/^(https?:\/\/|\[\[.+\]\]$)/i.test(link)) {
          throw new Error("The link should start with https://, or be a note like [[Groceries]].");
        }
        return { title, due, repeat, link, ...(due != r.due ? { notified: null } : {}) };
      },
    });
    if (v) {
      Store.update(r.id, v).catch(fail);
    }
  }
}
