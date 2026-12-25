/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Reminders: rows in tables.sqlite, shown as Windows notifications when due. */

import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { KomodoVault, stamp } from "chrome://browser/content/komodo/KomodoVault.sys.mjs";
import { KomodoTables } from "chrome://browser/content/komodo/KomodoTables.sys.mjs";

const COLS = ["id", "title", "due", "repeat", "link", "done_at", "notified", "created"];
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY = "(sun|mon|tue|wed|thu|fri|sat)(?:day|sday|nesday|rsday|urday|s|rs|r)?";
const MONTH = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";

export const REPEATS = ["", "daily", "weekdays", "weekly", "monthly", "yearly"];

/** Times are kept as plain local text, "2026-12-24 17:00". */
export function toText(d) {
  const s = stamp(d);
  return `${s.day} ${s.time}`;
}
export function fromText(t) {
  const m = /^(\d{4})-(\d\d?)-(\d\d?)(?:[ T](\d\d?):(\d\d))?/.exec(t ?? "");
  return m ? new Date(+m[1], m[2] - 1, +m[3], +(m[4] ?? 9), +(m[5] ?? 0)) : null;
}

/**
 * Understands "call the bank tomorrow 3pm", "standup every weekday at 9:30",
 * "tea in 10 min". Anything it can't place in time stays in the title.
 */
export function parseReminder(input, now = new Date()) {
  let text = ` ${input.trim()} `;
  let day = null; // Date at midnight
  let time = null; // [h, m]
  let repeat = "";
  let exact = null;
  let vague = false; // a clock time without am or pm
  const midnight = (offset = 0) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  const take = (re, fn) => {
    const m = new RegExp(`(?<=[\\s,])(?:${re})(?=[\\s,.!?])`, "i").exec(text);
    if (m && fn(m) !== false) {
      text = `${text.slice(0, m.index).replace(/[\s,]+$/, "")} ${text.slice(m.index + m[0].length).replace(/^[\s,]+/, "")}`;
      text = ` ${text.trim()} `;
      return true;
    }
    return false;
  };
  const nextDay = (i, skipToday = false) => {
    const d = (i - now.getDay() + 7) % 7;
    return midnight(d || (skipToday ? 7 : 0));
  };
  const dayIndex = s => DAYS.findIndex(d => d.startsWith(s.toLowerCase()));

  take("in (an?|half an|\\d+(?:\\.\\d+)?) ?(m|mins?|minutes?|h|hrs?|hours?|days?|weeks?|months?)", m => {
    const n = /^an?$/i.test(m[1]) ? 1 : /half/i.test(m[1]) ? 0.5 : Number(m[1]);
    const u = m[2].toLowerCase();
    if (u.startsWith("mo")) {
      day = midnight();
      addMonths(day, Math.round(n));
    } else if (u.startsWith("m")) {
      exact = new Date(now.getTime() + n * 60000);
    } else if (u.startsWith("h")) {
      exact = new Date(now.getTime() + n * 3600000);
    } else {
      day = midnight(Math.round(n * (u.startsWith("w") ? 7 : 1)));
    }
  });
  take("(?:every ?(?:week)?day|daily)", m => {
    repeat = /week/i.test(m[0]) ? "weekdays" : "daily";
  }) ||
    take(`every ${DAY}`, m => {
      repeat = "weekly";
      day = nextDay(dayIndex(m[1]));
    }) ||
    take("(?:every (week|month|year)|(weekly|monthly|yearly))", m => {
      repeat = (m[2] ?? `${m[1]}ly`).toLowerCase();
    });
  if (!exact) {
    take("(?:at |by |@ ?)?(\\d{1,2})(?::(\\d\\d))? ?([ap])\\.?m\\.?", m => {
      const h = Number(m[1]);
      if (h < 1 || h > 12 || Number(m[2] ?? 0) > 59) {
        return false;
      }
      time = [(h % 12) + (m[3].toLowerCase() == "p" ? 12 : 0), Number(m[2] ?? 0)];
      return true;
    }) ||
      take("(?:at |by |@ ?)?([01]?\\d|2[0-3]):([0-5]\\d)", m => {
        time = [Number(m[1]), Number(m[2])];
        vague = time[0] < 12;
      }) ||
      take("(?:at |by |@ ?)([1-9]|1[0-2])", m => {
        // "at 5" means the afternoon unless it's clearly a morning hour
        const h = Number(m[1]);
        time = [h < 7 || h == 12 ? (h % 12) + 12 : h, 0];
      }) ||
      take("(?:at |by |around )?(noon|midday)", () => {
        time = [12, 0];
      });
    if (!day) {
      take("(?:on )?(\\d{4})-(\\d\\d?)-(\\d\\d?)", m => {
        const d = new Date(+m[1], m[2] - 1, +m[3]);
        if (d.getMonth() != m[2] - 1) {
          return false;
        }
        day = d;
        return true;
      }) ||
        take("(today|tonight|this (?:morning|afternoon|evening))", m => {
          day = midnight();
          time ??= /tonight/i.test(m[1]) ? [20, 0] : /evening/i.test(m[1]) ? [18, 0] : /afternoon/i.test(m[1]) ? [14, 0] : /morning/i.test(m[1]) ? [9, 0] : null;
        }) ||
        take("(?:tomorrow|tmrw|tmr)(?: (morning|afternoon|evening|night))?", m => {
          day = midnight(1);
          time ??= { morning: [9, 0], afternoon: [14, 0], evening: [18, 0], night: [20, 0] }[m[1]?.toLowerCase()] ?? null;
        }) ||
        take(`(?:on )?${MONTH} (\\d{1,2})(?:st|nd|rd|th)?(?:,? (\\d{4}))?`, m => monthDay(m[1], m[2], m[3])) ||
        take(`(?:on )?(\\d{1,2})(?:st|nd|rd|th)? (?:of )?${MONTH}(?:,? (\\d{4}))?`, m => monthDay(m[2], m[1], m[3])) ||
        take("(?:on )?(\\d{1,2})/(\\d{1,2})(?:/(\\d{2}|\\d{4}))?", m => monthDay(MONTHS[m[1] - 1], m[2], m[3])) ||
        take("next week", () => {
          day = nextDay(1, true);
        }) ||
        take("next month", () => {
          day = midnight();
          addMonths(day, 1);
        }) ||
        take(`(?:(on|this|next) )?${DAY}`, m => {
          // "sat" and "sun" alone are too often just words
          if (!m[1] && m[0].trim().length < 4 && !time) {
            return false;
          }
          // "friday 5pm" on a Friday morning means today
          const later = time && time[0] * 60 + time[1] > now.getHours() * 60 + now.getMinutes();
          day = nextDay(dayIndex(m[2]), !later || /next/i.test(m[1] ?? ""));
          if (/next/i.test(m[1] ?? "") && day.getTime() - midnight().getTime() < 7 * 86400000 && day.getDay() > now.getDay() && now.getDay() != 0) {
            day.setDate(day.getDate() + 7);
          }
          return true;
        });
    }
  }
  function monthDay(mon, d, y) {
    const mi = MONTHS.indexOf(mon?.toLowerCase());
    if (mi < 0) {
      return false;
    }
    let year = y ? Number(y) + (y.length == 2 ? 2000 : 0) : now.getFullYear();
    let date = new Date(year, mi, Number(d));
    if (date.getMonth() != mi) {
      return false;
    }
    if (!y && date < midnight()) {
      date = new Date(++year, mi, Number(d));
    }
    day = date;
    return true;
  }

  let due = exact;
  if (!due && (day || time || repeat)) {
    const d = new Date(day ?? midnight());
    d.setHours(...(time ?? [9, 0]), 0, 0);
    if (vague && day && d <= now && day.getTime() == midnight().getTime()) {
      d.setHours(d.getHours() + 12); // "tonight 8:15"
    }
    if (d <= now && !day) {
      d.setDate(d.getDate() + 1);
    } else if (d <= now && day && !time && day.getTime() == midnight().getTime()) {
      // "today", said after 9 in the morning: an hour from now
      d.setTime(now.getTime() + 3600000);
      if (d.getDate() != now.getDate()) {
        d.setTime(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 55).getTime());
      }
    } else if (d <= now && repeat == "weekly") {
      d.setDate(d.getDate() + 7);
    }
    if (repeat == "weekdays") {
      while (d.getDay() % 6 == 0) {
        d.setDate(d.getDate() + 1);
      }
    }
    due = d;
  }
  const title = text.replace(/\s+/g, " ").trim().replace(/^(?:remind me (?:to|about|that) )/i, "").replace(/[\s,]+(?:at|on|by)?$/i, "").trim();
  return { title: title || input.trim(), due: due ? toText(due) : null, repeat };
}

function addMonths(d, n) {
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
}

/** The next time after now, keeping the original clock time and day. */
export function nextRepeat(due, repeat, now = new Date()) {
  const first = fromText(due);
  let d = new Date(first);
  for (let i = 1; i < 40000; i++) {
    d = new Date(first);
    if (repeat == "monthly" || repeat == "yearly") {
      addMonths(d, i * (repeat == "yearly" ? 12 : 1));
    } else {
      d.setDate(d.getDate() + i * (repeat == "weekly" ? 7 : 1));
    }
    if (d > now && !(repeat == "weekdays" && d.getDay() % 6 == 0)) {
      return toText(d);
    }
  }
  return toText(d);
}

class Reminders {
  #timer = null;
  #open = null;
  #running = false;
  overdue = 0;

  /** open(id): shows the reminders list. */
  async start(open) {
    this.#open = open;
    KomodoTables.listen(what => {
      if (what == "reminders" || what == "all") {
        this.tick();
      }
    });
    // A reminder about a note goes along when the note gets a new name.
    KomodoVault.listen(async e => {
      if (e.type == "moved" && (await KomodoTables.exists())) {
        const names = r => [r.replace(/^.*\//, ""), r].map(n => `[[${n.replace(/\.md$/i, "")}]]`);
        const [short, long] = names(e.from);
        const to = `[[${KomodoVault.nameFor(e.to)}]]`;
        if ((await this.list()).some(r => r.link == short || r.link == long)) {
          await KomodoTables.change(c => c.execute("UPDATE reminders SET link = :to WHERE link IN (:short, :long)", { to, short, long }), { what: "reminders" });
        }
      }
    });
    // Don't create any files until the person actually uses this.
    if (await KomodoTables.exists()) {
      this.tick();
    }
  }

  async list() {
    const rows = await KomodoTables.rows(
      `SELECT ${COLS.join(", ")} FROM reminders ORDER BY done_at IS NOT NULL, done_at DESC, due IS NULL, due, id`
    );
    return rows.map(r => Object.fromEntries(COLS.map((c, i) => [c, r[i]])));
  }

  async add({ title, due = null, repeat = "", link = null }) {
    return KomodoTables.change(
      async c => {
        await c.execute(
          "INSERT INTO reminders (title, due, repeat, link, created) VALUES (:title, :due, :repeat, :link, :created)",
          { title, due, repeat: repeat || null, link, created: toText(new Date()) }
        );
        return (await c.execute("SELECT last_insert_rowid()"))[0].getResultByIndex(0);
      },
      { what: "reminders" }
    );
  }

  update(id, fields) {
    const keys = Object.keys(fields).filter(k => COLS.includes(k) && k != "id");
    return KomodoTables.change(
      c => c.execute(`UPDATE reminders SET ${keys.map(k => `${k} = :${k}`).join(", ")} WHERE id = :id`, { ...fields, id }),
      { what: "reminders" }
    );
  }

  async #get(id) {
    return (await this.list()).find(r => r.id == id);
  }

  async done(id) {
    const r = await this.#get(id);
    if (!r) {
      return;
    }
    this.#close(id);
    if (r.repeat && r.due) {
      await this.update(id, { due: nextRepeat(r.due, r.repeat), notified: null });
    } else {
      await this.update(id, { done_at: toText(new Date()) });
    }
  }

  undone(id) {
    return this.update(id, { done_at: null });
  }

  snooze(id, minutes) {
    this.#close(id);
    return this.update(id, { due: toText(new Date(Date.now() + minutes * 60000)), notified: null });
  }

  remove(id) {
    this.#close(id);
    return KomodoTables.change(c => c.execute("DELETE FROM reminders WHERE id = :id", { id }), { what: "reminders" });
  }

  /** Looks for anything due, then sets the clock for the next one. */
  async tick() {
    if (this.#running) {
      this.#running = "again";
      return;
    }
    this.#running = true;
    clearTimeout(this.#timer);
    let wait = 60000;
    try {
      const now = toText(new Date());
      const open = (await this.list()).filter(r => !r.done_at && r.due);
      const late = open.filter(r => r.due <= now);
      const fresh = late.filter(r => r.notified != r.due);
      if (this.overdue != late.length) {
        this.overdue = late.length;
        Services.obs.notifyObservers(null, "komodo-reminders-due", String(late.length));
      }
      if (fresh.length) {
        await KomodoTables.change(
          async c => {
            for (const r of fresh) {
              await c.execute("UPDATE reminders SET notified = due WHERE id = :id", { id: r.id });
            }
          },
          { what: "notified" }
        );
        if (fresh.length > 3) {
          this.#show({ id: 0, title: `${fresh.length} reminders are due`, text: fresh.map(r => r.title).join(", ").slice(0, 180) });
        } else {
          for (const r of fresh) {
            this.#show({ id: r.id, title: r.title, text: when(r.due) });
          }
        }
      }
      const next = open.find(r => r.due > now);
      if (next) {
        // Never sleep longer than a minute: laptops do, and clocks change.
        wait = Math.min(wait, Math.max(500, fromText(next.due) - Date.now() + 200));
      }
    } catch (e) {
      console.error("Komodo: reminders", e);
    }
    this.#timer = setTimeout(() => this.tick(), wait);
    const again = this.#running == "again";
    this.#running = false;
    if (again) {
      this.tick();
    }
  }

  get #alerts() {
    return Cc["@mozilla.org/alerts-service;1"].getService(Ci.nsIAlertsService);
  }

  #close(id) {
    try {
      this.#alerts.closeAlert(`komodo-reminder-${id}`);
    } catch {}
  }

  #show({ id, title, text }) {
    try {
      const alert = Cc["@mozilla.org/alert-notification;1"].createInstance(Ci.nsIAlertNotification);
      alert.init(
        `komodo-reminder-${id}`,
        "chrome://browser/skin/komodo/icon.png",
        title,
        text,
        true,
        "",
        "auto",
        "",
        "",
        Services.scriptSecurityManager.getSystemPrincipal(),
        false,
        true
      );
      if (id) {
        const action = (name, label) => ({
          QueryInterface: ChromeUtils.generateQI(["nsIAlertAction"]),
          action: name,
          title: label,
          iconURL: "",
          windowsSystemActivationType: false,
          opaqueRelaunchData: "",
        });
        alert.actions = [action("komodo-done", "Done"), action("komodo-later", "In 10 minutes"), action("komodo-hour", "In an hour")];
      }
      this.#alerts.showAlert(alert, (subject, topic) => {
        if (topic != "alertclickcallback") {
          return;
        }
        let act = null;
        try {
          act = subject?.QueryInterface(Ci.nsIAlertAction).action;
        } catch {}
        if (act == "komodo-done") {
          this.done(id);
        } else if (act == "komodo-later") {
          this.snooze(id, 10);
        } else if (act == "komodo-hour") {
          this.snooze(id, 60);
        } else {
          this.#open?.(id);
        }
      });
    } catch (e) {
      console.error("Komodo: could not show a notification", e);
    }
  }
}

/** "Today 5:00 PM", "Tomorrow 9:00 AM", "Sat, Jan 2, 9:00 AM" */
export function when(text, now = new Date()) {
  const d = fromText(text);
  if (!d) {
    return "";
  }
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const near = { "-1": "Yesterday", 0: "Today", 1: "Tomorrow" }[days];
  const date =
    near ??
    d.toLocaleDateString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      ...(d.getFullYear() == now.getFullYear() || (days > 0 && days < 200) ? {} : { year: "numeric" }),
    });
  return `${date}, ${time}`;
}

export const KomodoReminders = new Reminders();
