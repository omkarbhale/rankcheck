// The page for an address that does not carry rankcheck's token: what happened, and how to get back in. Nothing else
// is left on it: no screens, no controls, and no request to the server.

const REASONS = {
  missing:
    'This address has no access key. rankcheck keeps its key to itself, so only its own window can use it, and ' +
    'a page opened from the address alone shows nothing.',
  refused:
    'The access key of this page is not the one rankcheck is using now. This usually means that rankcheck was ' +
    'started again after this page was opened.',
};

let shown = false;

/** True once this page has been given up. */
export const noAccess = () => shown;

/** Replaces the whole window with the way back. `why` is `missing` (no token) or `refused` (the server said no). */
export function showNoAccess(why) {
  if (shown) return;
  shown = true;
  for (const element of document.querySelectorAll('body > header, body > main, body > dialog, #toast, #stopped')) {
    element.remove();
  }
  document.getElementById('no-access-reason').textContent = REASONS[why] ?? REASONS.missing;
  document.getElementById('no-access').hidden = false;
}
