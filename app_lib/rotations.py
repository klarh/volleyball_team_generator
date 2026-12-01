"""Role coverage of one team over its rotations.

Teams don't follow competitive substitution rules: a team's players stand in
one cyclic serving order and every player rotates through the front row, the
players sitting out (if any), the back row, and so on. The court geometry is
the Rotation Finder's (`position_optimization_62.get_scores`): in rotation r
the front row is order[r .. r+2] and the back row is the three players after
skipping `nskip = min(6, max(0, n - 6 - off_right))` more.

Each rotation is scored on its front row:

- 4-2: the three front-row players are matched to setter, middle and pin
  (outside or opposite); `filled` (0-3) counts the slots taken by a player who
  listed that role.
- back-row setter (only with 5-1 / 6-2 enabled): someone in the back row
  listed setter, and the front row is matched to middle, outside and right
  side. The right side takes a player who listed opposite, or a setter (a 6-2
  setter hits right when in front); the "right-side bonus" counts rotations
  where it's someone who listed opposite.

A rotation counts whichever fills more front-row slots, and when the back-row
setter version fills all three it's an "advanced" rotation.

Players are reduced to their role type (a bitmask of listed roles), so a
team's best serving order depends only on the multiset of its types. That
multiset is the cache key in `RotationSolver`.
"""

import functools
import itertools

import numpy as np

S, M, O, P = 1, 2, 4, 8
ALL = S | M | O | P
ROLE_BITS = (S, M, O, P)

# slot eligibility, as masks of listed roles
_SLOTS_42 = (S, M, O | P)  # setter, middle, pin
_SLOTS_51 = (M, O, P | S)  # middle, outside, right side
LETTERS_42 = 'SMH'
LETTERS_51 = 'MOR'


def _best_assignment(types, slots, bonus=None):
    """Best permutation of three players onto three slots.

    Returns (filled, bonus count, perm) where perm[k] is the slot of player
    k, maximizing filled and then the bonus.
    """
    best = None
    for perm in itertools.permutations(range(3)):
        filled = sum(bool(types[k] & slots[perm[k]]) for k in range(3))
        extra = 0
        if bonus is not None:
            slot, mask = bonus
            extra = sum(1 for k in range(3) if perm[k] == slot and types[k] & mask)
        key = (filled, extra)
        if best is None or key > best[0]:
            best = (key, perm)
    (filled, extra), perm = best
    return filled, extra, perm


def _open_slots(types, slots):
    """Slots (bitmask) left unfilled by some assignment that fills the most.

    With a player who listed several roles, which slot goes unfilled is a
    choice: (setter/middle, outside, outside) is short a setter *or* a middle.
    """
    perms = list(itertools.permutations(range(3)))
    fills = [[bool(types[k] & slots[p[k]]) for k in range(3)] for p in perms]
    best = max(sum(f) for f in fills)
    mask = 0
    for p, f in zip(perms, fills):
        if sum(f) == best:
            for k in range(3):
                if not f[k]:
                    mask |= 1 << p[k]
    return mask


def _build_tables():
    shape = (16, 16, 16)
    f42 = np.zeros(shape, np.int8)
    f51 = np.zeros(shape, np.int8)
    rs51 = np.zeros(shape, np.int8)
    back = np.zeros(shape, np.int8)
    a42 = {}
    a51 = {}
    for a, b, c in itertools.product(range(16), repeat=3):
        t = (a, b, c)
        f, _, perm = _best_assignment(t, _SLOTS_42)
        f42[t] = f
        a42[t] = perm
        f, r, perm = _best_assignment(t, _SLOTS_51, bonus=(2, P))
        f51[t] = f
        rs51[t] = r
        a51[t] = perm
        back[t] = any(x & S for x in t)
    return f42, f51, rs51, back, a42, a51


F42, F51, RS51, BACK_SETTER, ASSIGN_42, ASSIGN_51 = _build_tables()


@functools.lru_cache(maxsize=None)
def open_letters(types, advanced51):
    """Letters of the slots that could be the unfilled ones (see _open_slots)."""
    slots, letters = (_SLOTS_51, LETTERS_51) if advanced51 else (_SLOTS_42, LETTERS_42)
    mask = _open_slots(types, slots)
    return ''.join(letters[k] for k in range(3) if mask >> k & 1)


# Teams up to this size are solved exactly (every serving order); larger
# teams use a fixed random sample of orders.
EXACT_MAX = 9
SAMPLE_SIZE = 20000


@functools.lru_cache(maxsize=None)
def serving_orders(n):
    """Serving orders to try for an n-player team, as an (K, n) index array.

    Orders are cyclic, so player 0 is always first.
    """
    if n <= 1:
        return np.zeros((1, max(n, 0)), dtype=np.intp)
    if n <= EXACT_MAX:
        rest = np.array(list(itertools.permutations(range(1, n))), dtype=np.intp)
    else:
        rng = np.random.default_rng(0)
        rest = np.argsort(rng.random((SAMPLE_SIZE, n - 1)), axis=1) + 1
    first = np.zeros((len(rest), 1), dtype=np.intp)
    return np.concatenate([first, rest], axis=1)


def nskip_for(n, off_right):
    return min(6, max(0, n - 6 - off_right))


@functools.lru_cache(maxsize=None)
def windows(n, off_right):
    """(front, back): (n, 3) index arrays of each rotation's rows."""
    r = np.arange(n)[:, None]
    front = (r + np.arange(3)) % max(n, 1)
    back = (r + 3 + nskip_for(n, off_right) + np.arange(3)) % max(n, 1)
    return front, back


def rotation_scores(arr, off_right, advanced):
    """Per-rotation scores for orders of role types.

    arr: (K, n) role types in serving order. Returns (filled, adv, rs, use51),
    each (K, n): front-row slots filled, whether the rotation runs a full
    back-row-setter system, whether that rotation's right side listed
    opposite, and whether it uses the back-row setter at all.
    """
    n = arr.shape[1]
    front, back = windows(n, off_right)
    fr = arr[:, front]
    f42 = F42[fr[..., 0], fr[..., 1], fr[..., 2]]
    if not advanced:
        zero = np.zeros_like(f42, dtype=bool)
        return f42, zero, zero, zero
    bk = arr[:, back]
    has_setter = BACK_SETTER[bk[..., 0], bk[..., 1], bk[..., 2]].astype(bool)
    f51 = np.where(has_setter, F51[fr[..., 0], fr[..., 1], fr[..., 2]], 0)
    adv = f51 == 3
    use51 = adv | (f51 > f42)
    filled = np.maximum(f42, f51)
    rs = adv & (RS51[fr[..., 0], fr[..., 1], fr[..., 2]] > 0)
    return filled, adv, rs, use51


class TeamRoles:
    """A team's best serving order, by role type."""

    __slots__ = ('n', 'missing', 'adv', 'rs', 'order_types')

    def __init__(self, n, missing, adv, rs, order_types):
        self.n = n
        self.missing = missing  # front-row slots unfilled, summed over rotations
        self.adv = adv  # rotations running a back-row setter system
        self.rs = rs  # of those, rotations whose right side listed opposite
        self.order_types = order_types  # role types in serving order


class RotationSolver:
    """Best serving order for a team's multiset of role types, cached."""

    def __init__(self, off_right=0, advanced=False):
        self.off_right = int(off_right)
        self.advanced = bool(advanced)
        self.cache = {}

    def solve(self, types):
        key = tuple(sorted(types))
        hit = self.cache.get(key)
        if hit is None:
            hit = self.cache[key] = self._solve(key)
        return hit

    def _solve(self, key):
        n = len(key)
        if n == 0:
            return TeamRoles(0, 0, 0, 0, ())
        t = np.array(key, dtype=np.intp)
        orders = serving_orders(n)
        arr = t[orders]
        filled, adv, rs, _ = rotation_scores(arr, self.off_right, self.advanced)
        missing = 3 * n - filled.sum(axis=1, dtype=np.int64)
        nadv = adv.sum(axis=1, dtype=np.int64)
        nrs = rs.sum(axis=1, dtype=np.int64)
        # fewest missing slots, then most advanced rotations, then most
        # right-side bonuses (each count is at most n)
        score = missing * (n + 1) ** 2 - nadv * (n + 1) - nrs
        best = int(np.argmin(score))
        return TeamRoles(
            n,
            int(missing[best]),
            int(nadv[best]),
            int(nrs[best]),
            tuple(int(v) for v in arr[best]),
        )


def rotation_detail(order_types, off_right, advanced):
    """Per-rotation roles for one serving order (for display).

    Returns a list, per rotation, of dicts: `front` (three (index, letter,
    listed) tuples, indices into the serving order), `back_setter` (index or
    None) and `adv`.
    """
    arr = np.array([order_types], dtype=np.intp)
    n = arr.shape[1]
    filled, adv, rs, use51 = rotation_scores(arr, off_right, advanced)
    front, back = windows(n, off_right)
    out = []
    for r in range(n):
        idx = [int(i) for i in front[r]]
        types = tuple(order_types[i] for i in idx)
        if use51[0, r]:
            perm = ASSIGN_51[types]
            letters, slots = LETTERS_51, _SLOTS_51
            setter = None
            for i in back[r]:
                if order_types[int(i)] & S:
                    setter = int(i)
                    break
        else:
            perm = ASSIGN_42[types]
            letters, slots = LETTERS_42, _SLOTS_42
            setter = None
        out.append(
            dict(
                front=[
                    (idx[k], letters[perm[k]], bool(types[k] & slots[perm[k]]))
                    for k in range(3)
                ],
                back_setter=setter,
                adv=bool(adv[0, r]),
                filled=int(filled[0, r]),
                # the roles that could be the missing ones ('' if none)
                open=(
                    open_letters(types, bool(use51[0, r])) if filled[0, r] < 3 else ''
                ),
            )
        )
    return out
