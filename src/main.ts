// Entry point stub. WP11 replaces it with the wiring of the real modules.
import pkg from '../package.json' with { type: 'json' };

console.log(`rankcheck ${pkg.version}`);
