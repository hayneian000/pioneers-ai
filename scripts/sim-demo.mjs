// Headless bot-vs-bot simulation for the Pioneers demo.
// Runs full games with all three seats scripted (demo/js),
// asserts every game ends with a 10 VP winner or the engine turn fuse,
// and reports winner distribution, average turns, and fuse count.
// Usage: node scripts/sim-demo.mjs [games] [seed-prefix]

import { playBotGame } from '../demo/js/bots.js';

const games = Number(process.argv[2] ?? 50);
const prefix = process.argv[3] ?? 'sim';

const winsBySeat = [0, 0, 0];
let fuseCount = 0;
let totalTurns = 0;
let minTurns = Infinity;
let maxTurns = 0;
let totalWinnerVp = 0;
const failures = [];

for (let i = 0; i < games; i++) {
  const seed = `${prefix}-${i + 1}`;
  try {
    const result = playBotGame(seed);
    if (result.winner === null) throw new Error('game ended with no winner');
    if (!result.fuse && result.vp[result.winner] < 10) {
      throw new Error(`winner has only ${result.vp[result.winner]} VP and no fuse`);
    }
    winsBySeat[result.winner] += 1;
    if (result.fuse) fuseCount += 1;
    totalTurns += result.turns;
    minTurns = Math.min(minTurns, result.turns);
    maxTurns = Math.max(maxTurns, result.turns);
    totalWinnerVp += result.vp[result.winner];
  } catch (err) {
    failures.push(`${seed}: ${err.message}`);
  }
}

console.log(`Pioneers bot-vs-bot simulation: ${games} games, seeds ${prefix}-1..${prefix}-${games}`);
console.log(`Wins by seat: seat 0 = ${winsBySeat[0]}, seat 1 = ${winsBySeat[1]}, seat 2 = ${winsBySeat[2]}`);
console.log(`Average turns: ${(totalTurns / games).toFixed(1)} (min ${minTurns}, max ${maxTurns})`);
console.log(`Fuse endings: ${fuseCount} of ${games}`);
console.log(`Average winner VP: ${(totalWinnerVp / games).toFixed(2)}`);
if (failures.length) {
  console.log(`Failures: ${failures.length}`);
  for (const f of failures) console.log(`  ${f}`);
  process.exit(1);
}
console.log('All games ended cleanly, no illegal states or exceptions.');
