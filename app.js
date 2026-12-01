'use strict';
// Team Splitter UI. Parsing, levels and units live in lib.js (TeamLib); the
// optimizer is Python (app_lib/) in a PyScript worker, called through the
// worker script element's `xworker.sync` (see main.py).

const L = window.TeamLib;

// ---------------------------------------------------------------------------
// Static configuration
// ---------------------------------------------------------------------------

// Keep in sync with app_lib/split.py DEFAULT_WEIGHTS.
const DEFAULT_WEIGHTS = {
  role: 10,
  advanced: 3,
  right_side: 0.5,
  skill: 4,
  star: 2,
  unknown: 3,
  setter: 2,
  depth: 1,
  division: 5,
  size: 20,
  together: 5,
};
const TERM_LABELS = {
  role: [
    'Role gaps',
    'Sum over teams of (front-row spots left to someone who didn’t list that role, over all rotations)²',
  ],
  advanced: [
    'Back-row setter bonus',
    'Minus the share of each team’s rotations that run a full back-row-setter system',
  ],
  right_side: [
    'Right-side bonus',
    'Minus the share of rotations whose right side listed opposite',
  ],
  skill: [
    'Skill balance',
    'Spread of team average strength, relative to the spread among players',
  ],
  star: [
    'Top-player spread',
    'Spread of each team’s best, 2nd and 3rd best player',
  ],
  unknown: [
    'Unknown-level spread',
    'How unevenly players with no (or old) levels are spread',
  ],
  setter: [
    'Setter balance',
    'Spread of the average strength of each team’s setters',
  ],
  depth: [
    'Role depth',
    'How far each team’s count of each role is from its fair share',
  ],
  division: [
    'Division-team clustering',
    'Division teammates on the same team beyond an even spread',
  ],
  size: ['Team size spread', 'Team sizes differing by more than one'],
  together: [
    'Same-team requests',
    'Players away from the team where most of their “same team” request is',
  ],
};

const DEFAULTS = {
  system: '42',
  sizeMode: 'size', // 'size': max team size; 'teams': number of teams
  maxSize: 8,
  teams: 4,
  divMode: 'together',
  combine: 'average',
  assumed: '',
  halfLife: 4,
  season: '',
  gamma: 1.5,
  balance: 0,
  strict: false,
  offRight: 0,
  population: 64,
  iterations: 2000,
  rows: 5,
  minMoves: 2,
  seed: '',
  weights: { ...DEFAULT_WEIGHTS },
};
// Settings that only change scoring: results are rescored right away.
const SCORE_ONLY = new Set([
  'system',
  'balance',
  'strict',
  'offRight',
  'weights',
]);

const ROLE_CHIPS = {
  S: { name: 'Setter', cls: 'setter' },
  B: { name: 'Back-row setter', cls: 'backset' },
  M: { name: 'Middle', cls: 'middle' },
  H: { name: 'Hitter (outside or opposite)', cls: 'hitting' },
  O: { name: 'Outside', cls: 'hitting' },
  R: { name: 'Right side', cls: 'pin' },
};
// Roles that count as "listed" for each chip letter.
const CHIP_ROLES = { S: 1, B: 1, M: 2, H: 4 | 8, O: 4, R: 8 | 1 };
const UNIT_COLORS = [
  '#4f8c9d',
  '#b6453b',
  '#166d2a',
  '#b48000',
  '#7a4f9d',
  '#9d4f7a',
  '#2f5d6b',
  '#8a6a3b',
  '#3b8a6a',
  '#6b2f5d',
];
const LS_MAPPING = 'teamsplitter.mapping';
const LS_LEVELS = 'teamsplitter.levels';

// ---------------------------------------------------------------------------
// Helpers (as in the Rotation Finder)
// ---------------------------------------------------------------------------

const $ = (sel) => document.querySelector(sel);

function h(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  setAttrs(el, attrs);
  appendChildren(el, children);
  return el;
}

function setAttrs(el, attrs) {
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.setAttribute('class', v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
}

// replaceChildren, skipping null / false like h() does
function replaceKids(el, ...children) {
  el.replaceChildren();
  appendChildren(el, children);
}

function appendChildren(el, children) {
  for (const c of [].concat(children)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
}

const fmt = (v, d = 2) => Number(Number(v).toFixed(d)).toString();
const plural = (n, w, ws = w + 's') => `${n} ${n === 1 ? w : ws}`;

function debounce(fn, ms) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

let toastTimer = null;
function toast(content, ms = 4000) {
  const el = $('#toast');
  el.replaceChildren(...[].concat(content));
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

function lsGet(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  } catch (err) {
    return fallback;
  }
}
function lsSet(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    // private mode etc.: not remembered, no harm
  }
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
  players: [],
  nextId: 1,
  settings: structuredClone(DEFAULTS),
  levelEdits: lsGet(LS_LEVELS, {}), // token -> R, differences from the default table
  broken: new Set(), // "idA-idB" request links and "team:<key>" to ignore
  teamNames: [],
  locks: new Map(), // player id -> team index
  ready: false,
  busy: false,
  calc: null,
  progress: null,
  stale: false,
  importData: null, // parsed file / paste awaiting import
};

let api = null; // the optimizer worker's exports

const levelTable = () => ({ ...L.DEFAULT_LEVELS, ...state.levelEdits });

function levelOpts() {
  const s = state.settings;
  const season = L.parseSeason(s.season);
  return {
    combine: s.combine,
    halfLife: Number(s.halfLife) || 4,
    assumed: s.assumed === '' ? null : Number(s.assumed),
    gamma: Number(s.gamma) || 1,
    season: season ?? null,
  };
}

// Broken links are stored by player id; lib.js wants present-index pairs.
function brokenForPrep(players) {
  const idx = new Map(
    players.filter((p) => p.present).map((p, i) => [p.id, i]),
  );
  const out = new Set();
  for (const b of state.broken) {
    if (b.startsWith('team:')) out.add(b);
    else {
      const [a, c] = b.split('-').map(Number);
      if (idx.has(a) && idx.has(c)) {
        const i = idx.get(a),
          j = idx.get(c);
        out.add(`${Math.min(i, j)}-${Math.max(i, j)}`);
      }
    }
  }
  return out;
}

function prepare() {
  L.resolveLinks(state.players);
  const prep = L.prepare(state.players, {
    levels: levelOpts(),
    table: levelTable(),
    divMode: state.settings.divMode,
    broken: brokenForPrep(state.players),
  });
  prep.teams = teamCount(prep.players.length);
  prep.maxSize = Math.ceil(prep.players.length / Math.max(1, prep.teams));
  return prep;
}

function teamCount(n) {
  const s = state.settings;
  if (s.sizeMode === 'teams')
    return Math.max(2, Math.round(Number(s.teams) || 2));
  return L.defaultTeams(n, Number(s.maxSize) || 8);
}

function pySettings(prep) {
  const s = state.settings;
  return {
    teams: prep.teams,
    advanced: s.system === '51',
    off_right: Number(s.offRight) || 0,
    strict: !!s.strict,
    balance: Number(s.balance) || 0,
    division_mode: s.divMode,
    weights: { ...s.weights },
    population: Math.max(4, Math.round(Number(s.population) || 64)),
    iterations: Math.max(1, Math.round(Number(s.iterations) || 2000)),
    rows: Math.max(1, Math.round(Number(s.rows) || 5)),
    min_moves: Math.max(0, Math.round(Number(s.minMoves) || 0)),
    seed: s.seed === '' ? null : Math.round(Number(s.seed)),
  };
}

// Locks as {unit index: team} for the present units.
function locksFor(prep) {
  const out = {};
  prep.units.forEach((u, k) => {
    for (const i of u.members) {
      const t = state.locks.get(prep.players[i].id);
      if (t != null && t < prep.teams) {
        out[k] = t;
        break;
      }
    }
  });
  return out;
}

// ---------------------------------------------------------------------------
// Persistence: the whole setup lives in the URL fragment (never sent to a
// server), compressed.
// ---------------------------------------------------------------------------

function snapshot() {
  const diff = {};
  for (const [k, v] of Object.entries(state.settings)) {
    if (k === 'weights') {
      const w = {};
      for (const [wk, wv] of Object.entries(v))
        if (wv !== DEFAULT_WEIGHTS[wk]) w[wk] = wv;
      if (Object.keys(w).length) diff.weights = w;
    } else if (v !== DEFAULTS[k]) diff[k] = v;
  }
  const snap = {
    v: 1,
    p: state.players.map((p) => [
      p.id,
      p.name,
      p.divTeam,
      p.listed ? p.roles : 0,
      p.divLevel,
      p.powerLevel,
      p.override,
      p.group,
      p.present ? 1 : 0,
      Object.keys(p.choices || {}).length ? p.choices : 0,
      p.note || '',
      p.captain || '',
    ]),
    s: diff,
  };
  if (Object.keys(state.levelEdits).length) snap.lv = state.levelEdits;
  if (state.broken.size) snap.b = [...state.broken];
  if (state.teamNames.some(Boolean)) snap.tn = state.teamNames;
  if (state.locks.size) snap.lk = [...state.locks];
  const calc = state.calc;
  // checked again on load (same players, groups whole), so a stale split
  // is only dropped then
  if (calc) {
    const res = calc.out.results[calc.selected];
    if (res)
      snap.r = calc.prep.players.map((p, i) => [p.id, res.assignment[i]]);
  }
  return snap;
}

function restore(snap) {
  state.players = (snap.p || []).map((a) =>
    L.newPlayer(a[0], {
      name: a[1] || '',
      divTeam: a[2] || '',
      roles: a[3] || L.ALL_ROLES,
      listed: !!a[3],
      divLevel: a[4] || '',
      powerLevel: a[5] || '',
      override: a[6] ?? '',
      group: a[7] || '',
      present: a[8] !== 0,
      choices: a[9] || {},
      note: a[10] || '',
      captain: a[11] || '',
    }),
  );
  state.nextId = Math.max(0, ...state.players.map((p) => p.id)) + 1;
  const s = structuredClone(DEFAULTS);
  for (const [k, v] of Object.entries(snap.s || {})) {
    if (k === 'weights') Object.assign(s.weights, v);
    else if (k in s) s[k] = v;
  }
  state.settings = s;
  if (snap.lv) state.levelEdits = snap.lv;
  state.broken = new Set(snap.b || []);
  state.teamNames = snap.tn || [];
  state.locks = new Map(snap.lk || []);
  return snap.r || null;
}

let pendingResult = null; // a result from a link, shown once the optimizer is ready

async function loadFromUrl() {
  const m = /[#&]s=([^&]+)/.exec(location.hash);
  if (!m) return;
  try {
    pendingResult = restore(await L.decodeState(m[1]));
  } catch (err) {
    console.warn('Could not read the link:', err);
    toast('This link could not be read; starting empty.');
  }
}

let saving = Promise.resolve();
function saveToUrl() {
  const snap = snapshot();
  saving = saving
    .then(() => L.encodeState(snap))
    .then((enc) =>
      history.replaceState(
        null,
        '',
        `${location.pathname}${location.search}#s=${enc}`,
      ),
    )
    .catch((err) => console.warn('Could not save to the link:', err));
  return saving;
}
const saveSoon = debounce(saveToUrl, 500);

// Players changed: results are stale.
function changed() {
  saveSoon();
  if (state.calc && !state.stale) {
    state.stale = true;
    $('#stale_hint').hidden = false;
  }
  updateDerived();
}

// ---------------------------------------------------------------------------
// Lineup system switch
// ---------------------------------------------------------------------------

function renderMode() {
  for (const btn of document.querySelectorAll('.mode_btn')) {
    const on = btn.dataset.mode === state.settings.system;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-checked', on);
  }
}

function setSetting(key, value) {
  if (state.settings[key] === value) return;
  state.settings[key] = value;
  if (key === 'system') renderMode();
  saveSoon();
  if (SCORE_ONLY.has(key) && state.calc) {
    rescoreAll();
    state.stale = true;
    $('#stale_hint').hidden = false;
    $('#stale_hint').textContent =
      'Settings changed: results were rescored. Run again for splits optimized for the new settings.';
    updateDerived();
  } else changed();
  // the groups list flags groups and requests too big for a team
  if (['sizeMode', 'maxSize', 'teams', 'divMode'].includes(key))
    renderPlayers();
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

let xlsxLoading = null;
function loadXlsx() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  xlsxLoading ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'vendor/xlsx.full.min.js';
    s.onload = () => resolve(window.XLSX);
    s.onerror = () =>
      reject(new Error('Could not load the spreadsheet reader'));
    document.head.append(s);
  });
  return xlsxLoading;
}

async function onFile(file) {
  const msg = $('#import_message');
  msg.hidden = true;
  try {
    if (/\.(xlsx|xls|ods)$/i.test(file.name)) {
      const XLSX = await loadXlsx();
      const wb = XLSX.read(await file.arrayBuffer(), { cellDates: false });
      const sheets = wb.SheetNames.map((name) => ({
        name,
        rows: XLSX.utils
          .sheet_to_json(wb.Sheets[name], {
            header: 1,
            raw: false,
            defval: '',
            blankrows: false,
          })
          .map((r) => r.map((c) => String(c ?? ''))),
      }));
      startMapping(file.name, sheets);
    } else {
      const text = await file.text();
      startMapping(file.name, [
        { name: file.name, rows: L.parseDelimited(text) },
      ]);
    }
  } catch (err) {
    console.error(err);
    msg.hidden = false;
    msg.textContent = `Couldn't read ${file.name}: ${err.message || err}`;
  }
}

function onPaste() {
  const text = $('#paste_box').value;
  if (!text.trim()) {
    $('#mapping_box').hidden = true;
    state.importData = null;
    return;
  }
  startMapping('pasted cells', [
    { name: 'Pasted', rows: L.parseDelimited(text) },
  ]);
}

// Pick the sheet with the most named rows under a recognizable header.
function startMapping(source, sheets) {
  let best = 0,
    bestCount = -1;
  sheets.forEach((sh, k) => {
    const head = L.findHeader(sh.rows);
    const n =
      head.map.name >= 0
        ? L.extractPlayers(sh.rows, head.row, head.map).length
        : 0;
    if (n > bestCount) {
      best = k;
      bestCount = n;
    }
  });
  state.importData = { source, sheets, sheet: best };
  pickSheet(best);
}

function headerSignature(header) {
  return header.map((c) => String(c).trim().toLowerCase()).join('|');
}

function pickSheet(k) {
  const d = state.importData;
  d.sheet = k;
  const rows = d.sheets[k].rows;
  const head = L.findHeader(rows);
  d.headerRow = head.row;
  d.map = head.map;
  const saved = lsGet(LS_MAPPING, null);
  if (saved && saved.signature === headerSignature(rows[head.row] || []))
    d.map = L.mergeMapping(d.map, saved.map);
  renderMapping();
}

function renderMapping() {
  const d = state.importData;
  const box = $('#mapping_box');
  box.hidden = false;
  const rows = d.sheets[d.sheet].rows;
  const header = rows[d.headerRow] || [];
  const colName = (c) => {
    const t = String(header[c] ?? '')
      .split(/\r?\n/)[0]
      .trim();
    return `${String.fromCharCode(65 + (c % 26))}${c >= 26 ? Math.floor(c / 26) : ''}: ${t || '(blank)'}`;
  };
  const ncols = Math.max(0, ...rows.slice(0, 50).map((r) => r.length));
  const records =
    d.map.name >= 0 ? L.extractPlayers(rows, d.headerRow, d.map) : [];

  const sheetPick =
    d.sheets.length > 1
      ? h('label', { class: 'setting' }, [
          h('span', {}, 'Sheet'),
          h(
            'select',
            { onchange: (e) => pickSheet(Number(e.target.value)) },
            d.sheets.map((sh, k) =>
              h(
                'option',
                { value: k, selected: k === d.sheet ? 'selected' : null },
                sh.name,
              ),
            ),
          ),
        ])
      : null;
  const headerPick = h('label', { class: 'setting' }, [
    h('span', {}, 'Header row'),
    h(
      'select',
      {
        onchange: (e) => {
          d.headerRow = Number(e.target.value);
          d.map = L.guessMapping(rows[d.headerRow] || []);
          renderMapping();
        },
      },
      rows
        .slice(0, 15)
        .map((r, i) =>
          h(
            'option',
            { value: i, selected: i === d.headerRow ? 'selected' : null },
            `${i + 1}: ${r.filter(Boolean).slice(0, 4).join(', ').slice(0, 50)}`,
          ),
        ),
    ),
  ]);
  const fieldPicks = L.FIELDS.map((f) =>
    h('label', { class: 'setting' }, [
      h('span', {}, L.FIELD_LABELS[f] + (f === 'name' ? ' *' : '')),
      h(
        'select',
        {
          onchange: (e) => {
            d.map[f] = Number(e.target.value);
            renderMapping();
          },
        },
        [
          h('option', { value: -1 }, '(none)'),
          ...Array.from({ length: ncols }, (_, c) =>
            h(
              'option',
              { value: c, selected: d.map[f] === c ? 'selected' : null },
              colName(c),
            ),
          ),
        ],
      ),
    ]),
  );
  const preview = records
    .slice(0, 3)
    .map((r) =>
      h(
        'li',
        {},
        [
          r.name,
          r.positions && `· ${r.positions}`,
          (r.divLevel || r.powerLevel) &&
            `· ${[r.divLevel, r.powerLevel].filter(Boolean).join(' / ')}`,
          r.divTeam && `· ${r.divTeam}`,
        ]
          .filter(Boolean)
          .join(' '),
      ),
    );
  const doImport = (append) => {
    const recs = L.extractPlayers(rows, d.headerRow, d.map);
    lsSet(LS_MAPPING, { signature: headerSignature(header), map: d.map });
    const imported = L.importRecords(recs, state.nextId);
    state.nextId += imported.length;
    if (append) state.players.push(...imported);
    else {
      state.players = imported;
      state.broken = new Set();
      state.locks = new Map();
      state.teamNames = [];
    }
    state.importData = null;
    $('#mapping_box').hidden = true;
    $('#paste_box').value = '';
    $('#file_input').value = '';
    $('#import_details').open = false;
    const warn = imported.reduce(
      (a, p) => a + (p.importWarnings?.length || 0),
      0,
    );
    toast(
      `Imported ${plural(imported.length, 'player')}` +
        (imported.cancelled
          ? ` (skipped ${imported.cancelled} cancelled)`
          : '') +
        (warn ? `; ${plural(warn, 'warning')} to check below` : '') +
        '.',
    );
    renderPlayers();
    changed();
  };
  box.replaceChildren(
    h(
      'p',
      { class: 'hint' },
      `From ${d.source}: check which column holds what.`,
    ),
    h('div', { class: 'mapping_grid' }, [sheetPick, headerPick, ...fieldPicks]),
    records.length
      ? h('div', { class: 'preview' }, [
          h('p', {}, h('b', {}, `${plural(records.length, 'player')} found`)),
          h('ul', {}, preview),
        ])
      : h(
          'p',
          { class: 'message' },
          'No players found: pick the column with names.',
        ),
    h('div', { class: 'panel_foot' }, [
      h(
        'button',
        {
          type: 'button',
          class: 'primary',
          disabled: !records.length || null,
          onclick: () => doImport(false),
        },
        'Replace player list',
      ),
      state.players.length
        ? h(
            'button',
            {
              type: 'button',
              class: 'secondary',
              disabled: !records.length || null,
              onclick: () => doImport(true),
            },
            'Add to list',
          )
        : null,
    ]),
  );
}

// ---------------------------------------------------------------------------
// Player table
// ---------------------------------------------------------------------------

let derived = null; // latest prepare() output, for the table and checks

function levelSummary(norm) {
  if (!norm) return '';
  const parts = norm.levels.map((l) => {
    const tok = l.token;
    const label =
      l.src === 'division' && /^\d+$/.test(tok) ? `Div ${tok}` : tok;
    const when = l.season != null ? ` · ${L.seasonLabel(l.season)}` : '';
    return label + when;
  });
  return parts.join(', ');
}

function renderPlayers() {
  const box = $('#player_table');
  const prep = (derived = prepare());
  const normById = new Map(
    prep.players.map((p, i) => [p.id, prep.norm.players[i]]),
  );
  const unitById = new Map();
  prep.players.forEach((p, i) => unitById.set(p.id, prep.unitOf[i]));
  const multi = prep.units.map((u) => u.members.length > 1);
  const unitLabel = new Map();
  let k = 0;
  prep.units.forEach((u, ui) => {
    if (multi[ui]) unitLabel.set(ui, ++k);
  });
  const nameOf = new Map(
    state.players.map((p) => [p.id, p.name || '(no name)']),
  );

  if (!state.players.length) {
    box.replaceChildren(
      h('p', { class: 'empty' }, [
        'No players yet. Import a spreadsheet above, paste cells, or ',
        h(
          'button',
          { type: 'button', class: 'link_btn', onclick: loadSample },
          'try a sample list',
        ),
        '.',
      ]),
    );
    renderUnits(prep, new Map());
    updateDerived(prep);
    return;
  }

  const head = h('div', { class: 'prow phead' }, [
    h('span', { class: 'c_present', title: 'Present' }, '✓'),
    h('span', { class: 'c_name' }, 'Name'),
    h('span', { class: 'c_team' }, 'Division team'),
    h('span', { class: 'c_roles' }, 'Positions'),
    h('span', { class: 'c_div' }, 'Div. level'),
    h('span', { class: 'c_pow' }, 'Power level'),
    h(
      'span',
      {
        class: 'c_R',
        title: 'Level index used for balancing: 1 = division 1, 9 = powerplay',
      },
      'Level',
    ),
    h('span', { class: 'c_group' }, 'Plays with'),
    h('span', { class: 'c_del' }, ''),
  ]);

  const rows = state.players.map((p) => {
    const norm = normById.get(p.id);
    const ui = unitById.get(p.id);
    const warnings = [
      ...(p.importWarnings || []),
      ...(norm ? norm.warnings : []),
    ];
    const input = (field, attrs = {}) =>
      h('input', {
        type: 'text',
        value: p[field] ?? '',
        'data-key': `${p.id}:${field}`,
        oninput: (e) => {
          p[field] = e.target.value;
        },
        onchange: () => {
          if (
            field === 'divLevel' ||
            field === 'powerLevel' ||
            field === 'override'
          )
            p.importWarnings = [];
          renderPlayers();
          changed();
        },
        ...attrs,
      });
    const roleBtns = L.ROLE_LIST.map((r) =>
      h(
        'button',
        {
          type: 'button',
          class:
            `role_tog r_${r.key}` + (p.listed && p.roles & r.bit ? ' on' : ''),
          'aria-pressed': !!(p.listed && p.roles & r.bit),
          title: r.name,
          'data-key': `${p.id}:role${r.key}`,
          onclick: () => {
            let roles = p.listed ? p.roles : 0;
            roles ^= r.bit;
            p.listed = roles !== 0;
            p.roles = roles || L.ALL_ROLES;
            p.importWarnings = (p.importWarnings || []).filter(
              (w) => !/position/i.test(w),
            );
            renderPlayers();
            changed();
          },
        },
        r.short,
      ),
    );
    const unknown = norm && norm.u >= 0.999;
    const levelCell = h('div', { class: 'c_R' }, [
      h(
        'span',
        {
          class:
            'rval' +
            (unknown ? ' unknown' : norm && norm.u > 0.3 ? ' stale' : ''),
          title: norm
            ? unknown
              ? `No level: assumed ${fmt(norm.R)} and spread evenly across teams`
              : `${levelSummary(norm)} → ${fmt(norm.R)}${norm.u > 0 ? ` (${Math.round(norm.u * 100)}% unknown from age)` : ''}`
            : 'Not present',
        },
        norm ? (unknown ? `? ${fmt(norm.R, 1)}` : fmt(norm.R, 1)) : '–',
      ),
      input('override', {
        class: 'override',
        placeholder: 'set',
        inputmode: 'decimal',
        title: 'Override this player’s level (1 = division 1 … 9 = powerplay)',
      }),
    ]);
    const unitTag =
      ui != null && multi[ui]
        ? h(
            'span',
            {
              class: 'unit_tag',
              style: `--unit:${UNIT_COLORS[(unitLabel.get(ui) - 1) % UNIT_COLORS.length]}`,
              title:
                'Plays on the same team as: ' +
                prep.units[ui].members
                  .filter((i) => prep.players[i].id !== p.id)
                  .map((i) => prep.players[i].name)
                  .join(', '),
            },
            `G${unitLabel.get(ui)}`,
          )
        : null;
    const issues = (p.issues || []).map((iss) =>
      h('div', { class: 'issue' }, [
        `“${iss.query}”: `,
        h(
          'select',
          {
            onchange: (e) => {
              p.choices = {
                ...(p.choices || {}),
                [iss.query]: Number(e.target.value),
              };
              renderPlayers();
              changed();
            },
          },
          [
            h(
              'option',
              { value: '' },
              iss.candidates.length
                ? 'which player?'
                : 'not found: pick a player',
            ),
            h('option', { value: 0 }, '(ignore this request)'),
            ...(iss.candidates.length
              ? iss.candidates
              : state.players.filter((q) => q.id !== p.id).map((q) => q.id)
            ).map((id) => h('option', { value: id }, nameOf.get(id))),
          ],
        ),
      ]),
    );
    return h(
      'div',
      {
        class:
          'prow' + (p.present ? '' : ' absent') + (unknown ? ' nolevel' : ''),
      },
      [
        h(
          'label',
          { class: 'c_present', title: 'Present (untick for no-shows)' },
          [
            h('input', {
              type: 'checkbox',
              checked: p.present,
              'data-key': `${p.id}:present`,
              onchange: (e) => {
                p.present = e.target.checked;
                renderPlayers();
                changed();
              },
            }),
          ],
        ),
        h('div', { class: 'c_name' }, [
          input('name', { placeholder: 'Name', 'aria-label': 'Name' }),
          unitTag,
        ]),
        input('divTeam', {
          class: 'c_team',
          placeholder: 'Division team',
          'aria-label': 'Division team',
          title: p.captain ? `Captain: ${p.captain}` : null,
        }),
        h(
          'div',
          {
            class: 'c_roles' + (p.listed ? '' : ' any'),
            title: p.listed ? '' : 'No positions listed: can play anything',
          },
          roleBtns,
        ),
        input('divLevel', {
          class: 'c_div',
          placeholder: 'Div',
          'aria-label': 'Division level',
        }),
        input('powerLevel', {
          class: 'c_pow',
          placeholder: 'Power',
          'aria-label': 'Power level',
        }),
        levelCell,
        input('group', {
          class: 'c_group',
          placeholder: 'Plays with',
          'aria-label': 'Group request',
        }),
        h(
          'button',
          {
            type: 'button',
            class: 'c_del icon_btn',
            title: 'Remove player',
            onclick: () => removePlayer(p),
          },
          '×',
        ),
        warnings.length || issues.length || p.note
          ? h('div', { class: 'row_notes' }, [
              p.note
                ? h('div', { class: 'note' }, [
                    `Note: ${p.note} `,
                    ...noteTags(p.note),
                  ])
                : null,
              ...warnings.map((w) => h('div', { class: 'warn' }, w)),
              ...issues,
            ])
          : null,
      ],
    );
  });

  const active = document.activeElement?.dataset?.key;
  box.replaceChildren(head, ...rows);
  if (active) box.querySelector(`[data-key="${CSS.escape(active)}"]`)?.focus();
  renderUnits(prep, unitLabel);
  updateDerived(prep);
}

// Admin-comment labels worth seeing on a team: who runs the session (GLOD)
// and players to evaluate. Neither affects placement.
function noteTags(note) {
  const tags = [];
  if (/\bglod\b/i.test(note || ''))
    tags.push(
      h('span', { class: 'tag glod', title: 'Runs this open play' }, 'GLOD'),
    );
  const req = L.noteRequest(note);
  if (req)
    tags.push(
      h(
        'span',
        { class: 'tag req', title: `Same-team request (note: ${note})` },
        req.key ? `req ${req.key}` : 'req',
      ),
    );
  if (/eval/i.test(note || ''))
    tags.push(
      h(
        'span',
        { class: 'tag eval', title: `Evaluate this player (note: ${note})` },
        'eval',
      ),
    );
  return tags;
}

// A same-team request can't be met if the groups its players must stay
// with add up to more than a team.
function softFit(prep, g, maxSize) {
  const units = [...new Set(g.members.map((i) => prep.unitOf[i]))];
  const total = units.reduce((a, u) => a + prep.units[u].members.length, 0);
  if (units.length < 2 || total <= maxSize) return null;
  return h(
    'div',
    { class: 'why' },
    `Can’t all be together: with the groups they must stay with that’s ${total} players (${units
      .map((u) => prep.units[u].members.length)
      .join(
        ' + ',
      )}), and teams have at most ${maxSize}. Kept as far as it fits; to fit everyone, set Division teams to “ignore” or “split apart”, or ${state.settings.sizeMode === 'teams' ? 'use fewer teams' : 'raise the max team size'}.`,
  );
}

function renderUnits(prep, unitLabel) {
  const box = $('#unit_problems');
  const maxSize = prep.maxSize;
  const items = [];
  const nameOf = (i) => prep.players[i].name || '(no name)';
  const captains = new Map();
  for (const p of prep.players)
    if (p.captain) captains.set(L.teamKey(p.divTeam), p.captain);
  const captainOf = (t) => captains.get(L.teamKey(t));
  prep.units.forEach((u, ui) => {
    if (u.members.length < 2) return;
    const teams = [
      ...new Set(
        u.reasons.filter((r) => r.type === 'team').map((r) => r.label),
      ),
    ];
    const requests = u.reasons.filter((r) => r.type === 'request');
    const over = u.members.length > maxSize;
    items.push(
      h(
        'li',
        {
          class: over ? 'over' : '',
          style: `--unit:${UNIT_COLORS[(unitLabel.get(ui) - 1) % UNIT_COLORS.length]}`,
        },
        [
          h('span', { class: 'unit_tag' }, `G${unitLabel.get(ui)}`),
          ` ${u.members.map(nameOf).join(', ')} `,
          h('span', { class: 'hint' }, `(${u.members.length})`),
          over
            ? h('b', { class: 'warn' }, ` Too big for one team of ${maxSize}.`)
            : null,
          h('div', { class: 'unit_why' }, [
            ...teams.map((t) =>
              h('span', { class: 'why' }, [
                `division team ${t}${captainOf(t) ? ` (captain ${captainOf(t)})` : ''} `,
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'link_btn',
                    onclick: () => {
                      state.broken.add(`team:${L.teamKey(t)}`);
                      renderPlayers();
                      changed();
                    },
                  },
                  'don’t keep together',
                ),
              ]),
            ),
            ...requests.map((r) =>
              h('span', { class: 'why' }, [
                `${nameOf(r.a)} → ${nameOf(r.b)} `,
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'link_btn',
                    onclick: () => {
                      const a = prep.players[r.a].id,
                        b = prep.players[r.b].id;
                      state.broken.add(`${Math.min(a, b)}-${Math.max(a, b)}`);
                      renderPlayers();
                      changed();
                    },
                  },
                  'ignore',
                ),
              ]),
            ),
          ]),
          over && state.settings.sizeMode === 'size'
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'link_btn',
                  onclick: () => {
                    state.settings.maxSize = u.members.length;
                    renderSettings();
                    renderPlayers();
                    changed();
                  },
                },
                `Raise max team size to ${u.members.length}`,
              )
            : null,
        ],
      ),
    );
  });
  const ignored = [...state.broken];
  const w = state.settings.weights.together;
  const softList = prep.soft.length
    ? h(
        'details',
        {
          class: 'units',
          open: prep.soft.some((g) => softFit(prep, g, maxSize)) || null,
        },
        [
          h(
            'summary',
            {},
            `${plural(prep.soft.length, 'same-team request')} (${w > 0 ? `weighed in, weight ${w}` : 'ignored: weight 0'})`,
          ),
          h(
            'ul',
            { class: 'unit_list soft' },
            prep.soft.map((g) =>
              h('li', {}, [
                h('span', { class: 'tag req' }, g.label),
                ` ${g.members.map(nameOf).join(', ')}`,
                softFit(prep, g, maxSize),
              ]),
            ),
          ),
          h(
            'p',
            { class: 'hint' },
            'From the players’ comments. These aren’t required: set how much they count with “Same-team requests” in Settings.',
          ),
        ],
      )
    : null;
  replaceKids(
    box,
    softList,
    items.length
      ? h(
          'details',
          {
            class: 'units',
            open: prep.units.some((u) => u.members.length > maxSize) || null,
          },
          [
            h(
              'summary',
              {},
              `${plural(items.length, 'group')} that must play together`,
            ),
            h('ul', { class: 'unit_list' }, items),
          ],
        )
      : null,
    ignored.length
      ? h('p', { class: 'hint' }, [
          `${plural(ignored.length, 'grouping rule')} turned off. `,
          h(
            'button',
            {
              type: 'button',
              class: 'link_btn',
              onclick: () => {
                state.broken = new Set();
                renderPlayers();
                changed();
              },
            },
            'Restore all',
          ),
        ])
      : null,
  );
}

function addPlayer() {
  state.players.push(L.newPlayer(state.nextId++));
  renderPlayers();
  changed();
  const rows = document.querySelectorAll('#player_table .prow:not(.phead)');
  rows[rows.length - 1]?.querySelector('.c_name input')?.focus();
}

function removePlayer(p) {
  const i = state.players.indexOf(p);
  if (i < 0) return;
  state.players.splice(i, 1);
  renderPlayers();
  changed();
  toast(
    [
      `Removed ${p.name || 'player'}. `,
      h(
        'button',
        {
          type: 'button',
          class: 'link_btn',
          onclick: () => {
            state.players.splice(Math.min(i, state.players.length), 0, p);
            renderPlayers();
            changed();
            $('#toast').hidden = true;
          },
        },
        'Undo',
      ),
    ],
    6000,
  );
}

function loadSample() {
  const csv = `Division Team,Name,Positions,Division Level,Power Level,Group Request
Net Results,Mary Chen,"setter,opposite",5-fa25,B,
Net Results,Tom Rivera,"middle,outside",5-fa25,,Mary Chen
,Ana Souza,"outside,opposite",9-sp24,E,
Dig Dug,Sam Park,setter,,W2,
Dig Dug,Lee Okafor,middle,12-su25,H,
,Priya Nair,,,,Ana
,Jo Brandt,outside,7-fa26,,
,Kim Lu,middle,8-su26,D,
,Rui Gomez,setter,10-sp26,,
,Dee Moss,outside,,C-fa26,
,Ola Berg,"outside,opposite",6-fa26,,
,Ben Hart,middle,11-wi26,,
,Cy Patel,setter,,F,
,Eve Stone,outside,9-fa26,,
,Gil Reyes,opposite,4-sp26,,
,Hana Ito,outside,,,`;
  const rows = L.parseDelimited(csv);
  const head = L.findHeader(rows);
  const imported = L.importRecords(
    L.extractPlayers(rows, head.row, head.map),
    state.nextId,
  );
  state.nextId += imported.length;
  state.players = imported;
  renderPlayers();
  changed();
}

// Pool summary, scarcity notes and the Calculate button.
function updateDerived(prep = prepare()) {
  derived = prep;
  const n = prep.players.length;
  const T = prep.teams;
  const counts = L.ROLE_LIST.map(
    (r) => prep.players.filter((p) => p.listed && p.roles & r.bit).length,
  );
  const blank = prep.players.filter((p) => !p.listed).length;
  const noLevel = prep.norm.players.filter((x) => x.u >= 0.999).length;
  const absent = state.players.length - n;
  const sizes = n
    ? `${T} teams of ${Math.floor(n / T)}${n % T ? `–${Math.ceil(n / T)}` : ''}`
    : '';
  const notes = [];
  const sCount = counts[0] + blank,
    mCount = counts[1] + blank;
  if (n && mCount < T)
    notes.push(`Only ${plural(mCount, 'middle')} for ${T} teams.`);
  if (n && sCount < T)
    notes.push(`Only ${plural(sCount, 'setter')} for ${T} teams.`);
  if (n && state.settings.system === '51' && counts[3] === 0)
    notes.push(
      'Nobody listed opposite: back-row-setter rotations need a 6-2 setter on the right.',
    );
  $('#pool_summary').replaceChildren(
    ...(n
      ? [
          `${plural(n, 'player')}${absent ? ` present (${absent} absent)` : ''} · ${sizes} · `,
          ...L.ROLE_LIST.map((r, k) =>
            h(
              'span',
              { class: `rcount r_${r.key}`, title: r.name },
              `${r.short} ${counts[k]}`,
            ),
          ),
          blank ? ` · ${blank} any position` : '',
          noLevel ? ` · ${noLevel} without a level` : '',
          ...notes.map((t) => h('span', { class: 'note' }, ' ' + t)),
        ]
      : [state.players.length ? 'Nobody is marked present.' : '']),
  );
  updateCalcButton();
}

function validationProblem() {
  const prep = derived;
  if (!prep) return null;
  const n = prep.players.length;
  if (n < 4) return 'Add at least 4 players.';
  if (prep.players.some((p) => !p.name.trim()))
    return 'Some players have no name.';
  if (prep.teams > prep.units.length)
    return `${prep.teams} teams but only ${prep.units.length} separate groups of players.`;
  const over = prep.units.filter((u) => u.members.length > prep.maxSize);
  if (over.length)
    return `A group of ${over[0].members.length} players must play together but teams have at most ${prep.maxSize}. See the groups list above.`;
  const unresolved = prep.players.filter((p) => p.issues?.length).length;
  if (unresolved)
    return `${plural(unresolved, 'group request')} need${unresolved === 1 ? 's' : ''} a player picked (see the table).`;
  return null;
}

function updateCalcButton() {
  const btn = $('#calculate_button');
  const msg = $('#calc_message');
  const problem = validationProblem();
  btn.disabled = !state.ready || state.busy || !!problem;
  const prog = state.progress;
  btn.textContent = !state.ready
    ? 'Loading optimizer…'
    : state.busy
      ? prog && prog.vals.length
        ? `Calculating… ${Math.floor((100 * prog.vals.length) / prog.total)}%`
        : 'Calculating…'
      : 'Make teams';
  const prep = derived;
  const warn =
    !problem &&
    prep &&
    prep.players.length &&
    prep.players.length / prep.teams < 6
      ? `Fewer than 6 players per team on average.`
      : null;
  msg.hidden = !(problem || warn);
  msg.classList.toggle('soft', !problem);
  msg.textContent = problem || warn || '';
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function numberField(
  key,
  label,
  attrs = {},
  target = state.settings,
  onSet = null,
) {
  const input = h('input', {
    type: 'number',
    id: `setting_${key}`,
    value: target[key],
    ...attrs,
  });
  input.addEventListener('change', () => {
    const v = input.value === '' && attrs.allowBlank ? '' : Number(input.value);
    if (v === '' || Number.isFinite(v)) {
      if (onSet) onSet(v);
      else setSetting(key, v);
    } else input.value = target[key];
  });
  return h('label', { class: 'setting', for: `setting_${key}` }, [
    h('span', {}, label),
    input,
  ]);
}

function selectField(key, label, options) {
  return h('label', { class: 'setting' }, [
    h('span', {}, label),
    h(
      'select',
      {
        onchange: (e) => {
          setSetting(key, e.target.value);
          if (key === 'sizeMode' || key === 'divMode') {
            renderSettings();
            renderPlayers();
          }
        },
      },
      options.map(([v, t]) =>
        h(
          'option',
          { value: v, selected: state.settings[key] === v ? 'selected' : null },
          t,
        ),
      ),
    ),
  ]);
}

function renderSettings() {
  const s = state.settings;
  const box = $('#settings_fields');
  const curSeason = L.parseSeason(s.season) ?? L.seasonOfDate(new Date());
  const assumed = derived ? derived.norm.assumed : null;
  const slider = h('input', {
    type: 'range',
    min: -2,
    max: 2,
    step: 0.25,
    value: s.balance,
    id: 'setting_balance',
    onchange: (e) => setSetting('balance', Number(e.target.value)),
  });
  box.replaceChildren(
    h('div', { class: 'settings_group' }, [
      selectField('sizeMode', 'Team count from', [
        ['size', 'max team size'],
        ['teams', 'number of teams'],
      ]),
      s.sizeMode === 'size'
        ? numberField('maxSize', 'Max team size', { min: 2, max: 30, step: 1 })
        : numberField('teams', 'Teams', { min: 2, max: 40, step: 1 }),
      selectField('divMode', 'Division teams', [
        ['together', 'keep together'],
        ['split', 'split apart'],
        ['ignore', 'ignore'],
      ]),
      numberField(
        'w_together_main',
        'Same-team requests',
        {
          min: 0,
          step: 0.5,
          value: s.weights.together,
          title:
            'How much to keep “same team” requests from comments together: the cost of each player away from their request group (0 = ignore). A missing front-row role costs about 10.',
        },
        s.weights,
        (v) => {
          setSetting('weights', { ...s.weights, together: v });
          renderSettings();
          renderPlayers();
        },
      ),
      h('label', { class: 'setting wide', for: 'setting_balance' }, [
        h('span', {}, 'Roles vs. skill'),
        h('span', { class: 'slider' }, [
          h('small', {}, 'roles'),
          slider,
          h('small', {}, 'skill'),
        ]),
      ]),
      h('label', { class: 'setting check' }, [
        h('input', {
          type: 'checkbox',
          checked: s.strict,
          onchange: (e) => setSetting('strict', e.target.checked),
        }),
        h('span', {}, 'Strict role priority'),
      ]),
    ]),
    h('h4', {}, 'Levels'),
    h('div', { class: 'settings_group' }, [
      selectField('combine', 'Combine levels', [
        ['average', 'average'],
        ['division', 'prefer division'],
        ['power', 'prefer power'],
        ['stronger', 'stronger of the two'],
        ['weaker', 'weaker of the two'],
      ]),
      numberField('assumed', 'Unknown-level assumption', {
        min: 1,
        max: 9,
        step: 0.25,
        allowBlank: true,
        placeholder: assumed != null ? `auto (${fmt(assumed)})` : 'auto',
      }),
      numberField('halfLife', 'Level half-life (seasons)', {
        min: 0.5,
        max: 40,
        step: 0.5,
      }),
      numberField('gamma', 'Top-player weight γ', {
        min: 0.5,
        max: 4,
        step: 0.1,
      }),
      h('label', { class: 'setting' }, [
        h('span', {}, 'Current season'),
        h('input', {
          type: 'text',
          value: s.season,
          placeholder: `auto (${L.seasonLabel(curSeason)})`,
          onchange: (e) => {
            const v = e.target.value.trim();
            if (v && L.parseSeason(v) == null) {
              toast('Use a season like fa26 or spring 2027.');
              e.target.value = s.season;
              return;
            }
            setSetting('season', v);
            renderSettings();
          },
        }),
      ]),
    ]),
    h('h4', {}, 'Search'),
    h('div', { class: 'settings_group' }, [
      numberField('population', 'Population', { min: 4, max: 2048, step: 1 }),
      numberField('iterations', 'Iterations', {
        min: 10,
        max: 100000,
        step: 10,
      }),
      numberField('rows', 'Result rows', { min: 1, max: 20, step: 1 }),
      numberField('minMoves', 'Min. players moved', {
        min: 0,
        max: 20,
        step: 1,
      }),
    ]),
    h('details', { class: 'advanced' }, [
      h('summary', {}, 'Advanced'),
      h('div', { class: 'settings_group' }, [
        numberField('offRight', 'Off on right', { min: 0, max: 20, step: 1 }),
        numberField('seed', 'Random seed', {
          step: 1,
          allowBlank: true,
          placeholder: 'random',
        }),
      ]),
      h('h4', {}, 'Weights'),
      h(
        'div',
        { class: 'settings_group' },
        Object.keys(DEFAULT_WEIGHTS)
          .filter((k) => k !== 'together') // in the main settings
          .map((k) =>
            numberField(
              `w_${k}`,
              TERM_LABELS[k][0],
              {
                min: 0,
                step: 0.1,
                value: s.weights[k],
                title: TERM_LABELS[k][1],
              },
              s.weights,
              (v) => {
                setSetting('weights', { ...s.weights, [k]: v });
              },
            ),
          ),
      ),
      h('h4', {}, 'Level mapping'),
      h(
        'p',
        { class: 'hint' },
        'Level index for each division, power and women’s net level: 1 = division 1, 9 = powerplay. Edits are remembered on this device and included in links.',
      ),
      h(
        'div',
        { class: 'settings_group levels' },
        L.LEVEL_ORDER.map((tok) =>
          h(
            'label',
            { class: 'setting' + (tok in state.levelEdits ? ' edited' : '') },
            [
              h(
                'span',
                {},
                /^\d+$/.test(tok)
                  ? `Div ${tok}`
                  : tok === 'PP'
                    ? 'Powerplay'
                    : /^W/.test(tok)
                      ? `Women’s ${tok}`
                      : `Power ${tok}`,
              ),
              h('input', {
                type: 'number',
                step: 0.125,
                min: 0,
                max: 12,
                value: levelTable()[tok],
                onchange: (e) => {
                  const v = Number(e.target.value);
                  if (!Number.isFinite(v)) return;
                  if (v === L.DEFAULT_LEVELS[tok]) delete state.levelEdits[tok];
                  else state.levelEdits[tok] = v;
                  lsSet(LS_LEVELS, state.levelEdits);
                  renderSettings();
                  renderPlayers();
                  changed();
                },
              }),
            ],
          ),
        ),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'link_btn',
          onclick: () => {
            state.levelEdits = {};
            lsSet(LS_LEVELS, null);
            renderSettings();
            renderPlayers();
            changed();
          },
        },
        'Reset level mapping',
      ),
    ]),
    h(
      'button',
      {
        type: 'button',
        class: 'link_btn',
        onclick: () => {
          state.settings = {
            ...structuredClone(DEFAULTS),
            system: state.settings.system,
          };
          renderSettings();
          renderPlayers();
          changed();
        },
      },
      'Reset settings to defaults',
    ),
  );
}

// ---------------------------------------------------------------------------
// Calculation
// ---------------------------------------------------------------------------

function calculate() {
  if (validationProblem() || !state.ready || state.busy) return;
  const prep = prepare();
  const settings = pySettings(prep);
  const request = L.buildRequest(prep, settings, locksFor(prep));
  state.busy = true;
  updateCalcButton();

  const done = (out) => {
    state.calc = {
      prep,
      request,
      out,
      selected: 0,
      pick: null,
    };
    for (const res of out.results) res.original = null;
    state.stale = false;
    state.busy = false;
    $('#stale_hint').textContent =
      'Players or settings have changed since this was calculated.';
    renderResults();
    updateCalcButton();
    saveSoon();
    $('#results_panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const fail = (err) => {
    console.error(err);
    const msg = $('#calc_message');
    msg.hidden = false;
    msg.classList.remove('soft');
    msg.textContent = `Something went wrong while calculating: ${err.message || err}`;
    state.busy = false;
    state.progress = null;
    $('#opt_progress').hidden = true;
    updateCalcButton();
  };
  runStepwise(request, done, fail);
}

// The optimizer runs in a worker; the page asks it for a chunk of steps at a
// time (about CHUNK_MS each) so it can draw progress and stop early.
const CHUNK_MS = 80;
const reducedMotion = () =>
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

async function runStepwise(request, done, fail) {
  let prog;
  try {
    const st = JSON.parse(await api.start(JSON.stringify(request)));
    if (st.error) throw new Error(st.error);
    prog = {
      total: st.total,
      vals: [],
      firstCost: null,
      cost: null,
      t0: performance.now(),
      elapsed: null,
      shown: 0,
      scale: 0,
      stop: false,
    };
    state.progress = prog;
    $('#opt_progress').hidden = false;
    $('#stop_button').hidden = false;
    $('#calc_message').hidden = true;
    requestAnimationFrame(() => drawProgressBar(prog));
    let chunk = 4;
    for (;;) {
      const t = performance.now();
      const o = JSON.parse(await api.advance(chunk));
      const dt = performance.now() - t;
      chunk = Math.max(
        1,
        Math.min(20000, Math.round((chunk * CHUNK_MS) / Math.max(dt, 1))),
      );
      prog.vals.push(...o.values);
      prog.cost = o.cost;
      prog.firstCost ??= o.cost;
      updateCalcButton();
      if (o.done) break;
      if (prog.stop) {
        prog.total = prog.vals.length;
        break;
      }
    }
    prog.elapsed = performance.now() - prog.t0;
    $('#stop_button').hidden = true;
    done(JSON.parse(await api.finish()));
  } catch (err) {
    $('#stop_button').hidden = true;
    fail(err);
  }
}

// Cubehelix (D. A. Green 2011), as in the Rotation Finder's progress bar.
function cubehelix(lam, amp, start = 0.5, rot = -1.5, gamma = 1) {
  const l = lam ** gamma;
  const a = (amp * l * (1 - l)) / 2;
  const phi = 2 * Math.PI * (start / 3 + 1 + rot * lam);
  const c = Math.cos(phi),
    s = Math.sin(phi);
  const ch = (v) => Math.round(255 * Math.max(0, Math.min(1, v)));
  return `rgb(${ch(l + a * (-0.14861 * c + 1.78277 * s))},${ch(l + a * (-0.29227 * c - 0.90649 * s))},${ch(l + a * 1.97294 * c)})`;
}

// Same drawing as the Rotation Finder: width is iterations, height the
// improvement so far, colour how recent the last improvement was.
function drawProgressBar(prog) {
  const canvas = $('#opt_canvas');
  if (!prog || prog !== state.progress || !canvas) return;
  const box = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const W = Math.max(1, Math.round(box.width * dpr)),
    H = Math.max(1, Math.round(box.height * dpr));
  if (canvas.width !== W || canvas.height !== H) {
    canvas.width = W;
    canvas.height = H;
  }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, W, H);

  const { total, vals } = prog;
  const n = vals.length;
  const instant = reducedMotion();
  const gap = n - prog.shown;
  prog.shown = instant
    ? n
    : Math.min(n, prog.shown + Math.max(gap * 0.2, total / 40));
  const v0 = n ? vals[0] : 0;
  const gain = n ? vals[n - 1] - v0 : 0;
  prog.scale =
    instant || prog.scale <= 0 ? gain : prog.scale + (gain - prog.scale) * 0.15;

  const FLOOR = 0.22;
  const lastCol = Math.floor((prog.shown / total) * W);
  const at = (step) => vals[Math.min(n - 1, Math.max(0, step))];
  const decay = 0.5 ** (24 / W);
  let recent = 0;
  for (let x = 0; x < lastCol; x++) {
    const a = Math.floor((x * total) / W),
      b = Math.max(a + 1, Math.floor(((x + 1) * total) / W));
    const from = x === 0 ? v0 : at(a - 1);
    const to = at(b - 1);
    recent = recent * decay + (to - from);
    const frac = prog.scale > 0 ? Math.min(1, (to - v0) / prog.scale) : 0;
    const hgt = Math.round(H * (FLOOR + (1 - FLOOR) * frac));
    const vivid =
      recent > 0 && gain > 0
        ? Math.max(0, Math.min(1, 1 + Math.log10(recent / gain) / 2.5))
        : 0;
    ctx.fillStyle = cubehelix(0.3 + (0.55 * x) / W, 2 * vivid);
    ctx.fillRect(x, H - hgt, 1, hgt);
  }
  if (prog.elapsed == null && lastCol < W) {
    ctx.fillStyle = 'rgba(43, 38, 34, 0.55)';
    ctx.fillRect(lastCol, 0, Math.max(1, Math.round(1.5 * dpr)), H);
  }

  const step = Math.min(total, Math.round(prog.shown));
  const settled =
    prog.elapsed != null &&
    prog.shown >= n &&
    Math.abs(prog.scale - gain) <= 1e-9 + gain * 1e-3;
  const iters = (k) => Math.max(0, k - 1).toLocaleString();
  $('#opt_left').textContent =
    prog.elapsed != null && settled
      ? `${iters(total)} iterations in ${(prog.elapsed / 1000).toFixed(1)} s`
      : `Iteration ${iters(step)} of ${iters(total)}`;
  if (prog.cost != null) {
    const d = prog.firstCost - prog.cost;
    $('#opt_right').replaceChildren(
      'best score ',
      h('b', {}, fmt(prog.cost, 2)),
      d > 0 ? h('span', { class: 'gain' }, ` (−${fmt(d, 2)})`) : '',
    );
  }
  if (!settled) requestAnimationFrame(() => drawProgressBar(prog));
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

const teamName = (t) => state.teamNames[t] || `Team ${t + 1}`;

function mainRole(counts) {
  const entries = Object.entries(counts || {}).sort((a, b) => b[1] - a[1]);
  return entries.length ? entries[0][0] : null;
}

function systemText(team) {
  if (!team.adv) return '4-2';
  if (team.adv === team.n) return '5-1 / 6-2';
  return `back-row setter in ${team.adv} of ${team.n}`;
}

// key: number missing, then the roles that could be the missing ones ("1SM":
// one short, a setter or a middle; either way, since someone in that front
// row listed both and can't play both).
function gapText(key, k, n) {
  const ROLE = {
    S: 'setter',
    M: 'middle',
    H: 'hitter',
    O: 'outside',
    R: 'right side',
  };
  const count = Number(key[0]) || 1;
  const roles = [...key.slice(1)].map((l) => ROLE[l] || l);
  const where = `in ${k} of ${n} rotation${n === 1 ? '' : 's'}`;
  if (count === 1 && roles.length === 1) return `No ${roles[0]} ${where}`;
  if (count === 1)
    return `Short a ${roles.slice(0, -1).join(', ')} or ${roles.at(-1)} ${where}`;
  if (count >= roles.length) return `No ${roles.join(' or ')} ${where}`;
  return `Short ${count} of ${roles.join(' / ')} ${where}`;
}

function summaryLine(calc, res) {
  const players = calc.request.players;
  const parts = [];
  const missing = res.teams.reduce((a, t) => a + t.missing, 0);
  const rotations = res.teams.reduce((a, t) => a + t.n, 0);
  parts.push(
    missing === 0
      ? 'Every front row covered'
      : `Front rows ${Math.round((100 * (3 * rotations - missing)) / (3 * rotations))}% covered (${plural(missing, 'gap')})`,
  );
  const Rs = res.teams.map((t) => t.mean_R);
  parts.push(`avg levels within ${fmt(Math.max(...Rs) - Math.min(...Rs), 2)}`);
  const T = res.teams.length;
  const top = players
    .map((p, i) => [p.s, i])
    .sort((a, b) => b[0] - a[0])
    .slice(0, T)
    .map(([, i]) => res.assignment[i]);
  parts.push(`top ${T} players on ${plural(new Set(top).size, 'team')}`);
  if (calc.request.settings.advanced) {
    const adv = res.teams.reduce((a, t) => a + t.adv, 0);
    parts.push(`back-row setter in ${adv} of ${rotations} rotations`);
  }
  const blanks = res.teams.map(
    (t) => t.order.filter((i) => players[i].u >= 0.999).length,
  );
  if (blanks.some(Boolean)) parts.push(`no-level players ${blanks.join('/')}`);
  if (res.soft?.length) {
    const kept = res.soft.reduce((a, [k]) => a + k, 0);
    const all = res.soft.reduce((a, [, n]) => a + n, 0);
    parts.push(
      kept === all
        ? 'same-team requests all kept'
        : `same-team requests: ${kept} of ${all} players together`,
    );
  }
  return parts.join(' · ');
}

function renderResults() {
  const calc = state.calc;
  $('#results_panel').hidden = false;
  $('#stale_hint').hidden = !state.stale;
  const tabs = $('#result_tabs');
  tabs.replaceChildren(
    ...calc.out.results.map((res, k) =>
      h(
        'button',
        {
          type: 'button',
          class:
            'result_tab' +
            (k === calc.selected ? ' selected' : '') +
            (res.original ? ' edited' : ''),
          'aria-pressed': k === calc.selected,
          onclick: () => {
            calc.selected = k;
            calc.pick = null;
            renderResults();
            saveSoon();
          },
        },
        [
          h('span', { class: 'rank' }, `#${k + 1}`),
          h('span', { class: 'score' }, fmt(res.total, 2)),
        ],
      ),
    ),
  );
  renderResultView();
}

function renderResultView() {
  const calc = state.calc;
  const res = calc.out.results[calc.selected];
  const view = $('#result_view');
  if (!res) {
    view.replaceChildren(h('p', { class: 'message' }, 'No results.'));
    return;
  }
  const players = calc.request.players;
  const info = calc.out.info;
  const maxS = Math.max(...res.teams.map((t) => t.mean_s));
  const minS = Math.min(...players.map((p) => p.s));
  const unitOf = calc.prep.unitOf;
  const unitSize = (i) => calc.prep.units[unitOf[i]].members.length;
  const idOf = (i) => calc.prep.players[i].id;

  const breakdown = h('table', { class: 'breakdown' }, [
    h('tr', {}, [
      h('th', {}, 'Term'),
      h('th', {}, 'Value'),
      h('th', {}, '× weight'),
    ]),
    ...Object.keys(TERM_LABELS)
      .filter((k) => res.weighted[k] !== 0 || res.terms[k] !== 0)
      .map((k) =>
        h('tr', { title: TERM_LABELS[k][1] }, [
          h('td', {}, TERM_LABELS[k][0]),
          h('td', {}, fmt(res.terms[k], 3)),
          h('td', {}, fmt(res.weighted[k], 3)),
        ]),
      ),
    h('tr', { class: 'total' }, [
      h('td', {}, 'Total (lower is better)'),
      h('td', {}, ''),
      h('td', {}, fmt(res.total, 3)),
    ]),
  ]);

  const teamCards = res.teams.map((team, t) => {
    const lockedTeam = team.order.every((i) => state.locks.get(idOf(i)) === t);
    const gaps = Object.entries(team.gaps || {}).sort((a, b) => b[1] - a[1]);
    return h(
      'div',
      {
        class:
          'team_card' +
          (calc.pick != null && res.assignment[calc.pick] !== t ? ' drop' : ''),
        onclick: (e) => {
          if (
            calc.pick != null &&
            !e.target.closest('.pl') &&
            !e.target.closest('input,button,a')
          )
            moveTo(t);
        },
      },
      [
        h('div', { class: 'team_head' }, [
          h('input', {
            class: 'team_name',
            value: teamName(t),
            'aria-label': 'Team name',
            onchange: (e) => {
              state.teamNames[t] =
                e.target.value.trim() === `Team ${t + 1}`
                  ? ''
                  : e.target.value.trim();
              saveSoon();
            },
            onclick: (e) => {
              if (calc.pick != null) {
                e.preventDefault();
                moveTo(t);
              }
            },
          }),
          h(
            'button',
            {
              type: 'button',
              class: 'lock_btn' + (lockedTeam ? ' on' : ''),
              title: lockedTeam
                ? 'Unlock this team'
                : 'Lock this team for the next run',
              'aria-pressed': lockedTeam,
              onclick: () => {
                for (const i of team.order) {
                  if (lockedTeam) state.locks.delete(idOf(i));
                  else state.locks.set(idOf(i), t);
                }
                renderResultView();
                saveSoon();
              },
            },
            lockedTeam ? '🔒' : '🔓',
          ),
        ]),
        h('div', { class: 'team_meta' }, [
          h(
            'span',
            { class: 'sys' + (team.adv ? ' adv' : '') },
            systemText(team),
          ),
          h('span', {}, `${team.n} players`),
          h(
            'a',
            {
              class: 'rf_link',
              href: L.rotationFinderLink(
                team.order.map((i) => calc.prep.players[i]),
                team.adv ? '62' : '42',
                state.settings.offRight,
              ),
              target: '_blank',
              rel: 'noopener',
              title: `Open this team in the Rotation Finder (${team.adv ? '6-2 / 5-1' : '4-2'}), with listed positions rated best and others “if needed”`,
            },
            'Rotations ↗',
          ),
          h(
            'span',
            { title: 'Average level index (lower is stronger)' },
            `avg ${fmt(team.mean_R, 2)}`,
          ),
          team.unknown > 0.05
            ? h(
                'span',
                { title: 'Players with no level (stale levels count partly)' },
                `? ${fmt(team.unknown, 1)}`,
              )
            : null,
        ]),
        h(
          'div',
          { class: 'sbar', title: `Average strength ${fmt(team.mean_s, 2)}` },
          [
            h('span', {
              style: `width:${Math.max(3, (100 * (team.mean_s - minS * 0.9)) / Math.max(1e-9, maxS - minS * 0.9))}%`,
            }),
          ],
        ),
        gaps.length
          ? h(
              'div',
              { class: 'gaps' },
              gaps.map(([l, k]) =>
                h(
                  'span',
                  {
                    class: 'gap',
                    title:
                      l.length > 2
                        ? 'Someone in that front row listed more than one of these, but can only play one'
                        : null,
                  },
                  gapText(l, k, team.n),
                ),
              ),
            )
          : null,
        h(
          'ol',
          { class: 'serve_order', title: 'Serving order' },
          team.order.map((i, k) => {
            const p = players[i];
            const role = mainRole(team.roles[k]);
            const counts = team.roles[k] || {};
            const offRole = role && !(p.roles & CHIP_ROLES[role]);
            const locked = state.locks.get(idOf(i)) === t;
            const linked = unitSize(i) > 1;
            return h(
              'li',
              {
                class:
                  'pl' +
                  (calc.pick === i ? ' picked' : '') +
                  (calc.pick != null && unitOf[calc.pick] === unitOf[i]
                    ? ' picked_unit'
                    : ''),
                onclick: (e) => {
                  if (e.target.closest('.lock_btn')) return;
                  pickPlayer(i);
                },
              },
              [
                role
                  ? h(
                      'span',
                      {
                        class:
                          `chip r_${ROLE_CHIPS[role].cls}` +
                          (offRole ? ' off' : ''),
                        title:
                          Object.entries(counts)
                            .map(
                              ([l, c]) =>
                                `${ROLE_CHIPS[l].name}: ${plural(c, 'rotation')}`,
                            )
                            .join('\n') +
                          (offRole ? `\n(didn’t list this: fills a gap)` : ''),
                      },
                      role,
                    )
                  : h('span', { class: 'chip' }, '·'),
                h('span', { class: 'nm' }, p.name),
                ...noteTags(calc.prep.players[i].note),
                linked
                  ? h(
                      'span',
                      {
                        class: 'link',
                        title:
                          'Plays with: ' +
                          calc.prep.units[unitOf[i]].members
                            .filter((j) => j !== i)
                            .map((j) => players[j].name)
                            .join(', '),
                      },
                      '🔗',
                    )
                  : null,
                h(
                  'span',
                  { class: 'lv' + (p.u >= 0.999 ? ' unknown' : '') },
                  p.u >= 0.999 ? '?' : fmt(p.R, 1),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'lock_btn small' + (locked ? ' on' : ''),
                    title: locked
                      ? 'Unlock'
                      : `Lock to ${teamName(t)} for the next run`,
                    onclick: () => {
                      for (const j of calc.prep.units[unitOf[i]].members) {
                        if (locked) state.locks.delete(idOf(j));
                        else state.locks.set(idOf(j), t);
                      }
                      renderResultView();
                      saveSoon();
                    },
                  },
                  locked ? '🔒' : '',
                ),
              ],
            );
          }),
        ),
      ],
    );
  });

  view.replaceChildren(
    h('div', { class: 'result_head' }, [
      h('p', { class: 'summary' }, summaryLine(calc, res)),
      h('p', { class: 'scoreline' }, [
        `Score ${fmt(res.total, 2)}`,
        res.original
          ? h(
              'span',
              { class: 'was' },
              ` · edited (was ${fmt(res.original.total, 2)}) `,
            )
          : null,
        res.original
          ? h(
              'button',
              { type: 'button', class: 'link_btn', onclick: undoEdits },
              'Undo all edits',
            )
          : null,
        info.size_relaxed
          ? h(
              'span',
              { class: 'warn' },
              ` · Groups don’t allow team sizes within one of each other: sizes ${info.lo}–${info.hi}.`,
            )
          : null,
      ]),
      h('details', { class: 'breakdown_box' }, [
        h('summary', {}, 'Score breakdown'),
        breakdown,
      ]),
      h('div', { class: 'result_actions' }, [
        h(
          'button',
          { type: 'button', class: 'secondary', onclick: copyText },
          'Copy as text',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'secondary',
            onclick: copySheetColumn,
            title:
              'Team numbers in player-list order, for the sheet’s OP Team column',
          },
          'Copy OP Team column',
        ),
        h(
          'button',
          { type: 'button', class: 'secondary', onclick: exportCsv },
          'Export CSV',
        ),
        h(
          'button',
          { type: 'button', class: 'secondary', onclick: present },
          'Full screen',
        ),
        state.locks.size
          ? h(
              'button',
              {
                type: 'button',
                class: 'link_btn',
                onclick: () => {
                  state.locks = new Map();
                  renderResultView();
                  saveSoon();
                },
              },
              `Clear ${plural(state.locks.size, 'lock')}`,
            )
          : null,
      ]),
      h(
        'p',
        { class: 'hint' },
        calc.pick != null
          ? `Tap a player on another team to swap with ${players[calc.pick].name}, or another team’s name to move them there. Tap again to cancel.`
          : 'Players are listed in serving order with the role they play most in the front row. Tap two players on different teams to swap them.',
      ),
    ]),
    h('div', { class: 'teams_grid' }, teamCards),
  );
}

function pickPlayer(i) {
  const calc = state.calc;
  if (calc.pick == null) {
    calc.pick = i;
  } else if (
    calc.pick === i ||
    calc.prep.unitOf[calc.pick] === calc.prep.unitOf[i]
  ) {
    calc.pick = null;
  } else {
    const res = calc.out.results[calc.selected];
    if (res.assignment[calc.pick] === res.assignment[i]) calc.pick = i;
    else {
      swapUnits(calc.pick, i);
      calc.pick = null;
    }
  }
  renderResultView();
}

function sizesAfter(res, changes) {
  const sizes = res.teams.map((t) => t.n);
  for (const [i, to] of changes) {
    sizes[res.assignment[i]] -= 1;
    sizes[to] += 1;
  }
  return sizes;
}

function sizeProblem(sizes) {
  const info = state.calc.out.info;
  const lo = Math.min(...sizes),
    hi = Math.max(...sizes);
  if (lo < info.lo || hi > info.hi)
    return `That would make teams of ${lo} and ${hi} players; sizes must stay within ${info.lo}–${info.hi}.`;
  return null;
}

function editAssignment(changes) {
  const calc = state.calc;
  const res = calc.out.results[calc.selected];
  const problem = sizeProblem(sizesAfter(res, changes));
  if (problem) {
    toast(problem);
    return;
  }
  const assignment = [...res.assignment];
  for (const [i, to] of changes) assignment[i] = to;
  rescore(calc.selected, assignment);
}

function swapUnits(a, b) {
  const calc = state.calc;
  const res = calc.out.results[calc.selected];
  const ta = res.assignment[a],
    tb = res.assignment[b];
  const ma = calc.prep.units[calc.prep.unitOf[a]].members;
  const mb = calc.prep.units[calc.prep.unitOf[b]].members;
  editAssignment([...ma.map((i) => [i, tb]), ...mb.map((i) => [i, ta])]);
}

function moveTo(t) {
  const calc = state.calc;
  const i = calc.pick;
  calc.pick = null;
  const res = calc.out.results[calc.selected];
  if (res.assignment[i] === t) {
    renderResultView();
    return;
  }
  editAssignment(
    calc.prep.units[calc.prep.unitOf[i]].members.map((j) => [j, t]),
  );
}

async function rescore(k, assignment, request = state.calc.request) {
  const calc = state.calc;
  const res = calc.out.results[k];
  try {
    const out = JSON.parse(
      await api.score(JSON.stringify({ ...request, assignment })),
    );
    if (state.calc !== calc) return;
    const original =
      res.original ||
      (request === calc.request ? { ...res, original: null } : null);
    calc.out.results[k] = { ...out, original };
    renderResults();
    saveSoon();
  } catch (err) {
    console.error(err);
    toast(`Couldn't rescore: ${err.message || err}`);
  }
}

function undoEdits() {
  const calc = state.calc;
  const res = calc.out.results[calc.selected];
  if (res.original) calc.out.results[calc.selected] = res.original;
  calc.pick = null;
  renderResults();
  saveSoon();
}

// Settings that only change scoring: rescore every result with them.
async function rescoreAll() {
  const calc = state.calc;
  if (!calc || !api) return;
  const settings = {
    ...calc.request.settings,
    ...pySettings(calc.prep),
    teams: calc.request.settings.teams,
  };
  calc.request = { ...calc.request, settings };
  for (let k = 0; k < calc.out.results.length; k++) {
    const res = calc.out.results[k];
    const out = JSON.parse(
      await api.score(
        JSON.stringify({ ...calc.request, assignment: res.assignment }),
      ),
    );
    if (state.calc !== calc) return;
    let original = res.original;
    if (original) {
      const o = JSON.parse(
        await api.score(
          JSON.stringify({ ...calc.request, assignment: original.assignment }),
        ),
      );
      original = { ...o, original: null };
    }
    calc.out.results[k] = { ...out, original };
  }
  renderResults();
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

function teamsText(calc, res) {
  const players = calc.request.players;
  return res.teams
    .map((team, t) => {
      const lines = team.order.map((i, k) => {
        const role = mainRole(team.roles[k]);
        return `${k + 1}. ${players[i].name}${role ? ` (${ROLE_CHIPS[role].name.split(' ')[0]})` : ''}`;
      });
      return `${teamName(t)} — ${systemText(team)}\n${lines.join('\n')}`;
    })
    .join('\n\n');
}

// The sheet's "OP Team" column: one line per player in the player list's
// order (the sheet's row order when imported), team number or X for players
// not present, to paste straight back into the sheet.
function copySheetColumn() {
  const calc = state.calc;
  const res = calc.out.results[calc.selected];
  const teamOf = new Map(
    calc.prep.players.map((p, i) => [p.id, res.assignment[i]]),
  );
  const lines = state.players.map((p) =>
    !p.present ? 'X' : teamOf.has(p.id) ? String(teamOf.get(p.id) + 1) : '',
  );
  const missing = state.players.filter(
    (p) => p.present && !teamOf.has(p.id),
  ).length;
  const text = lines.join('\n');
  const ok = () =>
    toast(
      `Copied ${plural(lines.length, 'row')} of team numbers in player-list order: paste into the sheet’s OP Team column.` +
        (missing
          ? ` ${plural(missing, 'player')} added since the run ${missing === 1 ? 'has' : 'have'} no team.`
          : ''),
      7000,
    );
  if (navigator.clipboard && window.isSecureContext)
    navigator.clipboard
      .writeText(text)
      .then(ok, () => prompt('Copy the column:', text));
  else prompt('Copy the column:', text);
}

function copyText() {
  const calc = state.calc;
  const text = teamsText(calc, calc.out.results[calc.selected]);
  const ok = () => toast('Teams copied as text.');
  if (navigator.clipboard && window.isSecureContext)
    navigator.clipboard
      .writeText(text)
      .then(ok, () => prompt('Copy the teams:', text));
  else prompt('Copy the teams:', text);
}

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function exportCsv() {
  const calc = state.calc;
  const res = calc.out.results[calc.selected];
  const pos = new Map();
  res.teams.forEach((team, t) =>
    team.order.forEach((i, k) => pos.set(i, [t, k])),
  );
  const header = [
    'Team',
    'Serve order',
    'Division Team',
    'Name',
    'Positions',
    'Division Level',
    'Power Level',
    'Group Request',
    'Note',
    'Level index',
  ];
  const order = [];
  const rows = calc.prep.players.map((p, i) => {
    const [t, k] = pos.get(i);
    order.push([t, k]);
    return [
      teamName(t),
      k + 1,
      p.divTeam,
      p.name,
      p.listed
        ? L.ROLE_LIST.filter((r) => p.roles & r.bit)
            .map((r) => r.name.toLowerCase())
            .join(',')
        : '',
      p.divLevel,
      p.powerLevel,
      p.group,
      p.note,
      fmt(calc.request.players[i].R, 2),
    ];
  });
  // by team number, then serving order
  const idx = rows.map((_, i) => i);
  idx.sort((a, b) => order[a][0] - order[b][0] || order[a][1] - order[b][1]);
  rows.splice(0, rows.length, ...idx.map((i) => rows[i]));
  const csv =
    [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') +
    '\r\n';
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  const a = h('a', { href: url, download: 'teams.csv' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function present() {
  const calc = state.calc;
  const res = calc.out.results[calc.selected];
  const players = calc.request.players;
  const view = $('#present_view');
  view.replaceChildren(
    h('div', { class: 'present_bar' }, [
      h(
        'button',
        { type: 'button', class: 'secondary', onclick: () => window.print() },
        'Print',
      ),
      h(
        'button',
        { type: 'button', class: 'secondary', onclick: closePresent },
        'Close',
      ),
    ]),
    h(
      'div',
      { class: 'present_grid' },
      res.teams.map((team, t) =>
        h('div', { class: 'present_team' }, [
          h('h2', {}, teamName(t)),
          h(
            'ol',
            {},
            team.order.map((i, k) => {
              const role = mainRole(team.roles[k]);
              return h('li', {}, [
                h('span', {}, players[i].name),
                role
                  ? h('span', { class: `chip r_${ROLE_CHIPS[role].cls}` }, role)
                  : null,
              ]);
            }),
          ),
        ]),
      ),
    ),
  );
  view.hidden = false;
  document.body.classList.add('presenting');
  view.requestFullscreen?.().catch(() => {});
}

function closePresent() {
  $('#present_view').hidden = true;
  document.body.classList.remove('presenting');
  if (document.fullscreenElement) document.exitFullscreen?.();
}

async function copyLink() {
  await saveToUrl();
  const url = location.href;
  const done = () =>
    toast('Link copied. It opens this exact setup, including player names.');
  if (navigator.clipboard && window.isSecureContext)
    navigator.clipboard
      .writeText(url)
      .then(done, () => prompt('Copy this link:', url));
  else prompt('Copy this link:', url);
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function connectOptimizer() {
  const el = document.querySelector('script[type="py"][worker]');
  try {
    while (!el.xworker) await new Promise((r) => setTimeout(r, 50));
    await el.xworker.ready;
    api = el.xworker.sync;
    // the exports are there once main.py has run; wait for them
    for (let k = 0; typeof api.start !== 'function' && k < 600; k++)
      await new Promise((r) => setTimeout(r, 50));
    state.ready = true;
    updateCalcButton();
    warmOfflineCache();
    if (pendingResult) showLinkedResult(pendingResult);
  } catch (err) {
    console.error(err);
    const msg = $('#calc_message');
    msg.hidden = false;
    msg.textContent = `The optimizer failed to load: ${err.message || err}`;
  }
}

// A link carried a chosen split: rescore it and show it as the only result.
async function showLinkedResult(pairs) {
  pendingResult = null;
  const prep = prepare();
  const byId = new Map(pairs);
  const assignment = prep.players.map((p) => byId.get(p.id));
  if (assignment.some((t) => t == null || t >= prep.teams)) return;
  // units must still be whole
  if (
    prep.units.some(
      (u) => new Set(u.members.map((i) => assignment[i])).size > 1,
    )
  )
    return;
  const request = L.buildRequest(prep, pySettings(prep), locksFor(prep));
  try {
    const out = JSON.parse(
      await api.score(JSON.stringify({ ...request, assignment })),
    );
    const sizes = out.teams.map((t) => t.n);
    state.calc = {
      prep,
      request,
      out: {
        results: [{ ...out, original: null }],
        info: {
          lo: Math.min(...sizes, Math.floor(prep.players.length / prep.teams)),
          hi: Math.max(...sizes, Math.ceil(prep.players.length / prep.teams)),
          size_relaxed: false,
        },
      },
      selected: 0,
      pick: null,
    };
    state.stale = false;
    renderResults();
  } catch (err) {
    console.warn('Could not show the linked result:', err);
  }
}

const DEPLOYED = !!document.querySelector('script[src*="app.js?v="]');

function registerServiceWorker() {
  if (!DEPLOYED || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker
    .register('sw.js', { scope: './' })
    .catch((err) => console.warn('Offline support unavailable:', err));
}

// See the Rotation Finder: hand the service worker what the page loaded from
// other origins so the next visit works offline.
function warmOfflineCache() {
  if (!DEPLOYED || !('serviceWorker' in navigator)) return;
  const urls = performance
    .getEntriesByType('resource')
    .map((e) => e.name)
    .filter(
      (u) => u.startsWith('https:') && new URL(u).origin !== location.origin,
    );
  navigator.serviceWorker.ready
    .then((reg) => reg.active?.postMessage({ type: 'warm', urls }))
    .catch(() => {});
}

async function init() {
  registerServiceWorker();
  await loadFromUrl();
  renderMode();
  renderPlayers();
  renderSettings();
  $('#import_details').open = !state.players.length;

  for (const btn of document.querySelectorAll('.mode_btn'))
    btn.addEventListener('click', () => setSetting('system', btn.dataset.mode));
  $('#add_player_button').addEventListener('click', addPlayer);
  $('#clear_players_button').addEventListener('click', () => {
    if (state.players.length) clearPlayers();
  });
  $('#calculate_button').addEventListener('click', calculate);
  $('#stop_button').addEventListener('click', () => {
    if (state.progress) state.progress.stop = true;
  });
  $('#copy_link_button').addEventListener('click', copyLink);
  $('#help_button').addEventListener('click', () =>
    $('#help_dialog').showModal(),
  );
  $('#help_dialog').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) e.currentTarget.close();
  });
  $('#file_input').addEventListener(
    'change',
    (e) => e.target.files[0] && onFile(e.target.files[0]),
  );
  $('#paste_box').addEventListener('input', debounce(onPaste, 300));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('#present_view').hidden) closePresent();
      else if (state.calc?.pick != null) {
        state.calc.pick = null;
        renderResultView();
      }
    }
  });
  window.addEventListener(
    'resize',
    debounce(() => drawProgressBar(state.progress), 100),
  );
  connectOptimizer();
}

// Clearing is undoable from the toast rather than confirmed up front.
function clearPlayers() {
  const before = {
    players: state.players,
    broken: state.broken,
    locks: state.locks,
    teamNames: state.teamNames,
  };
  state.players = [];
  state.broken = new Set();
  state.locks = new Map();
  state.teamNames = [];
  renderPlayers();
  changed();
  $('#import_details').open = true;
  toast(
    [
      'Player list cleared. ',
      h(
        'button',
        {
          type: 'button',
          class: 'link_btn',
          onclick: () => {
            Object.assign(state, before);
            renderPlayers();
            changed();
            $('#toast').hidden = true;
          },
        },
        'Undo',
      ),
    ],
    8000,
  );
}

init();
