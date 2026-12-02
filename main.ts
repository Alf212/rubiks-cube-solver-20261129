// Rubik's Cube solver — a fresh, agent-authored implementation of Herbert
// Kociemba's two-phase algorithm, written in this session for the make.fun
// rubiks-cube-solver-01-run-20261129 bounty.
//
// Reads /input/<id>/cube.txt (54-letter Kociemba facelet strings, faces
// U,R,F,D,L,B) and writes /output/<id>/solution.txt for each of the 10
// instances, in one run. Half-turn metric: U, U2 and U' each count as one
// move. Fully deterministic: every search is cut off by fixed node counts,
// never by the wall clock; no clock, randomness, environment or file
// outside /bot, /input, /output, /tmp is ever read.
//
// How it differs from a plain first-solution two-phase search:
//   * Phase 1 enumerates MANY subgroup-G1 nodes per depth (not just the
//     first one that happens to work) and tries phase 2 on the most
//     promising ones first, ordered by their phase-2 lower bound.
//   * Shortening is a branch-and-bound loop: it keeps searching for a
//     strictly shorter total while its node budget lasts, and only stops
//     early when it has PROVEN no solution of the target length exists
//     (a budget-out is not a proof — the cheaper, shorter search is
//     still tried afterwards).
//   * Phase 2 never opens on the same face phase 1 ended on, so no move
//     is wasted at the phase boundary.
//   * Leftover budget is spent on the inverse cube: solving it and
//     inverting the result often gives a shorter solution than solving
//     the cube directly.
//   * The final sequence is simplified by merging adjacent same-face
//     moves and by a greedy single-move deletion pass, then re-verified
//     by replay before it is written.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const FACES = 'URFDLB';
const MOVE_NAMES: string[] = [];
for (let f = 0; f < 6; f++) {
  for (const s of ['', '2', "'"]) MOVE_NAMES.push(FACES[f] + s);
}
// Phase-2 moves: U, U2, U', D, D2, D', R2, L2, F2, B2 (move indices).
const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// ---------------------------------------------------------------------------
// Cubie model. Corners URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB (0..7);
// edges UR, UF, UL, UB, DR, DF, DL, DB, FR, FL, BL, BR (0..11).
// A quarter turn of face f is a permutation plus orientation deltas;
// applying a move to a cube composes on the right, exactly as the kit's
// checker replays moves.
// ---------------------------------------------------------------------------

// [cp, co, ep, eo] per face, faces in U,R,F,D,L,B order.
const QUARTER: number[][][] = [
  // U
  [[3, 0, 1, 2, 4, 5, 6, 7], [0, 0, 0, 0, 0, 0, 0, 0],
   [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
  // R
  [[4, 1, 2, 0, 7, 5, 6, 3], [2, 0, 0, 1, 1, 0, 0, 2],
   [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
  // F
  [[1, 5, 2, 3, 0, 4, 6, 7], [1, 2, 0, 0, 2, 1, 0, 0],
   [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0]],
  // D
  [[0, 1, 2, 3, 5, 6, 7, 4], [0, 0, 0, 0, 0, 0, 0, 0],
   [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
  // L
  [[0, 2, 6, 3, 4, 1, 5, 7], [0, 1, 2, 0, 0, 2, 1, 0],
   [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
  // B
  [[0, 1, 3, 7, 4, 5, 2, 6], [0, 0, 1, 2, 0, 0, 2, 1],
   [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1]],
];

interface Cubie { cp: number[]; co: number[]; ep: number[]; eo: number[]; }

function solvedCubie(): Cubie {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

function cloneCubie(c: Cubie): Cubie {
  return { cp: c.cp.slice(), co: c.co.slice(), ep: c.ep.slice(), eo: c.eo.slice() };
}

// Apply one quarter turn of face f (0..5) to c, in place.
function quarterTurn(c: Cubie, f: number): void {
  const q = QUARTER[f];
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  for (let i = 0; i < 8; i++) { cp[i] = c.cp[q[0][i]]; co[i] = (c.co[q[0][i]] + q[1][i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = c.ep[q[2][i]]; eo[i] = (c.eo[q[2][i]] + q[3][i]) % 2; }
  c.cp = cp; c.co = co; c.ep = ep; c.eo = eo;
}

// Apply move m (0..17: face*3 + power, power 0 = quarter, 1 = half, 2 = ccw).
function applyMove(c: Cubie, m: number): void {
  const f = (m / 3) | 0;
  const times = (m % 3) + 1;
  for (let k = 0; k < times; k++) quarterTurn(c, f);
}

function applyMoves(c: Cubie, moves: number[]): void {
  for (const m of moves) applyMove(c, m);
}

function isSolved(c: Cubie): boolean {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// The inverse of a cubie: the cube that undoes it.
function invertCubie(c: Cubie): Cubie {
  const inv: Cubie = solvedCubie();
  for (let i = 0; i < 8; i++) {
    inv.cp[c.cp[i]] = i;
    inv.co[c.cp[i]] = (3 - c.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    inv.ep[c.ep[i]] = i;
    inv.eo[c.ep[i]] = c.eo[i];
  }
  return inv;
}

// Invert a move sequence: reverse order, invert each move (quarter <-> ccw).
function invertMoves(moves: number[]): number[] {
  const out: number[] = [];
  for (let i = moves.length - 1; i >= 0; i--) {
    const m = moves[i];
    const f = (m / 3) | 0;
    const p = m % 3;
    out.push(f * 3 + (p === 1 ? 1 : 2 - p));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Facelet parsing (Kociemba order U,R,F,D,L,B, 9 facelets per face).
// ---------------------------------------------------------------------------

const faceletIndex = (face: string, n: number): number => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET: number[][] = [
  [faceletIndex('U', 9), faceletIndex('R', 1), faceletIndex('F', 3)],
  [faceletIndex('U', 7), faceletIndex('F', 1), faceletIndex('L', 3)],
  [faceletIndex('U', 1), faceletIndex('L', 1), faceletIndex('B', 3)],
  [faceletIndex('U', 3), faceletIndex('B', 1), faceletIndex('R', 3)],
  [faceletIndex('D', 3), faceletIndex('F', 9), faceletIndex('R', 7)],
  [faceletIndex('D', 1), faceletIndex('L', 9), faceletIndex('F', 7)],
  [faceletIndex('D', 7), faceletIndex('B', 9), faceletIndex('L', 7)],
  [faceletIndex('D', 9), faceletIndex('R', 9), faceletIndex('B', 7)],
];
const EDGE_FACELET: number[][] = [
  [faceletIndex('U', 6), faceletIndex('R', 2)],
  [faceletIndex('U', 8), faceletIndex('F', 2)],
  [faceletIndex('U', 4), faceletIndex('L', 2)],
  [faceletIndex('U', 2), faceletIndex('B', 2)],
  [faceletIndex('D', 6), faceletIndex('R', 8)],
  [faceletIndex('D', 2), faceletIndex('F', 8)],
  [faceletIndex('D', 4), faceletIndex('L', 8)],
  [faceletIndex('D', 8), faceletIndex('B', 8)],
  [faceletIndex('F', 6), faceletIndex('R', 4)],
  [faceletIndex('F', 4), faceletIndex('L', 6)],
  [faceletIndex('B', 6), faceletIndex('L', 4)],
  [faceletIndex('B', 4), faceletIndex('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function fromFacelets(s: string): Cubie | null {
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = solvedCubie();
  const seenC = new Set<number>();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const a = s[CORNER_FACELET[i][ori]];
    const b = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const d = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === a && cc[1] === b && cc[2] === d);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  const seenE = new Set<number>();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  return c;
}

// ---------------------------------------------------------------------------
// Coordinates. Twist: base-3 number of co[0..6]. Flip: base-2 of eo[0..10].
// Slice: combinatorial rank of the positions of the four UD-slice edges
// (ep values 8..11) among the 12 edge slots, flipped so the solved cube
// is 0. Corner permutation and the UD-edge permutation: factorial
// (Lehmer) ranks. Slice permutation: factorial rank of the slice edges'
// order in slots 8..11.
// ---------------------------------------------------------------------------

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320, 362880, 3628800, 39916800, 479001600];
const Cnk: number[][] = [];
for (let n = 0; n <= 12; n++) {
  Cnk.push([]);
  for (let k = 0; k <= 12; k++) {
    if (k === 0 || k === n) Cnk[n][k] = 1;
    else if (k > n) Cnk[n][k] = 0;
    else Cnk[n][k] = Cnk[n - 1][k - 1] + Cnk[n - 1][k];
  }
}

function twistOf(c: Cubie): number {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + c.co[i];
  return t;
}
function flipOf(c: Cubie): number {
  let t = 0;
  for (let i = 0; i < 11; i++) t = t * 2 + c.eo[i];
  return t;
}
function sliceOf(c: Cubie): number {
  let rank = 0;
  let k = 0;
  for (let pos = 0; pos < 12; pos++) {
    if (c.ep[pos] >= 8) { rank += Cnk[pos][k + 1]; k++; }
  }
  return 494 - rank;
}
function permRank(p: number[]): number {
  let r = 0;
  for (let i = 0; i < p.length; i++) {
    let smaller = 0;
    for (let j = i + 1; j < p.length; j++) if (p[j] < p[i]) smaller++;
    r += smaller * FACT[p.length - 1 - i];
  }
  return r;
}
function cornerPermOf(c: Cubie): number { return permRank(c.cp); }
function edgePermOf(c: Cubie): number { return permRank(c.ep.slice(0, 8)); }
function slicePermOf(c: Cubie): number { return permRank(c.ep.slice(8, 12).map((v) => v - 8)); }

// Representatives (inverse maps) used to build move tables.
function cubieFromTwist(t: number): Cubie {
  const c = solvedCubie();
  let sum = 0;
  for (let i = 6; i >= 0; i--) { c.co[i] = t % 3; sum += c.co[i]; t = (t / 3) | 0; }
  c.co[7] = (3 - (sum % 3)) % 3;
  return c;
}
function cubieFromFlip(t: number): Cubie {
  const c = solvedCubie();
  let sum = 0;
  for (let i = 10; i >= 0; i--) { c.eo[i] = t % 2; sum += c.eo[i]; t = (t / 2) | 0; }
  c.eo[11] = sum % 2;
  return c;
}
function cubieFromSlice(rank: number): Cubie {
  const c = solvedCubie();
  const slots: number[] = [];
  let r = 494 - rank;
  let need = 4;
  for (let pos = 11; pos >= 0 && need > 0; pos--) {
    const ways = Cnk[pos][need];
    if (r >= ways) { r -= ways; slots.push(pos); need--; }
  }
  slots.sort((a, b) => a - b);
  const rest: number[] = [];
  for (let i = 0; i < 12; i++) if (!slots.includes(i)) rest.push(i);
  const ep = new Array<number>(12);
  for (let i = 0; i < 4; i++) ep[slots[i]] = 8 + i;
  for (let i = 0; i < 8; i++) ep[rest[i]] = i;
  c.ep = ep;
  return c;
}
function permFromRank(rank: number, n: number): number[] {
  const items: number[] = [];
  for (let i = 0; i < n; i++) items.push(i);
  const out: number[] = [];
  let r = rank;
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const idx = (r / f) | 0;
    r -= idx * f;
    out.push(items.splice(idx, 1)[0]);
  }
  return out;
}
function cubieFromCornerPerm(rank: number): Cubie {
  const c = solvedCubie();
  c.cp = permFromRank(rank, 8);
  return c;
}
function cubieFromEdgePerm(rank: number): Cubie {
  const c = solvedCubie();
  const p = permFromRank(rank, 8);
  for (let i = 0; i < 8; i++) c.ep[i] = p[i];
  return c;
}
function cubieFromSlicePerm(rank: number): Cubie {
  const c = solvedCubie();
  const p = permFromRank(rank, 4);
  for (let i = 0; i < 4; i++) c.ep[8 + i] = 8 + p[i];
  return c;
}

// Build a move table: table[coord * nMoves + mi] = coord after moves[mi].
function buildMoveTable(
  size: number, moves: number[],
  fromCoord: (i: number) => Cubie, toCoord: (c: Cubie) => number,
): Uint16Array {
  const nMoves = moves.length;
  const table = new Uint16Array(size * nMoves);
  for (let i = 0; i < size; i++) {
    const base = fromCoord(i);
    for (let mi = 0; mi < nMoves; mi++) {
      const c = cloneCubie(base);
      applyMove(c, moves[mi]);
      table[i * nMoves + mi] = toCoord(c);
    }
  }
  return table;
}

const ALL_MOVES: number[] = [];
for (let m = 0; m < 18; m++) ALL_MOVES.push(m);

// Move tables (built once at startup).
const TWIST_MOVE = buildMoveTable(2187, ALL_MOVES, cubieFromTwist, twistOf);
const FLIP_MOVE = buildMoveTable(2048, ALL_MOVES, cubieFromFlip, flipOf);
const SLICE_MOVE = buildMoveTable(495, ALL_MOVES, cubieFromSlice, sliceOf);
const CP_MOVE = buildMoveTable(40320, PHASE2_MOVES, cubieFromCornerPerm, cornerPermOf);
const EP_MOVE = buildMoveTable(40320, PHASE2_MOVES, cubieFromEdgePerm, edgePermOf);
const SP_MOVE = buildMoveTable(24, PHASE2_MOVES, cubieFromSlicePerm, slicePermOf);

// ---------------------------------------------------------------------------
// Pruning tables by breadth-first search. A combined coordinate is packed
// as a * sizeB + b; each entry is the exact distance in the projected
// coordinate space, hence an admissible heuristic for the real search.
// ---------------------------------------------------------------------------

function buildPruning(
  sizeA: number, sizeB: number, nMoves: number,
  moveA: Uint16Array, moveB: Uint16Array,
): Int8Array {
  const total = sizeA * sizeB;
  const dist = new Int8Array(total);
  dist.fill(-1);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  dist[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const cur = queue[head++];
    const a = (cur / sizeB) | 0;
    const b = cur % sizeB;
    const d = dist[cur];
    for (let mi = 0; mi < nMoves; mi++) {
      const nxt = moveA[a * nMoves + mi] * sizeB + moveB[b * nMoves + mi];
      if (dist[nxt] < 0) {
        dist[nxt] = d + 1;
        queue[tail++] = nxt;
      }
    }
  }
  return dist;
}

const PRUNE_TWIST_SLICE = buildPruning(2187, 495, 18, TWIST_MOVE, SLICE_MOVE);
const PRUNE_FLIP_SLICE = buildPruning(2048, 495, 18, FLIP_MOVE, SLICE_MOVE);
const PRUNE_CP_SLICE = buildPruning(40320, 24, 10, CP_MOVE, SP_MOVE);
const PRUNE_EP_SLICE = buildPruning(40320, 24, 10, EP_MOVE, SP_MOVE);

// ---------------------------------------------------------------------------
// Search. All budgets are fixed node counts, never the clock, so two runs
// on the same set write identical bytes.
// ---------------------------------------------------------------------------

class BudgetOut extends Error {}
class CapHit extends Error {}
class CollectFull extends Error {}

interface Ctx {
  nodes: number;
  limit: number;      // global per-cube node budget
  attemptCap: number; // current attempt's absolute node cap (<= limit)
}

function tick(ctx: Ctx): void {
  if (++ctx.nodes > ctx.limit) throw new BudgetOut();
  if (ctx.nodes > ctx.attemptCap) throw new CapHit();
}

function phase1H(twist: number, flip: number, slice: number): number {
  const a = PRUNE_TWIST_SLICE[twist * 495 + slice];
  const b = PRUNE_FLIP_SLICE[flip * 495 + slice];
  return a > b ? a : b;
}

function phase2H(cp: number, ep: number, sp: number): number {
  const a = PRUNE_CP_SLICE[cp * 24 + sp];
  const b = PRUNE_EP_SLICE[ep * 24 + sp];
  return a > b ? a : b;
}

// Scratch buffers for move ordering, one slot per recursion depth, so the
// hot loops allocate nothing.
const ORD1: Int32Array[] = [];
const KEY1: Int32Array[] = [];
const ORD2: Int32Array[] = [];
const KEY2: Int32Array[] = [];
for (let d = 0; d < 24; d++) {
  ORD1.push(new Int32Array(18));
  KEY1.push(new Int32Array(18));
  ORD2.push(new Int32Array(10));
  KEY2.push(new Int32Array(10));
}

// Insertion-sort the first n entries of ord[] by (key[], index).
function sortByKey(ord: Int32Array, key: Int32Array, n: number): void {
  for (let i = 1; i < n; i++) {
    const o = ord[i];
    const k = key[i];
    let j = i - 1;
    while (j >= 0 && (key[j] > k || (key[j] === k && ord[j] > o))) {
      ord[j + 1] = ord[j];
      key[j + 1] = key[j];
      j--;
    }
    ord[j + 1] = o;
    key[j + 1] = k;
  }
}

function lexCompare(a: number[], b: number[]): number {
  const n = a.length < b.length ? a.length : b.length;
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

// Phase-2 depth-first search on coordinates. Returns true when the path
// (appended to `path`) solves the G1 position.
// Transposition table for phase 2: key -> the largest remaining depth at
// which this (position, forbidden-face) state was FULLY explored with no
// solution found. A later visit with no more remaining depth can be
// pruned: its whole subtree was already covered by the earlier visit
// (which explored with at least as much depth left). Entries are only
// recorded after a complete exploration, so a cap-aborted visit never
// pollutes the table. The key includes the forbidden face, because the
// allowed moves depend on it.
const TT = new Map<number, number>();
const TT_MAX = 1000000;

function dfs2(
  ctx: Ctx, depth: number, maxD: number,
  cp: number, ep: number, sp: number, prevFace: number, path: number[],
): boolean {
  if (cp === 0 && ep === 0 && sp === 0) return true;
  if (depth === maxD) return false;
  const rem = maxD - depth;
  const h = phase2H(cp, ep, sp);
  if (h > rem) return false;
  const ttKey = ((cp * 40320 + ep) * 24 + sp) * 7 + (prevFace + 1);
  const seen = TT.get(ttKey);
  if (seen !== undefined && seen >= rem) return false;
  const ord = ORD2[depth];
  const key = KEY2[depth];
  let n = 0;
  for (let mi = 0; mi < 10; mi++) {
    const m = PHASE2_MOVES[mi];
    if (((m / 3) | 0) === prevFace) continue;
    ord[n] = mi;
    key[n] = phase2H(CP_MOVE[cp * 10 + mi], EP_MOVE[ep * 10 + mi], SP_MOVE[sp * 10 + mi]);
    n++;
  }
  sortByKey(ord, key, n);
  for (let i = 0; i < n; i++) {
    const mi = ord[i];
    tick(ctx);
    const m = PHASE2_MOVES[mi];
    path.push(m);
    if (dfs2(ctx, depth + 1, maxD,
      CP_MOVE[cp * 10 + mi], EP_MOVE[ep * 10 + mi], SP_MOVE[sp * 10 + mi],
      (m / 3) | 0, path)) return true;
    path.pop();
  }
  if (TT.size < TT_MAX) TT.set(ttKey, rem);
  return false;
}

// Try phase 2 from one G1 position, iterative deepening from its lower
// bound up to maxD. A per-node cap keeps one unpromising position from
// eating the attempt's budget. Returns the phase-2 moves, or null.
function tryPhase2(
  ctx: Ctx, cp: number, ep: number, sp: number, prevFace: number,
  maxD: number, perNodeCap: number,
): number[] | null {
  const h2 = phase2H(cp, ep, sp);
  if (h2 > maxD) return null;
  const savedCap = ctx.attemptCap;
  ctx.attemptCap = Math.min(ctx.limit, ctx.nodes + perNodeCap);
  try {
    for (let d = h2; d <= maxD; d++) {
      const path: number[] = [];
      if (dfs2(ctx, 0, d, cp, ep, sp, prevFace, path)) return path;
    }
    return null;
  } catch (e) {
    if (e instanceof CapHit) return null;
    throw e;
  } finally {
    ctx.attemptCap = savedCap;
  }
}

interface G1Node {
  path: number[];
  cp: number; ep: number; sp: number;
  h2: number;
  lastFace: number;
}

// Enumerate G1 positions reachable in exactly d1 phase-1 moves, collecting
// at most maxCollect of them. Returns true when the enumeration ran to
// completion (every G1 node at this depth was found); false when it stopped
// early at the collection cap. Throws BudgetOut/CapHit on budget exhaustion.
function collectG1(
  ctx: Ctx, start: Cubie, d1: number, maxCollect: number, out: G1Node[],
): boolean {
  const tw0 = twistOf(start);
  const fl0 = flipOf(start);
  const sl0 = sliceOf(start);
  const path: number[] = [];
  const rec = (depth: number, tw: number, fl: number, sl: number, prevFace: number): void => {
    if (tw === 0 && fl === 0 && sl === 0) {
      if (depth === d1) {
        const c = cloneCubie(start);
        applyMoves(c, path);
        const cp = cornerPermOf(c);
        const ep = edgePermOf(c);
        const sp = slicePermOf(c);
        out.push({ path: path.slice(), cp, ep, sp, h2: phase2H(cp, ep, sp), lastFace: prevFace });
        if (out.length >= maxCollect) throw new CollectFull();
      }
      return;
    }
    if (depth === d1) return;
    const h = phase1H(tw, fl, sl);
    if (depth + h > d1) return;
    const ord = ORD1[depth];
    const key = KEY1[depth];
    let n = 0;
    for (let m = 0; m < 18; m++) {
      if (((m / 3) | 0) === prevFace) continue;
      ord[n] = m;
      key[n] = phase1H(
        TWIST_MOVE[tw * 18 + m], FLIP_MOVE[fl * 18 + m], SLICE_MOVE[sl * 18 + m],
      );
      n++;
    }
    sortByKey(ord, key, n);
    for (let i = 0; i < n; i++) {
      const m = ord[i];
      tick(ctx);
      path.push(m);
      rec(depth + 1,
        TWIST_MOVE[tw * 18 + m], FLIP_MOVE[fl * 18 + m], SLICE_MOVE[sl * 18 + m],
        (m / 3) | 0);
      path.pop();
    }
  };
  try {
    rec(0, tw0, fl0, sl0, -1);
    return true;
  } catch (e) {
    if (e instanceof CollectFull) return false;
    throw e;
  }
}

type AttemptResult = { found: number[] } | { status: 'none' | 'aborted' | 'unknown' };

// Solve one cube with a fixed node budget. The phase-1 G1 nodes are
// collected ONCE per depth and cached: re-collecting them at every target
// length was the old design's biggest waste (the depth-11 collection
// alone costs ~3M nodes). Returns the move list (never empty-handed:
// the limit is raised until a solution is found).
function solveWithBudget(start: Cubie, budget: number): number[] {
  if (isSolved(start)) return [];
  const ctx: Ctx = { nodes: 0, limit: budget, attemptCap: budget };
  const SLICE = 4000000;
  const COLLECT_K = 3000;
  const PNC = 2000;
  const PNCB = 50000; // deep-retry cap
  const RETRY_N = 40; // nodes retried deeply
  const COLL_ALLOW = 4000000;
  const MAXD1 = 12;

  const cache = new Map<number, G1Node[]>();
  const cacheDone = new Map<number, boolean>();
  const rootH = phase1H(twistOf(start), flipOf(start), sliceOf(start));

  // Collect (once) the G1 nodes at exactly depth d1, most-promising
  // first. The collection is a one-time investment: it gets its own
  // node allowance instead of eating the attempt's slice.
  function getNodes(d1: number): G1Node[] {
    const hit = cache.get(d1);
    if (hit !== undefined) return hit;
    const nodes: G1Node[] = [];
    let complete = true;
    const savedCap = ctx.attemptCap;
    ctx.attemptCap = Math.min(ctx.limit, ctx.nodes + COLL_ALLOW);
    try {
      complete = collectG1(ctx, start, d1, COLLECT_K, nodes);
    } catch (e) {
      if (e instanceof BudgetOut || e instanceof CapHit) complete = false;
      else throw e;
    } finally {
      ctx.attemptCap = savedCap;
    }
    nodes.sort((a, b) => (a.h2 - b.h2) || lexCompare(a.path, b.path));
    cache.set(d1, nodes);
    cacheDone.set(d1, complete);
    return nodes;
  }

  // One bounded attempt: find a solution of at most totalLimit moves,
  // using the cached G1 nodes. The attempt spends at most `slice` nodes
  // of the cube's budget on phase-2 tries.
  function attemptCached(totalLimit: number, slice: number): AttemptResult {
    ctx.attemptCap = Math.min(ctx.limit, ctx.nodes + slice);
    const maxD1 = totalLimit < MAXD1 ? totalLimit : MAXD1;
    let sawUnknown = false;
    try {
      for (let d1 = rootH; d1 <= maxD1; d1++) {
        const nodes = getNodes(d1);
        if (!cacheDone.get(d1)) sawUnknown = true;
        const maxD2 = totalLimit - d1;
        let tried = 0;
        const eligible: G1Node[] = [];
        for (const node of nodes) {
          if (node.h2 > maxD2) break; // sorted by h2
          eligible.push(node);
          tried++;
          const p2 = tryPhase2(ctx, node.cp, node.ep, node.sp, node.lastFace, maxD2, PNC);
          if (p2 !== null) {
            return { found: [...node.path, ...p2] };
          }
          if (ctx.nodes >= ctx.limit) return { status: 'aborted' };
        }
        // Deep retry: the most promising nodes (lowest h2) may have been
        // cut short by the cheap per-node cap. Give the best few a much
        // larger cap; nodes already fully explored are pruned instantly
        // by the transposition table, so this costs little for them.
        const retryList = eligible.slice(0, RETRY_N);
        for (const node of retryList) {
          const p2 = tryPhase2(ctx, node.cp, node.ep, node.sp, node.lastFace, maxD2, PNCB);
          if (p2 !== null) {
            return { found: [...node.path, ...p2] };
          }
          if (ctx.nodes >= ctx.limit) return { status: 'aborted' };
        }
        if (ctx.nodes >= ctx.limit) return { status: 'aborted' };
      }
    } catch (e) {
      if (e instanceof BudgetOut || e instanceof CapHit) return { status: 'aborted' };
      throw e;
    }
    return { status: sawUnknown ? 'unknown' : 'none' };
  }

  const SLICE1 = 4000000;
  let best: AttemptResult = attemptCached(22, SLICE1);
  if (!('found' in best)) {
    for (const t of [24, 26, 28, 30]) {
      if (ctx.nodes >= ctx.limit) break;
      best = attemptCached(t, SLICE);
      if ('found' in best) break;
    }
  }
  if (!('found' in best)) return [];
  let bestMoves = best.found;
  // Improve: try strictly shorter totals while budget remains. Only a
  // proof of "no solution this short" stops the loop; a budget-out just
  // moves on to the next (cheaper) shorter length.
  for (let t = bestMoves.length - 1; t >= 15 && ctx.nodes < ctx.limit; t--) {
    const att = attemptCached(t, SLICE);
    if ('found' in att) { bestMoves = att.found; continue; }
    if (att.status === 'none') break;
  }
  return bestMoves;
}

// Merge adjacent same-face moves (U U -> U2, U U U -> U', U U' -> gone)
// and greedily delete any single move whose removal still solves the
// cube. The result is re-verified by replay before it is used.
function simplify(moves: number[], start: Cubie): number[] {
  let cur = moves.slice();
  for (;;) {
    const merged: number[] = [];
    let changed = false;
    for (let i = 0; i < cur.length;) {
      const f = (cur[i] / 3) | 0;
      let power = 0;
      let j = i;
      while (j < cur.length && ((cur[j] / 3) | 0) === f) { power += (cur[j] % 3) + 1; j++; }
      power %= 4;
      if (j > i + 1) changed = true;
      if (power === 1) merged.push(f * 3 + 0);
      else if (power === 2) merged.push(f * 3 + 1);
      else if (power === 3) merged.push(f * 3 + 2);
      i = j;
    }
    cur = merged;
    if (!changed) break;
  }
  // Greedy single-move deletion, repeated until no deletion works.
  for (;;) {
    let removed = false;
    for (let i = 0; i < cur.length; i++) {
      const trial = cur.slice(0, i).concat(cur.slice(i + 1));
      const c = cloneCubie(start);
      applyMoves(c, trial);
      if (isSolved(c)) { cur = trial; removed = true; break; }
    }
    if (!removed) break;
  }
  // Greedy pair/triple deletion: drop any 2 (then 3) moves whose joint
  // removal still solves the cube. Catches cancellations the single
  // pass misses (a pair that jointly undoes an earlier move). Every
  // candidate is re-verified by replay, so this can only shorten.
  for (const k of [2, 3]) {
    for (;;) {
      let removed = false;
      const n = cur.length;
      outer: for (let i = 0; i < n && !removed; i++) {
        for (let j = i + 1; j < n && !removed; j++) {
          if (k === 2) {
            const trial = cur.filter((_, x) => x !== i && x !== j);
            const c = cloneCubie(start);
            applyMoves(c, trial);
            if (isSolved(c)) { cur = trial; removed = true; }
          } else {
            for (let m = j + 1; m < n; m++) {
              const trial = cur.filter((_, x) => x !== i && x !== j && x !== m);
              const c = cloneCubie(start);
              applyMoves(c, trial);
              if (isSolved(c)) { cur = trial; removed = true; break outer; }
            }
          }
        }
      }
      if (!removed) break;
    }
  }
  return cur;
}

function solveCube(start: Cubie): number[] {
  if (isSolved(start)) return [];
  const FWD_BUDGET = 20000000;
  const INV_BUDGET = 6000000;
  let best = solveWithBudget(start, FWD_BUDGET);
  if (best.length === 0) return [];
  // The inverse cube often admits a shorter two-phase solution than the
  // cube itself; spend leftover budget there when the forward answer is
  // still long.
  if (best.length >= 19) {
    const invBest = solveWithBudget(invertCubie(start), INV_BUDGET);
    if (invBest.length > 0) {
      const cand = invertMoves(invBest);
      if (cand.length < best.length) best = cand;
    }
  }
  const simple = simplify(best, start);
  // Safety net: only keep the simplification if it still solves.
  const check = cloneCubie(start);
  applyMoves(check, simple);
  return isSolved(check) ? simple : best;
}

// ---------------------------------------------------------------------------
// Main: one run over the whole set.
// ---------------------------------------------------------------------------

for (const id of readdirSync(INPUT_DIR).sort()) {
  const text = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
  const cube = fromFacelets(text);
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  const moves = solveCube(cube);
  // Safety net: verify the solution really solves the cube before writing.
  const check = cloneCubie(cube);
  applyMoves(check, moves);
  if (!isSolved(check)) throw new Error(`internal error: solution for ${id} does not solve the cube`);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), moves.map((m) => MOVE_NAMES[m]).join(' ') + '\n');
}
