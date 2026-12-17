const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { hasWon, findWinningLines } = require('./winDetection');

// Standard card for all tests:
// Row 0: B1  I16 N31 G46 O61
// Row 1: B2  I17 N32 G47 O62
// Row 2: B3  I18 FREE G48 O63
// Row 3: B4  I19 N33 G49 O64
// Row 4: B5  I20 N34 G50 O65
const CARD = [
  [1,  16, 31, 46, 61],
  [2,  17, 32, 47, 62],
  [3,  18, 'FREE', 48, 63],
  [4,  19, 33, 49, 64],
  [5,  20, 34, 50, 65],
];

describe('hasWon', () => {
  it('returns false when no numbers are called', () => {
    assert.equal(hasWon(CARD, []), false);
  });

  it('detects a complete top row win', () => {
    assert.equal(hasWon(CARD, [1, 16, 31, 46, 61]), true);
  });

  it('detects a complete bottom row win', () => {
    assert.equal(hasWon(CARD, [5, 20, 34, 50, 65]), true);
  });

  it('detects a complete first column (B) win', () => {
    assert.equal(hasWon(CARD, [1, 2, 3, 4, 5]), true);
  });

  it('detects a complete last column (O) win', () => {
    assert.equal(hasWon(CARD, [61, 62, 63, 64, 65]), true);
  });

  it('detects a main diagonal win (FREE counts)', () => {
    // Diagonal: [1,17,FREE,49,65] — only need 1,17,49,65
    assert.equal(hasWon(CARD, [1, 17, 49, 65]), true);
  });

  it('detects an anti-diagonal win (FREE counts)', () => {
    // Anti-diagonal: [61,47,FREE,19,5] — only need 61,47,19,5
    assert.equal(hasWon(CARD, [61, 47, 19, 5]), true);
  });

  it('requires all five cells in a line (four is not enough)', () => {
    assert.equal(hasWon(CARD, [1, 16, 31, 46]), false);
  });

  it('accepts a Set as well as an array', () => {
    assert.equal(hasWon(CARD, new Set([1, 16, 31, 46, 61])), true);
  });

  it('returns false with many called numbers that do not complete any line', () => {
    // Call one cell from each row but never a full line
    assert.equal(hasWon(CARD, [1, 17, 33, 49, 61]), false);
  });

  it('detects the middle row which contains FREE', () => {
    // Middle row: 3, 18, FREE, 48, 63 — only need 3, 18, 48, 63
    assert.equal(hasWon(CARD, [3, 18, 48, 63]), true);
  });
});

describe('findWinningLines', () => {
  it('returns empty array when no win', () => {
    assert.deepEqual(findWinningLines(CARD, [1, 2, 3]), []);
  });

  it('returns one line when exactly one is complete', () => {
    const lines = findWinningLines(CARD, [1, 16, 31, 46, 61]);
    assert.equal(lines.length, 1);
    assert.deepEqual(lines[0], [1, 16, 31, 46, 61]);
  });

  it('returns multiple lines when several are complete simultaneously', () => {
    // Complete row 0 AND column 0 at once
    const called = [1, 2, 3, 4, 5, 16, 31, 46, 61];
    const lines = findWinningLines(CARD, called);
    assert.ok(lines.length >= 2, `Expected ≥2 winning lines, got ${lines.length}`);
  });
});
