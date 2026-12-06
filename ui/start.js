// The entry of the window. The shell is loaded only when the address carries a token: without one, every call would
// be refused, so the page says how to get to the real window instead of trying.
import { showNoAccess } from './no-access.js';

if (location.hash.length > 1) await import('./app.js');
else showNoAccess('missing');
