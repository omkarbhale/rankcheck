// The shell of the single window: the screens, the state banner, the connection, and the shared state.
import { createApi, openSocket } from './api.js';
import { setupAttention } from './attention.js';
import { ACTIVE_PHASES, banner } from './format.js';
import { noAccess, showNoAccess } from './no-access.js';
import { setupMetrics } from './metrics.js';
import { setupRun } from './run.js';
import { setupSettings } from './settings.js';
import { setupSetup } from './setup.js';

const $ = (id) => document.getElementById(id);

// The token arrives in the fragment, which is never sent to a server or written to a log. start.js loads this file
// only when there is one; the server may still refuse it (a page left over from an earlier start).
const token = location.hash.slice(1);

const listeners = new Map();
const app = {
  api: createApi(token, {
    onRejected() {
      clearInterval(ticker);
      showNoAccess('refused');
    },
  }),
  socket: null,
  status: {
    phase: 'idle',
    policy: { s: 'ready' },
    runId: null,
    counts: { FOUND: 0, NOT_IN_TOP_20: 0, FAILED: 0, SKIPPED: 0, pending: 0, 'in-progress': 0 },
    current: [],
    attention: null,
    message: null,
  },
  run: null, // { runId, folder, fileName, sheet }
  config: null,
  connected: false,
  screen: 'run',
  get active() {
    return ACTIVE_PHASES.includes(this.status.phase);
  },
  on(topic, listener) {
    listeners.set(topic, [...(listeners.get(topic) ?? []), listener]);
  },
  emit(topic, data) {
    for (const listener of listeners.get(topic) ?? []) listener(data);
  },
  show(screen) {
    this.screen = screen;
    for (const button of document.querySelectorAll('nav button')) {
      if (button.dataset.screen === screen) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    for (const section of document.querySelectorAll('main > section')) {
      section.hidden = section.id !== `screen-${screen}`;
    }
    this.emit('screen', screen);
  },
  toast(text) {
    const toast = $('toast');
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => (toast.hidden = true), 10_000);
  },
  /** Runs something a button started, showing why it failed. */
  async attempt(work) {
    try {
      return await work();
    } catch (error) {
      if (!noAccess()) this.toast(error.message);
      return undefined;
    }
  },
  async refreshState() {
    const { run, ...status } = await this.api.get('/api/state');
    const changed = run?.runId !== this.run?.runId;
    this.run = run;
    if (changed) this.emit('run', run);
    this.status = status;
    this.emit('status', status);
    renderBanner();
  },
};

function renderBanner() {
  const { tone, text } = app.connected
    ? banner(app.status, app.run !== null, Date.now())
    : { tone: 'bad', text: 'Not connected to rankcheck' };
  const element = $('banner');
  element.dataset.tone = tone;
  if (element.textContent !== text) element.textContent = text;
  // Screen readers hear the changes of state, not every second of a countdown.
  const spoken = text.replace(/ · next search in \d+ s$/, '');
  if ($('announce').textContent !== spoken) $('announce').textContent = spoken;
}

setupRun(app);
setupAttention(app);
setupMetrics(app);
setupSettings(app);
setupSetup(app);

for (const button of document.querySelectorAll('nav button')) {
  button.addEventListener('click', () => app.show(button.dataset.screen));
}

$('quit').addEventListener('click', async () => {
  const question = app.active ? 'Stop the run and quit rankcheck?' : 'Quit rankcheck?';
  if (!window.confirm(question)) return;
  await app.attempt(async () => {
    await app.api.post('/api/quit');
    app.socket.close();
    for (const element of document.querySelectorAll('body > header, body > main, body > dialog, #toast')) {
      element.remove();
    }
    $('stopped').hidden = false;
    clearInterval(ticker);
    window.close();
  });
});

// A dropped workbook anywhere in the window must not make Chrome open it.
for (const type of ['dragover', 'drop']) window.addEventListener(type, (event) => event.preventDefault());

// Countdowns in the banner.
const ticker = setInterval(renderBanner, 500);

async function start() {
  await app.attempt(async () => {
    app.config = await app.api.get('/api/config');
  });
  if (noAccess()) return;
  let first = true;
  app.socket = openSocket(token, {
    onOpen: () => {
      app.connected = true;
      app.emit('connected');
      void app.attempt(async () => {
        await app.refreshState();
        // On a fresh start nothing is loaded yet: check the setup before it is needed.
        if (first && app.run === null) app.emit('check-setup');
        first = false;
      });
    },
    onClose: () => {
      app.connected = false;
      renderBanner();
    },
    onMessage: ({ topic, data }) => {
      if (topic === 'status') {
        app.status = data;
        if ((data.runId ?? null) !== (app.run?.runId ?? null)) void app.attempt(() => app.refreshState());
        else app.emit('status', data);
        renderBanner();
      } else {
        app.emit(topic, data);
      }
    },
  });
}

void start();
