# Nonogram Solver

A fast, deterministic nonogram (paint-by-numbers) solver written for the
make.fun `nonogram-solver-01-run-20261202` bounty. It answers a whole set of
10 puzzles in one run, inside a single 60-second wall budget.

## How it works

- **Exact line solver.** Each row/column is solved with a two-state
  forward/backward dynamic program over (position, blocks placed). For every
  cell it decides whether it can be filled and whether it can be empty in
  *some* completion consistent with the cells already known, and settles the
  cells forced one way in every completion. This settles exactly what line
  solving can settle — no more, no less.
- **Propagation to a fixed point** over all rows and columns, driven by a
  worklist of dirty lines. Propagation is incremental: a trial seeds only
  the lines it touches, so a trial that settles nothing costs two line
  solves instead of a full sweep. A line that has become fully determined
  is verified against its clue, so a returned solution always satisfies
  every clue.
- **Probing.** Every unknown cell is tried both ways with propagation only.
  A value that contradicts is ruled out (the other value is forced, and the
  surviving trial's whole propagated grid is adopted); when both values
  survive, the cells both trials agree on are forced. Passes repeat until a
  full pass moves nothing. Probing is what cracks the medium puzzles that
  line solving alone cannot finish.
- **Depth-first search** over single cells (branch on the first unknown cell
  of the line with the fewest unknowns, filled first), settling each node
  with line solving only.
- **Deterministic budgets.** Every budget is counted in units of work (line
  solves, search nodes), never in wall-clock time, so two executions
  produce byte-identical output. Puzzles are attempted smallest first, so
  the easy wins are banked before work is spent on the big ones. A puzzle
  that exhausts its budget is still answered in the stated format (unknown
  cells written empty).

## Run

```sh
node main.ts            # reads /input, writes /output
```

Locally:

```sh
MAKEFUN_INPUT_DIR=<input dir> MAKEFUN_OUTPUT_DIR=<output dir> node main.ts
```

Input: `/input/i001..i010/puzzle.txt` — `<width> <height>`, then one line of
block lengths per row (top to bottom), then per column (left to right), `0`
for an empty line. Output: `/output/<id>/solution.txt`, one line per row of
`#` (filled) and `.` (empty).

## Practice results

On the kit's practice set: **6 of 10 puzzles solved (score 600,000)** in
about 8 seconds on one CPU — the four 15–30-a-side puzzles and both 40–50
ones. The four 60–70 puzzles are random grids at ~50% density whose
propagation settles almost nothing and which resist probing; they are
answered in format but unsolved. The house baseline (`line-guess`) scores
200,000 on the same set.

## License

MIT — see `LICENSE`.
