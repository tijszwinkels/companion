// A process that holds a linked desktop's link and is then killed without
// any clean-up (SIGKILL), for the test that a crashed listener leaves no ssh
// process behind (test/unit/linked-desktop-link.test.ts).
//
//   tsx hold-link.ts HOST RUNTIME_DIRECTORY SSH
//
// Prints "connected" once the link is up, then waits to be killed.

import { DesktopLink } from '../../../src/linked-desktop/link.ts';

const [host, runtimeDirectory, ssh] = process.argv.slice(2);

const link = new DesktopLink({ host, runtimeDirectory, ssh, log: () => {} });
link.on('change', (state) => {
  if (state === 'connected') {
    process.stdout.write('connected\n');
  }
});
await link.start();

// Keep the process alive until it is killed.
setInterval(() => {}, 60_000);
