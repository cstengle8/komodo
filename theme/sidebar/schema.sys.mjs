/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Where projects are kept. What starts with wbs is worked out, and only stored
 * so that SQL can ask for it.
 */
export const PROJECTS = [
  `CREATE TABLE IF NOT EXISTS _komodo_projects (id INTEGER PRIMARY KEY, name TEXT NOT NULL, start TEXT NOT NULL, week TEXT, off TEXT, notes TEXT,
     finish TEXT, done INTEGER, tasks INTEGER, cost REAL, modified TEXT)`,
  `CREATE TABLE IF NOT EXISTS _komodo_project_tasks (project INTEGER NOT NULL, id INTEGER NOT NULL, pos INTEGER, level INTEGER, name TEXT, dur REAL, hold TEXT, done INTEGER,
     who TEXT, cost REAL, notes TEXT, shut INTEGER, base_start TEXT, base_finish TEXT,
     wbs TEXT, is_group INTEGER, start TEXT, finish TEXT, slack REAL, critical INTEGER, ready INTEGER, done_all INTEGER, cost_all REAL, PRIMARY KEY (project, id))`,
  "CREATE TABLE IF NOT EXISTS _komodo_project_links (project INTEGER NOT NULL, task INTEGER NOT NULL, after INTEGER NOT NULL, type TEXT, lag REAL)",
];

/** Columns that came later: [table, column, type]. Added to files from before. */
export const LATER = [
  ["_komodo_projects", "asof", "TEXT"], // work that isn't done starts here: a date, or auto for today
  ["_komodo_projects", "planned", "TEXT"], // the day its dates were worked out
  ["_komodo_project_tasks", "rule", "TEXT"], // what hold means, see RULES
  ["_komodo_project_tasks", "began", "TEXT"],
  ["_komodo_project_tasks", "ended", "TEXT"],
  ["_komodo_project_tasks", "due", "TEXT"],
  ["_komodo_project_tasks", "missed", "REAL"],
];
