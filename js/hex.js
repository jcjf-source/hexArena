// Hex grid helpers. The arena is 7 columns x 8 rows using "odd-r" offset
// coordinates (odd rows are shifted half a hex to the right).
// Rows 0-3 belong to the enemy (top), rows 4-7 to the player (bottom).

export const COLS = 7;
export const ROWS = 8;

export const cellKey = (col, row) => row * COLS + col;

function toCube(col, row) {
  const q = col - (row - (row & 1)) / 2;
  return { q, r: row, s: -q - row };
}

function cubeDist(c1, r1, c2, r2) {
  const a = toCube(c1, r1);
  const b = toCube(c2, r2);
  return Math.max(Math.abs(a.q - b.q), Math.abs(a.r - b.r), Math.abs(a.s - b.s));
}

const EVEN_DIRS = [[1, 0], [0, -1], [-1, -1], [-1, 0], [-1, 1], [0, 1]];
const ODD_DIRS = [[1, 0], [1, -1], [0, -1], [-1, 0], [0, 1], [1, 1]];

function findNeighbors(col, row) {
  const dirs = row & 1 ? ODD_DIRS : EVEN_DIRS;
  const out = [];
  for (const [dc, dr] of dirs) {
    const c = col + dc;
    const r = row + dr;
    if (c >= 0 && c < COLS && r >= 0 && r < ROWS) out.push([c, r]);
  }
  return out;
}

// Both are looked up from tables: fights call them thousands of times, and bots run many fights.
const CELLS = COLS * ROWS;
const DIST = new Uint8Array(CELLS * CELLS);
const NEIGHBORS = [];
for (let a = 0; a < CELLS; a++) {
  const c = a % COLS;
  const r = Math.floor(a / COLS);
  NEIGHBORS.push(findNeighbors(c, r));
  for (let b = 0; b < CELLS; b++) DIST[a * CELLS + b] = cubeDist(c, r, b % COLS, Math.floor(b / COLS));
}

export const hexDist = (c1, r1, c2, r2) => DIST[(r1 * COLS + c1) * CELLS + r2 * COLS + c2];

// Shared list of [col, row] pairs: don't modify it.
export const neighbors = (col, row) => NEIGHBORS[row * COLS + col];
