// winDetection.js — pure 75-ball win detection: 5 rows, 5 columns, 2 diagonals; 'FREE' center is always marked.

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

// True when every cell in the line is 'FREE' or present in calledSet.
function lineComplete(card, line, calledSet) {
  return line.every(([r, c]) => {
    const value = card[r][c];
    return value === 'FREE' || calledSet.has(value);
  });
}

// True when the card has at least one complete winning line among the called numbers.
function hasWon(card, calledNumbers) {
  const calledSet = calledNumbers instanceof Set
    ? calledNumbers
    : new Set(calledNumbers);
  return WINNING_LINES.some((line) => lineComplete(card, line, calledSet));
}

// Every complete winning line as arrays of cell values; [] when none is complete.
function findWinningLines(card, calledNumbers) {
  const calledSet = calledNumbers instanceof Set
    ? calledNumbers
    : new Set(calledNumbers);
  return WINNING_LINES
    .filter((line) => lineComplete(card, line, calledSet))
    .map((line) => line.map(([r, c]) => card[r][c]));
}

module.exports = { hasWon, findWinningLines, WINNING_LINES };
