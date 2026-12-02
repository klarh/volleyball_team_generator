'use strict';
// Input handling with no DOM: spreadsheet text, column mapping, levels,
// positions, group requests and units. Loaded as a plain script by the page
// (as `TeamLib`) and with require() by the tests and tools.

(function (root) {
  // -------------------------------------------------------------------------
  // Roles
  // -------------------------------------------------------------------------

  const S = 1,
    M = 2,
    O = 4,
    P = 8;
  const ALL_ROLES = S | M | O | P;
  const ROLE_LIST = [
    { bit: S, key: 'S', short: 'S', name: 'Setter' },
    { bit: M, key: 'M', short: 'M', name: 'Middle' },
    { bit: O, key: 'O', short: 'OH', name: 'Outside' },
    { bit: P, key: 'P', short: 'OPP', name: 'Opposite' },
  ];

  // Token -> role bits. Matched on the lowercased token with spaces removed;
  // anything starting with one of PREFIXES also matches (sign-up forms say
  // "Setter", "Mid", "Outside Hitter", ...).
  const ROLE_TOKENS = {
    s: S,
    set: S,
    setter: S,
    m: M,
    mb: M,
    mid: M,
    middle: M,
    middleblocker: M,
    o: O,
    oh: O,
    out: O,
    outside: O,
    outsidehitter: O,
    left: O,
    lefthitter: O,
    opp: P,
    oppo: P,
    opposite: P,
    rs: P,
    right: P,
    rightside: P,
    righthitter: P,
    pin: O | P,
    pins: O | P,
    hitter: O | P,
    hit: O | P,
    hitting: O | P,
    any: ALL_ROLES,
    all: ALL_ROLES,
    anything: ALL_ROLES,
    flex: ALL_ROLES,
  };
  const ROLE_PREFIXES = [
    ['set', S],
    ['mid', M],
    ['out', O],
    ['opp', P],
    ['right', P],
    ['left', O],
  ];

  // Returns { roles, listed, warnings }. Blank (or nothing recognized) means
  // every role, with `listed` false.
  function parsePositions(text) {
    const warnings = [];
    let roles = 0;
    const tokens = String(text ?? '')
      .split(/[,;\/&+\n]|\band\b/i)
      .map((t) =>
        t
          .trim()
          .toLowerCase()
          .replace(/[\s.\-_()]+/g, ''),
      )
      .filter(Boolean);
    for (const tok of tokens) {
      let bits = ROLE_TOKENS[tok];
      if (bits == null)
        for (const [pre, b] of ROLE_PREFIXES)
          if (tok.startsWith(pre)) {
            bits = b;
            break;
          }
      if (bits == null) warnings.push(`Unknown position "${tok}"`);
      else roles |= bits;
    }
    return { roles: roles || ALL_ROLES, listed: roles !== 0, warnings };
  }

  function rolesText(roles) {
    if (roles === ALL_ROLES) return 'any';
    return ROLE_LIST.filter((r) => roles & r.bit)
      .map((r) => r.short)
      .join(', ');
  }

  // -------------------------------------------------------------------------
  // Levels
  // -------------------------------------------------------------------------

  // Level index R: 1 = division 1, larger is weaker. Keys are normalized
  // tokens (see levelToken).
  const DEFAULT_LEVELS = {
    1: 1.0,
    A: 1.0,
    5: 1.5,
    2: 2.0,
    B: 2.0,
    6: 2.5,
    3: 3.0,
    C: 3.0,
    7: 3.5,
    W1: 3.5,
    4: 4.0,
    D: 4.0,
    8: 4.25,
    E: 4.625,
    9: 5.0,
    W2: 5.0,
    F: 5.5,
    10: 6.0,
    G: 6.5,
    11: 7.0,
    W3: 7.0,
    12: 8.0,
    H: 8.5,
    PP: 9.0,
  };
  const LEVEL_ORDER = Object.keys(DEFAULT_LEVELS).sort(
    (a, b) => DEFAULT_LEVELS[a] - DEFAULT_LEVELS[b],
  );
  const R_MAX = 9;

  const SEASONS = { wi: 0, sp: 1, su: 2, fa: 3 };
  const SEASON_NAMES = ['winter', 'spring', 'summer', 'fall'];
  const SEASON_RE =
    /^(.*?)[\s\-\/]+(fa|fall|wi|win|winter|sp|spr|spring|su|sum|summer)\s*'?(\d{2}|\d{4})$/i;

  // Season index: 4 per year, winter < spring < summer < fall.
  function seasonIndex(year, season) {
    return year * 4 + season;
  }
  function seasonOfDate(d) {
    const m = d.getMonth(); // 0-based
    const s = m <= 2 ? 0 : m <= 5 ? 1 : m <= 7 ? 2 : 3;
    return seasonIndex(d.getFullYear(), s);
  }
  function seasonLabel(idx) {
    return `${SEASON_NAMES[idx % 4]} ${Math.floor(idx / 4)}`;
  }
  // "fa25", "fall 2025", ... -> season index, or null
  function parseSeason(text) {
    const m =
      /^\s*(fa|fall|wi|win|winter|sp|spr|spring|su|sum|summer)\s*'?(\d{2}|\d{4})\s*$/i.exec(
        String(text ?? ''),
      );
    if (!m) return null;
    let year = Number(m[2]);
    if (year < 100) year += 2000;
    return seasonIndex(year, SEASONS[m[1].slice(0, 2).toLowerCase()]);
  }

  function levelToken(t) {
    let s = String(t ?? '')
      .trim()
      .toUpperCase()
      .replace(/\s+/g, ' ');
    if (/^(PP|POWER ?PLAY|POWERPLAY)$/.test(s)) return 'PP';
    s = s.replace(/^(DIVISION|DIV\.?|LEVEL|LVL|POWER|PWR)\s*:?\s*/, '');
    s = s.replace(/^WOMEN'?S?\s*(NET)?\s*/, 'W').replace(/\s+/g, '');
    if (/^W[- ]?\d$/.test(s)) s = 'W' + s.slice(-1);
    return s;
  }

  // Parse one level cell. Returns null for blank, else
  // { R, season (index or null), token, warning }. R is null when the value
  // couldn't be read.
  // Cells that mean "no level".
  const NO_LEVEL = /^(none|n\/?a|-+|\?+|unknown|new|tbd)$/i;

  function parseLevel(text, table = DEFAULT_LEVELS) {
    const raw = String(text ?? '').trim();
    if (!raw || NO_LEVEL.test(raw)) return null;
    let body = raw;
    let season = null;
    const m = SEASON_RE.exec(raw);
    if (m) {
      body = m[1];
      season = parseSeason(m[2] + m[3]);
    }
    const tok = levelToken(body);
    if (tok in table)
      return { R: table[tok], season, token: tok, warning: null };
    // ranges like "5/6" or "C-D": the mean of both
    const r = /^([A-Z0-9]+)\s*[\/\-]\s*([A-Z0-9]+)$/.exec(tok);
    if (r && r[1] in table && r[2] in table)
      return {
        R: (table[r[1]] + table[r[2]]) / 2,
        season,
        token: tok,
        warning: `"${raw}" read as the mean of ${r[1]} and ${r[2]}`,
      };
    return {
      R: null,
      season,
      token: tok,
      warning: `Can't read level "${raw}"`,
    };
  }

  function median(xs) {
    if (!xs.length) return null;
    const s = [...xs].sort((a, b) => a - b);
    const k = s.length >> 1;
    return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2;
  }

  // Raw (no recency) combination of the readable levels, for the median
  // behind the unknown-level assumption.
  function rawCombined(levels, combine) {
    const ok = levels.filter((l) => l && l.R != null);
    if (!ok.length) return null;
    return combineValues(
      ok.map((l) => ({ R: l.R, w: 1, src: l.src })),
      combine,
    );
  }

  function combineValues(vals, combine) {
    const pick = (src) => vals.find((v) => v.src === src);
    switch (combine) {
      case 'division':
        return (pick('division') || vals[0]).R;
      case 'power':
        return (pick('power') || vals[0]).R;
      case 'stronger':
        return Math.min(...vals.map((v) => v.R));
      case 'weaker':
        return Math.max(...vals.map((v) => v.R));
      default: {
        const W = vals.reduce((a, v) => a + v.w, 0);
        return vals.reduce((a, v) => a + v.w * v.R, 0) / W;
      }
    }
  }

  // Default settings for levels and the optimizer inputs derived from them.
  const LEVEL_DEFAULTS = {
    combine: 'average', // average | division | power | stronger | weaker
    halfLife: 4, // seasons
    assumed: null, // R for unknown levels; null = median + 1
    gamma: 1.5, // top-player weight
    season: null, // current season index; null = from today's date
  };

  // Compute R_eff, strength s and unknown weight u for every player.
  // players: { divLevel, powerLevel, override } (strings / number or null).
  // Returns { players: [{ R, s, u, levels: [...], warnings }], assumed }.
  function normalizeLevels(players, opts = {}, table = DEFAULT_LEVELS) {
    const o = { ...LEVEL_DEFAULTS, ...opts };
    const now = o.season ?? seasonOfDate(new Date());
    const parsed = players.map((p) => {
      const d = parseLevel(p.divLevel, table);
      const w = parseLevel(p.powerLevel, table);
      if (d) d.src = 'division';
      if (w) w.src = 'power';
      return [d, w].filter(Boolean);
    });
    const known = parsed
      .map((ls) => rawCombined(ls, o.combine))
      .filter((v) => v != null);
    const med = median(known);
    const assumed =
      o.assumed != null && Number.isFinite(Number(o.assumed))
        ? Number(o.assumed)
        : Math.min(R_MAX, (med ?? 5) + 1);

    const out = players.map((p, i) => {
      const warnings = [];
      const levels = parsed[i].map((l) => {
        if (l.warning) warnings.push(l.warning);
        const age = l.season == null ? 0 : Math.max(0, now - l.season);
        const w = l.season == null ? 1 : 0.5 ** (age / o.halfLife);
        return {
          ...l,
          age,
          w,
          Reff: l.R == null ? null : w * l.R + (1 - w) * assumed,
        };
      });
      const ok = levels.filter((l) => l.Reff != null);
      let R, u;
      const ov = p.override;
      if (ov != null && ov !== '' && Number.isFinite(Number(ov))) {
        R = Math.max(1, Math.min(R_MAX, Number(ov)));
        u = 0;
      } else if (ok.length) {
        R = combineValues(
          ok.map((l) => ({ R: l.Reff, w: l.w, src: l.src })),
          o.combine,
        );
        u = 1 - Math.max(...ok.map((l) => l.w));
      } else {
        R = assumed;
        u = 1;
      }
      const s = (R_MAX + 1 - R) ** o.gamma;
      return { R, s, u, levels, warnings };
    });
    return { players: out, assumed, season: now };
  }

  // -------------------------------------------------------------------------
  // Spreadsheet text
  // -------------------------------------------------------------------------

  // CSV / TSV with quotes. The delimiter is a tab if the first line has
  // one, else whichever of , and ; is more common there.
  function parseDelimited(text) {
    text = String(text ?? '').replace(/^﻿/, '');
    const first = text.split(/\r?\n/, 1)[0] || '';
    const count = (c) => first.split(c).length - 1;
    const delim = count('\t') ? '\t' : count(';') > count(',') ? ';' : ',';
    const rows = [];
    let row = [],
      cell = '',
      q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') {
          if (text[i + 1] === '"') {
            cell += '"';
            i++;
          } else q = false;
        } else cell += c;
      } else if (c === '"' && cell === '') q = true;
      else if (c === delim) {
        row.push(cell);
        cell = '';
      } else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
      } else cell += c;
    }
    if (cell !== '' || row.length) {
      row.push(cell);
      rows.push(row);
    }
    return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
  }

  const FIELDS = [
    'divTeam',
    'name',
    'positions',
    'divLevel',
    'powerLevel',
    'group',
    'note',
    'captain',
    'opTeam',
  ];
  const FIELD_LABELS = {
    divTeam: 'Division team',
    name: 'Name',
    positions: 'Positions',
    divLevel: 'Division level',
    powerLevel: 'Power level',
    group: 'Group request',
    note: 'Note',
    captain: 'Division team captain',
    opTeam: 'Open-play team (only X = cancelled is used)',
  };
  const HEADER_SYNONYMS = {
    divTeam: ['division team', 'div team', 'divteam', 'team', 'league team'],
    name: ['name', 'player name', 'player', 'full name', 'names'],
    positions: [
      'positions',
      'position',
      'roles',
      'role',
      'registered position',
      'pos',
    ],
    divLevel: ['division level', 'division', 'div', 'div level', 'level'],
    powerLevel: ['power level', 'power', 'pwr', 'power lvl'],
    group: [
      'group request',
      'group',
      'requests',
      'request',
      'play with',
      'group requests',
      'teammate request',
    ],
    note: [
      'admin comment',
      'note',
      'notes',
      'comment',
      'comments',
      'admin note',
    ],
    // the sheet fills this in from division + team (current season only)
    captain: ['captain', 'captains', 'team captain', 'div captain'],
    // The sheet's own team-assignment column: what this tool produces, so
    // only "X" (cancelled) is read from it.
    opTeam: ['op team', 'open play team', 'assigned team'],
  };

  const normHeader = (h) =>
    String(h ?? '')
      .split(/\r?\n/)[0]
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();

  function headerScore(header, field) {
    const h = normHeader(header);
    if (!h) return 0;
    let best = 0;
    for (const syn of HEADER_SYNONYMS[field]) {
      if (h === syn) best = Math.max(best, 3);
      else if (h.startsWith(syn + ' ') || h.endsWith(' ' + syn))
        best = Math.max(best, h.split(' ').length <= 3 ? 1.5 : 0.5);
    }
    return best;
  }

  // Guess the mapping {field: column index or -1} for one header row.
  function guessMapping(header) {
    const pairs = [];
    header.forEach((h, c) =>
      FIELDS.forEach((f) => {
        const sc = headerScore(h, f);
        if (sc > 0) pairs.push([sc, f, c]);
      }),
    );
    pairs.sort((a, b) => b[0] - a[0] || a[2] - b[2]);
    const map = Object.fromEntries(FIELDS.map((f) => [f, -1]));
    const used = new Set();
    for (const [, f, c] of pairs) {
      if (map[f] >= 0 || used.has(c)) continue;
      map[f] = c;
      used.add(c);
    }
    return map;
  }

  // A remembered mapping over a fresh guess: the saved choices win, and a
  // field the saved mapping doesn't have (saved by an older version) keeps
  // its guess only if the saved mapping doesn't use that column already.
  function mergeMapping(guess, saved) {
    const map = { ...guess };
    const used = new Set(
      Object.values(saved || {}).filter((c) => Number.isInteger(c) && c >= 0),
    );
    for (const f of FIELDS) {
      if (saved && f in saved) map[f] = saved[f];
      else if (used.has(map[f])) map[f] = -1;
    }
    return map;
  }

  // The header row: the one among the first rows whose guessed mapping
  // finds the most fields (a name column is required).
  function findHeader(rows) {
    let best = { row: 0, score: -1, map: guessMapping(rows[0] || []) };
    rows.slice(0, 12).forEach((r, i) => {
      const map = guessMapping(r);
      const score =
        Object.values(map).filter((c) => c >= 0).length +
        (map.name >= 0 ? 10 : 0);
      if (score > best.score) best = { row: i, score, map };
    });
    return best;
  }

  // Rows under the header -> raw player records (strings), skipping rows
  // with no name.
  function extractPlayers(rows, headerRow, map) {
    const get = (r, f) => (map[f] >= 0 ? String(r[map[f]] ?? '').trim() : '');
    const out = [];
    for (const r of rows.slice(headerRow + 1)) {
      const name = get(r, 'name');
      if (!name) continue;
      // repeated header rows (e.g. a second header line)
      if (normHeader(name) && headerScore(name, 'name') >= 3) continue;
      out.push(Object.fromEntries(FIELDS.map((f) => [f, get(r, f)])));
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Names and group requests
  // -------------------------------------------------------------------------

  const normName = (s) =>
    String(s ?? '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9 ]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  function splitRequest(text) {
    return String(text ?? '')
      .split(/[,;\n&+\/]|\band\b/i)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function editDistance(a, b) {
    const m = a.length,
      n = b.length;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++)
        cur[j] = Math.min(
          prev[j] + 1,
          cur[j - 1] + 1,
          prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
        );
      prev = cur;
    }
    return prev[n];
  }

  // Resolve a requested name against the roster (array of names).
  // Returns { index } on a unique match, else { candidates: [indices] }
  // (empty when nothing is close).
  function resolveName(query, names, self = -1) {
    const q = normName(query);
    if (!q) return { candidates: [] };
    const norm = names.map(normName);
    const others = (f) =>
      norm.map((n, i) => (i !== self && f(n) ? i : -1)).filter((i) => i >= 0);
    const exact = others((n) => n === q);
    if (exact.length === 1) return { index: exact[0] };
    if (exact.length > 1) return { candidates: exact };
    const qFirst = q.split(' ')[0];
    const qWords = q.split(' ');
    // "Ana" -> unique first name; "Tom R" -> first name + initial
    const byFirst = others((n) => {
      const w = n.split(' ');
      if (qWords.length === 1) return w[0] === qFirst;
      return (
        w[0] === qFirst &&
        qWords.slice(1).every((qw, k) => (w[k + 1] || '').startsWith(qw))
      );
    });
    if (byFirst.length === 1) return { index: byFirst[0] };
    if (byFirst.length > 1) return { candidates: byFirst };
    const tol = q.length <= 4 ? 1 : 2;
    const scored = norm
      .map((n, i) => {
        if (i === self) return null;
        const d = Math.min(
          editDistance(q, n),
          editDistance(q, n.split(' ')[0]),
        );
        return d <= tol ? [d, i] : null;
      })
      .filter(Boolean)
      .sort((a, b) => a[0] - b[0]);
    if (
      scored.length === 1 ||
      (scored.length > 1 && scored[0][0] < scored[1][0])
    )
      return { index: scored[0][1] };
    return { candidates: scored.map((s) => s[1]) };
  }

  // -------------------------------------------------------------------------
  // Units
  // -------------------------------------------------------------------------

  class UnionFind {
    constructor(n) {
      this.p = Array.from({ length: n }, (_, i) => i);
    }
    find(x) {
      while (this.p[x] !== x) x = this.p[x] = this.p[this.p[x]];
      return x;
    }
    union(a, b) {
      a = this.find(a);
      b = this.find(b);
      if (a !== b) this.p[Math.max(a, b)] = Math.min(a, b);
    }
  }

  const teamKey = (t) =>
    String(t ?? '')
      .trim()
      .toLowerCase();

  // players: [{ divTeam, links: [player index] }] (links are resolved group
  // requests). divMode: 'ignore' | 'together' | 'split'. broken: Set of
  // "i-j" (i < j) links to ignore, and "team:<key>" for division teams
  // whose keep-together rule is off.
  // Returns units: [{ members, reasons: [{type, label, a, b}] }], with
  // members sorted and units ordered by first member.
  function buildUnits(players, divMode = 'together', broken = new Set()) {
    const uf = new UnionFind(players.length);
    const reasons = [];
    if (divMode === 'together') {
      const first = new Map();
      players.forEach((p, i) => {
        const k = teamKey(p.divTeam);
        if (!k || broken.has(`team:${k}`)) return;
        if (first.has(k)) {
          uf.union(first.get(k), i);
          reasons.push({
            type: 'team',
            label: p.divTeam.trim(),
            a: first.get(k),
            b: i,
          });
        } else first.set(k, i);
      });
    }
    players.forEach((p, i) =>
      (p.links || []).forEach((j) => {
        if (j == null || j === i || j < 0 || j >= players.length) return;
        const key = `${Math.min(i, j)}-${Math.max(i, j)}`;
        if (broken.has(key)) return;
        uf.union(i, j);
        reasons.push({ type: 'request', label: 'requested', a: i, b: j, key });
      }),
    );
    const groups = new Map();
    players.forEach((_, i) => {
      const r = uf.find(i);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r).push(i);
    });
    const units = [...groups.values()].map((members) => ({
      members,
      reasons: [],
    }));
    const unitOf = new Array(players.length);
    units.forEach((u, k) => u.members.forEach((i) => (unitOf[i] = k)));
    for (const r of reasons) units[unitOf[r.a]].reasons.push(r);
    return { units, unitOf };
  }

  // Default team count for a max team size.
  function defaultTeams(n, maxSize = 8) {
    return Math.max(2, Math.ceil(n / Math.max(1, maxSize)));
  }

  // -------------------------------------------------------------------------
  // Player records and the optimizer request
  // -------------------------------------------------------------------------

  // A player as the page keeps it. `roles` is a bitmask; `listed` is false
  // when the sign-up gave no positions (then roles is every role). `links`
  // are ids of players this one asked to play with; `choices` maps a
  // request text that didn't resolve on its own to the id picked for it
  // (or 0 to ignore it).
  function newPlayer(id, fields = {}) {
    return {
      id,
      name: '',
      divTeam: '',
      roles: ALL_ROLES,
      listed: false,
      divLevel: '',
      powerLevel: '',
      override: '',
      group: '',
      note: '',
      captain: '',
      choices: {},
      present: true,
      links: [],
      issues: [],
      ...fields,
    };
  }

  // Sign-up sheets number division teams within each division ("Team 3" of
  // division 10), so a bare number is keyed with the division: "10:3".
  function qualifyTeam(team, divLevel) {
    const t = String(team ?? '').trim();
    if (!/^\d+$/.test(t)) return t;
    const l = parseLevel(divLevel);
    return l && l.R != null ? `${l.token}:${t}` : t;
  }

  const CANCELLED = /cancel|withdr|dropped|no[\s-]?show/i;
  function isCancelled(r) {
    return (
      /^x$/i.test(String(r.opTeam ?? '').trim()) || CANCELLED.test(r.note || '')
    );
  }

  // Cancelled sign-ups are dropped; the array's `cancelled` property says
  // how many.
  function importRecords(records, firstId = 1) {
    const kept = records.filter((r) => !isCancelled(r));
    const players = kept.map((r, k) => {
      const pos = parsePositions(r.positions);
      return newPlayer(firstId + k, {
        name: r.name,
        divTeam: qualifyTeam(r.divTeam, r.divLevel),
        note: r.note || '',
        captain: r.captain || '',
        roles: pos.roles,
        listed: pos.listed,
        divLevel: r.divLevel,
        powerLevel: r.powerLevel,
        group: r.group,
        importWarnings: pos.warnings,
      });
    });
    resolveLinks(players);
    players.cancelled = records.length - kept.length;
    return players;
  }

  // Fill in links/issues from each player's group request text.
  // Admin comments asking for a shared team: "Same team 1 request", "same
  // team #2", "Same Team A" ask for everyone with the same label to be
  // together (no label: everyone with an unlabeled one); "same team as/with
  // <names>" names the players. These are soft requests, weighed in the
  // cost, unlike group requests. Returns { key } or { names } or null.
  const NOT_A_NAME = /^(glod|.*\beval.*|.*cancel.*|n\/?a|none|-+)$/i;

  function noteRequest(note) {
    const m = /\bsame[\s-]*team\b(.*)$/i.exec(String(note ?? ''));
    if (!m) return null;
    const rest = m[1].trim();
    const w = /^(?:as|with)\s+(.+)$/i.exec(rest);
    if (w) return { names: w[1].replace(/\s*\brequest(ed)?\b.*$/i, '') };
    const k = /^(?:#|no\.?|number)?\s*([0-9]+|[a-z])\b/i.exec(rest);
    return { key: k ? k[1].toLowerCase() : '' };
  }

  function resolveLinks(players) {
    const names = players.map((p) => p.name);
    const ids = new Set(players.map((p) => p.id));
    players.forEach((p, i) => {
      p.links = []; // hard: group requests
      p.softLinks = []; // soft: "same team as ..." comments
      p.issues = [];
      const nr = noteRequest(p.note);
      p.softKey = nr && nr.key != null ? nr.key : null;
      const resolve = (q, into) => {
        const chosen = p.choices?.[q];
        if (chosen === 0) return;
        if (chosen != null && ids.has(chosen)) {
          if (chosen !== p.id) into.push(chosen);
          return;
        }
        const r = resolveName(q, names, i);
        if (r.index != null) into.push(players[r.index].id);
        else
          p.issues.push({
            query: q,
            candidates: r.candidates.map((k) => players[k].id),
          });
      };
      // a comment column mapped as group requests: "same team ..." is the
      // soft request, and labels like GLOD or "eval" aren't names
      const gr = noteRequest(p.group);
      if (gr && p.softKey == null && gr.key != null) p.softKey = gr.key;
      if (!gr)
        for (const q of splitRequest(p.group))
          if (!NOT_A_NAME.test(q)) resolve(q, p.links);
      for (const names of [nr?.names, gr?.names])
        if (names)
          for (const q of splitRequest(names))
            if (!NOT_A_NAME.test(q)) resolve(q, p.softLinks);
    });
    return players;
  }

  // Everything the optimizer needs, from the present players.
  // opts: { levels (normalizeLevels options), table, divMode, broken (Set) }
  function prepare(allPlayers, opts = {}) {
    const players = allPlayers.filter((p) => p.present !== false);
    const norm = normalizeLevels(players, opts.levels, opts.table);
    const idx = new Map(players.map((p, i) => [p.id, i]));
    const withLinks = players.map((p) => ({
      divTeam: p.divTeam,
      links: (p.links || []).map((id) => idx.get(id)).filter((i) => i != null),
    }));
    const { units, unitOf } = buildUnits(
      withLinks,
      opts.divMode || 'together',
      opts.broken || new Set(),
    );
    const divIds = new Map();
    const div = players.map((p) => {
      const k = teamKey(p.divTeam);
      if (!k) return -1;
      if (!divIds.has(k)) divIds.set(k, divIds.size);
      return divIds.get(k);
    });
    // soft same-team requests: one group per comment label, plus a pair
    // for each "same team as <name>"
    const soft = [];
    const byKey = new Map();
    players.forEach((p, i) => {
      if (p.softKey == null) return;
      if (!byKey.has(p.softKey)) byKey.set(p.softKey, []);
      byKey.get(p.softKey).push(i);
    });
    for (const [key, members] of byKey)
      if (members.length > 1)
        soft.push({ label: key ? `same team ${key}` : 'same team', members });
    players.forEach((p, i) =>
      (p.softLinks || []).forEach((id) => {
        const j = idx.get(id);
        if (j != null && j !== i)
          soft.push({ label: 'same team as', members: [i, j] });
      }),
    );
    return { players, norm, units, unitOf, div, soft };
  }

  // The JSON request for app_lib.bridge.
  function buildRequest(prep, settings, locks = {}) {
    return {
      players: prep.players.map((p, i) => ({
        name: p.name,
        s: prep.norm.players[i].s,
        u: prep.norm.players[i].u,
        R: prep.norm.players[i].R,
        roles: p.roles,
        div: prep.div[i],
      })),
      units: prep.units.map((u) => u.members),
      soft_groups: (prep.soft || []).map((g) => g.members),
      settings,
      locks,
    };
  }

  // -------------------------------------------------------------------------
  // Share-link encoding (deflate + base64url), with a plain fallback
  // -------------------------------------------------------------------------

  function b64url(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000)
      s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function unb64url(s) {
    const b = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(b, (c) => c.charCodeAt(0));
  }
  async function pipe(bytes, stream) {
    const out = new Blob([bytes]).stream().pipeThrough(stream);
    return new Uint8Array(await new Response(out).arrayBuffer());
  }
  async function encodeState(obj) {
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    if (typeof CompressionStream === 'function')
      return (
        'z' + b64url(await pipe(bytes, new CompressionStream('deflate-raw')))
      );
    return 'j' + b64url(bytes);
  }
  async function decodeState(s) {
    const kind = s[0];
    let bytes = unb64url(s.slice(1));
    if (kind === 'z')
      bytes = await pipe(bytes, new DecompressionStream('deflate-raw'));
    else if (kind !== 'j') throw new Error('unknown link format');
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  // A link that opens one team in the Rotation Finder, prefilled. Each
  // listed position is rated its best and every other one "if needed";
  // "hits from" leans toward the side(s) listed. mode: '42' or '62'; in
  // 6-2 / 5-1 everyone is fully comfortable with a back-row setter.
  // players: [{ name, roles }] in serving order.
  const ROTATION_FINDER =
    'https://klarh.github.io/volleyball_rotation_generator/';
  function rotationFinderLink(players, mode, offRight = 0) {
    const IF_NEEDED = 0.25;
    const parts = [];
    for (const p of players) {
      const r = p.roles || ALL_ROLES;
      const left = !!(r & O),
        right = !!(r & P);
      const pin = left === right ? 0.5 : left ? 0.25 : 0.75;
      parts.push(
        encodeURIComponent(String(p.name || '?').replace(/,/g, ' ')),
        r & S ? 1 : IF_NEEDED,
        r & M ? 1 : IF_NEEDED,
        r & (O | P) ? 1 : IF_NEEDED,
        pin,
        mode === '62' || r & S ? 1 : IF_NEEDED,
      );
    }
    const q = ['v=2', `mode=${mode === '62' ? '62' : '42'}`];
    if (mode === '62')
      q.push(`off_right=${Math.max(0, Math.round(offRight) || 0)}`);
    q.push(`players=${parts.join(',')}`);
    return `${ROTATION_FINDER}?${q.join('&')}`;
  }

  const api = {
    rotationFinderLink,
    S,
    M,
    O,
    P,
    ALL_ROLES,
    ROLE_LIST,
    parsePositions,
    rolesText,
    DEFAULT_LEVELS,
    LEVEL_ORDER,
    R_MAX,
    LEVEL_DEFAULTS,
    SEASON_NAMES,
    seasonIndex,
    seasonOfDate,
    seasonLabel,
    parseSeason,
    levelToken,
    parseLevel,
    normalizeLevels,
    median,
    parseDelimited,
    FIELDS,
    FIELD_LABELS,
    guessMapping,
    findHeader,
    extractPlayers,
    normName,
    splitRequest,
    editDistance,
    resolveName,
    buildUnits,
    teamKey,
    defaultTeams,
    newPlayer,
    qualifyTeam,
    isCancelled,
    noteRequest,
    mergeMapping,
    importRecords,
    resolveLinks,
    prepare,
    buildRequest,
    encodeState,
    decodeState,
  };
  root.TeamLib = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
