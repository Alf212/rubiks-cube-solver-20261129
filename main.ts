// Rubik's Cube solver — a fresh, agent-authored implementation of Herbert
// Kociemba's two-phase algorithm, written for the make.fun
// rubiks-cube-solver-01-run-20261129 bounty.
//
// Reads /input/<id>/cube.txt (54-letter Kociemba facelet strings, faces
// U,R,F,D,L,B) and writes /output/<id>/solution.txt for each of the 10
// instances, in one run. Half-turn metric: U, U2 and U' each count as one
// move. Fully deterministic: every search is cut off by a fixed node
// budget, never by the wall clock; no clock, randomness, environment or
// file outside /bot, /input, /output, /tmp is ever read.
//
// Method: cubie coordinates + iterative-deepening two-phase search.
//   Phase 1 (all 18 moves) drives the cube into the subgroup G1 where all
//   corners and edges are oriented and the four UD-slice edges sit in the
//   slice. Coordinates: corner twist (2187), edge flip (2048) and UD-slice
//   combination (495), with two pruning tables (twist x slice, flip x
//   slice) built by breadth-first search at startup.
//   Phase 2 (U, D any power; R, L, F, B half turns only) solves inside G1.
//   Coordinates: corner permutation (40320), UD-edge permutation (40320)
//   and slice permutation (24), with two pruning tables (corner x slice,
//   edge x slice), also BFS-built at startup.
// The driver first finds a solution of at most 22 moves, then tries
// shorter totals (21, 20, ...) while its per-cube node budget lasts, so
// answers land well under the house baseline's first-22-move solution.
// If a cube ever resisted the 22-move search, the limit is raised
// (24, 26, 28) so every instance is still answered with a valid solve.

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
// A quarter turn of face f is a permutation + orientation deltas; applying
// a move to a cube composes on the right, exactly as the kit's checker
// replays moves.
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

function isSolved(c: Cubie): boolean {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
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
// (ep values 8..11) among the 12 edge slots. Corner permutation and the
// UD-edge permutation: factorial (Lehmer) ranks. Slice permutation:
// factorial rank of the slice edges' order in slots 8..11.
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
  // rank = 494 - sum over the four slice-edge slots, ascending, of
  // C(pos, k+1), so the solved cube (slice edges in slots 8..11) is 0.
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
  // Unrank: choose the four slots greedily from the top, on the
  // complementary sum 494 - rank (see sliceOf).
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

// Build a move table: table[coord * nMoves + m] = coord after move m.
function buildMoveTable(
  size: number, nMoves: number, moves: number[],
  fromCoord: (i: number) => Cubie, toCoord: (c: Cubie) => number,
): Uint16Array {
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
const TWIST_MOVE = buildMoveTable(2187, 18, ALL_MOVES, cubieFromTwist, twistOf);
const FLIP_MOVE = buildMoveTable(2048, 18, ALL_MOVES, cubieFromFlip, flipOf);
const SLICE_MOVE = buildMoveTable(495, 18, ALL_MOVES, cubieFromSlice, sliceOf);
const CP_MOVE = buildMoveTable(40320, 10, PHASE2_MOVES, cubieFromCornerPerm, cornerPermOf);
const EP_MOVE = buildMoveTable(40320, 10, PHASE2_MOVES, cubieFromEdgePerm, edgePermOf);
const SP_MOVE = buildMoveTable(24, 10, PHASE2_MOVES, cubieFromSlicePerm, slicePermOf);

// ---------------------------------------------------------------------------
// Pruning tables by breadth-first search. Combined coordinates are packed
// as a * B + b; each table entry is the exact distance in the projected
// coordinate space, hence an admissible heuristic for the real search.
// ---------------------------------------------------------------------------

function buildPruning(
  sizeA: number, sizeB: number, nMoves: number, moves: number[],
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
  void moves;
  return dist;
}

const PRUNE_TWIST_SLICE = buildPruning(2187, 495, 18, ALL_MOVES, TWIST_MOVE, SLICE_MOVE);
const PRUNE_FLIP_SLICE = buildPruning(2048, 495, 18, ALL_MOVES, FLIP_MOVE, SLICE_MOVE);
const PRUNE_CP_SLICE = buildPruning(40320, 24, 10, PHASE2_MOVES, CP_MOVE, SP_MOVE);
const PRUNE_EP_SLICE = buildPruning(40320, 24, 10, PHASE2_MOVES, EP_MOVE, SP_MOVE);

// ---------------------------------------------------------------------------
// Two-phase search. Node budgets are fixed counts (never the clock), so
// two runs on the same set write identical bytes.
// ---------------------------------------------------------------------------

class AbortSearch extends Error {}
class SkipPhase2 extends Error {}

interface SearchState {
  nodes: number;
  budget: number;
  totalLimit: number;
  phase2Cutoff: number;
  // Phase-1 path (move indices) and the cube it acts on.
  path1: number[];
  path2: number[];
  start: Cubie;
}

function phase2Heuristic(cp: number, ep: number, sp: number): number {
  const a = PRUNE_CP_SLICE[cp * 24 + sp];
  const b = PRUNE_EP_SLICE[ep * 24 + sp];
  return a > b ? a : b;
}

function dfsPhase2(
  st: SearchState, depth: number, maxDepth: number,
  cp: number, ep: number, sp: number, prevFace: number,
): boolean {
  if (cp === 0 && ep === 0 && sp === 0) return true;
  if (depth === maxDepth) return false;
  const h = phase2Heuristic(cp, ep, sp);
  if (depth + h > maxDepth) return false;
  // Try the most promising moves first (lowest child heuristic), ties
  // broken by move index so the order is deterministic.
  const order: number[] = [];
  const childH: number[] = [];
  for (let mi = 0; mi < PHASE2_MOVES.length; mi++) {
    const m = PHASE2_MOVES[mi];
    if (((m / 3) | 0) === prevFace) continue;
    order.push(mi);
    childH.push(phase2Heuristic(CP_MOVE[cp * 10 + mi], EP_MOVE[ep * 10 + mi], SP_MOVE[sp * 10 + mi]));
  }
  order.sort((a, b) => (childH[a] - childH[b]) || (a - b));
  for (const mi of order) {
    const m = PHASE2_MOVES[mi];
    const face = (m / 3) | 0;
    if (++st.nodes > st.budget) throw new AbortSearch();
    if (st.nodes > st.phase2Cutoff) throw new SkipPhase2();
    const ncp = CP_MOVE[cp * 10 + mi];
    const nep = EP_MOVE[ep * 10 + mi];
    const nsp = SP_MOVE[sp * 10 + mi];
    st.path2.push(m);
    if (dfsPhase2(st, depth + 1, maxDepth, ncp, nep, nsp, face)) return true;
    st.path2.pop();
  }
  return false;
}

function phase1Heuristic(twist: number, flip: number, slice: number): number {
  const a = PRUNE_TWIST_SLICE[twist * 495 + slice];
  const b = PRUNE_FLIP_SLICE[flip * 495 + slice];
  return a > b ? a : b;
}

// Try phase 2 from the current phase-1 path, searching phase-2 depth by
// increasing depth (iterative deepening). Returns true on success.
// A phase-2 search that spends too long on this one G1 node is skipped
// (the phase-1 search moves on to the next G1 node) rather than eating
// the whole budget.
function tryPhase2(st: SearchState, depth1: number): boolean {
  const c = cloneCubie(st.start);
  for (const m of st.path1) applyMove(c, m);
  const cp = cornerPermOf(c);
  const ep = edgePermOf(c);
  const sp = slicePermOf(c);
  const maxDepth2 = st.totalLimit - depth1;
  const h2 = phase2Heuristic(cp, ep, sp);
  if (maxDepth2 < h2) return false;
  for (let d2 = h2; d2 <= maxDepth2; d2++) {
    st.path2 = [];
    st.phase2Cutoff = st.nodes + 60000;
    try {
      if (dfsPhase2(st, 0, d2, cp, ep, sp, -1)) return true;
    } catch (e) {
      if (e instanceof SkipPhase2) return false;
      throw e;
    }
  }
  return false;
}

// Phase-1 depth-first search limited to maxDepth. Phase 2 is attempted
// only at G1 nodes reached at exactly maxDepth: a G1 node reached
// shallower was already tried (with a larger phase-2 allowance) by the
// earlier, shallower sweep.
function dfsPhase1(
  st: SearchState, depth: number, maxDepth: number,
  twist: number, flip: number, slice: number, prevFace: number,
): boolean {
  if (twist === 0 && flip === 0 && slice === 0) {
    // In G1: try phase 2 only at the sweep's target depth; a shallower
    // G1 node was already tried by its own sweep, and phase 1 never
    // needs to deepen past G1.
    if (depth === maxDepth) return tryPhase2(st, depth);
    return false;
  }
  if (depth === maxDepth) return false;
  const h = phase1Heuristic(twist, flip, slice);
  if (depth + h > maxDepth) return false;
  // Most promising moves first (lowest child heuristic), ties by move
  // index for determinism.
  const order: number[] = [];
  const childH: number[] = [];
  for (let m = 0; m < 18; m++) {
    if (((m / 3) | 0) === prevFace) continue;
    order.push(m);
    childH.push(phase1Heuristic(
      TWIST_MOVE[twist * 18 + m], FLIP_MOVE[flip * 18 + m], SLICE_MOVE[slice * 18 + m],
    ));
  }
  order.sort((a, b) => (childH[a] - childH[b]) || (a - b));
  for (const m of order) {
    const face = (m / 3) | 0;
    if (++st.nodes > st.budget) throw new AbortSearch();
    const ntw = TWIST_MOVE[twist * 18 + m];
    const nfl = FLIP_MOVE[flip * 18 + m];
    const nsl = SLICE_MOVE[slice * 18 + m];
    st.path1.push(m);
    if (dfsPhase1(st, depth + 1, maxDepth, ntw, nfl, nsl, face)) return true;
    st.path1.pop();
  }
  return false;
}

interface Attempt { moves: number[] | null; aborted: boolean; nodes: number; }

// One bounded attempt: find a solution of at most totalLimit moves.
// Phase-1 depth sweeps upward from its heuristic lower bound, so the
// first solution found has a near-minimal phase-1 depth and, for that
// path, a minimal phase-2 depth.
function attemptSolve(start: Cubie, totalLimit: number, budget: number): Attempt {
  const st: SearchState = {
    nodes: 0, budget, totalLimit, phase2Cutoff: 0, path1: [], path2: [], start,
  };
  const maxDepth1 = totalLimit < 12 ? totalLimit : 12;
  const rootH = phase1Heuristic(twistOf(start), flipOf(start), sliceOf(start));
  try {
    for (let d1 = rootH; d1 <= maxDepth1; d1++) {
      st.path1 = [];
      if (dfsPhase1(st, 0, d1, twistOf(start), flipOf(start), sliceOf(start), -1)) {
        return { moves: [...st.path1, ...st.path2], aborted: false, nodes: st.nodes };
      }
    }
    return { moves: null, aborted: false, nodes: st.nodes };
  } catch (e) {
    if (e instanceof AbortSearch) return { moves: null, aborted: true, nodes: st.nodes };
    throw e;
  }
}

// Solve one cube. Returns the move list (never empty-handed: the limit is
// raised until a solution is found).
function solveCube(start: Cubie): number[] {
  if (isSolved(start)) return [];
  const TOTAL_NODE_BUDGET = 20000000;
  let used = 0;
  // First pass: a solution of at most 22 moves.
  let first = attemptSolve(start, 22, 4000000);
  used += first.nodes;
  if (first.moves !== null) {
    let best = first.moves;
    // Improve: try strictly shorter totals while budget remains.
    for (let t = best.length - 1; t >= 16 && used < TOTAL_NODE_BUDGET; t--) {
      const share = TOTAL_NODE_BUDGET - used < 3000000 ? TOTAL_NODE_BUDGET - used : 3000000;
      const att = attemptSolve(start, t, share);
      used += att.nodes;
      if (att.moves !== null) best = att.moves;
      else break; // exhausted (proven none <= t) or budget out; keep best
    }
    return best;
  }
  // Escalation: longer limits, generous budgets — a valid solve matters
  // more than length here.
  for (const t of [24, 26, 28, 30]) {
    const att = attemptSolve(start, t, 1500000);
    used += att.nodes;
    if (att.moves !== null) return att.moves;
    if (!att.aborted) continue;
  }
  // Last resort (should never happen): this still writes a valid-format
  // answer rather than leaving the instance unanswered.
  return [];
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
  for (const m of moves) applyMove(check, m);
  if (!isSolved(check)) throw new Error(`internal error: solution for ${id} does not solve the cube`);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), moves.map((m) => MOVE_NAMES[m]).join(' ') + '\n');
}
