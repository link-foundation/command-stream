// Fixture for issue #251: a child that takes 250 ms to exit after SIGTERM.
//
//   node slow-exit-child.mjs [marker-file] [ignore-term]
//
// Prints "ready", then waits. On SIGTERM it exits with code 0 after 250 ms,
// first writing "exited" to marker-file when one is given. With "ignore-term"
// it ignores SIGTERM entirely, so only SIGKILL stops it.
import { writeFileSync } from 'node:fs';

const [marker, mode, readyFile] = process.argv.slice(2);
process.on('SIGTERM', () => {
  if (mode === 'ignore-term') {
    return;
  }
  setTimeout(() => {
    if (marker) {
      writeFileSync(marker, 'exited');
    }
    process.exit(0);
  }, 250);
});
if (readyFile) {
  writeFileSync(readyFile, 'ready');
}
process.stdout.write('ready\n');
// Bound the fixture's lifetime if the test fails before it can stop the child.
setTimeout(() => process.exit(1), 5000);
