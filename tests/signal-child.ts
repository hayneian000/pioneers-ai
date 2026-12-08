// Child process for the checkpoint signal-handler test. Installs the
// SIGTERM/SIGINT handlers with a save function that writes a marker
// file, prints 'ready', then waits to be signalled. Run by
// tests/checkpoint.test.ts via vite-node; never run by hand as a game.
import { writeFileSync } from 'node:fs';
import { installCheckpointSignalHandlers } from '../src/agents/checkpoint.js';

const outFile = process.argv[2];
if (!outFile) throw new Error('signal-child needs an output file path');

installCheckpointSignalHandlers(() => {
  writeFileSync(outFile, JSON.stringify({ saved: true, signal: 'handled' }));
});
console.log('ready');
setInterval(() => {}, 1000);
