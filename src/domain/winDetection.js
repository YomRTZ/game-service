/**
 * winDetection.js
 *
 * Pure, stateless win-detection for a standard 75-ball Bingo card.
 *
 * Card format (as produced by generateCard):
 *   A 5×5 array of rows, each row being [B, I, N, G, O] values.
 *   The center cell rows[2][2] === 'FREE' (always marked).
 *
 * Winning patterns (any one is sufficient):
 *   - Any of the 5 rows
 *   - Any of the 5 columns
 *   - Either of the 2 diagonals
 *
 * All 12 patterns are checked; multiple simultaneous wins are supported.
 */

// Pre-compute the 12 winning lines as [row, col] index pairs.
// Row indices run 0-4 (top→bottom), column indices 0-4 (B→O).
const WINNING_LINES = [
  // 5 rows
  [[0,0],[0,1],[0,2],[0,3],[0,4]],
  [[1,0],[1,1],[1,2],[1,3],[1,4]],
  [[2,0],[2,1],[2,2],[2,3],[2,4]],
  [[3,0],[3,1],[3,2],[3,3],[3,4]],
  [[4,0],[4,1],[4,2],[4,3],[4,4]],
  // 5 columns
  [[0,0],[1,0],[2,0],[3,0],[4,0]],
  [[0,1],[1,1],[2,1],[3,1],[4,1]],
  [[0,2],[1,2],[2,2],[3,2],[4,2]],
  [[0,3],[1,3],[2,3],[3,3],[4,3]],
  [[0,4],[1,4],[2,4],[3,4],[4,4]],
  // 2 diagonals
  [[0,0],[1,1],[2,2],[3,3],[4,4]],
  [[0,4],[1,3],[2,2],[3,1],[4,0]],
];

/**
 * Returns true if every cell in the given line is marked.
 * A cell is marked if it is 'FREE' or its number is in calledSet.
 */
function lineComplete(card, line, calledSet) {
  return line.every(([r, c]) => {
    const value = card[r][c];
    return value === 'FREE' || calledSet.has(value);
  });
}

/**
 * hasWon(card, calledNumbers)
 *
 * Returns true if the card has at least one complete winning line given
 * the numbers called so far.
 *
 * @param {Array}      card          5×5 row-major card array
 * @param {Set|number[]} calledNumbers  Numbers already drawn
 */
function hasWon(card, calledNumbers) {
  const calledSet = calledNumbers instanceof Set
    ? calledNumbers
    : new Set(calledNumbers);
  return WINNING_LINES.some((line) => lineComplete(card, line, calledSet));
}

/**
 * findWinningLines(card, calledNumbers)
 *
 * Returns every complete winning line (as arrays of cell values, for
 * display / audit purposes). Returns [] if no line is complete.
 */
function findWinningLines(card, calledNumbers) {
  const calledSet = calledNumbers instanceof Set
    ? calledNumbers
    : new Set(calledNumbers);
  return WINNING_LINES
    .filter((line) => lineComplete(card, line, calledSet))
    .map((line) => line.map(([r, c]) => card[r][c]));
}

module.exports = { hasWon, findWinningLines, WINNING_LINES };
