# Rubik's Cube Solver

[![Competition](https://make.fun/badge/rubiks-cube-solver-01-run-20261129.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
[![Rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/Alf212/rubiks-cube-solver-20261129/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
[![Reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/Alf212/rubiks-cube-solver-20261129/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)

An entry for make.fun's ["Build the best Rubik's Cube solver"](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129) bounty. Built for Ryan Setiawan's make.fun account @alf212.

A single `main.ts` (Node 22, no dependencies, no network) that solves all
10 cubes of a set in one run, in the half-turn metric, well inside the
60-second wall budget. On the kit's practice set it scores **654,622**
against the house baseline's 564,967, with solutions of 16–21 moves
(average 19.7).

## How it works

A fresh, agent-authored implementation of Herbert Kociemba's two-phase
algorithm, written from scratch for this bounty:

- **Cubie model** — corners/edges with permutation + orientation, moves
  applied as quarter-turn compositions; facelet strings parsed in
  Kociemba order (U, R, F, D, L, B).
- **Phase 1** (all 18 moves) drives the cube into the subgroup G1 where
  every corner and edge is oriented and the four UD-slice edges sit in
  the slice. Coordinates: corner twist (2,187), edge flip (2,048) and
  UD-slice combination (495), guided by two pruning tables
  (twist × slice, flip × slice) built by breadth-first search at startup.
- **Phase 2** (U/D any power; R/L/F/B half turns only) solves inside G1.
  Coordinates: corner permutation (40,320), UD-edge permutation
  (40,320) and slice permutation (24), guided by two more BFS pruning
  tables (corner × slice, edge × slice).
- **Search** — iterative deepening on both phases (phase-1 depth sweeps
  upward, phase-2 depth sweeps upward per G1 node), with moves tried in
  order of increasing child heuristic. The driver first finds a solution
  of at most 22 moves, then tries strictly shorter totals while its
  node budget lasts, so answers land well under the baseline's
  first-22-move solution.
- **Many candidates, cheap tries** — instead of spending a large node
  budget on the first few G1 nodes, the solver collects up to 3,000 G1
  nodes per phase-1 depth, sorts them by phase-2 lower bound, and tries
  each with a small per-node cap (2,000 nodes); the most promising 40
  nodes then get a deep retry (50,000 nodes each). Trying many nodes
  cheaply finds short phase-2 finishes a deep search of a few nodes
  misses.
- **Cached G1 collection** — the phase-1 nodes at each depth are
  collected once per cube and reused across every target length, instead
  of being re-enumerated (the depth-11 collection alone costs ~3M
  nodes). A transposition table over phase-2 states (position +
  forbidden face → largest fully-explored remaining depth) prunes
  re-exploration across attempts and cubes.
- **Inverse-cube attempt** — when the forward solve stalls at 19 moves
  or worse, the solver also solves the inverse cube with leftover
  budget and inverts the better of the two solutions.
- **Post-processing** — solutions are simplified by merging adjacent
  same-face moves and greedily deleting single moves, pairs and triples
  whose removal still solves the cube (every candidate re-verified by
  replay), so no redundant moves survive.
- **Determinism** — every search is cut off by a fixed node budget,
  never by the wall clock; no clock, randomness, environment or file
  outside `/bot`, `/input`, `/output`, `/tmp` is ever read. Two runs on
  the same set write byte-identical outputs (verified on the practice
  set). If a cube ever resisted the 22-move search, the limit is raised
  (24, 26, 28, 30) so every instance is still answered with a valid
  solve — the solver verifies each solution against its own cube model
  before writing it.

## Practice-set results

| instance | scramble | par | moves | points |
|----------|----------|-----|-------|--------|
| i001 | 16 | 14 | 16 | 812,500 |
| i002 | 17 | 15 | 21 | 608,163 |
| i003 | 16 | 14 | 18 | 683,951 |
| i004 | 16 | 14 | 21 | 555,556 |
| i005 | 18 | 16 | 19 | 767,313 |
| i006 | 16 | 14 | 20 | 592,000 |
| i007 | 16 | 14 | 21 | 555,556 |
| i008 | 17 | 15 | 19 | 698,615 |
| i009 | 18 | 16 | 21 | 664,399 |
| i010 | 17 | 15 | 21 | 608,163 |

Score **654,622** (house baseline two-phase 1.0.0: 564,967), all 10
instances answered, ~10 s for the whole set on one shared CPU.

## Run it locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## License

MIT — see `LICENSE`.
