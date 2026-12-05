// Written for the tests from the behaviour recorded in docs/evidence/rank-extension.md; no code of the real
// extension is used. Like it, this numbers only when the DOM changes and only once a site is listed.
new MutationObserver(async () => {
  const { mysites } = await chrome.storage.sync.get('mysites');
  if (!mysites?.length) return;
  const start = Number(new URLSearchParams(location.search).get('start'));
  document.querySelectorAll('div[jscontroller="SC7lYd"]').forEach((item, index) => {
    item.setAttribute('data-rank', String(start + index + 1));
    item.classList.add('serp-rank');
    if (mysites.some((site) => item.innerText.includes(site.hostname))) item.classList.add('serptrends-item');
  });
}).observe(document.body, { childList: true, subtree: true });
