"""JSON bridge between the JavaScript UI (app.js) and the optimizer.

Requests are built by `TeamLib.buildRequest` in lib.js:

    {players: [{name, s, u, R, roles, div}], units: [[player index]],
     settings: {...}, locks: {unit index: team}}

The optimizer runs stepwise (start / advance / finish), like the Rotation
Finder's, so the page can show progress. Here it runs in a PyScript worker.
"""

import json
import time as pytime

from . import split

_session = None


def _seed(settings):
    seed = settings.get('seed')
    if seed is None or seed == '':
        return int(pytime.time() * 1000) % 2**32
    return int(seed)


def make_problem(req):
    st = req['settings']
    return split.Problem(
        req['players'],
        req['units'],
        int(st['teams']),
        weights=st.get('weights') or {},
        advanced=bool(st.get('advanced')),
        off_right=int(st.get('off_right', 0)),
        strict=bool(st.get('strict')),
        balance=float(st.get('balance', 0)),
        division_mode=st.get('division_mode', 'together'),
        locks=req.get('locks') or {},
        soft_groups=req.get('soft_groups') or [],
    )


def check(req):
    """Problems that stop a run, as a list of strings (empty if fine)."""
    st = req['settings']
    T = int(st['teams'])
    units = req['units']
    problems = []
    if T < 2:
        problems.append('Need at least 2 teams.')
    if T > len(units):
        problems.append(
            f'{T} teams but only {len(units)} separate groups of players to put on them.'
        )
    return problems


def _progress_value(key):
    """One number for a key, higher is better (keys compare as tuples)."""
    return -(key[0] * 1e4 + key[1])


def _info(prob):
    return dict(
        lo=prob.lo,
        hi=prob.hi,
        size_relaxed=prob.size_relaxed,
        teams=prob.T,
    )


def start(request_json):
    global _session
    req = json.loads(str(request_json))
    problems = check(req)
    if problems:
        return json.dumps(dict(error=' '.join(problems)))
    prob = make_problem(req)
    st = req['settings']
    opt = split.Optimizer(prob, seed=_seed(st))
    steps = opt.optimize_iter(
        population=int(st['population']), rounds=int(st['iterations'])
    )
    _session = dict(
        req=req, prob=prob, opt=opt, steps=steps, progress=[], t0=pytime.time()
    )
    return json.dumps(dict(total=int(st['iterations']) + 1, info=_info(prob)))


def advance(n):
    s = _session
    new = []
    done = False
    key = None
    for _ in range(int(n)):
        try:
            key = next(s['steps'])
        except StopIteration:
            done = True
            break
        new.append(_progress_value(key))
    s['progress'].extend(new)
    if key is not None:
        s['key'] = key
    return json.dumps(
        dict(values=new, cost=s['key'][1] if 'key' in s else None, done=done)
    )


def finish():
    global _session
    s, _session = _session, None
    opt, prob = s['opt'], s['prob']
    # stopped early: the population so far is still there, just unsorted
    s['steps'].close()
    opt.population.sort(key=lambda e: e[0])
    st = s['req']['settings']
    picked = opt.distinct(int(st.get('rows', 5)), int(st.get('min_moves', 2)))
    return json.dumps(
        dict(
            results=[prob.describe(e[2]) for e in picked],
            progress=s['progress'],
            info=_info(prob),
            evaluations=opt.evaluations,
            seconds=pytime.time() - s['t0'],
        )
    )


def score(request_json):
    """Describe one given split: {..., assignment: [team per player]}."""
    req = json.loads(str(request_json))
    prob = make_problem(req)
    per_player = req['assignment']
    genome = [per_player[u[0]] for u in prob.units]
    return json.dumps(prob.describe(genome))


def run(request_json):
    """Whole optimization in one call (tests and tools)."""
    out = json.loads(start(request_json))
    if 'error' in out:
        return json.dumps(out)
    while not json.loads(advance(1000))['done']:
        pass
    return finish()
