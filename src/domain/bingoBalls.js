const { randomInt } = require('node:crypto');

function createBallSequence(random = randomInt) {
  const balls = Array.from({ length: 75 }, (_, index) => index + 1);
  for (let index = balls.length - 1; index > 0; index -= 1) {
    const swapIndex = random(index + 1);
    [balls[index], balls[swapIndex]] = [balls[swapIndex], balls[index]];
  }
  return balls;
}

function getBallLetter(number) {
  if (!Number.isInteger(number) || number < 1 || number > 75) {
    throw new RangeError('Bingo ball number must be between 1 and 75.');
  }
  if (number <= 15) return 'B';
  if (number <= 30) return 'I';
  if (number <= 45) return 'N';
  if (number <= 60) return 'G';
  return 'O';
}

function getBallLabel(number) {
  return `${getBallLetter(number)} ${number}`;
}

module.exports = { createBallSequence, getBallLetter, getBallLabel };
