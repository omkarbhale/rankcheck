// The entry point: `node src/main.ts`, or `app/rankcheck.mjs` in a release. The wiring is in src/app.
import pkg from '../package.json' with { type: 'json' };
import { startApp } from './app/app.ts';

/** How long the shutdown may take before the process ends anyway. The journal has every finished row. */
const SHUTDOWN_MS = 30_000;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const;

async function main(): Promise<void> {
  const app = await startApp({ appVersion: pkg.version });
  if (!app) {
    console.log('rankcheck is already running: its window is coming forward.');
    return;
  }
  for (const signal of SIGNALS) {
    process.on(signal, () => {
      setTimeout(() => process.exit(1), SHUTDOWN_MS).unref();
      void app.shutdown();
    });
  }
  await app.closed;
}

if (process.argv.includes('--version')) {
  console.log(`rankcheck ${pkg.version}`);
} else {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    // The console is a window of its own: keep it open until the message has been read.
    if (process.stdin.isTTY) {
      console.error('Press Enter to close.');
      await new Promise((resolve) => process.stdin.once('data', resolve));
    }
    process.exit(1);
  }
  process.exit(0);
}
