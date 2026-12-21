# Radar

A single-user, locally-run coursework deadline tracker that replaces the syllabus-and-sticky-notes approach with one dashboard for every assignment, exam, and reading across all your classes. It's a personal project, built collaboratively with Claude Code, designed and built end-to-end with a relational schema, a REST API, and a hand-rolled frontend.

**Stack:** Flask + SQLAlchemy + SQLite on the backend; a single-page vanilla HTML/CSS/JS frontend with no framework and no build step.

## Features

- Track courses (name + color) and, per course, tasks: assignment type (Homework,
  Exam, Project, Reading, Paper, Other), due date and time, priority, workload,
  grade weight, status, notes, and checkable subtasks
- Recurring weekly tasks: occurrences are pre-materialized 8 weeks ahead (not
  computed on the fly), so each week's copy can be completed, edited, or
  deleted independently without touching its siblings; the horizon
  self-maintains on every load
- Natural-language quick-add bar: type something like `CS 251 Final Exam due
  Aug 20 11:59pm heavy workload low priority` and it parses out the course,
  title, due date/time, workload, and priority automatically
- Four views: Dashboard (stat cards + "On the radar" upcoming list), Table,
  Kanban (drag a card between columns to change its status), and Timeline
- Filtering and free-text search, by course, type, priority, status, and a
  "due by end of tomorrow" toggle, applied consistently across Table and
  Kanban (including the Kanban Done column)
- Inline status editing: a clickable status dropdown in Table view, drag-and-drop
  in Kanban
- Per-task reminder lead time, with a configurable app-wide default in Settings.
  The dashboard’s **Coming up** digest shows unfinished tasks starting on
  their reminder day through their due date. Open a task or plan work from
  the digest.
- Calendar export (`.ics`, excludes completed tasks, for subscribing in a
  calendar app) and full CSV export (includes everything, for backup/archival)
- Dark "Nocturne" theme throughout

## Setup

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

## Running the app

```bash
source .venv/bin/activate
export FLASK_APP=run.py
flask db upgrade    # creates instance/radar.db and applies migrations
flask run --port 5055
```

Then open **http://127.0.0.1:5055/**.

Port 5055 is used rather than Flask's default 5000. On macOS, port 5000 is
often held by the AirPlay Receiver service (Control Center), which will
silently swallow requests instead of reaching Flask.

On first run, `instance/radar.db` is created automatically by the migration
step above (gitignored). To load realistic demo data (6 courses, 20 tasks)
instead of starting from an empty database, run:

```bash
python scripts/seed_db.py
```

## Launching without Terminal (macOS)

Double-click **`Radar.command`** at the repo root. It opens a Terminal window, and:

- if the server is already running, it just opens your browser to it and exits
- otherwise it checks the venv/dependencies exist (printing setup instructions
  and waiting for Enter if not), applies any pending migrations, starts the
  server, and opens your browser automatically once it responds

Closing that Terminal window stops the server (it's the actual server
process, not a wrapper around it, so no orphaned background process left behind).

It has a custom icon and its `.command` extension is hidden, so it looks like
a real app rather than a script. That comes from macOS Finder metadata
(`fileicon` + `SetFile -a E`) living in extended attributes, **git does not
track extended attributes at all**, so any `git checkout`/`clone`/`pull`/`merge`
that touches this file resets it to a generic icon with the extension visible
again (the script itself still works immediately either way). Re-apply it with:

```bash
./scripts/set_icon.sh
```

The icon source (`app/static/icon/icon-source.html`) and packaged
`app/static/icon/Radar.icns` are committed as normal repo assets, so
`set_icon.sh` never needs to regenerate anything, it just re-applies what's
already there.

### Shortcuts elsewhere (Desktop, Dock, etc.)

A Finder alias to `Radar.command` works from anywhere — aliases resolve back
to the real file when opened, so the script still finds the project and runs
correctly. But Finder doesn't copy the custom-icon flag onto a new alias, so
a plain alias shows a generic icon even though the original has the Radar
one. Create the shortcut with the icon already applied instead of doing it
by hand:

```bash
./scripts/make_shortcut.sh          # creates it on the Desktop
./scripts/make_shortcut.sh ~/some/other/folder
```

## Weekly planning

Open **Timeline → Plan** to schedule work separately from assignment deadlines.
Choose **Plan work** on an unplanned task, pick a date and duration, and save.
Each day shows its planned time and upcoming deadlines. Open a work card to
reschedule it or adjust its duration. Use **Add work block** in the task
editor to plan multiple sessions for one assignment.
Scroll left or right to browse dates, use the arrows to jump a week, or
click **Today** to return to the current day.
Drag an unplanned task onto a day to schedule it with a workload-based
duration, or drag an existing work block to move it with the same duration.
Drop a work block back into **Unplanned** to remove that block. The assignment
returns to the stack once it has no work blocks left.

## Canvas assignment sync

In Radar, go to **Settings → Canvas**. Paste the private **Calendar Feed** link
from Canvas, click **Preview import**, map your courses, and confirm. Use
**Sync now** to refresh saved courses. If the feed includes a new course, preview
again to map it. Radar keeps tasks whose assignments disappear from the feed,
along with local notes and progress.

Radar suggests type, workload, and priority from each new assignment's
title. Adjust them in the import preview to see their effect on the urgency
score. Later syncs preserve these choices and use the suggestions for new
assignments.

When **Sync now** finds new assignments in mapped courses, choose
**Use defaults** or **Review and override** before they are imported.
Automatic sync uses the suggested defaults.

Turn on **Automatically sync Canvas** under **Settings → Canvas** to refresh
when you open Radar and every 30 minutes while its page stays open. The
preference is off until you enable it. **Sync now** is always available.

Open **Sync history** to see the 20 most recent runs, including new
assignments, deadline changes, and errors. **Disconnect Canvas** removes the
saved feed link and stops automatic sync. Your imported tasks, notes, and
recent history stay in Radar.

The dashboard’s **What changed?** inbox shows new Canvas assignments,
deadlines that moved earlier, and courses that need mapping. Open a task
from its alert, or mark alerts reviewed to clear them from the inbox.

Radar supports HTTPS calendar feeds from school subdomains of
`instructure.com`. The saved link stays in the local Radar database, so
treat that database and its backups as private. Timed assignments are shown
in Eastern time by default. Date-only assignments use 11:59 PM on the
exported date and are labeled as assumed. Open the task to confirm this
time or enter your own. Radar keeps your time on subsequent syncs while
Canvas supplies a date only. Set `CANVAS_TIMEZONE` to another IANA timezone
if needed.

## Configuration

All optional, read from environment variables:

| Variable       | Default                              | Purpose                             |
|----------------|---------------------------------------|--------------------------------------|
| `SECRET_KEY`   | `dev`                                 | Flask session/cookie signing key     |
| `DATABASE_URL` | `sqlite:///instance/radar.db`         | SQLAlchemy database URI              |

## API overview

All resource routes return/accept JSON and live under `/api`; `/export.ics`
and `/export.csv` are top-level.

| Route                                            | Purpose                                    |
|---------------------------------------------------|---------------------------------------------|
| `GET/POST /api/courses`                            | List / create courses                       |
| `PATCH/DELETE /api/courses/<id>`                    | Rename/recolor / delete a course            |
| `GET/POST /api/tasks`                               | List (also tops up recurring series) / create tasks |
| `GET/PATCH/DELETE /api/tasks/<id>`                  | Read / update / delete a task               |
| `POST /api/tasks/<id>/subtasks`                     | Add a subtask                               |
| `PATCH/DELETE /api/tasks/<id>/subtasks/<subtask_id>`| Toggle / delete a subtask                   |
| `GET/PATCH /api/settings`                           | Read / update app-wide settings             |
| `GET /export.ics`                                   | Calendar feed of non-Done tasks             |
| `GET /export.csv`                                   | Full CSV backup of all tasks                |

## Running tests

```bash
source .venv/bin/activate
pip install -r requirements-dev.txt
playwright install chromium   # one-time, for the E2E tests
pytest                        # backend route tests + browser E2E tests
pytest tests --ignore=tests/e2e   # backend only, no browser needed
```

Every test runs against an isolated temp-file SQLite database created and
torn down per test (or per test session for the E2E suite). The real
`instance/radar.db` is never touched.

## Project structure

```
app/
  models/       one file per table (Course, Task, Subtask, Settings)
  routes/       one blueprint per resource (main, courses, tasks, settings, export)
  static/       css/js for the frontend SPA, plus the app icon source/.icns
  templates/    the single index.html shell
migrations/     Flask-Migrate/Alembic migration scripts
scripts/        seed_db.py (demo data) and set_icon.sh (macOS launcher icon)
tests/          pytest suite (backend routes) + tests/e2e (Playwright)
```
