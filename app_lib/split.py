"""Splitting players into teams: the cost function and the genetic algorithm.

Players who must play together (division teammates, group requests) are
merged into units before this runs; a genome assigns each unit to a team, so
grouping can never be violated. See README.md for the terms of the cost.
"""

import collections
import math

import numpy as np

from .rotations import ROLE_BITS, S, RotationSolver, rotation_detail

DEFAULT_WEIGHTS = dict(
    role=10.0,  # (missing front-row slots, scaled to an average team)^2
    advanced=3.0,  # per team running a back-row setter in every rotation
    right_side=0.5,  # per team whose right side always listed opposite
    skill=4.0,
    star=2.0,
    unknown=3.0,
    setter=2.0,
    depth=1.0,
    division=5.0,
    size=20.0,
    together=5.0,  # per player away from the rest of their same-team request
)
STAR_WEIGHTS = (1.0, 0.6, 0.3)
# unknown-level weight at which a player counts as having no level at all
BLANK = 0.999
ROLE_TERMS = ('role', 'advanced', 'right_side', 'depth')
SKILL_TERMS = ('skill', 'star', 'unknown', 'setter')

TeamStats = collections.namedtuple(
    'TeamStats',
    'n s_sum top u blanks roles divs soft setter_sum setter_n missing adv rs',
)


def _std(values):
    if len(values) < 2:
        return 0.0
    m = sum(values) / len(values)
    return math.sqrt(sum((v - m) ** 2 for v in values) / len(values))


class Problem:
    """Players, units and settings, with the cost function.

    players: dicts with s (strength), u (unknown-level weight), R (level
    index, for display), roles (bitmask), div (division team id or -1).
    units: lists of player indices. locks: {unit index: team}.
    """

    def __init__(
        self,
        players,
        units,
        n_teams,
        weights=None,
        advanced=False,
        off_right=0,
        strict=False,
        balance=0.0,
        division_mode='together',
        locks=None,
        size_bounds=None,
        soft_groups=None,
    ):
        self.players = players
        self.units = [list(u) for u in units]
        self.T = int(n_teams)
        self.N = sum(len(u) for u in self.units)
        self.advanced = bool(advanced)
        self.off_right = int(off_right)
        self.strict = bool(strict)
        self.division_mode = division_mode
        self.locks = {int(k): int(v) for k, v in (locks or {}).items()}
        self.solver = RotationSolver(off_right, advanced)

        w = dict(DEFAULT_WEIGHTS)
        w.update(weights or {})
        role_mult, skill_mult = 2.0**balance, 2.0**-balance
        for k in ROLE_TERMS:
            w[k] *= role_mult
        for k in SKILL_TERMS:
            w[k] *= skill_mult
        if not self.advanced:
            w['advanced'] = w['right_side'] = w['setter'] = 0.0
        if division_mode != 'split':
            w['division'] = 0.0
        self.w = w

        s = np.array([p['s'] for p in players], dtype=float)
        self.pool_std = float(s.std()) or 1.0
        self.nbar = self.N / self.T
        self.U_total = sum(p['u'] for p in players)
        self.B_total = sum(1 for p in players if p['u'] >= BLANK)

        # each player counts 1/k toward each of the k roles they listed
        self.role_share = []
        for p in players:
            bits = [b for b in ROLE_BITS if p['roles'] & b]
            self.role_share.append(
                tuple((1.0 / len(bits)) if p['roles'] & b else 0.0 for b in ROLE_BITS)
            )
        self.role_fair = [sum(r[k] for r in self.role_share) / self.T for k in range(4)]
        # soft same-team requests: player -> the groups they're in
        self.soft_groups = [list(g) for g in (soft_groups or []) if len(g) > 1]
        self.soft_of = collections.defaultdict(list)
        for gi, g in enumerate(self.soft_groups):
            for pi in g:
                self.soft_of[pi].append(gi)
        if not self.soft_groups:
            w['together'] = 0.0
        div_sizes = collections.Counter(p['div'] for p in players if p['div'] >= 0)
        self.div_cap = {d: math.ceil(n / self.T) for d, n in div_sizes.items()}

        self.usize = [len(u) for u in self.units]
        self.unit_of = {}
        for ui, u in enumerate(self.units):
            for pi in u:
                self.unit_of[pi] = ui

        self.lo, self.hi, self.size_relaxed = size_bounds or self.size_bounds()
        self.team_cache = {}

    # ---- sizes ----

    def lpt_sizes(self):
        """Team sizes from greedy packing (locked units first)."""
        sizes = [0] * self.T
        for u, t in self.locks.items():
            sizes[t] += self.usize[u]
        free = sorted(
            (u for u in range(len(self.units)) if u not in self.locks),
            key=lambda u: -self.usize[u],
        )
        for u in free:
            t = min(range(self.T), key=lambda t: sizes[t])
            sizes[t] += self.usize[u]
        return sizes

    def size_bounds(self):
        lo, hi = self.N // self.T, -(-self.N // self.T)
        sizes = self.lpt_sizes()
        if min(sizes) >= lo and max(sizes) <= hi:
            return lo, hi, False
        return min(min(sizes), lo), max(max(sizes), hi), True

    # ---- scoring ----

    def team_stats(self, team_units):
        """Stats for one team, given a sorted tuple of its units."""
        hit = self.team_cache.get(team_units)
        if hit is not None:
            return hit
        players = self.players
        members = [pi for u in team_units for pi in self.units[u]]
        n = len(members)
        svals = sorted((players[pi]['s'] for pi in members), reverse=True)
        top = tuple((svals[k] if k < n else 0.0) for k in range(3))
        roles = [0.0] * 4
        divs = collections.Counter()
        soft = collections.Counter()
        setter_sum = 0.0
        setter_n = 0
        u = 0.0
        blanks = 0
        for pi in members:
            p = players[pi]
            share = self.role_share[pi]
            for k in range(4):
                roles[k] += share[k]
            if p['div'] >= 0:
                divs[p['div']] += 1
            for gi in self.soft_of.get(pi, ()):
                soft[gi] += 1
            if p['roles'] & S:
                setter_sum += p['s']
                setter_n += 1
            u += p['u']
            blanks += p['u'] >= BLANK
        tr = self.solver.solve([players[pi]['roles'] for pi in members])
        stats = TeamStats(
            n,
            sum(svals),
            top,
            u,
            blanks,
            tuple(roles),
            divs,
            soft,
            setter_sum,
            setter_n,
            tr.missing,
            tr.adv,
            tr.rs,
        )
        if len(self.team_cache) > 200000:
            self.team_cache.clear()
        self.team_cache[team_units] = stats
        return stats

    def terms(self, stats):
        """Raw (unweighted) cost terms for a list of team stats."""
        T = self.T
        role = 0.0
        adv = rs = 0.0
        for st in stats:
            if st.n:
                role += (st.missing * self.nbar / st.n) ** 2
                adv += st.adv / st.n
                rs += st.rs / st.n
        means = [st.s_sum / st.n if st.n else 0.0 for st in stats]
        skill = _std(means) / self.pool_std
        star = (
            sum(
                c * _std([st.top[k] for st in stats])
                for k, c in enumerate(STAR_WEIGHTS)
            )
            / self.pool_std
        )
        fair_u = self.U_total / T
        # spread both the unknown-level weight (stale levels count partly)
        # and the count of players with no level at all
        fair_b = self.B_total / T
        unknown = sum((st.u - fair_u) ** 2 + (st.blanks - fair_b) ** 2 for st in stats)
        setter_means = [st.setter_sum / st.setter_n for st in stats if st.setter_n]
        setter = _std(setter_means) / self.pool_std
        depth = sum(
            (st.roles[k] - self.role_fair[k]) ** 2 for st in stats for k in range(4)
        )
        division = 0.0
        if self.division_mode == 'split':
            for st in stats:
                for d, c in st.divs.items():
                    division += max(0, c - self.div_cap[d]) ** 2
        sizes = [st.n for st in stats]
        size = max(0, max(sizes) - min(sizes) - 1)
        # players not on the team where most of their request group is
        together = 0
        for gi, g in enumerate(self.soft_groups):
            together += len(g) - max(st.soft.get(gi, 0) for st in stats)
        return dict(
            role=role,
            advanced=-adv,
            right_side=-rs,
            skill=skill,
            star=star,
            unknown=unknown,
            setter=setter,
            depth=depth,
            division=division,
            size=size,
            together=together,
        )

    def key_of(self, stats):
        t = self.terms(stats)
        total = sum(self.w[k] * v for k, v in t.items())
        return ((t['role'] if self.strict else 0.0), total)

    # ---- genomes ----

    def teams_of(self, genome):
        teams = [[] for _ in range(self.T)]
        for u, t in enumerate(genome):
            teams[t].append(u)
        return teams

    def evaluate(self, genome):
        teams = self.teams_of(genome)
        stats = [self.team_stats(tuple(t)) for t in teams]
        return self.key_of(stats)

    @staticmethod
    def canonical(genome):
        teams = collections.defaultdict(list)
        for u, t in enumerate(genome):
            teams[t].append(u)
        return tuple(sorted(tuple(v) for v in teams.values()))

    def sizes_of(self, genome):
        sizes = [0] * self.T
        for u, t in enumerate(genome):
            sizes[t] += self.usize[u]
        return sizes

    # ---- reporting ----

    def describe(self, genome):
        """Everything the UI shows for one split."""
        teams = self.teams_of(genome)
        stats = [self.team_stats(tuple(t)) for t in teams]
        raw = self.terms(stats)
        weighted = {k: self.w[k] * v for k, v in raw.items()}
        out_teams = []
        for t, units in enumerate(teams):
            members = [pi for u in units for pi in self.units[u]]
            out_teams.append(self._describe_team(members, stats[t]))
        per_player = [0] * self.N
        for u, t in enumerate(genome):
            for pi in self.units[u]:
                per_player[pi] = int(t)
        soft = []
        for gi, g in enumerate(self.soft_groups):
            soft.append([max(st.soft.get(gi, 0) for st in stats), len(g)])
        return dict(
            soft=soft,
            assignment=per_player,
            key=list(self.key_of(stats)),
            total=sum(weighted.values()),
            terms=raw,
            weighted=weighted,
            teams=out_teams,
        )

    def _describe_team(self, members, st):
        players = self.players
        tr = self.solver.solve([players[pi]['roles'] for pi in members])
        # put actual players into the best order of role types; within a
        # type, strongest first
        by_type = collections.defaultdict(list)
        for pi in sorted(members, key=lambda pi: -players[pi]['s']):
            by_type[players[pi]['roles']].append(pi)
        order = [by_type[t].pop(0) for t in tr.order_types]
        detail = rotation_detail(tr.order_types, self.off_right, self.advanced)
        role_counts = [collections.Counter() for _ in order]
        gaps = collections.Counter()
        rotations = []
        for rot in detail:
            front = []
            for k, letter, listed in rot['front']:
                role_counts[k][letter] += 1
                front.append([order[k], letter, listed])
            # keyed by how many are missing and which roles could be: '1SM'
            # is one short, a setter or a middle
            if rot['filled'] < 3:
                gaps[f"{3 - rot['filled']}{rot['open']}"] += 1
            setter = rot['back_setter']
            if setter is not None:
                role_counts[setter]['B'] += 1
            rotations.append(
                dict(
                    front=front,
                    back_setter=None if setter is None else order[setter],
                    adv=rot['adv'],
                )
            )
        n = len(members)
        return dict(
            order=order,
            roles=[dict(c) for c in role_counts],
            rotations=rotations,
            gaps=dict(gaps),
            n=n,
            missing=st.missing,
            adv=st.adv,
            rs=st.rs,
            mean_s=st.s_sum / n if n else 0.0,
            mean_R=sum(players[pi]['R'] for pi in members) / n if n else 0.0,
            unknown=st.u,
        )


# ---------------------------------------------------------------------------
# Genetic algorithm
# ---------------------------------------------------------------------------


def player_moves(prob, ga, gb):
    """Fewest players that must change teams to turn split ga into gb."""
    T = prob.T
    overlap = [[0] * T for _ in range(T)]
    for u, (a, b) in enumerate(zip(ga, gb)):
        overlap[a][b] += prob.usize[u]
    if T <= 14:
        # best pairing of teams, by DP over subsets of gb's teams
        best = {0: 0}
        for a in range(T):
            nxt = {}
            for mask, v in best.items():
                for b in range(T):
                    if not mask & (1 << b):
                        m2 = mask | (1 << b)
                        v2 = v + overlap[a][b]
                        if nxt.get(m2, -1) < v2:
                            nxt[m2] = v2
            best = nxt
        kept = max(best.values())
    else:
        kept, used = 0, set()
        for a in range(T):
            b = max((b for b in range(T) if b not in used), key=lambda b: overlap[a][b])
            used.add(b)
            kept += overlap[a][b]
    return prob.N - kept


class Optimizer:
    def __init__(self, prob, seed=0):
        self.prob = prob
        self.rng = np.random.default_rng(seed)
        self.free = [u for u in range(len(prob.units)) if u not in prob.locks]
        self.by_size = collections.defaultdict(list)
        for u in self.free:
            self.by_size[prob.usize[u]].append(u)
        self.population = []
        self.evaluations = 0

    # ---- construction ----

    def _pack(self, order):
        """Assign units in `order` greedily to the smallest team that fits."""
        prob, rng = self.prob, self.rng
        g = [0] * len(prob.units)
        sizes = [0] * prob.T
        for u, t in prob.locks.items():
            g[u] = t
            sizes[t] += prob.usize[u]
        for u in order:
            fits = [t for t in range(prob.T) if sizes[t] + prob.usize[u] <= prob.hi]
            pool = fits or list(range(prob.T))
            smallest = min(sizes[t] for t in pool)
            choices = [t for t in pool if sizes[t] == smallest]
            t = choices[int(rng.integers(len(choices)))]
            g[u] = t
            sizes[t] += prob.usize[u]
        return g

    def random_genome(self):
        order = list(self.free)
        self.rng.shuffle(order)
        order.sort(key=lambda u: -self.prob.usize[u])  # stable: big units first
        return self.repair(self._pack(order))

    def snake_genome(self, scarce_first=False):
        prob = self.prob
        players = prob.players

        def strength(u):
            return sum(players[pi]['s'] for pi in prob.units[u]) / prob.usize[u]

        order = sorted(self.free, key=lambda u: -strength(u))
        if scarce_first:
            fair = prob.role_fair
            scarce = min(range(4), key=lambda k: fair[k])
            bit = ROLE_BITS[scarce]
            has = [
                u
                for u in order
                if any(players[pi]['roles'] & bit for pi in prob.units[u])
            ]
            hs = set(has)
            order = has + [u for u in order if u not in hs]
        g = [0] * len(prob.units)
        sizes = [0] * prob.T
        for u, t in prob.locks.items():
            g[u] = t
            sizes[t] += prob.usize[u]
        seq = list(range(prob.T)) + list(range(prob.T - 1, -1, -1))
        k = 0
        for u in order:
            for _ in range(len(seq)):
                t = seq[k % len(seq)]
                k += 1
                if sizes[t] + prob.usize[u] <= prob.hi:
                    break
            g[u] = t
            sizes[t] += prob.usize[u]
        return self.repair(g)

    def repair(self, g):
        """Move units until every team size is within [lo, hi]."""
        prob, rng = self.prob, self.rng
        sizes = prob.sizes_of(g)
        for _ in range(4 * len(prob.units) + 10):
            big = max(range(prob.T), key=lambda t: sizes[t])
            small = min(range(prob.T), key=lambda t: sizes[t])
            if sizes[big] <= prob.hi and sizes[small] >= prob.lo:
                return g
            if sizes[big] - sizes[small] <= 1:
                return g
            room = min(prob.hi - sizes[small], sizes[big] - sizes[small] - 1)
            cands = [u for u in self.free if g[u] == big and prob.usize[u] <= room]
            if not cands:
                # move into any team with room instead
                cands = [
                    (u, t)
                    for u in self.free
                    if g[u] == big
                    for t in range(prob.T)
                    if t != big and sizes[t] + prob.usize[u] <= prob.hi
                ]
                if not cands:
                    return g
                u, t = cands[int(rng.integers(len(cands)))]
            else:
                u, t = cands[int(rng.integers(len(cands)))], small
            g[u] = t
            sizes[big] -= prob.usize[u]
            sizes[t] += prob.usize[u]
        return g

    # ---- variation ----

    def crossover(self, ga, gb):
        """Keep some of parent A's teams whole; fill the rest following B."""
        prob, rng = self.prob, self.rng
        T = prob.T
        k = int(rng.integers(1, T)) if T > 1 else 1
        keep = set(rng.choice(T, size=k, replace=False).tolist())
        child = [-1] * len(ga)
        sizes = [0] * T
        for u, t in enumerate(ga):
            if t in keep or u in prob.locks:
                child[u] = t
                sizes[t] += prob.usize[u]
        free_teams = [t for t in range(T) if t not in keep]
        mapping = {}
        leftovers = [u for u in range(len(ga)) if child[u] < 0]
        for u in leftovers:
            b = gb[u]
            if b not in mapping and len(mapping) < len(free_teams):
                mapping[b] = free_teams[len(mapping)]
            t = mapping.get(b)
            if t is None or sizes[t] + prob.usize[u] > prob.hi:
                pool = free_teams or list(range(T))
                t = min(pool, key=lambda t: sizes[t])
            child[u] = t
            sizes[t] += prob.usize[u]
        return self.repair(child)

    def mutate(self, g):
        ops = [self._swap, self._swap, self._move, self._balanced_swap, self._targeted]
        for _ in range(int(self.rng.geometric(0.6))):
            ops[int(self.rng.integers(len(ops)))](g)
        return g

    def _swap(self, g):
        prob, rng = self.prob, self.rng
        if len(self.free) < 2:
            return
        a = self.free[int(rng.integers(len(self.free)))]
        same = [u for u in self.by_size[prob.usize[a]] if g[u] != g[a]]
        if same:
            b = same[int(rng.integers(len(same)))]
            g[a], g[b] = g[b], g[a]

    def _move(self, g):
        prob, rng = self.prob, self.rng
        if not self.free:
            return
        sizes = prob.sizes_of(g)
        a = self.free[int(rng.integers(len(self.free)))]
        sa = prob.usize[a]
        if sizes[g[a]] - sa < prob.lo:
            return
        targets = [t for t in range(prob.T) if t != g[a] and sizes[t] + sa <= prob.hi]
        if targets:
            g[a] = targets[int(rng.integers(len(targets)))]

    def _balanced_swap(self, g):
        """Swap a unit of size k for k singletons from another team."""
        prob, rng = self.prob, self.rng
        bigs = [u for u in self.free if prob.usize[u] > 1]
        if not bigs:
            return
        a = bigs[int(rng.integers(len(bigs)))]
        k = prob.usize[a]
        t = int(rng.integers(prob.T))
        singles = [u for u in self.by_size[1] if g[u] == t]
        if t == g[a] or len(singles) < k:
            return
        picks = rng.choice(len(singles), size=k, replace=False)
        for i in picks:
            g[singles[int(i)]] = g[a]
        g[a] = t

    def _targeted(self, g):
        """Give the team with the most role gaps a player with a role it
        lacks, from a team with more of that role."""
        prob, rng = self.prob, self.rng
        teams = prob.teams_of(g)
        stats = [prob.team_stats(tuple(t)) for t in teams]
        needy = [t for t in range(prob.T) if stats[t].missing > 0]
        if prob.advanced and (not needy or rng.random() < 0.3):
            needy = [t for t in range(prob.T) if stats[t].adv < stats[t].n]
        if not needy:
            return
        a_team = needy[int(rng.integers(len(needy)))]
        k = min(
            range(4),
            key=lambda k: stats[a_team].roles[k]
            - prob.role_fair[k]
            + rng.random() * 0.5,
        )
        bit = ROLE_BITS[k]
        players = prob.players

        def has(u):
            return any(players[pi]['roles'] & bit for pi in prob.units[u])

        donors = [
            u
            for u in self.by_size[1]
            if g[u] != a_team
            and has(u)
            and stats[g[u]].roles[k] > stats[a_team].roles[k]
        ]
        takers = [u for u in self.by_size[1] if g[u] == a_team and not has(u)]
        if donors and takers:
            b = donors[int(rng.integers(len(donors)))]
            a = takers[int(rng.integers(len(takers)))]
            g[a], g[b] = g[b], g[a]

    # ---- local search ----

    def hill_climb(self, g, key, max_evals=3000):
        """First-improvement swaps and moves of single units."""
        prob, rng = self.prob, self.rng
        g = list(g)
        teams = [set(t) for t in prob.teams_of(g)]
        stats = [prob.team_stats(tuple(sorted(t))) for t in teams]
        sizes = [st.n for st in stats]
        evals = 0
        improved = True
        while improved and evals < max_evals:
            improved = False
            order = list(self.free)
            rng.shuffle(order)
            for a in order:
                ta = g[a]
                # moves
                for tb in range(prob.T):
                    if tb == ta:
                        continue
                    sa = prob.usize[a]
                    if sizes[ta] - sa < prob.lo or sizes[tb] + sa > prob.hi:
                        continue
                    na = tuple(sorted(teams[ta] - {a}))
                    nb = tuple(sorted(teams[tb] | {a}))
                    trial = list(stats)
                    trial[ta] = prob.team_stats(na)
                    trial[tb] = prob.team_stats(nb)
                    k2 = prob.key_of(trial)
                    evals += 1
                    if k2 < key:
                        teams[ta].discard(a)
                        teams[tb].add(a)
                        stats, key = trial, k2
                        sizes[ta] -= sa
                        sizes[tb] += sa
                        g[a] = tb
                        improved = True
                        break
                if improved:
                    break
                # swaps with equal-size units
                for b in self.by_size[prob.usize[a]]:
                    tb = g[b]
                    if tb == ta:
                        continue
                    na = tuple(sorted((teams[ta] - {a}) | {b}))
                    nb = tuple(sorted((teams[tb] - {b}) | {a}))
                    trial = list(stats)
                    trial[ta] = prob.team_stats(na)
                    trial[tb] = prob.team_stats(nb)
                    k2 = prob.key_of(trial)
                    evals += 1
                    if k2 < key:
                        teams[ta] = set(na)
                        teams[tb] = set(nb)
                        stats, key = trial, k2
                        g[a], g[b] = tb, ta
                        improved = True
                        break
                if improved or evals >= max_evals:
                    break
        self.evaluations += evals
        return g, key

    # ---- main loop ----

    def _entry(self, g):
        self.evaluations += 1
        return (self.prob.evaluate(g), self.prob.canonical(g), g)

    def optimize_iter(self, population=64, rounds=2000):
        """Yields the best key after setup and after every round; afterwards
        `self.population` is sorted best first."""
        prob, rng = self.prob, self.rng
        # kept on self so a run stopped early can still report results
        pop = self.population = []
        live = set()

        def add(entry):
            if entry[1] not in live:
                live.add(entry[1])
                pop.append(entry)

        add(self._entry(self.snake_genome()))
        add(self._entry(self.snake_genome(scarce_first=True)))
        tries = 0
        while len(pop) < population and tries < 20 * population:
            add(self._entry(self.random_genome()))
            tries += 1
        population = len(pop)

        best = min(e[0] for e in pop)
        yield best
        climb_every = max(8, population)
        for it in range(rounds):
            if population > 1:
                i, j = rng.choice(population, size=2, replace=False)
                a = pop[i] if pop[i][0] <= pop[j][0] else pop[j]
                i, j = rng.choice(population, size=2, replace=False)
                b = pop[i] if pop[i][0] <= pop[j][0] else pop[j]
                if rng.random() < 0.7:
                    child = self.crossover(a[2], b[2])
                else:
                    child = list(a[2])
                child = self.repair(self.mutate(child))
                entry = self._entry(child)
                i, j = rng.choice(population, size=2, replace=False)
                victim = i if pop[i][0] >= pop[j][0] else j
                if entry[0] < pop[victim][0] and entry[1] not in live:
                    live.discard(pop[victim][1])
                    pop[victim] = entry
                    live.add(entry[1])
                    best = min(best, entry[0])
            if (it + 1) % climb_every == 0 or it == rounds - 1:
                best = min(best, self._climb_best(pop, live))
            yield best

        pop.sort(key=lambda e: e[0])

    def _climb_best(self, pop, live):
        """Hill-climb the best member and one other good one."""
        order = sorted(range(len(pop)), key=lambda i: pop[i][0])
        picks = order[:1]
        if len(order) > 1:
            picks.append(order[int(self.rng.integers(1, min(len(order), 6)))])
        for i in picks:
            key, canon, g = pop[i]
            g2, k2 = self.hill_climb(g, key)
            c2 = self.prob.canonical(g2)
            if k2 < key and c2 not in live:
                live.discard(canon)
                live.add(c2)
                pop[i] = (k2, c2, g2)
        return min(e[0] for e in pop)

    def distinct(self, rows, min_moves=2):
        """The best splits that differ by at least min_moves players."""
        picked = []
        for entry in self.population:
            if all(
                player_moves(self.prob, entry[2], other[2]) >= min_moves
                for other in picked
            ):
                picked.append(entry)
                if len(picked) >= rows:
                    break
        return picked
