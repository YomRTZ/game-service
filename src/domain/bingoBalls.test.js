const test = require('node:test');
const assert = require('node:assert/strict');
const { createBallSequence, getBallLetter, getBallLabel } = require('./bingoBalls');

test('creates a shuffled sequence containing every ball from 1 to 75 once', () => {
  const sequence = createBallSequence(() => 0);
  assert.equal(sequence.length, 75);
  assert.deepEqual([...sequence].sort((left, right) => left - right), Array.from({ length: 75 }, (_, index) => index + 1));
  assert.notDeepEqual(sequence, Array.from({ length: 75 }, (_, index) => index + 1));
});

test('maps 75-ball Bingo numbers to the correct letter and spoken label', () => {
  assert.deepEqual([1, 16, 31, 46, 61, 75].map(getBallLetter), ['B', 'I', 'N', 'G', 'O', 'O']);
  assert.equal(getBallLabel(42), 'N 42');
  assert.throws(() => getBallLetter(0), RangeError);
  assert.throws(() => getBallLetter(76), RangeError);
});
