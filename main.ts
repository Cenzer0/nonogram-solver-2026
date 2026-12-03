// Nonogram solver — original implementation written for the make.fun
// nonogram-solver-01-run-20261202 bounty.
//
// Approach:
//  * Exact per-line solver: a two-state forward/backward dynamic program
//    over (position, blocks placed). For every cell it decides whether it
//    can be filled and whether it can be empty in *some* completion of the
//    line consistent with the cells already known; cells forced one way in
//    every completion are settled. This is the complete line propagator:
//    it settles exactly the cells line solving can settle.
//  * Constraint propagation to a fixed point over all rows and columns,
//    driven by a worklist of dirty lines, incremental: a trial seeds only
//    the lines it touches, so a trial that settles nothing costs two line
//    solves instead of a full sweep.
//  * Probing: every unknown cell is tried both ways with propagation only.
//    A value that contradicts is ruled out (the other value is forced, and
//    the surviving trial's whole propagated grid is adopted); when both
//    values survive, the cells both trials agree on are forced. Passes
//    repeat until a full pass moves nothing. Probing is what cracks the
//    medium puzzles that line solving alone cannot finish.
//  * Depth-first search over single cells (branch on the first unknown cell
//    of the line with the fewest unknowns, filled first), settling each
//    node with line solving only.
//  * Determinism: every budget is counted in units of work (line solves,
//    search nodes, probe trials), never in wall-clock time, so two runs
//    produce byte-identical output. A puzzle that exhausts its budget is
//    still answered in the stated format (unknown cells written empty).
//
// Usage: node /bot/main.ts   (reads /input, writes /output)
// Locally: MAKEFUN_INPUT_DIR=<dir> MAKEFUN_OUTPUT_DIR=<dir> node main.ts

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

type Clue = number[];

interface Puzzle {
  id: string;
  width: number;
  height: number;
  rows: Clue[];
  cols: Clue[];
}

// ---------------------------------------------------------------------------
// Work budget: deterministic counters. The whole run is bounded by work,
// never by the clock, so repeated executions agree byte for byte.
// ---------------------------------------------------------------------------
interface Budget {
  /** Line solves performed so far (global, all puzzles). */
  lineSolves: number;
  /** Hard cap on line solves for the whole run. */
  lineSolveCap: number;
  /** Search nodes expanded so far (global). */
  nodes: number;
  /** Hard cap on search nodes for the whole run. */
  nodeCap: number;
  /** Probe trials (single-cell both-ways tests) performed so far. */
  probes: number;
}

// ---------------------------------------------------------------------------
// Exact line solver.
// cells: Int8Array of length n, values UNKNOWN/FILLED/EMPTY.
// clue: block lengths.
// out: Int8Array of length n; on success holds the line with every cell the
//      line solver settles filled in (unchanged cells keep their value).
// Returns the number of newly settled cells, or -1 on contradiction.
// ---------------------------------------------------------------------------
class LineSolver {
  private f0: Uint8Array;
  private f1: Uint8Array;
  private b0: Uint8Array;
  private b1: Uint8Array;
  private canF: Uint8Array;
  private canE: Uint8Array;
  private emptyPref: Int32Array;

  constructor(maxN: number, maxK: number) {
    const sz = (maxN + 1) * (maxK + 1);
    this.f0 = new Uint8Array(sz);
    this.f1 = new Uint8Array(sz);
    this.b0 = new Uint8Array(sz);
    this.b1 = new Uint8Array(sz);
    this.canF = new Uint8Array(maxN);
    this.canE = new Uint8Array(maxN);
    this.emptyPref = new Int32Array(maxN + 1);
  }

  solve(cells: Int8Array, clue: Clue, out: Int8Array): number {
    const n = cells.length;
    const k = clue.length;
    const W = k + 1;
    const f0 = this.f0;
    const f1 = this.f1;
    const b0 = this.b0;
    const b1 = this.b1;
    const used = (n + 1) * W;
    f0.fill(0, 0, used);
    f1.fill(0, 0, used);
    b0.fill(0, 0, used);
    b1.fill(0, 0, used);
    this.canF.fill(0, 0, n);
    this.canE.fill(0, 0, n);
    const ep = this.emptyPref;
    ep[0] = 0;
    for (let i = 0; i < n; i++) ep[i + 1] = ep[i] + (cells[i] === EMPTY ? 1 : 0);

    // Forward DP.
    // f0[i][j]: first j blocks placed in [0,i), cell i-1 empty (or i==0).
    // f1[i][j]: first j blocks placed in [0,i), block j-1 ends at i-1.
    f0[0] = 1;
    for (let i = 0; i < n; i++) {
      const base = i * W;
      const nbase = (i + 1) * W;
      for (let j = 0; j <= k; j++) {
        if (f0[base + j]) {
          if (cells[i] !== FILLED) f0[nbase + j] = 1;
          if (j < k) {
            const L = clue[j];
            const e = i + L;
            if (e <= n && ep[e] - ep[i] === 0) f1[e * W + j + 1] = 1;
          }
        }
        if (f1[base + j]) {
          if (cells[i] !== FILLED) f0[nbase + j] = 1;
        }
      }
    }
    if (!f0[n * W + k] && !f1[n * W + k]) return -1;

    // Backward DP.
    // b0[i][j]: blocks j..k-1 fit in [i,n), a block may start at i.
    // b1[i][j]: blocks j..k-1 fit in [i,n), cell i-1 filled, so cell i empty.
    b0[n * W + k] = 1;
    b1[n * W + k] = 1;
    for (let i = n - 1; i >= 0; i--) {
      const base = i * W;
      const nbase = (i + 1) * W;
      for (let j = 0; j <= k; j++) {
        if (cells[i] !== FILLED && b0[nbase + j]) {
          b1[base + j] = 1;
          b0[base + j] = 1;
        }
        if (j < k) {
          const L = clue[j];
          const e = i + L;
          if (e <= n && ep[e] - ep[i] === 0 && b1[e * W + j + 1]) b0[base + j] = 1;
        }
      }
    }

    // Which cells can be empty: split the line at the cell.
    const canE = this.canE;
    for (let p = 0; p < n; p++) {
      const fbase = p * W;
      const bbase = (p + 1) * W;
      for (let j = 0; j <= k; j++) {
        if ((f0[fbase + j] || f1[fbase + j]) && b0[bbase + j]) {
          canE[p] = 1;
          break;
        }
      }
    }
    // Which cells can be filled: some block covers the cell.
    const canF = this.canF;
    for (let j = 0; j < k; j++) {
      const L = clue[j];
      for (let t = 0; t + L <= n; t++) {
        if (f0[t * W + j] && b1[(t + L) * W + j + 1] && ep[t + L] - ep[t] === 0) {
          for (let p = t; p < t + L; p++) canF[p] = 1;
        }
      }
    }

    let changed = 0;
    for (let p = 0; p < n; p++) {
      if (cells[p] !== UNKNOWN) {
        out[p] = cells[p];
        continue;
      }
      if (canF[p] && !canE[p]) {
        out[p] = FILLED;
        changed++;
      } else if (canE[p] && !canF[p]) {
        out[p] = EMPTY;
        changed++;
      } else if (!canF[p] && !canE[p]) {
        return -1;
      } else {
        out[p] = UNKNOWN;
      }
    }
    return changed;
  }
}

// ---------------------------------------------------------------------------
// Puzzle solver: propagation + probing + DFS.
// ---------------------------------------------------------------------------
type SettleStatus = 'solved' | 'stalled' | 'contradiction' | 'budget';

class PuzzleSolver {
  private p: Puzzle;
  private ls: LineSolver;
  private lineBuf: Int8Array;
  private lineOut: Int8Array;
  private budget: Budget;

  constructor(p: Puzzle, budget: Budget) {
    this.p = p;
    this.budget = budget;
    let maxK = 0;
    for (const c of p.rows) maxK = Math.max(maxK, c.length);
    for (const c of p.cols) maxK = Math.max(maxK, c.length);
    const maxN = Math.max(p.width, p.height);
    this.ls = new LineSolver(maxN, maxK);
    this.lineBuf = new Int8Array(maxN);
    this.lineOut = new Int8Array(maxN);
  }

  private unknownCount(cells: Int8Array): number {
    let c = 0;
    for (let i = 0; i < cells.length; i++) if (cells[i] === UNKNOWN) c++;
    return c;
  }

  /** Read one line (row y or column x) into lineBuf; returns its length. */
  private readLine(cells: Int8Array, line: number): number {
    const { width, height } = this.p;
    if (line < height) {
      const off = line * width;
      for (let i = 0; i < width; i++) this.lineBuf[i] = cells[off + i];
      return width;
    }
    const x = line - height;
    for (let y = 0; y < height; y++) this.lineBuf[y] = cells[y * width + x];
    return height;
  }

  private clueOf(line: number): Clue {
    return line < this.p.height ? this.p.rows[line] : this.p.cols[line - this.p.height];
  }

  /**
   * Whether a fully determined line satisfies its clue (cheap direct check).
   */
  private verifyLine(cells: Int8Array, clue: Clue): boolean {
    let run = 0;
    let bi = 0;
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] === FILLED) {
        run++;
      } else if (run > 0) {
        if (bi >= clue.length || clue[bi] !== run) return false;
        bi++;
        run = 0;
      }
    }
    if (run > 0) {
      if (bi >= clue.length || clue[bi] !== run) return false;
      bi++;
    }
    return bi === clue.length;
  }

  /**
   * Propagate one grid to a fixed point, starting from the dirty lines in
   * `seeds` (null: every line). Mutates `cells`. `cap` is the absolute
   * line-solve budget this call may spend (budget.lineSolves counts up to it).
   * A line that has become fully determined is verified against its clue
   * instead of being skipped, so a returned 'solved' grid always satisfies
   * every clue.
   */
  propagate(cells: Int8Array, seeds: Uint8Array | null, cap: number): SettleStatus {
    const { width, height } = this.p;
    const nLines = width + height;
    const dirty = new Uint8Array(nLines);
    const stack: number[] = [];
    if (seeds === null) {
      for (let i = nLines - 1; i >= 0; i--) {
        dirty[i] = 1;
        stack.push(i);
      }
    } else {
      for (let i = nLines - 1; i >= 0; i--) {
        if (seeds[i]) {
          dirty[i] = 1;
          stack.push(i);
        }
      }
    }
    let unknowns = this.unknownCount(cells);
    while (stack.length > 0) {
      const line = stack.pop()!;
      if (!dirty[line]) continue;
      dirty[line] = 0;
      const n = this.readLine(cells, line);
      let lineUnknowns = 0;
      for (let i = 0; i < n; i++) if (this.lineBuf[i] === UNKNOWN) lineUnknowns++;
      if (lineUnknowns === 0) {
        if (!this.verifyLine(this.lineBuf.subarray(0, n), this.clueOf(line))) return 'contradiction';
        continue;
      }
      if (this.budget.lineSolves >= cap) return 'budget';
      const sub = this.lineBuf.subarray(0, n);
      this.budget.lineSolves++;
      const changed = this.ls.solve(sub, this.clueOf(line), this.lineOut);
      if (changed < 0) return 'contradiction';
      if (changed === 0) continue;
      unknowns -= changed;
      if (line < height) {
        const off = line * width;
        for (let x = 0; x < width; x++) {
          if (this.lineOut[x] !== cells[off + x]) {
            cells[off + x] = this.lineOut[x];
            const c = height + x;
            if (!dirty[c]) {
              dirty[c] = 1;
              stack.push(c);
            }
          }
        }
      } else {
        const x = line - height;
        for (let y = 0; y < height; y++) {
          if (this.lineOut[y] !== cells[y * width + x]) {
            cells[y * width + x] = this.lineOut[y];
            if (!dirty[y]) {
              dirty[y] = 1;
              stack.push(y);
            }
          }
        }
      }
    }
    return unknowns === 0 ? 'solved' : 'stalled';
  }

  /** Seed mask with exactly one cell's row and column dirty. */
  private seedForCell(idx: number): Uint8Array {
    const { width, height } = this.p;
    const seeds = new Uint8Array(width + height);
    seeds[(idx / width) | 0] = 1;
    seeds[height + (idx % width)] = 1;
    return seeds;
  }

  /**
   * Probing on `cells` (mutated in place): line solving, then every unknown
   * cell tried both ways; a value that contradicts is ruled out and the
   * surviving trial's propagated grid is adopted; when both values survive,
   * the cells both trials agree on are forced. Passes repeat until a full
   * pass moves nothing, at most 3 passes, or the work cap is spent.
   * `cap` is the absolute line-solve budget for this whole call.
   */
  probe(cells: Int8Array, cap: number): SettleStatus {
    // Entry grid is already at a propagation fixpoint (solve() propagates
    // first); probing starts straight into the trial passes.
    if (this.unknownCount(cells) === 0) return 'solved';
    const { width, height } = this.p;
    const n = cells.length;
    for (let pass = 0; pass < 12; pass++) {
      let moved = false;
      const unkStart = this.unknownCount(cells);
      for (let cell = 0; cell < n; cell++) {
        if (cells[cell] !== UNKNOWN) continue;
        if (this.budget.lineSolves >= cap) return 'budget';
        // Trial FILLED.
        this.budget.probes++;
        const gA = cells.slice();
        gA[cell] = FILLED;
        const stA = this.propagate(gA, this.seedForCell(cell), cap);
        if (stA === 'solved') {
          cells.set(gA);
          return 'solved';
        }
        if (this.budget.lineSolves >= cap) return 'budget';
        // Trial EMPTY.
        this.budget.probes++;
        const gB = cells.slice();
        gB[cell] = EMPTY;
        const stB = this.propagate(gB, this.seedForCell(cell), cap);
        if (stB === 'solved') {
          cells.set(gB);
          return 'solved';
        }
        if (stA === 'contradiction' && stB === 'contradiction') return 'contradiction';
        if (stA === 'contradiction') {
          cells.set(gB);
          moved = true;
        } else if (stB === 'contradiction') {
          cells.set(gA);
          moved = true;
        } else {
          // Both survive: force the cells both trials agree on.
          const seeds = new Uint8Array(width + height);
          let any = false;
          for (let i = 0; i < n; i++) {
            if (cells[i] === UNKNOWN && gA[i] !== UNKNOWN && gA[i] === gB[i]) {
              cells[i] = gA[i];
              seeds[(i / width) | 0] = 1;
              seeds[height + (i % width)] = 1;
              any = true;
            }
          }
          if (any) {
            moved = true;
            const r = this.propagate(cells, seeds, cap);
            if (r !== 'stalled') return r;
          }
        }
      }
      if (!moved) break;
      const unkEnd = this.unknownCount(cells);
      if (unkEnd === 0) return 'solved';
      // A pass that settles under 1% of a still-huge unknown count is not
      // converging; stop probing and keep the work for the other puzzles.
      if (unkEnd > 300 && unkStart - unkEnd < unkStart / 100) break;
    }
    return this.unknownCount(cells) === 0 ? 'solved' : 'stalled';
  }

  /** The unknown cell to branch on: first unknown of the line with the fewest unknowns. */
  private branchCell(cells: Int8Array): number {
    const { width, height } = this.p;
    let best = -1;
    let bestCount = Infinity;
    for (let y = 0; y < height; y++) {
      let n = 0;
      let first = -1;
      for (let x = 0; x < width; x++) {
        if (cells[y * width + x] === UNKNOWN) {
          n++;
          if (first < 0) first = y * width + x;
        }
      }
      if (n > 0 && n < bestCount) {
        bestCount = n;
        best = first;
      }
    }
    for (let x = 0; x < width; x++) {
      let n = 0;
      let first = -1;
      for (let y = 0; y < height; y++) {
        if (cells[y * width + x] === UNKNOWN) {
          n++;
          if (first < 0) first = y * width + x;
        }
      }
      if (n > 0 && n < bestCount) {
        bestCount = n;
        best = first;
      }
    }
    return best;
  }

  /**
   * Depth-first search. The entry grid is at a propagation fixpoint with
   * unknowns left; each branch sets one cell and propagates only from that
   * cell's row and column. Returns a solved grid or null.
   */
  private dfs(cells: Int8Array, cap: number): Int8Array | null {
    if (this.budget.nodes >= this.budget.nodeCap) return null;
    this.budget.nodes++;
    const cell = this.branchCell(cells);
    if (cell < 0) return null;
    for (const v of [FILLED, EMPTY] as const) {
      if (this.budget.lineSolves >= cap || this.budget.nodes >= this.budget.nodeCap) return null;
      const next = cells.slice();
      next[cell] = v;
      const st = this.propagate(next, this.seedForCell(cell), cap);
      if (st === 'solved') return next;
      if (st !== 'stalled') continue;
      const r = this.dfs(next, cap);
      if (r !== null) return r;
    }
    return null;
  }

  /** Solve the puzzle; returns a full grid (unknowns as EMPTY on failure). */
  solve(probeCap: number, dfsCap: number): Int8Array {
    const cells = new Int8Array(this.p.width * this.p.height);
    const st = this.propagate(cells, null, Math.min(this.budget.lineSolveCap, this.budget.lineSolves + probeCap));
    if (st === 'solved') return cells;
    if (st === 'stalled') {
      const pr = this.probe(cells, Math.min(this.budget.lineSolveCap, this.budget.lineSolves + probeCap));
      if (pr === 'solved') return cells;
      if (pr === 'stalled') {
        const r = this.dfs(cells, Math.min(this.budget.lineSolveCap, this.budget.lineSolves + dfsCap));
        if (r !== null) return r;
      }
    }
    // Best effort: leave unknowns empty (still a valid-format answer).
    for (let i = 0; i < cells.length; i++) if (cells[i] === UNKNOWN) cells[i] = EMPTY;
    return cells;
  }
}

// ---------------------------------------------------------------------------
// Parsing and driver.
// ---------------------------------------------------------------------------
function parsePuzzle(id: string, text: string): Puzzle {
  const lines = text.split('\n');
  const [width, height] = lines[0].trim().split(/\s+/).map(Number);
  const clue = (l: string): Clue => {
    const t = l.trim();
    if (t === '0' || t === '') return [];
    return t.split(/\s+/).map(Number);
  };
  const rows: Clue[] = [];
  const cols: Clue[] = [];
  for (let y = 0; y < height; y++) rows.push(clue(lines[1 + y] ?? '0'));
  for (let x = 0; x < width; x++) cols.push(clue(lines[1 + height + x] ?? '0'));
  return { id, width, height, rows, cols };
}

function gridText(p: Puzzle, cells: Int8Array): string {
  const out: string[] = [];
  for (let y = 0; y < p.height; y++) {
    let row = '';
    for (let x = 0; x < p.width; x++) row += cells[y * p.width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(inputDir).sort();
  const puzzles: Puzzle[] = [];
  for (const id of ids) {
    const text = readFileSync(join(inputDir, id, 'puzzle.txt'), 'utf8');
    puzzles.push(parsePuzzle(id, text));
  }
  // Smallest first: bank the easy wins before spending work on the big ones.
  const order = [...puzzles].sort(
    (a, b) => a.width * a.height - b.width * b.height || (a.id < b.id ? -1 : 1),
  );
  // Deterministic work budgets. Calibrated so the whole run stays well
  // inside the 60 s wall on a 1-CPU container; see README for the numbers.
  const budget: Budget = {
    lineSolves: 0,
    lineSolveCap: 600_000,
    nodes: 0,
    nodeCap: 200_000,
    probes: 0,
  };
  const solved = new Map<string, Int8Array>();
  for (const p of order) {
    const cells = p.width * p.height;
    // Probing is what cracks the medium puzzles; the big ones get a bounded
    // probe plus a small DFS lottery ticket. Small puzzles need little.
    const probeCap = cells <= 1000 ? 40_000 : cells <= 2500 ? 150_000 : 120_000;
    const dfsCap = cells <= 2500 ? 100_000 : 15_000;
    let out: Int8Array;
    try {
      out = new PuzzleSolver(p, budget).solve(probeCap, dfsCap);
    } catch {
      out = new Int8Array(p.width * p.height).fill(EMPTY);
    }
    solved.set(p.id, out);
  }
  for (const p of puzzles) {
    mkdirSync(join(outputDir, p.id), { recursive: true });
    writeFileSync(join(outputDir, p.id, 'solution.txt'), gridText(p, solved.get(p.id)!));
  }
}

main();
