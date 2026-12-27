/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Microsoft Project's XML files. Project opens and saves these itself, next to .mpp. */

const { addDays, isDate, WEEK } = ChromeUtils.importESModule("chrome://browser/content/komodo/schedule.sys.mjs");
const NS = "http://schemas.microsoft.com/project";
const TYPES = ["FF", "FS", "SF", "SS"];
const RULES = [null, "alap", "mso", "mfo", "snet", "snlt", "fnet", "fnlt"];
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
const tag = (n, v) => (v === null || v === undefined || v === "" ? "" : `<${n}>${typeof v == "object" ? v.raw : esc(v)}</${n}>`);
const raw = s => ({ raw: s });
const span = days => {
  const m = Math.round(days * 480);
  return `PT${Math.floor(m / 60)}H${m % 60}M0S`;
};

export function toXML(p, tasks, r) {
  // A working day is 8 to 12 and 1 to 5.
  const clock = f => {
    const m = Math.round(f * 480);
    const t = 480 + m + (m > 240 ? 60 : 0);
    return `T${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}:00`;
  };
  const begins = x => x.start + clock(x.es - Math.floor(x.es + 1e-6) > 1e-6 && !x.group ? x.es - Math.floor(x.es) : x.edge ? 1 : 0);
  const ends = x => (x.mile ? begins(x) : x.finish + clock(x.ef - Math.floor(x.ef) > 1e-6 ? x.ef - Math.floor(x.ef) : 1));
  const perWeek = p.week.filter(Boolean).length || 5;
  const hours = "<WorkingTimes><WorkingTime><FromTime>08:00:00</FromTime><ToTime>12:00:00</ToTime></WorkingTime><WorkingTime><FromTime>13:00:00</FromTime><ToTime>17:00:00</ToTime></WorkingTime></WorkingTimes>";
  const days = p.week.map((on, i) => `<WeekDay><DayType>${i + 1}</DayType><DayWorking>${on ? 1 : 0}</DayWorking>${on ? hours : ""}</WeekDay>`).join("");
  const off = p.off.map((o, i) => {
    const [a, b = a] = o.split("..");
    return `<Exception><EnteredByOccurrences>0</EnteredByOccurrences><TimePeriod><FromDate>${a}T00:00:00</FromDate><ToDate>${b}T23:59:00</ToDate></TimePeriod><Occurrences>1</Occurrences><Name>Holiday ${i + 1}</Name><Type>1</Type><DayWorking>0</DayWorking></Exception>`;
  }).join("");
  const people = [...new Set(tasks.flatMap(t => names(t.who)))];
  const uid = new Map(tasks.map((t, i) => [t.id, i + 1]));
  const list = tasks.map((t, i) => {
    const x = r.rows.get(t.id);
    const link = t.after.filter(a => uid.has(a.id)).map(a => `<PredecessorLink><PredecessorUID>${uid.get(a.id)}</PredecessorUID><Type>${TYPES.indexOf(a.type)}</Type><CrossProject>0</CrossProject><LinkLag>${Math.round(a.lag * 4800)}</LinkLag><LagFormat>7</LagFormat></PredecessorLink>`).join("");
    const base = t.base ? `<Baseline><Number>0</Number><Start>${t.base[0]}T08:00:00</Start><Finish>${t.base[1]}T17:00:00</Finish></Baseline>` : "";
    // Work that was moved along can't start before that there either.
    const [kind, date] = x.group || !x.pushed || t.began ? [t.rule == "alap" ? "alap" : t.from && (t.rule ?? "snet"), t.from] : ["snet", x.start];
    const rule = `<ConstraintType>${Math.max(0, RULES.indexOf(kind || null))}</ConstraintType><CalendarUID>-1</CalendarUID>${kind && kind != "alap" ? `<ConstraintDate>${date}T${/^(mfo|fn.t)$/.test(kind) ? 17 : "08"}:00:00</ConstraintDate>` : ""}`;
    const busy = !x.group && t.began && !t.ended;
    const long = busy ? t.dur : x.dur;
    const did = (long * t.done) / 100;
    const stop = busy && t.done > 0 ? r.cal.date(Math.ceil(x.es + did - 1e-6) - 1) + clock(x.es + did - Math.floor(x.es + did - 1e-6)) : null;
    const split = stop ? tag("Stop", stop) + tag("Resume", x.pushed ? `${r.cal.date(r.from)}T08:00:00` : stop) : "";
    const real = x.group ? "" : `${t.began ? tag("ActualStart", begins(x)) + tag("ActualFinish", t.ended ? ends(x) : "") : ""}${tag("ActualDuration", span(did))}${tag("RemainingDuration", span(long - did))}`;
    return `<Task>${tag("UID", i + 1)}${tag("ID", i + 1)}${tag("Name", t.name || "Task")}<Type>1</Type><IsNull>0</IsNull>${tag("WBS", x.wbs)}${tag("OutlineNumber", x.wbs)}${tag("OutlineLevel", t.level + 1)}<Priority>500</Priority>${tag("Start", begins(x))}${tag("Finish", ends(x))}${tag("Duration", span(long))}<DurationFormat>7</DurationFormat>${split}<EffortDriven>0</EffortDriven>${tag("Milestone", x.mile ? 1 : 0)}${tag("Summary", x.group ? 1 : 0)}${tag("Critical", x.critical ? 1 : 0)}${tag("FixedCost", Math.round(t.cost * 100))}<FixedCostAccrual>3</FixedCostAccrual>${tag("PercentComplete", Math.round(x.done))}${real}${rule}${t.due ? `<Deadline>${t.due}T17:00:00</Deadline>` : ""}${tag("Notes", t.notes)}${link}${base}</Task>`;
  }).join("\n");
  const staff = people.map((n, i) => `<Resource>${tag("UID", i + 1)}${tag("ID", i + 1)}${tag("Name", n)}<Type>1</Type><IsNull>0</IsNull><MaxUnits>1.00</MaxUnits></Resource>`).join("\n");
  let n = 0;
  const jobs = tasks.flatMap(t => names(t.who).map(w => `<Assignment>${tag("UID", ++n)}${tag("TaskUID", uid.get(t.id))}${tag("ResourceUID", people.indexOf(w) + 1)}<Units>1</Units></Assignment>`)).join("\n");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Project xmlns="${NS}"><SaveVersion>14</SaveVersion>${tag("Name", `${p.name}.xml`)}${tag("Title", p.name)}<ScheduleFromStart>1</ScheduleFromStart><StartDate>${r.cal.date(r.cal.index(p.start))}T08:00:00</StartDate><FinishDate>${r.finish}T17:00:00</FinishDate><CalendarUID>1</CalendarUID><DefaultStartTime>08:00:00</DefaultStartTime><DefaultFinishTime>17:00:00</DefaultFinishTime><MinutesPerDay>480</MinutesPerDay><MinutesPerWeek>${perWeek * 480}</MinutesPerWeek><DaysPerMonth>20</DaysPerMonth><DurationFormat>7</DurationFormat>${r.from > 0 ? `<StatusDate>${r.cal.date(r.from)}T08:00:00</StatusDate>` : ""}<NewTasksAreManual>0</NewTasksAreManual>
<Calendars><Calendar><UID>1</UID><Name>Standard</Name><IsBaseCalendar>1</IsBaseCalendar><BaseCalendarUID>-1</BaseCalendarUID><WeekDays>${days}</WeekDays>${off ? `<Exceptions>${off}</Exceptions>` : ""}</Calendar></Calendars>
<Tasks>
${list}
</Tasks>
<Resources>
${staff}
</Resources>
<Assignments>
${jobs}
</Assignments></Project>
`;
}

export const names = who => who.split(/[,;]+/).map(s => s.trim()).filter(Boolean);

export function fromXML(text) {
  const doc = new DOMParser().parseFromString(text, "text/xml");
  const root = doc.documentElement;
  if (root.localName != "Project" || !root.getElementsByTagNameNS("*", "Tasks").length) {
    throw new Error("That isn't a Microsoft Project XML file. In Project, use File > Save As and pick “XML Format”.");
  }
  const kids = (e, n) => [...(e?.children ?? [])].filter(c => c.localName == n);
  const get = (e, n) => kids(e, n)[0]?.textContent.trim() ?? "";
  const num = (e, n) => Number(get(e, n)) || 0;
  const perDay = num(root, "MinutesPerDay") || 480;
  const cals = kids(kids(root, "Calendars")[0], "Calendar");
  const cal = cals.find(c => get(c, "UID") == get(root, "CalendarUID")) ?? cals[0];
  const week = WEEK.slice();
  const off = [];
  const closed = (a, b) => {
    [a, b] = [a.slice(0, 10), b.slice(0, 10)];
    // Some write the end as midnight of the next day.
    isDate(a) && isDate(b) && off.push(a >= b ? a : `${a}..${b}`);
  };
  for (const d of kids(kids(cal, "WeekDays")[0], "WeekDay")) {
    const type = num(d, "DayType");
    if (type >= 1 && type <= 7) {
      week[type - 1] = num(d, "DayWorking") ? 1 : 0;
    } else if (!num(d, "DayWorking")) {
      const [t] = kids(d, "TimePeriod");
      t && closed(get(t, "FromDate"), get(t, "ToDate"));
    }
  }
  for (const x of kids(kids(cal, "Exceptions")[0], "Exception")) {
    const [t] = kids(x, "TimePeriod");
    if (t && !num(x, "DayWorking") && num(x, "Occurrences") <= 1) {
      closed(get(t, "FromDate"), get(t, "ToDate"));
    }
  }
  const staff = new Map(kids(kids(root, "Resources")[0], "Resource").map(r => [get(r, "UID"), get(r, "Name")]));
  const who = new Map();
  for (const a of kids(kids(root, "Assignments")[0], "Assignment")) {
    const name = staff.get(get(a, "ResourceUID"));
    name && who.set(get(a, "TaskUID"), [...(who.get(get(a, "TaskUID")) ?? []), name]);
  }
  const length = s => {
    const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?/.exec(s);
    return m ? Math.round((((+m[1] || 0) * 1440 + (+m[2] || 0) * 60 + (+m[3] || 0)) / perDay) * 1000) / 1000 : 0;
  };
  const list = kids(kids(root, "Tasks")[0], "Task").filter(t => !num(t, "IsNull") && num(t, "OutlineLevel") > 0);
  const uid = new Map(list.map((t, i) => [get(t, "UID"), i + 1]));
  const tasks = list.map((t, i) => {
    const kind = num(t, "ConstraintType");
    const manual = num(t, "Manual") == 1;
    const [b] = kids(t, "Baseline");
    const base = b ? [get(b, "Start").slice(0, 10), get(b, "Finish").slice(0, 10)] : [];
    const group = num(t, "Summary") == 1;
    const day = n => (isDate(get(t, n).slice(0, 10)) ? get(t, n).slice(0, 10) : null);
    const from = manual ? (group ? null : day("Start")) : kind > 1 && (!group || kind == 4) ? day("ConstraintDate") : null;
    const rule = manual || group || kind == 4 ? null : kind == 1 ? "alap" : from ? RULES[kind] : null;
    const done = Math.min(100, num(t, "PercentComplete"));
    const ended = !group && done == 100 ? day("ActualFinish") : null;
    const began = group ? null : day("ActualStart");
    return {
      id: i + 1, level: num(t, "OutlineLevel") - 1, name: get(t, "Name"), dur: num(t, "Milestone") && !num(t, "Summary") ? 0 : length(get(t, "Duration")),
      from, rule, began, ended, due: day("Deadline"),
      after: kids(t, "PredecessorLink").filter(l => uid.has(get(l, "PredecessorUID"))).map(l => ({ id: uid.get(get(l, "PredecessorUID")), type: TYPES[num(l, "Type")] ?? "FS", lag: Math.round((num(l, "LinkLag") / 10 / perDay) * 1000) / 1000 })),
      done, who: (who.get(get(t, "UID")) ?? []).join(", "), cost: num(t, "FixedCost") / 100, notes: get(t, "Notes"), shut: false,
      base: base.length == 2 && base.every(isDate) ? base : null,
    };
  });
  tasks.forEach((t, i) => (t.level = Math.min(t.level, i ? tasks[i - 1].level + 1 : 0)));
  // Unfinished work that was moved to the status date stays there.
  const status = get(root, "StatusDate").slice(0, 10);
  const moved = isDate(status) && list.some(t => num(t, "PercentComplete") < 100 && get(t, "Stop") && get(t, "Resume").slice(0, 10) >= status && get(t, "Resume").slice(0, 10) > get(t, "Stop").slice(0, 10));
  const start = [get(root, "StartDate").slice(0, 10), ...list.map(t => get(t, "Start").slice(0, 10))].find(isDate);
  return { project: { name: (get(root, "Title") || get(root, "Name")).replace(/\.(xml|mpp)$/i, "") || "Project", start: start ?? addDays("2027-01-04", 0), week, off, notes: "", asof: moved ? status : null }, tasks };
}
