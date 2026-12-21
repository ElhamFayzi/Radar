/* Radar — coursework & deadline tracker
 * Vanilla JS, no build step. Data lives in the Flask/SQLite backend under
 * /api/courses and /api/tasks; state.tasks is a local cache refreshed after
 * every mutation. Rendering is still full-redraw into #view-root: refresh
 * state, call render(). The urgency computation and view markup below are
 * unchanged from the original client-only mock — only the data layer at
 * the top and the mutation handlers near the bottom talk to the backend.
 * ---------------------------------------------------------------- */

/* ── model ───────────────────────────────────────────────── */

/* Populated from GET /api/courses at startup (see init() below). */
let COURSES = {};      // name -> color, for rendering
let COURSE_IDS = {};   // name -> id, for API calls

const TYPES     = ['Homework', 'Exam', 'Project', 'Reading', 'Paper', 'Other'];
const STATUSES  = ['Not Started', 'In Progress', 'Done'];
const REMINDER_DAYS = { 'No reminder': null, 'Day of': 0, '1 day before': 1, '2 days before': 2, '1 week before': 7 };
const REMINDERS = Object.keys(REMINDER_DAYS);

const BAND_COLOR = { Critical: '#e05f6f', Urgent: '#e0904f', Watch: '#d9b25f', Calm: '#8fd6b4', Done: '#9397ab' };
const BAND_ICON  = { Critical: '▲', Urgent: '◆', Watch: '●', Calm: '○', Done: '✓' };
const OVERDUE    = '#e05f6f';
const CANVAS_REFRESH_MS = 30 * 60 * 1000;
let canvasTimer;
let canvasRenderTimer;
let canvasRefreshDue = 0;

/* Workload → estimated hours, and the working window a lane block spans. */
const WORKLOAD_HOURS = { Light: 1.5, Moderate: 3.5, Heavy: 7 };
const WORKLOAD_DAYS  = { Light: 1,   Moderate: 2,   Heavy: 3 };

const state = {
  view: 'dashboard',
  tlMode: 'week',
  timelineView: 'deadlines',
  planPosition: 0,
  tasks: [],
  filters: { Course: 'All', Type: 'All', Priority: 'All', Status: 'All', Urgency: 'All', search: '', dueSoon: false },
  sortKey: 'due', sortDir: 1,
  quick: '',
  modal: false, editingId: null, form: null, subtaskDraft: '',
  courseModal: false, courseForm: null,
  deleteCourseModal: false, deleteCourseForm: null,
  dragId: null, dragOver: null,
  planDrag: null, planDropPending: false,
  settings: { default_reminder: '2 days before' },
  canvas: {
    status: null, preview: null, feed: '', mappings: {}, links: {}, classifications: {}, busy: false, message: '',
    historyOpen: false, history: null, historyError: '',
    inboxOpen: false, inbox: { unread: 0, items: [] }
  }
};

const COURSE_SWATCHES = [
  '#7aa2f7', '#6fcfb0', '#e0b060', '#e0707c', '#9ac96a',
  '#9b9fb5', '#c792ea', '#f78c6c', '#89ddff', '#f07178'
];

/* ── backend API ─────────────────────────────────────────── */

async function api(method, path, body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}));
    throw new Error(payload.error || `${method} ${path} failed (${res.status})`);
  }
  return res.status === 204 ? null : res.json();
}

/* Keep the calendar date in the cache so day offsets stay current as time passes. */
function fromApi(t) {
  return {
    id: t.id,
    course: t.course.name,
    name: t.name,
    type: t.type,
    dueDate: t.due_date,
    time: t.due_time,
    workBlocks: t.work_blocks,
    priority: t.priority,
    workload: t.workload,
    weight: t.weight,
    status: t.status,
    notes: t.notes || '',
    canvas: t.canvas,
    subtasks: (t.subtasks || []).map(st => ({ id: st.id, text: st.text, done: st.done })),
    recurring: t.recurring,
    reminder: t.reminder,
    completedAt: t.completed_at
  };
}

async function refreshCourses() {
  const courses = await api('GET', '/courses');
  COURSES = Object.create(null); COURSE_IDS = Object.create(null);
  courses.forEach(c => { COURSES[c.name] = c.color; COURSE_IDS[c.name] = c.id; });
}

async function refreshTasks() {
  const tasks = await api('GET', '/tasks');
  state.tasks = tasks.map(fromApi);
}

async function refreshSettings() {
  state.settings = await api('GET', '/settings');
}

async function withErrorAlert(fn) {
  try {
    await fn();
  } catch (err) {
    console.error(err);
    alert(err.message || 'Something went wrong talking to the server.');
  }
}

/* ── dates & derived fields ──────────────────────────────── */

const DOW  = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON  = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function today() { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }
function dateFor(off) { const d = today(); d.setDate(d.getDate() + off); return d; }
function fmt(off) { const d = dateFor(off); return `${DOW[d.getDay()]} ${MON[d.getMonth()]} ${d.getDate()}`; }
function toISO(off) { const d = dateFor(off); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function toOffset(iso) {
  const p = (iso || '').split('-'); if (p.length < 3) return 0;
  const d = new Date(+p[0], +p[1] - 1, +p[2]); d.setHours(0, 0, 0, 0);
  return Math.round((d - today()) / 86400000);
}
function time12(t) {
  const [hh, mm] = (t || '23:59').split(':');
  let h = +hh; const ap = h >= 12 ? 'pm' : 'am'; h = h % 12 || 12;
  return `${h}:${mm}${ap}`;
}

/* Urgency: due-date proximity dominates, priority and workload adjust it.
 * Deliberately allowed to disagree with priority — a Low-priority reading
 * due tomorrow outranks a High-priority paper three weeks out. */
function enrich(t) {
  const off = t.dueDate ? toOffset(t.dueDate) : t.off;
  const overdue = off < 0 && t.status !== 'Done';
  let score;
  if (t.status === 'Done') score = 0;
  else if (overdue) score = 100;
  else score = Math.max(0, 100 - off * 11) * 0.7
             + ({ High: 20, Medium: 9, Low: 0 })[t.priority]
             + ({ Heavy: 14, Moderate: 6, Light: 0 })[t.workload];
  score = Math.max(0, Math.min(100, Math.round(score)));

  const band = t.status === 'Done' ? 'Done'
    : score >= 80 ? 'Critical' : score >= 58 ? 'Urgent' : score >= 34 ? 'Watch' : 'Calm';
  const rel = t.status === 'Done' ? 'completed'
    : off < 0 ? (off === -1 ? '1 day overdue' : `${-off} days overdue`)
    : off === 0 ? 'today' : off === 1 ? 'tomorrow' : `${off} days left`;

  return Object.assign({}, t, {
    off, overdue, score, band, rel,
    color: COURSES[t.course] || COURSES.Personal,
    dueLabel: fmt(off), dueTime: time12(t.time), hoursEst: WORKLOAD_HOURS[t.workload]
  });
}

const all      = () => state.tasks.map(enrich);
const active   = () => all().filter(t => t.status !== 'Done');
const overdues = () => active().filter(t => t.overdue);

function matchesFilters(t) {
  const f = state.filters;
  const q = (f.search || '').trim().toLowerCase();
  if (f.Course   !== 'All' && t.course   !== f.Course)   return false;
  if (f.Type     !== 'All' && t.type     !== f.Type)     return false;
  if (f.Priority !== 'All' && t.priority !== f.Priority) return false;
  if (f.Status   !== 'All' && t.status   !== f.Status)   return false;
  if (f.Urgency === 'Overdue') { if (!t.overdue) return false; }
  else if (f.Urgency !== 'All' && t.band !== f.Urgency) return false;
  if (f.dueSoon && !(t.off >= 0 && t.off <= 1)) return false;
  if (q && !`${t.name} ${t.course} ${t.type} ${t.notes || ''}`.toLowerCase().includes(q)) return false;
  return true;
}

function filtered() {
  // Table/Kanban stay uncluttered by finished work by default, but an explicit
  // Status=Done filter should actually be able to find it rather than always
  // coming up empty.
  const base = state.filters.Status === 'Done' ? all() : active();
  return base.filter(matchesFilters);
}

/* ── small view helpers ──────────────────────────────────── */

const esc = str => String(str).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function assumedTimeTag(assumed, taskId) {
  if (!assumed) return '';
  const title = 'Canvas provided a date only. Radar uses 11:59 PM.';
  return taskId
    ? ` <button type="button" class="due-assumed due-assumed-action" data-action="review-due-time"
        data-id="${taskId}" title="${title} Click to review.">Assumed time</button>`
    : ` <span class="due-assumed" title="${title}">Assumed time</span>`;
}
const taskTimeTag = (task, clickable = true) => assumedTimeTag(task.canvas?.assumed_time, clickable ? task.id : null);

const courseTag = t => `<span class="tag-course" style="--c:${t.color}">${esc(t.course)}</span>`;
const bandTag   = (t, sm) => `<span class="band${sm ? ' sm' : ''}" style="--c:${BAND_COLOR[t.band]}">${BAND_ICON[t.band]} ${t.band}</span>`;
const statusSelect = t => {
  const c = t.status === 'Done' ? '#8fd6b4' : t.status === 'In Progress' ? '#9184d9' : '#9397ab';
  return `<select class="status status-select" data-status-select="${t.id}" style="--c:${c}" title="Change status">
    ${STATUSES.map(s => `<option value="${s}"${s === t.status ? ' selected' : ''}>${s}</option>`).join('')}
  </select>`;
};
const prioTag   = t => {
  const c = { High: 'var(--color-text)', Medium: 'color-mix(in srgb,var(--color-text) 72%,transparent)', Low: 'color-mix(in srgb,var(--color-text) 45%,transparent)' }[t.priority];
  const b = { High: '.3', Medium: '.16', Low: '.08' }[t.priority];
  return `<span class="prio" style="--pc:${c};--pb:color-mix(in srgb,var(--color-text) ${(+b * 100)}%,transparent)">${t.priority}</span>`;
};
const loadTag   = t => `<span class="load"><span class="load-bar" style="--fill:${WORKLOAD_DAYS[t.workload] * 33}%"></span>${t.workload}</span>`;
const dueRel    = t => `<div class="due-rel" style="--c:${t.overdue ? OVERDUE : (t.off <= 1 && t.status !== 'Done') ? '#e0904f' : 'color-mix(in srgb,var(--color-text) 45%,transparent)'}">${t.rel}</div>`;

function filterDefs() {
  return [
    ['Course',   ['All', ...Object.keys(COURSES)]],
    ['Type',     ['All', ...TYPES]],
    ['Priority', ['All', 'High', 'Medium', 'Low']],
    ['Status',   ['All', ...STATUSES]],
    ['Urgency',  ['All', 'Overdue', 'Critical', 'Urgent', 'Watch', 'Calm']]
  ];
}

function filterBar(trailing) {
  return `<div class="filters">
    <input class="input" id="search-input" type="search" placeholder="Search tasks…"
      value="${esc(state.filters.search || '')}" style="max-width:200px">
    ${filterDefs().map(([label, opts]) => `<label>${label}
      <select class="input" data-filter="${label}">
        ${opts.map(o => `<option${o === state.filters[label] ? ' selected' : ''}>${esc(o)}</option>`).join('')}
      </select></label>`).join('')}
    <button type="button" class="btn btn-secondary" data-action="filter-due-soon" aria-pressed="${state.filters.dueSoon}">Due by tomorrow</button>
    <button type="button" class="btn btn-ghost" data-action="reset-filters">Reset</button>
    <span style="margin-left:auto" class="muted-sm">${trailing}</span>
  </div>`;
}

/* ── views ───────────────────────────────────────────────── */

function todaysPlanHtml() {
  const today = toISO(0);
  const blocks = state.tasks.flatMap(task => task.workBlocks
    .filter(block => block.work_date === today).map(block => ({ task, block })));
  const minutes = blocks.reduce((total, { block }) => total + block.work_minutes, 0);
  return `<section class="card elev-sm panel todays-plan" aria-label="Today’s plan">
    <h5>Today’s plan</h5>
    ${blocks.length ? `<p class="muted-sm">${plannedDuration(minutes)} planned</p>
      <ul>${blocks.map(({ task, block }) => `<li><button type="button" class="view-link" data-action="plan-task"
        data-id="${task.id}" data-block-id="${block.id}">
        <span>${esc(task.name)}${task.status === 'Done' ? ' ✓' : ''} <span class="muted-sm">· ${esc(task.course)}</span></span>
        <span class="plan-duration">${plannedDuration(block.work_minutes)}</span>
      </button></li>`).join('')}</ul>` : '<p class="muted-sm">No work scheduled for today.</p>'}
    <button type="button" class="btn btn-secondary" data-action="open-weekly-plan">Open weekly plan</button>
  </section>`;
}

function reminderDigestHtml() {
  const tasks = active().filter(task => {
    const days = REMINDER_DAYS[task.reminder];
    return days != null && task.off >= 0 && task.off <= days;
  }).sort((a, b) => a.off - b.off || a.time.localeCompare(b.time));

  return `<section class="card elev-sm panel reminder-digest" aria-label="Coming up">
    <h5>Coming up</h5>
    ${tasks.length ? `<ul>${tasks.map(task => `<li class="reminder-item" style="--c:${task.color}">
      <div class="reminder-copy">
        <strong>${esc(task.name)}</strong>
        <div class="muted-sm">${esc(task.course)} · Due ${task.dueLabel} at ${task.dueTime}${taskTimeTag(task)}</div>
        ${task.workBlocks.length === 1 ? `<div class="muted-sm">Planned ${fmt(toOffset(task.workBlocks[0].work_date))}</div>`
          : task.workBlocks.length > 1 ? `<div class="muted-sm">${task.workBlocks.length} work blocks planned</div>` : ''}
      </div>
      <div class="reminder-actions">
        <button type="button" class="btn btn-ghost" data-action="edit" data-id="${task.id}">Open task</button>
        <button type="button" class="btn btn-secondary" data-action="plan-task" data-id="${task.id}">
          ${task.workBlocks.length ? 'Edit plan' : 'Plan work'}
        </button>
      </div>
    </li>`).join('')}</ul>` : '<p class="muted-sm">No upcoming reminders.</p>'}
  </section>`;
}

function viewDashboard() {
  const week = active().filter(t => t.off >= 0 && t.off <= 6);
  const hrs  = Math.round(week.reduce((a, t) => a + t.hoursEst, 0) * 10) / 10;
  const od   = overdues();

  const soon = active().filter(t => t.off >= 0 && t.off <= 1);
  const soonHrs = Math.round(soon.reduce((a, t) => a + t.hoursEst, 0) * 10) / 10;

  const stats = [
    ['Due within 48 hrs', soon.length, soon.length === 1 ? 'task' : 'tasks',
      soon.length ? `${soonHrs} hrs of work` : 'Nothing imminent',
      soon.length ? '#e0904f' : '#8fd6b4'],
    ['Due this week', week.length, 'tasks', `${new Set(week.map(t => t.course)).size} courses affected`, ''],
    ['Overdue', od.length, od.length === 1 ? 'task' : 'tasks', od.length ? `Oldest: ${od[0].rel}` : 'All clear', od.length ? OVERDUE : '#8fd6b4'],
    ['Estimated workload', hrs, 'hrs this week', `≈ ${Math.round(hrs / 7 * 10) / 10} hrs/day`, '']
  ];

  const top = active().slice()
    .sort((a, b) => (b.score + (b.weight || 0) * 0.8) - (a.score + (a.weight || 0) * 0.8))
    .slice(0, 10);

  const bars = [0, 1, 2, 3, 4, 5, 6].map(off => {
    const h = active().filter(t => t.off === off).reduce((a, t) => a + t.hoursEst, 0);
    const c = h >= 7 ? 'var(--color-accent)' : h >= 3.5 ? 'color-mix(in srgb,var(--color-accent) 70%,transparent)'
            : h > 0 ? 'color-mix(in srgb,var(--color-accent) 42%,transparent)' : 'color-mix(in srgb,var(--color-text) 10%,transparent)';
    return `<div class="week-day">
      <span>${h || ''}</span>
      <div class="week-bar" style="--h:${Math.max(3, Math.min(56, h * 8))}px;--c:${c}"></div>
      <span${off === 0 ? ' style="color:var(--color-accent-400)"' : ''}>${['S','M','T','W','T','F','S'][dateFor(off).getDay()]}</span>
    </div>`;
  }).join('');

  return `<div class="dash">
    <div class="stat-grid">
      ${stats.map(([label, value, unit, note, c]) => `<div class="card elev-sm stat">
        <div class="stat-label">${label}</div>
        <div><span class="stat-value"${c ? ` style="--c:${c}"` : ''}>${value}</span> <span class="muted-sm">${unit}</span></div>
        <div class="muted-sm">${note}</div>
      </div>`).join('')}
    </div>

    ${canvasInboxHtml()}
    <div class="dash-cols">
      <section class="card elev-sm panel">
        <div style="display:flex;align-items:baseline;gap:8px">
          <h5>On the radar</h5><span class="muted-sm">urgency × weight, next 10</span>
        </div>
        <div>${top.map(t => `<div class="urgent-row">
          <span class="urgent-stripe" style="--c:${t.color}"></span>
          <div class="urgent-main">
            <div class="urgent-name">${esc(t.name)}</div>
            <div class="muted-sm">${esc(t.course)} · ${t.type} · ${t.weight ? t.weight + '%' : '—'}</div>
          </div>
          <div style="text-align:right">${dueRel(t)}<div class="muted-sm">${t.dueLabel}${taskTimeTag(t)}</div></div>
          ${bandTag(t)}
        </div>`).join('')}</div>
      </section>

      <div style="display:flex;flex-direction:column;gap:var(--space-6)">
        ${todaysPlanHtml()}
        ${reminderDigestHtml()}
        <section class="card elev-sm panel">
          <h5>This week's load</h5>
          <div class="week-bars">${bars}</div>
          <div class="muted-sm">Estimated hours per day from workload tags.</div>
        </section>
        <section class="card elev-sm panel">
          <h5>Open a view</h5>
          ${[['table', 'Table', `${active().length} active rows`],
             ['kanban', 'Kanban', `${active().filter(t => t.status === 'In Progress').length} in progress`],
             ['timeline', 'Timeline', 'next 7 days']]
            .map(([v, label, hint]) => `<button type="button" class="view-link" data-action="view" data-view="${v}">
              <span class="nav-label">${label}</span><span class="muted-sm">${hint}</span></button>`).join('')}
        </section>
      </div>
    </div>
  </div>`;
}

const COLUMNS = [['name','Assignment'],['course','Course'],['type','Type'],['due','Due'],['priority','Priority'],
                 ['workload','Workload'],['weight','Weight'],['urgency','Urgency'],['status','Status']];

function sortValue(t, k) {
  const rank = { priority: { High: 3, Medium: 2, Low: 1 }, workload: { Heavy: 3, Moderate: 2, Light: 1 },
                 status: { 'Not Started': 1, 'In Progress': 2, Done: 3 } };
  switch (k) {
    case 'due': return t.off;
    case 'urgency': return t.score;
    case 'weight': return t.weight || 0;
    case 'priority': case 'workload': case 'status': return rank[k][t[k === 'status' ? 'status' : k]];
    default: return t[k];
  }
}

function viewTable() {
  const rows = filtered().sort((a, b) => {
    const x = sortValue(a, state.sortKey), y = sortValue(b, state.sortKey);
    return (x > y ? 1 : x < y ? -1 : 0) * state.sortDir;
  });

  const trailing = state.filters.Status === 'Done'
    ? `${rows.length} of ${all().filter(t => t.status === 'Done').length} done`
    : `${rows.length} of ${active().length} active`;

  return `<div class="view-pad">
    ${filterBar(trailing)}
    <div class="table-scroll"><table class="table">
      <thead><tr>
        <th style="width:4px;padding:0"></th>
        ${COLUMNS.map(([k, label]) => `<th data-sort="${k}"${state.sortKey === k ? ' aria-sort="true"' : ''}>${label}${state.sortKey === k ? (state.sortDir > 0 ? ' ↑' : ' ↓') : ''}</th>`).join('')}
        <th style="width:96px"></th>
      </tr></thead>
      <tbody>${rows.map(t => `<tr>
        <td class="stripe-cell" style="--c:${t.color}"></td>
        <td><span class="row-name${t.overdue ? ' is-over' : ''}">${esc(t.name)}</span>
          ${t.recurring ? ' <span class="muted-sm" title="Repeats weekly">↻</span>' : ''}
          ${t.subtasks.length ? ` <span class="sub-count">${t.subtasks.filter(s => s.done).length}/${t.subtasks.length}</span>` : ''}</td>
        <td>${courseTag(t)}</td>
        <td class="muted-sm">${t.type}</td>
        <td>${t.dueLabel} <span class="muted-sm">${t.dueTime}</span>${taskTimeTag(t)}${dueRel(t)}</td>
        <td>${prioTag(t)}</td>
        <td>${loadTag(t)}</td>
        <td class="muted-sm">${t.weight ? t.weight + '%' : '—'}</td>
        <td>${bandTag(t)}</td>
        <td>${statusSelect(t)}</td>
        <td class="row-actions">
          <button class="btn btn-icon" data-action="toggle-done" data-id="${t.id}" title="Mark done">✓</button>
          <button class="btn btn-icon" data-action="edit" data-id="${t.id}" title="Edit" aria-label="Edit">✎</button>
          <button class="btn btn-icon" data-action="delete" data-id="${t.id}" title="Delete">🗑</button>
        </td></tr>`).join('')}</tbody>
    </table></div>
    ${rows.length ? '' : '<div class="empty">Nothing matches these filters.</div>'}
  </div>`;
}

function viewKanban() {
  const od = overdues();
  const cols = STATUSES.map(status => {
    const list = status === 'Done'
      ? all().filter(t => t.status === 'Done' && matchesFilters(t))
          .sort((a, b) => new Date(b.completedAt || 0) - new Date(a.completedAt || 0))
          .slice(0, 4)
      : filtered().filter(t => t.status === status);
    const dot = status === 'Done' ? '#8fd6b4' : status === 'In Progress' ? '#9184d9' : '#75798c';
    return `<section class="kcol${state.dragOver === status ? ' is-over' : ''}" data-drop="${status}">
      <div class="kcol-head">
        <span class="kcol-dot" style="--c:${dot}"></span>
        <span style="font-weight:500">${status}</span><span class="muted-sm">${list.length}</span>
        <button class="btn btn-ghost" data-action="add-task" style="margin-left:auto">+</button>
      </div>
      <div class="kcol-body">${list.map(t => `<article class="kcard${t.status === 'Done' ? ' done' : ''}" draggable="true"
          data-card="${t.id}" style="--c:${t.overdue ? OVERDUE : t.color}">
        <div style="display:flex;align-items:center;gap:6px">
          ${courseTag(t)}
          ${t.overdue ? `<span class="over-flag">▲ Overdue</span>` : ''}
          <span class="band-dot" style="--c:${BAND_COLOR[t.band]}" title="${t.band}"></span>
        </div>
        <div class="kcard-name">${esc(t.name)}</div>
        <div>
          ${dueRel(Object.assign({}, t, { rel: `${t.dueLabel} · ${t.rel}` }))}
          ${taskTimeTag(t)}
        </div>
        <div class="kcard-foot">${prioTag(t)}${loadTag(t)}${bandTag(t, true)}</div>
      </article>`).join('')}</div>
    </section>`;
  }).join('');

  return `<div class="view-pad">
    ${filterBar('')}
    ${od.length ? `<div class="overdue-banner" style="--c-over:${OVERDUE}">
      <span>▲</span><span>${od.length} ${od.length === 1 ? 'item is' : 'items are'} past due and not marked done — ${od.map(t => esc(t.name)).join(', ')}</span>
      <button class="btn btn-ghost" data-action="filter-overdue" style="margin-left:auto">Show only overdue</button>
    </div>` : ''}
    <div class="kanban">${cols}</div>
  </div>`;
}

/* Timeline — day columns (rolling 7 / full 4 weeks) plus course lanes. */
const LANE_SPAN = 28, LANE_DAY_W = 58;
const PLAN_BUFFER_DAYS = 28;

function timelineSwitch() {
  return `<div class="tl-head"><div class="seg" aria-label="Timeline view">
    ${[['deadlines', 'Deadlines'], ['plan', 'Plan']].map(([mode, label]) => `<label class="seg-opt">
      <input type="radio" name="timeline-view" value="${mode}"${state.timelineView === mode ? ' checked' : ''}>${label}
    </label>`).join('')}
  </div></div>`;
}

function plannedDuration(minutes) {
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return [hours ? `${hours}h` : '', remainder || !hours ? `${remainder}m` : ''].filter(Boolean).join(' ');
}

function planDateLabel(off) {
  return dateFor(off).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function planDaysHtml(first, count) {
  const workByDate = new Map();
  const deadlinesByDay = new Map();
  for (const task of all()) {
    for (const block of task.workBlocks) {
      if (!workByDate.has(block.work_date)) workByDate.set(block.work_date, []);
      workByDate.get(block.work_date).push({ task, block });
    }
    if (task.status !== 'Done') {
      if (!deadlinesByDay.has(task.off)) deadlinesByDay.set(task.off, []);
      deadlinesByDay.get(task.off).push(task);
    }
  }
  return Array.from({ length: count }, (_, index) => {
    const off = first + index;
    const iso = toISO(off);
    const work = workByDate.get(iso) || [];
    const deadlines = deadlinesByDay.get(off) || [];
    const minutes = work.reduce((total, { block }) => total + block.work_minutes, 0);
    return `<section class="tl-col plan-day${off === 0 ? ' today' : ''}" data-plan-day="${off}" data-plan-date="${iso}" aria-label="${esc(fmt(off))}">
      <div class="tl-col-head">
        <div class="tl-dow">${off === 0 ? 'Today' : DOW[dateFor(off).getDay()]}</div>
        <div class="tl-date">${esc(planDateLabel(off))}</div>
        <div class="muted-sm">${plannedDuration(minutes)} planned</div>
      </div>
      <div class="plan-day-body">
        ${work.map(({ task, block }) => `<button type="button" class="plan-work-card" draggable="true"
          data-plan-drag="${task.id}" data-action="plan-task" data-block-id="${block.id}"
          data-id="${task.id}" style="--c:${task.color}">
          <span>${esc(task.name)}${task.status === 'Done' ? ' ✓' : ''}</span>
          <span class="plan-duration">${plannedDuration(block.work_minutes)}</span>
        </button>`).join('')}
        ${deadlines.map(task => `<button type="button" class="plan-deadline" data-action="${task.canvas?.assumed_time ? 'review-due-time' : 'edit'}"
          data-id="${task.id}" style="--c:${task.color}">
          Due ${task.dueTime}${taskTimeTag(task, false)} · ${esc(task.name)}
        </button>`).join('')}
      </div>
    </section>`;
  }).join('');
}

function viewWeeklyPlan() {
  const tasks = all();
  const first = Math.floor(state.planPosition) - PLAN_BUFFER_DAYS;
  const unplanned = tasks.filter(task => task.status !== 'Done' && !task.workBlocks.length).sort((a, b) => b.score - a.score);
  return `<div class="view-pad plan-view">
    ${timelineSwitch()}
    <div class="plan-toolbar">
      <button type="button" class="btn btn-secondary" data-action="plan-week" data-offset="-1" aria-label="Previous week">‹</button>
      <strong id="plan-visible-dates"></strong>
      <button type="button" class="btn btn-secondary" data-action="plan-week" data-offset="1" aria-label="Next week">›</button>
      <button type="button" class="btn btn-ghost" data-action="plan-current">Today</button>
    </div>
    <div class="plan-layout">
      <div class="plan-days" role="region" aria-label="Scrollable planning days" tabindex="0">
        ${planDaysHtml(first, PLAN_BUFFER_DAYS * 2 + 1)}
      </div>
      <aside class="card panel plan-unplanned" data-plan-unplanned aria-label="Unplanned">
        <h5>Unplanned <span class="muted-sm">${unplanned.length}</span></h5>
        ${unplanned.length ? `<p class="muted-sm">Drag a task onto a day to plan it.</p>
          <ul>${unplanned.map(task => `<li draggable="true" data-plan-drag="${task.id}">
          <span>${esc(task.name)} <span class="muted-sm">· ${esc(task.dueLabel)}</span>${taskTimeTag(task)}</span>
          <button type="button" class="btn btn-ghost" data-action="plan-task" data-id="${task.id}"
            aria-label="Plan work for ${esc(task.name)}">Plan work</button>
        </li>`).join('')}</ul>` : '<p class="muted-sm">No unplanned tasks.</p>'}
        <p class="muted-sm">Drop a work block here to remove it.</p>
      </aside>
    </div>
  </div>`;
}

function mountPlanScroller() {
  const scroller = document.querySelector('.plan-days');
  if (!scroller) return;
  const dayWidth = scroller.children[1].offsetLeft - scroller.firstElementChild.offsetLeft;
  const firstOffset = () => Number(scroller.firstElementChild.dataset.planDay);
  const lastOffset = () => Number(scroller.lastElementChild.dataset.planDay);
  const dateRange = document.getElementById('plan-visible-dates');
  const updatePosition = () => {
    state.planPosition = firstOffset() + scroller.scrollLeft / dayWidth;
    const first = Math.floor(state.planPosition);
    const last = Math.min(lastOffset(), Math.ceil(state.planPosition + scroller.clientWidth / dayWidth) - 1);
    dateRange.textContent = first === last
      ? planDateLabel(first)
      : `${planDateLabel(first)} – ${planDateLabel(last)}`;
  };

  scroller.scrollLeft = (state.planPosition - firstOffset()) * dayWidth;
  updatePosition();
  scroller.addEventListener('scroll', () => {
    if (scroller.scrollLeft < dayWidth * 2) {
      const left = scroller.scrollLeft;
      scroller.insertAdjacentHTML('afterbegin', planDaysHtml(firstOffset() - PLAN_BUFFER_DAYS, PLAN_BUFFER_DAYS));
      scroller.scrollLeft = left + dayWidth * PLAN_BUFFER_DAYS;
    } else if (scroller.scrollWidth - scroller.clientWidth - scroller.scrollLeft < dayWidth * 2) {
      scroller.insertAdjacentHTML('beforeend', planDaysHtml(lastOffset() + 1, PLAN_BUFFER_DAYS));
    }
    updatePosition();
  }, { passive: true });
}

function viewTimeline() {
  if (state.timelineView === 'plan') return viewWeeklyPlan();
  const span = state.tlMode === 'week' ? 7 : LANE_SPAN;
  const act = filtered();

  const cols = Array.from({ length: span }, (_, off) => {
    const d = dateFor(off);
    const list = act.filter(t => off === 0 ? t.off <= 0 : t.off === off);
    const h = list.reduce((a, t) => a + t.hoursEst, 0);
    const heat = h ? `color-mix(in srgb,var(--color-accent) ${Math.round(18 + Math.min(1, h / 8) * 82)}%, color-mix(in srgb,var(--color-text) 6%,transparent))`
                   : 'color-mix(in srgb,var(--color-text) 6%,transparent)';
    const weekend = d.getDay() === 0 || d.getDay() === 6;
    return `<div class="tl-col${off === 0 ? ' today' : weekend ? ' weekend' : ''}">
      <div class="tl-col-head">
        <div class="tl-dow">${DOW[d.getDay()]}</div>
        <div class="tl-date">${(d.getDate() === 1 || off === 0) ? MON[d.getMonth()] + ' ' : ''}${d.getDate()}</div>
      </div>
      <div class="tl-heat" style="--c:${heat}" title="${h ? h + ' hrs est.' : 'clear'}"></div>
      <div class="tl-body">${list.map(t => `<div class="tl-block" style="--c:${t.overdue ? OVERDUE : t.color}" title="${esc(t.name)}">
        <div class="tl-block-name">${esc(t.name)}</div>
        <div class="tl-block-meta"><span>${t.dueTime}${taskTimeTag(t)}</span><span>·</span><span class="course">${esc(t.course)}</span></div>
        ${(t.band === 'Critical' || t.band === 'Urgent' || t.overdue) ? bandTag(t, true) : ''}
      </div>`).join('')}</div>
      <div class="tl-foot${h >= 7 ? ' heavy' : ''}">${h ? h + ' hrs est.' : 'clear'}</div>
    </div>`;
  }).join('');

  return `<div class="view-pad">
    ${timelineSwitch()}
    <div class="tl-head">
      <div class="seg">
        ${[['week', 'Rolling 7 days'], ['full', 'Full timeline']].map(([m, label]) => `<label class="seg-opt">
          <input type="radio" name="tlmode" value="${m}"${state.tlMode === m ? ' checked' : ''}>${label}</label>`).join('')}
      </div>
      <span class="muted-sm">${state.tlMode === 'week'
        ? 'Today anchors the left edge and rolls forward each day.'
        : 'Four weeks out — scroll right. Overdue items stack on today.'}</span>
    </div>
    <div class="tl-scroll"><div class="tl-track ${state.tlMode}">${cols}</div></div>
    ${courseLanes()}
  </div>`;
}

/* One lane per course over 4 weeks. A block spans the estimated working
 * window ending on the due date; overlapping blocks pack into sub-rows. */
function courseLanes() {
  const act = filtered().filter(t => t.off < LANE_SPAN);
  const trackW = LANE_SPAN * LANE_DAY_W;

  const ticks = Array.from({ length: LANE_SPAN }, (_, off) =>
    `<span class="lane-tick${off === 0 ? ' today' : ''}" style="width:${LANE_DAY_W}px">${dateFor(off).getDate()}</span>`).join('');

  const heat = Array.from({ length: LANE_SPAN }, (_, off) => {
    const h = act.filter(t => off === 0 ? t.off <= 0 : t.off === off).reduce((a, t) => a + t.hoursEst, 0);
    const c = h ? `color-mix(in srgb,var(--color-accent) ${Math.round(16 + Math.min(1, h / 8) * 84)}%, color-mix(in srgb,var(--color-text) 5%,transparent))`
                : 'color-mix(in srgb,var(--color-text) 5%,transparent)';
    return `<span class="lane-heat" style="width:${LANE_DAY_W - 2}px;margin-right:2px;--c:${c}" title="${fmt(off)} — ${h ? h + ' hrs est.' : 'clear'}"></span>`;
  }).join('');

  const lanes = Object.keys(COURSES).map(name => {
    const blocks = act.filter(t => t.course === name).map(t => {
      const end = Math.max(0, t.off), start = Math.max(0, end - WORKLOAD_DAYS[t.workload] + 1);
      return { t, left: start * LANE_DAY_W, width: (end - start + 1) * LANE_DAY_W - 3 };
    }).sort((a, b) => a.left - b.left);
    if (!blocks.length) return '';

    const rowEnds = [];
    blocks.forEach(b => {
      let r = rowEnds.findIndex(end => b.left >= end + 4);
      if (r < 0) { r = rowEnds.length; rowEnds.push(0); }
      rowEnds[r] = b.left + b.width; b.row = r;
    });
    const height = Math.max(1, rowEnds.length) * 30 + 8;

    return `<div class="lane-row">
      <div class="lane-label" style="min-height:${height}px">
        <span class="course-swatch" style="--c:${COURSES[name]};height:15px;width:3px"></span>
        <span style="min-width:0"><span class="lane-name">${esc(name)}</span>
        <span class="lane-count">${blocks.length} ${blocks.length === 1 ? 'item' : 'items'}</span></span>
      </div>
      <div class="lane-track" style="width:${trackW}px;height:${height}px">
        ${blocks.map(({ t, left, width, row }) => {
          const flag = t.overdue || t.band === 'Critical';
          return `<div class="lane-block${flag ? ' flag' : ''}"
            style="left:${left}px;width:${width}px;top:${6 + row * 30}px;--c:${t.color};--f:${t.overdue ? OVERDUE : 'rgba(224,144,79,.7)'}"
            title="${esc(t.name)} — due ${t.dueLabel} ${t.dueTime}${t.canvas?.assumed_time ? ' (assumed time)' : ''} · ${t.band}">
            <span class="lane-bar" style="--c:${t.overdue ? OVERDUE : t.color}"></span>
            <span class="lane-block-name">${esc(t.name)}</span>
          </div>`;
        }).join('')}
      </div>
    </div>`;
  }).join('');

  return `<div class="lanes">
    <div class="lanes-head"><h5>Course lanes</h5>
      <span class="muted-sm">next 4 weeks · ${fmt(0)} — ${fmt(LANE_SPAN - 1)} — block length is the estimated working window ending on the due date</span>
    </div>
    <div class="lanes-scroll">
      <div class="lane-ticks"><span class="lane-gutter" style="height:16px"></span><div style="display:flex">${ticks}</div></div>
      ${lanes}
      <div class="lane-heat-row"><span class="lane-gutter">Workload</span><div style="display:flex">${heat}</div></div>
    </div>
    <div class="lanes-note">Shading is total estimated hours due that day — darker bands mark clustering. Outlined blocks are overdue or critical.</div>
  </div>`;
}

function viewArchive() {
  const done = all().filter(t => t.status === 'Done');
  return `<div class="view-pad" style="max-width:860px">
    <div class="muted-sm" style="margin-bottom:12px">Completed work, kept out of the active views. Restore anything you marked done by mistake.</div>
    ${done.map(t => `<div class="archive-row">
      <span style="color:#8fd6b4">✓</span>${courseTag(t)}
      <span class="archive-name">${esc(t.name)}</span>
      <span class="muted-sm">${t.dueLabel}${taskTimeTag(t)}</span>
      <button class="btn btn-ghost" data-action="restore" data-id="${t.id}">Restore</button>
    </div>`).join('')}
  </div>`;
}

function canvasDeadlineHtml(deadline) {
  const time = deadline.time.replace(/:00$/, '');
  return `${esc(deadline.date)} ${esc(time)}${assumedTimeTag(deadline.assumed_time ?? (deadline.utc === null))}`;
}

function canvasInboxHtml() {
  const { inboxOpen, inbox } = state.canvas;
  if (!inbox.unread && !inboxOpen) return '';
  return `<section class="card elev-sm panel canvas-inbox" aria-label="Canvas change inbox">
    <div class="canvas-inbox-heading">
      <button type="button" class="btn btn-secondary" data-action="canvas-inbox-toggle"
        aria-expanded="${inboxOpen}" aria-controls="canvas-inbox-items">What changed? · ${inbox.unread} unread</button>
      ${inboxOpen && inbox.unread ? `<button type="button" class="btn btn-ghost"
        data-action="canvas-inbox-all" data-id="${inbox.items[0].id}">Mark all reviewed</button>` : ''}
    </div>
    <div id="canvas-inbox-items" ${inboxOpen ? '' : 'hidden'}>
      ${!inbox.unread ? '<p class="muted-sm">You’re caught up on Canvas changes.</p>' : ''}
      ${inbox.items.map(item => `<div class="canvas-inbox-item">
        <div>
          <strong>${esc(item.title || item.course)}</strong>
          ${item.title ? `<span class="muted-sm"> · ${esc(item.course)}</span>` : ''}
          <div class="muted-sm">${item.kind === 'unmapped'
            ? `Course needs mapping · ${item.assignment_count} ${item.assignment_count === 1 ? 'assignment' : 'assignments'}`
            : item.kind === 'deadline'
              ? `Deadline moved earlier · ${canvasDeadlineHtml(item.previous_deadline)} → ${canvasDeadlineHtml(item.deadline)}`
              : `New assignment · Due ${canvasDeadlineHtml(item.deadline)}`}</div>
        </div>
        <div class="choice-row">
          ${item.kind === 'unmapped' ? '<button type="button" class="btn btn-secondary" data-action="canvas-inbox-map">Map course</button>'
            : item.task_id && state.tasks.some(task => task.id === item.task_id)
              ? `<button type="button" class="btn btn-secondary" data-action="edit" data-id="${item.task_id}">Open task</button>` : ''}
          <button type="button" class="btn btn-ghost" data-action="canvas-inbox-review"
            data-id="${item.id}">Mark reviewed</button>
        </div>
      </div>`).join('')}
      ${inbox.unread > inbox.items.length ? '<p class="muted-sm">Review items to see older changes.</p>' : ''}
    </div>
  </section>`;
}

async function refreshCanvasInbox() {
  state.canvas.inbox = await api('GET', '/canvas/inbox');
}

function canvasHistoryHtml() {
  const { historyOpen, history, historyError } = state.canvas;
  const triggers = { import: 'Import', manual: 'Manual sync', automatic: 'Automatic sync' };
  return `<div style="margin-top:12px">
    <button type="button" class="btn btn-secondary" data-action="canvas-history"
      aria-expanded="${historyOpen}" aria-controls="canvas-history-results">Sync history</button>
    <div id="canvas-history-results" ${historyOpen ? '' : 'hidden'}>
      ${historyError ? `<p class="muted-sm">${esc(historyError)}</p>` : ''}
      ${!history && !historyError ? '<p class="muted-sm">Loading sync history…</p>' : ''}
      ${history?.length === 0 ? '<p class="muted-sm">No syncs recorded yet.</p>' : ''}
      ${(history || []).map(run => `<details style="margin-top:8px">
        <summary>${esc(new Date(run.finished_at).toLocaleString())} · ${esc(triggers[run.trigger] || 'Sync')} ·
          ${run.error ? 'Failed' : `${run.totals.added} added, ${run.totals.updated} updated, ${run.totals.linked} linked`}</summary>
        ${run.error ? `<p>${esc(run.error)}</p>` : `
          <p class="muted-sm">${run.totals.unchanged} unchanged, ${run.totals.skipped} skipped.${run.totals.unmapped ? ' Preview the import to map courses.' : ''}</p>
          ${run.changes.length ? `<ul>${run.changes.map(change => `<li>
            <strong>${esc(change.title)}</strong> <span class="muted-sm">(${esc(change.course)})</span>
            · ${change.kind === 'added' ? 'Added, due' : `Deadline moved from ${canvasDeadlineHtml(change.previous_deadline)} to`}
            ${canvasDeadlineHtml(change.deadline)}
          </li>`).join('')}</ul>` : ''}`}
      </details>`).join('')}
    </div>
  </div>`;
}

async function refreshCanvasHistory() {
  const canvas = state.canvas;
  canvas.historyError = '';
  try {
    canvas.history = await api('GET', '/canvas/history');
  } catch {
    canvas.historyError = 'Could not load Canvas sync history.';
  }
}

async function toggleCanvasHistory() {
  const canvas = state.canvas;
  canvas.historyOpen = !canvas.historyOpen;
  render();
  if (canvas.historyOpen) {
    await refreshCanvasHistory();
    if (state.view === 'settings') renderAfterCanvasRefresh();
  }
}

async function disconnectCanvas() {
  const canvas = state.canvas;
  if (canvas.busy || !window.confirm('Disconnect Canvas? Radar will remove the saved feed link and keep your imported tasks and notes.')) return;
  canvas.busy = true;
  render();
  try {
    canvas.status = await api('DELETE', '/canvas');
    canvas.feed = '';
    canvas.preview = null;
    canvas.mappings = {};
    canvas.links = {};
    canvas.classifications = {};
    canvas.message = 'Canvas disconnected. Your imported tasks are still in Radar.';
    await refreshCanvasInbox().catch(() => {});
  } catch (error) {
    canvas.message = error.message;
  } finally {
    canvas.busy = false;
    scheduleCanvasRefresh();
    render();
  }
}

function canvasUrgencyLabel(dueDate, classification) {
  const { score, band } = enrich({ ...classification, off: toOffset(dueDate), status: 'Not Started' });
  return `Urgency ${score}/100 · ${band}`;
}

function canvasClassificationHtml(item, disabled) {
  const classification = { ...item.suggestion, ...state.canvas.classifications[item.uid] };
  const fields = [
    ['type', 'Type', TYPES],
    ['workload', 'Workload', ['Light', 'Moderate', 'Heavy']],
    ['priority', 'Priority', ['Low', 'Medium', 'High']]
  ];
  return `<div class="canvas-classification" data-canvas-assignment="${esc(item.uid)}" data-canvas-due="${esc(item.due_date)}">
    ${fields.map(([field, label, options]) => `<label>${label}
      <select class="input" data-canvas-field="${field}" ${disabled}>
        ${options.map(option => `<option ${option === classification[field] ? 'selected' : ''}>${option}</option>`).join('')}
      </select>
    </label>`).join('')}
    <span class="muted-sm" data-canvas-urgency aria-live="polite">${canvasUrgencyLabel(item.due_date, classification)}</span>
    ${item.suggestion.type === 'Other' ? '<span class="muted-sm">Review suggested type</span>' : ''}
  </div>`;
}

function canvasSettingsHtml() {
  const { status, preview, mappings, links, busy, message } = state.canvas;
  const disabled = busy ? 'disabled' : '';
  const newCount = preview?.courses.reduce((count, course) => count + course.assignments.length, 0);
  return `<section class="settings-section">
    <h5 class="canvas-heading">Canvas
      <span class="canvas-connection-status ${status?.connected ? 'is-connected' : 'is-disconnected'}">
        ${status?.connected ? 'Connected' : 'Disconnected'}
      </span>
    </h5>
    <p class="muted-sm">${status?.connected
      ? `Last synced ${esc(new Date(status.last_synced_at).toLocaleString())}`
      : 'Copy your Calendar Feed link from the Canvas Calendar sidebar.'}</p>
    <div class="field">
      <label for="canvas-feed">Canvas calendar feed link</label>
      <input id="canvas-feed" class="input" type="password" autocomplete="off"
        placeholder="${status?.connected ? 'Leave blank to use the saved feed' : 'https://your-school.instructure.com/feeds/…'}"
        value="${esc(state.canvas.feed)}" ${disabled}>
    </div>
    <div class="choice-row" style="margin-top:10px">
      <button type="button" class="btn btn-secondary" data-action="canvas-preview" ${disabled}>Preview import</button>
      ${status?.connected ? `<button type="button" class="btn btn-primary" data-action="canvas-sync" ${disabled}>Sync now</button>` : ''}
      ${status?.connected ? `<button type="button" class="btn btn-secondary" data-action="canvas-disconnect" ${disabled}>Disconnect Canvas</button>` : ''}
    </div>
    ${status?.connected ? `<div class="field" style="margin-top:10px">
      <label><input type="checkbox" id="canvas-auto-sync" ${status.auto_sync ? 'checked' : ''} ${disabled}>
        Automatically sync Canvas</label>
      <p class="muted-sm">Refreshes when you open Radar and every 30 minutes while it stays open.</p>
    </div>` : ''}
    <p class="muted-sm" role="status">${esc(message)}</p>
    ${preview?.sync && !preview.edit ? `
      <details style="margin:10px 0">
        <summary>${newCount} new ${newCount === 1 ? 'assignment' : 'assignments'} in your mapped courses</summary>
        ${preview.courses.map(course => `
          <p><strong>${esc(course.label)}</strong></p>
          <ul>${course.assignments.map(item => `<li>
            ${esc(item.title)}
            <span class="muted-sm"> · ${esc(item.suggestion.type)} / ${esc(item.suggestion.workload)} / ${esc(item.suggestion.priority)}</span>
          </li>`).join('')}</ul>
        `).join('')}
      </details>
      <div class="choice-row">
        <button type="button" class="btn btn-primary" data-action="canvas-defaults" ${disabled}>Use defaults</button>
        <button type="button" class="btn btn-secondary" data-action="canvas-override" ${disabled}>Review and override</button>
        <button type="button" class="btn btn-secondary" data-action="canvas-cancel" ${disabled}>Cancel</button>
      </div>` : ''}
    ${preview?.courses.length && (!preview.sync || preview.edit) ? `
      <p class="muted-sm">Deadlines shown in ${esc(preview.timezone)}.</p>
      <p class="muted-sm">Review suggested type, workload, and priority for new tasks.</p>
      ${preview.courses.map(course => `
        <fieldset style="margin:12px 0">
          <legend>${esc(course.label)}</legend>
          ${preview.sync ? '' : `<label>Radar course
            <select class="input" data-canvas-map="${esc(course.id)}" ${disabled}>
              <option value="new" ${mappings[course.id] === 'new' ? 'selected' : ''}>Create course</option>
              <option value="skip" ${mappings[course.id] === 'skip' ? 'selected' : ''}>Skip course</option>
              ${Object.entries(COURSE_IDS).map(([name, id]) =>
                `<option value="${id}" ${mappings[course.id] === id ? 'selected' : ''}>${esc(name)}</option>`).join('')}
            </select>
          </label>`}
          ${mappings[course.id] === 'skip' ? '' : `<ul>
            ${course.assignments.map(item => {
              const matches = preview.sync ? [] : item.matches.filter(match => match.course_id === mappings[course.id]);
              return `<li>
                <a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">${esc(item.title)}</a>
                <span class="muted-sm"> · ${esc(item.due_date)} ${esc(item.due_time)}${assumedTimeTag(item.assumed_time)}
                  · ${esc(item.status)}</span>
                ${matches.length ? `<label>Existing task
                  <select class="input" data-canvas-link="${esc(item.uid)}" ${disabled}>
                    <option value="">Create separate task</option>
                    ${matches.map(match => `<option value="${match.id}" ${links[item.uid] === match.id ? 'selected' : ''}>
                      Link matching task #${match.id}</option>`).join('')}
                  </select></label>` : ''}
                ${item.suggestion && !links[item.uid] ? canvasClassificationHtml(item, disabled) : ''}
              </li>`;
            }).join('')}
          </ul>`}
        </fieldset>`).join('')}
      <button type="button" class="btn btn-primary" data-action="canvas-confirm" ${disabled}>${preview.sync ? 'Confirm sync' : 'Confirm import'}</button>
      ${preview.sync ? `<button type="button" class="btn btn-secondary" data-action="canvas-cancel" ${disabled}>Cancel</button>` : ''}` : ''}
    ${canvasHistoryHtml()}
  </section>`;
}

function scheduleCanvasRefresh(delay = Math.max(0, canvasRefreshDue - Date.now())) {
  clearTimeout(canvasTimer);
  if (state.canvas.status?.auto_sync) {
    canvasTimer = setTimeout(runCanvasRefresh, delay);
  }
}

function canvasRefreshWouldInterrupt() {
  return state.modal || state.courseModal || state.deleteCourseModal
    || state.dragId != null || state.planDrag != null || state.planDropPending
    || document.activeElement?.matches('input, select, textarea, [contenteditable="true"]');
}

function renderAfterCanvasRefresh() {
  if (canvasRefreshWouldInterrupt()) {
    canvasRenderTimer = setTimeout(renderAfterCanvasRefresh, 1000);
  } else {
    render();
  }
}

function runCanvasRefresh() {
  const canvas = state.canvas;
  if (!canvas.status?.auto_sync) return;
  if (Date.now() < canvasRefreshDue) return scheduleCanvasRefresh();
  if (canvas.busy || canvas.preview || canvasRefreshWouldInterrupt()) {
    return scheduleCanvasRefresh(15_000);
  }
  return canvasAction('canvas-sync', true);
}

async function setCanvasAutoSync(enabled) {
  const canvas = state.canvas;
  if (canvas.busy) return;
  canvas.busy = true;
  render();
  try {
    canvas.status = await api('PATCH', '/canvas', { auto_sync: enabled });
    canvas.message = enabled ? 'Automatic Canvas sync is on.' : 'Automatic Canvas sync is off.';
    if (enabled) canvasRefreshDue = 0;
  } catch (error) {
    canvas.message = error.message;
  } finally {
    canvas.busy = false;
    scheduleCanvasRefresh();
    render();
  }
}

async function canvasAction(action, automatic = false) {
  const canvas = state.canvas;
  if (canvas.busy) return;
  const body = {};
  if (automatic) body.automatic = true;
  if (action === 'canvas-sync' && !automatic) body.review_new = true;
  const confirming = action === 'canvas-confirm' || action === 'canvas-defaults';
  if ((action === 'canvas-preview' || (confirming && !canvas.preview.sync)) && canvas.feed.trim()) {
    body.feed_url = canvas.feed.trim();
  }
  if (confirming) {
    body.snapshot = canvas.preview.snapshot;
    if (!canvas.preview.sync) {
      body.mappings = canvas.mappings;
      body.links = canvas.links;
    }
    if (action === 'canvas-confirm') body.classifications = canvas.classifications;
  }
  canvas.busy = true;
  canvas.message = action === 'canvas-preview' ? 'Reading Canvas calendar…'
    : automatic ? 'Refreshing Canvas automatically…' : 'Syncing Canvas…';
  if (!confirming) canvas.preview = null;
  if (!automatic || state.view === 'settings') render();
  try {
    if (action === 'canvas-preview') {
      canvas.preview = await api('POST', '/canvas/preview', body);
      canvas.mappings = Object.fromEntries(canvas.preview.courses.map(course => [course.id, course.mapping]));
      canvas.links = {};
      canvas.classifications = {};
      canvas.message = canvas.preview.courses.length ? 'Review the courses below.' : 'No assignments found in this feed.';
    } else {
      const result = await api('POST', '/canvas/sync', body);
      if (result.review) {
        canvas.preview = { ...result.review, timezone: result.timezone, sync: true };
        canvas.classifications = {};
        canvas.mappings = {};
        canvas.links = {};
        canvas.message = 'Choose how to classify new assignments.';
        return;
      }
      canvas.status = result;
      if (result.paused) {
        canvas.message = 'Automatic Canvas sync is off.';
        return;
      }
      if (!automatic) {
        canvas.feed = '';
        canvas.preview = null;
      }
      canvas.message = `${result.added} added, ${result.updated} updated, ${result.linked} linked, ${result.unchanged} unchanged, ${result.skipped} skipped.`;
      if (result.unmapped) canvas.message += ' Preview the import to map new or removed courses.';
      try {
        await Promise.all([refreshCourses(), refreshTasks(), refreshCanvasInbox()]);
      } catch {
        canvas.message += ' Reload Radar to refresh the tracker.';
      }
    }
  } catch (error) {
    canvas.message = automatic ? `Automatic sync failed. ${error.message}` : error.message;
  } finally {
    if (action !== 'canvas-preview' && canvas.historyOpen) await refreshCanvasHistory();
    canvas.busy = false;
    if (action !== 'canvas-preview') {
      canvasRefreshDue = Date.now() + CANVAS_REFRESH_MS;
      scheduleCanvasRefresh();
    }
    if (automatic) renderAfterCanvasRefresh();
    else render();
  }
}

function viewSettings() {
  const feedUrl = `${location.origin}/export.ics`;
  const reminderOptions = REMINDERS.filter(r => r !== 'No reminder');

  return `<div class="view-pad">
    ${canvasSettingsHtml()}
    <hr class="hr">
    <section class="settings-section">
      <h5>Calendar export</h5>
      <p class="muted-sm">A read-only iCal feed of every active task. Due date and time become the event; notes and weight travel in the description.</p>
      <div style="display:flex;gap:8px;margin-top:10px">
        <input class="input" id="ics-url" readonly value="${esc(feedUrl)}" style="flex:1;color:color-mix(in srgb,var(--color-text) 70%,transparent)">
        <button type="button" class="btn btn-secondary" data-action="copy-ics">Copy</button>
        <a class="btn btn-primary" href="/export.ics" download="coursework.ics">Download .ics</a>
      </div>
      <p class="muted-sm" style="margin-top:14px">Or export every task — including completed ones — as a spreadsheet-friendly file.</p>
      <div style="margin-top:8px">
        <a class="btn btn-secondary" href="/export.csv" download="coursework.csv">Download .csv</a>
      </div>
    </section>

    <hr class="hr">

    <section class="settings-section">
      <h5>Default reminder lead time</h5>
      <div class="choice-row" style="max-width:480px;margin-top:10px">
        ${reminderOptions.map(r => `<button type="button" class="choice" data-action="set-default-reminder"
          data-value="${r}" aria-pressed="${state.settings.default_reminder === r}">${r}</button>`).join('')}
      </div>
    </section>

    <hr class="hr">

    <section class="settings-section">
      <h5>Urgency weighting</h5>
      <p class="muted-sm">Urgency is computed, not set. Due proximity carries the most weight, then estimated workload, then your priority and the item's share of the grade — which is why a low-priority paper due tomorrow can outrank a high-priority midterm next week.</p>
    </section>

    <hr class="hr">

    <section class="settings-section">
      <h5>Delete a course</h5>
      <p class="muted-sm">Removing a course also removes every task under it. This can't be undone.</p>
      <button type="button" class="btn btn-danger" style="margin-top:10px" data-action="open-delete-course">Delete a course</button>
    </section>
  </div>`;
}

/* ── add / edit dialog ───────────────────────────────────── */

function blankForm() {
  return { name: '', course: Object.keys(COURSES)[0] || '', type: 'Homework', date: toISO(2), time: '23:59',
           priority: 'Medium', workload: 'Moderate', weight: '', status: 'Not Started', workBlocks: [],
           reminder: state.settings.default_reminder, recurring: false, notes: '', subtasks: [] };
}

function renderModal() {
  const root = document.getElementById('modal-root');
  if (state.modal) { root.innerHTML = taskDialogHtml(); return; }
  if (state.courseModal) { root.innerHTML = courseDialogHtml(); return; }
  if (state.deleteCourseModal) { root.innerHTML = deleteCourseDialogHtml(); return; }
  root.innerHTML = '';
}

function newWorkBlock(workload) {
  const day = state.view === 'timeline' && state.timelineView === 'plan' ? Math.floor(state.planPosition) : 0;
  return { work_date: toISO(day), work_minutes: WORKLOAD_HOURS[workload] * 60 };
}

function workPlanHtml(form) {
  return `<section class="task-work-plan" aria-label="Work plan">
    <div class="work-plan-heading">
      <div class="group-kicker">Work plan</div>
      <button type="button" class="btn btn-secondary" data-action="plan-add-block">Add work block</button>
    </div>
    ${form.workBlocks.length ? form.workBlocks.map((block, index) => `<fieldset class="work-plan-block">
      <legend>Work block ${index + 1}</legend>
      <div class="form-grid">
        <div class="field"><label for="work-date-${index}">Work date</label>
          <input id="work-date-${index}" class="input" type="date" data-work-index="${index}"
            data-work-field="work_date" value="${esc(block.work_date)}"></div>
        <div class="field"><label for="work-minutes-${index}">Planned minutes</label>
          <input id="work-minutes-${index}" class="input" type="number" min="1" max="1440" step="1"
            data-work-index="${index}" data-work-field="work_minutes" value="${esc(block.work_minutes)}">
          <div class="choice-row">${[30, 60, 120].map(minutes => `<button type="button" class="choice"
            data-action="plan-duration" data-index="${index}" data-value="${minutes}"
            aria-pressed="${Number(block.work_minutes) === minutes}">${plannedDuration(minutes)}</button>`).join('')}</div>
        </div>
      </div>
      <button type="button" class="btn btn-ghost" data-action="plan-remove-block" data-index="${index}">Remove work block</button>
    </fieldset>`).join('') : '<p class="muted-sm">No work blocks scheduled.</p>'}
  </section>`;
}

function renderWorkPlan(focusId) {
  const scroll = document.querySelector('.task-dialog .dialog-scroll')?.scrollTop || 0;
  renderModal();
  document.querySelector('.task-dialog .dialog-scroll').scrollTop = scroll;
  if (focusId) document.getElementById(focusId)?.focus();
}

function taskDialogHtml() {
  const f = state.form;
  const preview = enrich({ ...f, off: toOffset(f.date), weight: +f.weight || null, subtasks: f.subtasks });
  const sel = (name, opts, value) => `<select class="input" data-form="${name}">${opts.map(o => `<option${o === value ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  const choices = (name, opts) => `<div class="choice-row">${opts.map(o =>
    `<button type="button" class="choice" data-choice="${name}" data-value="${o}" aria-pressed="${f[name] === o}">${o}</button>`).join('')}</div>`;

  return `<div class="dialog-backdrop" data-action="close-modal">
    <div class="dialog elev-lg task-dialog" data-stop>
      <div class="dialog-head">
        <span class="dialog-title">${state.editingId ? 'Edit task' : 'New task'}</span>
        <button class="btn btn-icon" data-action="close-modal" style="margin-left:auto">✕</button>
      </div>
      <div class="dialog-scroll">
        ${f.canvas ? `<div class="field">
          <a href="${esc(f.canvas.url)}" target="_blank" rel="noopener noreferrer">Open in Canvas</a>
          <p class="muted-sm">Canvas manages the title, course, and due ${f.canvas.date_only ? 'date' : 'date and time'}.</p>
          ${f.canvas.description ? `<details><summary>Canvas instructions</summary>
            <div style="white-space:pre-wrap">${esc(f.canvas.description)}</div></details>` : ''}
        </div>` : ''}
        <div class="group-kicker">Basics</div>
        <div class="form-grid">
          <div class="field span-2"><label>Assignment name</label>
            <input class="input" data-form="name" value="${esc(f.name)}" placeholder="Problem Set 6" ${f.canvas ? 'readonly' : ''}></div>
          <div class="field"><label>Course</label>${f.canvas ? `<span>${esc(f.course)}</span>` : sel('course', Object.keys(COURSES), f.course)}</div>
          <div class="field"><label>Type</label>${sel('type', TYPES, f.type)}</div>
          <div class="field"><label>Due date</label><input class="input" type="date" data-form="date" value="${f.date}" ${f.canvas ? 'readonly' : ''}></div>
          <div class="field"><label for="task-due-time">Due time</label><input id="task-due-time" class="input" type="time"
            data-form="time" value="${f.time}" ${f.canvas && !f.canvas.date_only ? 'readonly' : ''} ${f.canvas?.assumed_time ? 'aria-describedby="due-time-assumption"' : ''}>
            ${f.canvas?.assumed_time ? `<small id="due-time-assumption" class="muted-sm">
              ${taskTimeTag(f, false)} Canvas provided a date only. Edit the time or confirm it, then save.
            </small>
            <label class="confirm-due-time">
              <input type="checkbox" data-form="confirmDueTime" ${f.confirmDueTime ? 'checked' : ''}>
              Confirm this due time
            </label>` : f.canvas?.date_only ? '<small class="muted-sm">Due time set by you.</small>' : ''}
          </div>
        </div>
        <hr class="hr">
        ${workPlanHtml(f)}
        <hr class="hr">
        <div class="group-kicker">Details</div>
        <div class="form-grid">
          <div class="field"><label>Priority</label>${choices('priority', ['Low', 'Medium', 'High'])}</div>
          <div class="field"><label>Estimated workload</label>${choices('workload', ['Light', 'Moderate', 'Heavy'])}</div>
          <div class="field"><label>Weight (% of grade)</label><input class="input" data-form="weight" value="${esc(f.weight)}" placeholder="15"></div>
          <div class="field"><label>Status</label>${sel('status', STATUSES, f.status)}</div>
          <div class="field"><label>Reminder lead time</label>${sel('reminder', REMINDERS, f.reminder)}</div>
          <div class="field"><label>Repeat</label>
            <label class="radio" style="min-height:36px"><input type="checkbox" data-form="recurring"${f.recurring ? ' checked' : ''} ${f.canvas ? 'disabled' : ''}>
              <span class="dot" style="border-radius:4px"></span><span>Weekly</span></label></div>
          <div class="field span-2"><label>Notes — links welcome</label>
            <textarea class="input" data-form="notes" placeholder="Rubric, readings, submission link…" style="min-height:64px">${esc(f.notes)}</textarea></div>
          <div class="field span-2"><label>Subtasks</label>
            <div style="display:flex;flex-direction:column;gap:5px">
              ${f.subtasks.map((s, i) => `<label class="subtask${s.done ? ' done' : ''}">
                <input type="checkbox" data-subtask="${i}"${s.done ? ' checked' : ''}>
                <span class="dot" style="border-radius:4px"></span><span>${esc(s.text)}</span></label>`).join('')}
              <input class="input" id="subtask-draft" placeholder="Add a subtask, press ⏎" style="font-size:13px">
            </div></div>
        </div>
      </div>
      <div class="dialog-foot">
        ${bandTag(preview)}
        <span class="muted-sm">Urgency ${preview.score}/100 — computed from due date, priority and workload.</span>
        <button class="btn btn-secondary" data-action="close-modal" style="margin-left:auto">Cancel</button>
        <button class="btn btn-primary" data-action="save-task">${state.editingId ? 'Save changes' : 'Add task'}</button>
      </div>
    </div></div>`;
}

function courseDialogHtml() {
  const f = state.courseForm;
  const editing = !!f.id;
  return `<div class="dialog-backdrop" data-action="close-course-modal">
    <div class="dialog elev-lg" data-stop style="width:min(360px,100%)">
      <span class="dialog-title">${editing ? 'Edit course' : 'Add course'}</span>
      <div class="field">
        <label>Course name</label>
        <input class="input" id="course-name-input" data-course-form="name" value="${esc(f.name)}" placeholder="e.g. CS 251">
      </div>
      <div class="field">
        <label>Color</label>
        <div class="swatch-row">
          ${COURSE_SWATCHES.map(c => `<button type="button" class="swatch" data-swatch="${c}" style="--c:${c}" aria-pressed="${f.color === c}" title="${c}"></button>`).join('')}
        </div>
      </div>
      <div class="dialog-actions">
        <button class="btn btn-secondary" data-action="close-course-modal">Cancel</button>
        <button class="btn btn-primary" data-action="save-course">${editing ? 'Save changes' : 'Add course'}</button>
      </div>
    </div></div>`;
}

async function saveCourse() {
  await withErrorAlert(async () => {
    const name = (state.courseForm.name || '').trim();
    if (!name) { alert('Course name is required.'); return; }
    const id = state.courseForm.id;
    if (id) {
      await api('PATCH', `/courses/${id}`, { name, color: state.courseForm.color });
    } else {
      await api('POST', '/courses', { name, color: state.courseForm.color });
    }
    state.courseModal = false; state.courseForm = null;
    await refreshCourses();
    render();
  });
}

function deleteCourseDialogHtml() {
  const names = Object.keys(COURSES);
  const selected = state.deleteCourseForm.name;
  const taskCount = state.tasks.filter(t => t.course === selected).length;

  if (!names.length) {
    return `<div class="dialog-backdrop" data-action="close-delete-course-modal">
      <div class="dialog elev-lg" data-stop style="width:min(360px,100%)">
        <span class="dialog-title">Delete a course</span>
        <p class="muted-sm">There are no courses to delete.</p>
        <div class="dialog-actions">
          <button class="btn btn-secondary" data-action="close-delete-course-modal">Close</button>
        </div>
      </div></div>`;
  }

  return `<div class="dialog-backdrop" data-action="close-delete-course-modal">
    <div class="dialog elev-lg" data-stop style="width:min(380px,100%)">
      <span class="dialog-title">Delete a course</span>
      <div class="field">
        <label>Course</label>
        <select class="input" id="delete-course-select" data-delete-course-form="name">
          ${names.map(name => `<option${name === selected ? ' selected' : ''}>${esc(name)}</option>`).join('')}
        </select>
      </div>
      <p class="muted-sm">This deletes <strong>${esc(selected)}</strong> and its ${taskCount} task${taskCount === 1 ? '' : 's'}. This can't be undone.</p>
      <div class="dialog-actions">
        <button class="btn btn-secondary" data-action="close-delete-course-modal">Cancel</button>
        <button class="btn btn-danger" data-action="confirm-delete-course">Delete course</button>
      </div>
    </div></div>`;
}

async function confirmDeleteCourse() {
  await withErrorAlert(async () => {
    const name = state.deleteCourseForm.name;
    const courseId = COURSE_IDS[name];
    if (!courseId) return;
    await api('DELETE', `/courses/${courseId}`);
    state.deleteCourseModal = false; state.deleteCourseForm = null;
    await Promise.all([refreshCourses(), refreshTasks()]);
    render();
  });
}

async function saveTask() {
  await withErrorAlert(async () => {
    const f = state.form;
    const payload = {
      course_id: COURSE_IDS[f.course],
      name: f.name || 'Untitled task',
      type: f.type,
      due_date: f.date,
      due_time: f.time,
      priority: f.priority,
      workload: f.workload,
      weight: f.weight === '' ? null : +f.weight,
      status: f.status,
      notes: f.notes,
      recurring: f.recurring,
      reminder: f.reminder
    };
    if (f.workPlanChanged) {
      payload.work_blocks = f.workBlocks.map(block => ({ ...block, work_minutes: Number(block.work_minutes) }));
    }

    if (state.editingId) {
      if (f.canvas) {
        for (const field of ['course_id', 'name', 'due_date', 'due_time', 'recurring']) delete payload[field];
        if (f.canvas.date_only && (f.confirmDueTime || f.time !== f.originalDueTime)) {
          payload.due_time = f.time;
        }
      }
      await api('PATCH', `/tasks/${state.editingId}`, payload);
      /* Subtasks have no bulk-update endpoint: toggle/rename existing ones
       * by id, and create any the user added in this edit session. */
      for (const s of f.subtasks) {
        if (s.id) await api('PATCH', `/tasks/${state.editingId}/subtasks/${s.id}`, { done: s.done, text: s.text });
        else if (s.text.trim()) await api('POST', `/tasks/${state.editingId}/subtasks`, { text: s.text });
      }
    } else {
      payload.subtasks = f.subtasks.map(s => ({ text: s.text, done: s.done }));
      await api('POST', '/tasks', payload);
    }

    state.modal = false; state.editingId = null;
    await refreshTasks();
    render();
  });
}

/* ── quick add (natural language) ────────────────────────── */

function parseQuick(q) {
  if (!q.trim()) return null;
  let rest = ' ' + q + ' ';
  const out = { course: null, name: null, date: null, time: null, workload: null, priority: null };

  const cm = rest.match(/\b([A-Za-z]{2,4})\s?(\d{3})\b/);
  if (cm) {
    const typedCourse = cm[0].toLowerCase();
    const normalizedCourse = typedCourse.replace(/\s/g, '');
    const key = Object.keys(COURSES).find(name => name.toLowerCase() === typedCourse)
      || Object.keys(COURSES).find(name => name.toLowerCase().replace(/\s/g, '') === normalizedCourse);
    if (key) out.course = key;
    rest = rest.replace(cm[0], ' ');
  }

  const wm = rest.match(/\b(heavy|moderate|light)\s*(workload)?\b/i);
  if (wm) { out.workload = cap(wm[1]); rest = rest.replace(wm[0], ' '); }

  const pm = rest.match(/\b(high|medium|low)\s*(priority)?\b/i);
  if (pm) { out.priority = cap(pm[1]); rest = rest.replace(pm[0], ' '); }

  const tm = rest.match(/\b(\d{1,2})(?::(\d{2}))?\s?(am|pm)\b/i);
  if (tm) { let h = +tm[1] % 12; if (/pm/i.test(tm[3])) h += 12; out.time = `${String(h).padStart(2, '0')}:${tm[2] || '00'}`; rest = rest.replace(tm[0], ' '); }

  const MONTHS = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
  const mdm = rest.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/i);
  if (mdm) {
    const t0 = today();
    const month = MONTHS.indexOf(mdm[1].toLowerCase());
    let target = new Date(t0.getFullYear(), month, +mdm[2]);
    if (target < t0) target = new Date(t0.getFullYear() + 1, month, +mdm[2]);
    out.date = Math.round((target - t0) / 86400000);
    rest = rest.replace(mdm[0], ' ');
  } else {
    const days = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    const dm = rest.match(/\b(today|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i);
    if (dm) {
      const w = dm[1].toLowerCase();
      out.date = w === 'today' ? 0 : w === 'tomorrow' ? 1 : ((days.indexOf(w) - today().getDay() + 7) % 7 || 7);
      rest = rest.replace(dm[0], ' ');
    }
  }
  rest = rest.replace(/\bdue\b/i, ' ').replace(/\s+/g, ' ').trim();
  out.name = rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : null;
  return out;
}
const cap = s => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

function renderParseBar() {
  const bar = document.getElementById('parse-bar');
  const p = parseQuick(state.quick);
  if (!p) { bar.hidden = true; bar.innerHTML = ''; return; }
  bar.hidden = false;
  const chips = [
    ['Course', p.course || 'Personal'], ['Assignment', p.name || '—'],
    ['Due', `${p.date == null ? 'in 2 days' : fmt(p.date)} ${time12(p.time || '23:59')}`],
    ['Workload', p.workload || 'Moderate'], ['Priority', p.priority || 'Medium']
  ];
  bar.innerHTML = `<span class="parse-kicker">Parsed</span>
    <div class="parse-chips">${chips.map(([l, v]) => `<span class="chip"><b>${l}</b> ${esc(v)}</span>`).join('')}</div>
    <button class="btn btn-secondary" data-action="quick-clear">Discard</button>
    <button class="btn btn-primary" data-action="quick-confirm">Confirm ⏎</button>
    <button class="btn btn-ghost" data-action="quick-to-form">Edit in form</button>`;
}

function commitQuick() {
  const p = parseQuick(state.quick);
  if (!p) return;
  const courseName = p.course || 'Personal';
  const courseId = COURSE_IDS[courseName];
  if (!courseId) { alert(`No course named "${courseName}" yet — add it first.`); return; }

  withErrorAlert(async () => {
    await api('POST', '/tasks', {
      course_id: courseId,
      name: p.name || 'Untitled task',
      type: 'Homework',
      due_date: toISO(p.date == null ? 2 : p.date),
      due_time: p.time || '23:59',
      priority: p.priority || 'Medium',
      workload: p.workload || 'Moderate',
      status: 'Not Started'
    });
    state.quick = '';
    document.getElementById('quick').value = '';
    await refreshTasks();
    render();
  });
}

/* ── shell render ────────────────────────────────────────── */

const NAV = [['dashboard', 'Dashboard', '▤'], ['table', 'Table', '≡'], ['kanban', 'Kanban', '▦'], ['timeline', 'Timeline', '◷'], ['settings', 'Settings', '⚙']];
const TITLES = {
  dashboard: ['Dashboard', 'Overview'],
  table:     ['Table', 'Every active item, sortable and filterable'],
  kanban:    ['Kanban', 'Drag a card between columns to change its status'],
  timeline:  ['Timeline', 'Deadlines against the calendar'],
  archive:   ['Archive', 'Completed and cleared'],
  settings:  ['Settings', 'Calendar export, defaults, and course management']
};

function render() {
  clearTimeout(canvasRenderTimer);
  const od = overdues();

  document.getElementById('nav').innerHTML = NAV.map(([v, label, icon]) => `
    <button type="button" class="nav-item" data-action="view" data-view="${v}" aria-current="${state.view === v}">
      <span class="nav-icon">${icon}</span><span class="nav-label">${label}</span>
      ${v === 'table' && od.length ? `<span class="nav-badge" style="--c-over:${OVERDUE}">${od.length}</span>` : ''}
    </button>`).join('');

  document.getElementById('course-legend').innerHTML = Object.keys(COURSES).map(name => `
    <div class="course-item-row">
      <button type="button" class="course-edit-btn" data-action="edit-course" data-course="${esc(name)}"
        title="Edit course" aria-label="Edit ${esc(name)}">✎</button>
      <button type="button" class="nav-item course-item" data-action="filter-course" data-course="${esc(name)}"
        aria-pressed="${state.filters.Course === name}">
        <span class="course-swatch" style="--c:${COURSES[name]}"></span>
        <span class="nav-label">${esc(name)}</span>
        <span class="muted-sm">${active().filter(t => t.course === name).length}</span>
      </button>
    </div>`).join('');

  const archiveBtn = document.getElementById('archive-btn');
  archiveBtn.setAttribute('aria-current', state.view === 'archive');
  document.getElementById('archive-count').textContent = all().filter(t => t.status === 'Done').length;

  const [title, sub] = TITLES[state.view];
  document.getElementById('view-title').textContent = title;
  document.getElementById('view-sub').textContent = sub;

  document.getElementById('view-root').innerHTML =
    state.view === 'dashboard' ? viewDashboard() :
    state.view === 'table'     ? viewTable() :
    state.view === 'kanban'    ? viewKanban() :
    state.view === 'timeline'  ? viewTimeline() :
    state.view === 'settings'  ? viewSettings() : viewArchive();

  mountPlanScroller();
  renderParseBar();
  renderModal();
}

/* ── events (delegated) ──────────────────────────────────── */

document.addEventListener('click', e => {
  const el = e.target.closest('[data-action], [data-sort]');
  if (!el) return;
  const id = +el.dataset.id;

  if (el.dataset.sort) {
    const k = el.dataset.sort;
    state.sortDir = state.sortKey === k ? -state.sortDir : 1;
    state.sortKey = k;
    return render();
  }

  switch (el.dataset.action) {
    case 'open-weekly-plan':
      state.view = 'timeline';
      state.timelineView = 'plan';
      state.planPosition = 0;
      return render();
    case 'plan-week':
      state.planPosition = Math.floor(state.planPosition) + Number(el.dataset.offset) * 7;
      return render();
    case 'plan-current':
      state.planPosition = 0;
      return render();
    case 'plan-duration':
      state.form.workBlocks[Number(el.dataset.index)].work_minutes = Number(el.dataset.value);
      state.form.workPlanChanged = true;
      return renderWorkPlan(`work-minutes-${el.dataset.index}`);
    case 'plan-add-block': {
      const index = state.form.workBlocks.push(newWorkBlock(state.form.workload)) - 1;
      state.form.workPlanChanged = true;
      return renderWorkPlan(`work-date-${index}`);
    }
    case 'plan-remove-block':
      state.form.workBlocks.splice(Number(el.dataset.index), 1);
      state.form.workPlanChanged = true;
      return renderWorkPlan();
    case 'canvas-inbox-toggle':
      state.canvas.inboxOpen = !state.canvas.inboxOpen;
      return render();
    case 'canvas-inbox-map':
      if (state.canvas.busy) return;
      state.view = 'settings';
      state.canvas.feed = '';
      return canvasAction('canvas-preview');
    case 'canvas-inbox-review':
    case 'canvas-inbox-all':
      return withErrorAlert(async () => {
        if (el.dataset.action === 'canvas-inbox-all') {
          await api('POST', '/canvas/inbox/review-all', { through_id: id });
        } else {
          await api('PATCH', `/canvas/inbox/${id}`);
        }
        await refreshCanvasInbox();
        render();
      });
    case 'canvas-override':
      state.canvas.preview.edit = true;
      return render();
    case 'canvas-cancel':
      state.canvas.preview = null;
      state.canvas.message = 'Sync canceled.';
      return render();
    case 'canvas-history': return toggleCanvasHistory();
    case 'canvas-disconnect': return disconnectCanvas();
    case 'canvas-preview':
    case 'canvas-defaults':
    case 'canvas-confirm':
    case 'canvas-sync':
      return canvasAction(el.dataset.action);
    case 'view': state.view = el.dataset.view; return render();
    case 'filter-course': {
      const c = el.dataset.course;
      state.filters.Course = state.filters.Course === c ? 'All' : c;
      /* Table/Kanban/Timeline already show a filtered task list in place;
       * any other view (dashboard, settings, archive) has nowhere to show
       * the filter, so jump to Table. */
      if (!['table', 'kanban', 'timeline'].includes(state.view)) state.view = 'table';
      return render();
    }
    case 'reset-filters':
      state.filters = { Course: 'All', Type: 'All', Priority: 'All', Status: 'All', Urgency: 'All', search: '', dueSoon: false };
      return render();
    case 'filter-overdue': state.filters.Urgency = 'Overdue'; return render();
    case 'filter-due-soon': state.filters.dueSoon = !state.filters.dueSoon; return render();
    case 'toggle-done': {
      const t = state.tasks.find(x => x.id === id);
      if (!t) return;
      return withErrorAlert(async () => {
        await api('PATCH', `/tasks/${id}`, { status: t.status === 'Done' ? 'In Progress' : 'Done' });
        await refreshTasks();
        render();
      });
    }
    case 'delete':
      return withErrorAlert(async () => {
        await api('DELETE', `/tasks/${id}`);
        await refreshTasks();
        render();
      });
    case 'restore':
      return withErrorAlert(async () => {
        await api('PATCH', `/tasks/${id}`, { status: 'In Progress' });
        await refreshTasks();
        render();
      });
    case 'plan-task':
    case 'review-due-time':
    case 'edit': {
      const t = state.tasks.find(x => x.id === id);
      if (!t) return;
      const planning = el.dataset.action === 'plan-task';
      const workBlocks = t.workBlocks.map(block => ({ ...block }));
      const makeFirstBlock = planning && !workBlocks.length;
      if (makeFirstBlock) workBlocks.push(newWorkBlock(t.workload));
      state.modal = true; state.editingId = id;
      state.form = { name: t.name, course: t.course, type: t.type, date: t.dueDate, time: t.time,
                     priority: t.priority, workload: t.workload, weight: t.weight == null ? '' : String(t.weight),
                     status: t.status, reminder: t.reminder, recurring: t.recurring, notes: t.notes, canvas: t.canvas,
                     originalDueTime: t.time, confirmDueTime: false,
                     workBlocks, workPlanChanged: makeFirstBlock,
                     subtasks: t.subtasks.map(s => ({ ...s })) };
      renderModal();
      if (planning) {
        const index = workBlocks.findIndex(block => block.id === Number(el.dataset.blockId));
        document.getElementById(`work-date-${Math.max(0, index)}`)?.focus();
      }
      if (el.dataset.action === 'review-due-time') document.getElementById('task-due-time').focus();
      return;
    }
    case 'add-task':
      state.modal = true; state.editingId = null; state.form = blankForm();
      return renderModal();
    case 'add-course':
      state.courseModal = true;
      state.courseForm = { id: null, name: '', color: COURSE_SWATCHES[Object.keys(COURSES).length % COURSE_SWATCHES.length] };
      renderModal();
      return document.getElementById('course-name-input').focus();
    case 'edit-course': {
      const name = el.dataset.course;
      state.courseModal = true;
      state.courseForm = { id: COURSE_IDS[name], name, color: COURSES[name] };
      renderModal();
      return document.getElementById('course-name-input').focus();
    }
    case 'close-course-modal':
      if (el.classList.contains('dialog-backdrop') && e.target.closest('[data-stop]')) return;
      state.courseModal = false; state.courseForm = null; return renderModal();
    case 'save-course': return saveCourse();
    case 'set-default-reminder':
      return withErrorAlert(async () => {
        await api('PATCH', '/settings', { default_reminder: el.dataset.value });
        await refreshSettings();
        render();
      });
    case 'copy-ics':
      return withErrorAlert(async () => {
        const url = document.getElementById('ics-url').value;
        await navigator.clipboard.writeText(url);
      });
    case 'open-delete-course':
      state.deleteCourseModal = true;
      state.deleteCourseForm = { name: Object.keys(COURSES)[0] || '' };
      return renderModal();
    case 'close-delete-course-modal':
      if (el.classList.contains('dialog-backdrop') && e.target.closest('[data-stop]')) return;
      state.deleteCourseModal = false; state.deleteCourseForm = null; return renderModal();
    case 'confirm-delete-course': return confirmDeleteCourse();
    case 'close-modal':
      /* `el` only resolves to the backdrop when the click target has no
       * data-action of its own (Cancel/✕ resolve to themselves and always
       * close). A backdrop-resolved click still inside the dialog's
       * data-stop wrapper is a click on inert dialog content — ignore it. */
      if (el.classList.contains('dialog-backdrop') && e.target.closest('[data-stop]')) return;
      state.modal = false; return renderModal();
    case 'save-task': return saveTask();
    case 'quick-clear':
      state.quick = ''; document.getElementById('quick').value = ''; return renderParseBar();
    case 'quick-confirm': return commitQuick();
    case 'quick-to-form': {
      const p = parseQuick(state.quick) || {};
      state.modal = true; state.editingId = null;
      state.form = Object.assign(blankForm(), {
        name: p.name || '', course: p.course || 'Personal', date: toISO(p.date == null ? 2 : p.date),
        time: p.time || '23:59', workload: p.workload || 'Moderate', priority: p.priority || 'Medium' });
      state.quick = ''; document.getElementById('quick').value = '';
      renderParseBar(); return renderModal();
    }
  }
});

document.addEventListener('change', e => {
  const t = e.target;
  if (t.id === 'canvas-auto-sync') return setCanvasAutoSync(t.checked);
  if (t.dataset.canvasMap) {
    const id = t.dataset.canvasMap;
    state.canvas.mappings[id] = /^\d+$/.test(t.value) ? Number(t.value) : t.value;
    for (const item of state.canvas.preview.courses.find(course => course.id === id).assignments) {
      delete state.canvas.links[item.uid];
    }
    return render();
  }
  if (t.dataset.canvasLink) {
    if (t.value) state.canvas.links[t.dataset.canvasLink] = Number(t.value);
    else delete state.canvas.links[t.dataset.canvasLink];
    return render();
  }
  if (t.dataset.canvasField) {
    const row = t.closest('[data-canvas-assignment]');
    const uid = row.dataset.canvasAssignment;
    const selected = Object.fromEntries(Array.from(row.querySelectorAll('[data-canvas-field]'),
      select => [select.dataset.canvasField, select.value]));
    state.canvas.classifications[uid] = selected;
    row.querySelector('[data-canvas-urgency]').textContent = canvasUrgencyLabel(row.dataset.canvasDue, selected);
    return;
  }
  if (t.dataset.filter) { state.filters[t.dataset.filter] = t.value; return render(); }
  if (t.name === 'tlmode') { state.tlMode = t.value; return render(); }
  if (t.name === 'timeline-view') { state.timelineView = t.value; return render(); }
  if (t.dataset.statusSelect) {
    const id = +t.dataset.statusSelect;
    return withErrorAlert(async () => {
      await api('PATCH', `/tasks/${id}`, { status: t.value });
      await refreshTasks();
      render();
    });
  }
  if (t.dataset.subtask != null) {
    const i = +t.dataset.subtask;
    state.form.subtasks[i].done = t.checked;
    return renderModal();
  }
  if (t.dataset.form) {
    state.form[t.dataset.form] = t.type === 'checkbox' ? t.checked : t.value;
    if (t.dataset.form === 'time' && state.form.canvas?.date_only) return;
    if (['date', 'time', 'priority', 'workload'].includes(t.dataset.form)) renderModal();
  }
  if (t.dataset.courseForm) { state.courseForm[t.dataset.courseForm] = t.value; }
  if (t.dataset.deleteCourseForm) { state.deleteCourseForm[t.dataset.deleteCourseForm] = t.value; return renderModal(); }
});

document.addEventListener('input', e => {
  if (e.target.dataset.workField) {
    state.form.workBlocks[Number(e.target.dataset.workIndex)][e.target.dataset.workField] = e.target.value;
    state.form.workPlanChanged = true;
    if (e.target.dataset.workField === 'work_minutes') {
      for (const option of e.target.closest('.field').querySelectorAll('[data-action="plan-duration"]')) {
        option.setAttribute('aria-pressed', option.dataset.value === e.target.value);
      }
    }
    return;
  }
  if (e.target.id === 'canvas-feed') {
    state.canvas.feed = e.target.value;
    if (state.canvas.preview) {
      state.canvas.preview = null;
      state.canvas.message = 'Preview the new feed link before importing.';
      const input = e.target;
      render();
      const replacement = document.getElementById(input.id);
      replacement.focus();
      replacement.setSelectionRange(input.selectionStart, input.selectionEnd);
    }
    return;
  }
  if (e.target.id === 'quick') { state.quick = e.target.value; renderParseBar(); }
  if (e.target.id === 'search-input') {
    state.filters.search = e.target.value;
    const pos = e.target.selectionStart;
    requestAnimationFrame(() => {
      render();
      const el = document.getElementById('search-input');
      if (el) { el.focus(); el.setSelectionRange(pos, pos); }
    });
  }
});

document.addEventListener('keydown', e => {
  if (e.target.id === 'quick') {
    if (e.key === 'Enter') commitQuick();
    if (e.key === 'Escape') { state.quick = ''; e.target.value = ''; renderParseBar(); }
  }
  if (e.target.id === 'subtask-draft' && e.key === 'Enter' && e.target.value.trim()) {
    state.form.subtasks.push({ text: e.target.value.trim(), done: false });
    renderModal();
  }
  if (e.target.id === 'course-name-input' && e.key === 'Enter') saveCourse();
  if (e.key === 'Escape' && state.modal) { state.modal = false; renderModal(); }
  if (e.key === 'Escape' && state.courseModal) { state.courseModal = false; state.courseForm = null; renderModal(); }
  if (e.key === 'Escape' && state.deleteCourseModal) { state.deleteCourseModal = false; state.deleteCourseForm = null; renderModal(); }
});

/* choice buttons (priority / workload) */
document.addEventListener('click', e => {
  const b = e.target.closest('[data-choice]');
  if (!b) return;
  state.form[b.dataset.choice] = b.dataset.value;
  renderModal();
});

/* course color swatches */
document.addEventListener('click', e => {
  const b = e.target.closest('[data-swatch]');
  if (!b) return;
  state.courseForm.color = b.dataset.swatch;
  renderModal();
});

/* Drag & drop on the Plan board. Keep the source in the DOM throughout the drag. */
function planDropTarget(element) {
  const target = element?.closest('[data-plan-date], [data-plan-unplanned]');
  if (target?.hasAttribute('data-plan-unplanned') && target.contains(state.planDrag.source)) return null;
  return target || null;
}

function highlightPlanDrop(target) {
  const drag = state.planDrag;
  if (drag.target === target) return;
  drag.target?.classList.remove('plan-drop-target');
  target?.classList.add('plan-drop-target');
  drag.target = target;
}

function endPlanDrag() {
  const drag = state.planDrag;
  if (!drag) return;
  cancelAnimationFrame(drag.frame);
  highlightPlanDrop(null);
  drag.source.classList.remove('plan-dragging');
  state.planDrag = null;
}

function scrollPlanWhileDragging() {
  const drag = state.planDrag;
  const previous = drag.scroller.scrollLeft;
  drag.scroller.scrollLeft += drag.scrollSpeed;
  if (drag.scroller.scrollLeft !== previous) {
    highlightPlanDrop(planDropTarget(document.elementFromPoint(drag.x, drag.y)));
  }
  drag.frame = requestAnimationFrame(scrollPlanWhileDragging);
}

function movePlanDrag(event) {
  const drag = state.planDrag;
  const target = planDropTarget(event.target);
  highlightPlanDrop(target);
  if (target) {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  }

  const { left, right, top, bottom } = drag.scroller.getBoundingClientRect();
  drag.x = event.clientX;
  drag.y = event.clientY;
  const fromLeft = drag.x - left;
  const fromRight = right - drag.x;
  const inside = fromLeft >= 0 && fromRight >= 0 && drag.y >= top && drag.y <= bottom;
  drag.scrollSpeed = !inside ? 0
    : fromLeft < 28 ? -8 : fromRight < 28 ? 8 : 0;
  if (drag.scrollSpeed && !drag.frame) {
    drag.frame = requestAnimationFrame(scrollPlanWhileDragging);
  } else if (!drag.scrollSpeed && drag.frame) {
    cancelAnimationFrame(drag.frame);
    drag.frame = null;
  }
}

async function dropPlanTask(event) {
  const target = planDropTarget(event.target);
  const { id, blockId } = state.planDrag;
  const task = state.tasks.find(task => task.id === id);
  const block = task?.workBlocks.find(block => block.id === blockId);
  endPlanDrag();
  if (!target || !task || (blockId && !block)) return;
  event.preventDefault();
  const workDate = target.dataset.planDate ?? null;
  if (workDate === (block?.work_date ?? null)) return;
  const url = `/tasks/${id}/work-blocks`;
  state.planDropPending = true;
  try {
    await withErrorAlert(async () => {
      const updated = block
        ? await api(workDate ? 'PATCH' : 'DELETE', `${url}/${block.id}`, workDate ? { work_date: workDate } : undefined)
        : await api('POST', url, { work_date: workDate, work_minutes: WORKLOAD_HOURS[task.workload] * 60 });
      const saved = fromApi(updated);
      state.tasks = state.tasks.map(task => task.id === saved.id ? saved : task);
      render();
    });
  } finally {
    state.planDropPending = false;
  }
}

/* Drag & drop between Kanban columns or Plan days. */
document.addEventListener('dragstart', e => {
  const planCard = e.target.closest('[data-plan-drag]');
  if (planCard) {
    if (state.planDropPending) return e.preventDefault();
    state.planDrag = {
      id: Number(planCard.dataset.planDrag), blockId: Number(planCard.dataset.blockId) || null, source: planCard,
      scroller: document.querySelector('.plan-days'), target: null, frame: null
    };
    e.dataTransfer.setData('text/plain', planCard.dataset.planDrag);
    e.dataTransfer.effectAllowed = 'move';
    planCard.classList.add('plan-dragging');
    return;
  }
  const card = e.target.closest('[data-card]');
  if (!card) return;
  state.dragId = +card.dataset.card;
  card.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
});
document.addEventListener('dragend', e => {
  if (e.target.closest('[data-plan-drag]')) return endPlanDrag();
  if (!e.target.closest('[data-card]')) return;
  state.dragId = null;
  state.dragOver = null;
  render();
});
document.addEventListener('dragover', e => {
  if (state.planDrag) return movePlanDrag(e);
  const col = e.target.closest('[data-drop]');
  if (!col) return;
  e.preventDefault();
  if (state.dragOver !== col.dataset.drop) { state.dragOver = col.dataset.drop; render(); }
});
document.addEventListener('drop', e => {
  if (state.planDrag) return dropPlanTask(e);
  const col = e.target.closest('[data-drop]');
  if (!col || state.dragId == null) return;
  e.preventDefault();
  const status = col.dataset.drop, id = state.dragId;
  state.dragId = null; state.dragOver = null;
  withErrorAlert(async () => {
    await api('PATCH', `/tasks/${id}`, { status });
    await refreshTasks();
    render();
  });
});

/* ── boot ────────────────────────────────────────────────── */

let reminderDay = toISO(0);
let reminderTimer;

function refreshReminderDay() {
  clearTimeout(reminderTimer);
  const day = toISO(0);
  if (day !== reminderDay) {
    reminderDay = day;
    const digest = document.querySelector('.reminder-digest');
    if (digest) digest.outerHTML = reminderDigestHtml();
  }
  reminderTimer = setTimeout(refreshReminderDay, Math.max(1, dateFor(1) - Date.now()));
}

async function init() {
  try {
    await Promise.all([refreshCourses(), refreshTasks(), refreshSettings(),
      refreshCanvasInbox(),
      api('GET', '/canvas').then(status => { state.canvas.status = status; })]);
  } catch (err) {
    console.error(err);
    document.getElementById('view-root').innerHTML =
      `<div class="empty">Couldn't reach the server. Check the Flask app is running and reload.</div>`;
    return;
  }
  render();
  scheduleCanvasRefresh();
  refreshReminderDay();
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    refreshReminderDay();
    runCanvasRefresh();
  }
});

init();
