// The Setup check screen: the server's preflight, the one check only the window can make (notifications), and the
// actions that fix things: filling the extension folder, answering Google's consent page, resetting the profile.
const $ = (id) => document.getElementById(id);

const NAMES = {
  chrome: 'Chrome',
  pipe: 'Browser connection',
  extension: 'Rank extension',
  screenshot: 'Screenshot',
  preloading: 'Preloading off',
  output: 'Output folder',
  disk: 'Disk space',
  notifications: 'Notifications',
};

const span = (className, text) => {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = text;
  return element;
};

export function setupSetup(app) {
  let checks = null; // the last PreflightCheck[]
  let running = false;
  let info = null; // the last SetupResponse
  let busy = false; // an action of this screen is running
  const listeners = new Set(); // of the consent live view
  let unmount = null;
  let mounting = 0;

  const buttons = ['extension-copy', 'extension-download', 'extension-use', 'consent-open', 'profile-reset'];
  const showActions = () => {
    for (const id of buttons) $(id).disabled = busy || running || app.active;
    $('setup-run').disabled = busy || running || app.active;
    if (!info) return;
    const { custom, folder, version, inChrome } = info.extension;
    for (const id of ['extension-copy', 'extension-download', 'extension-use']) $(id).disabled ||= custom;
    $('extension-copy').disabled ||= inChrome === null;
    const have = version ? `Version ${version} is in ${folder}.` : `There is no extension in ${folder} yet.`;
    const own = custom
      ? ' That folder is your own (the extension.path setting); clear the setting to let rankcheck fill its own.'
      : inChrome
        ? ` Your Chrome has version ${inChrome}.`
        : ' It was not found in your Chrome.';
    $('extension-info').textContent = have + own;
  };

  const channel = {
    send: (msg) => app.socket.send({ topic: 'handoff', data: msg }),
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  const unmountView = () => {
    mounting++;
    unmount?.();
    unmount = null;
    listeners.clear();
    $('consent-view').replaceChildren();
    $('consent-hint').hidden = true;
  };

  const mountView = async () => {
    unmountView();
    const number = mounting;
    const canvas = document.createElement('canvas');
    canvas.tabIndex = 0;
    canvas.width = 1366;
    canvas.height = 900;
    $('consent-view').append(canvas);
    $('consent-hint').hidden = false;
    const { mountHandoffView } = await import('./handoff-view.js');
    if (number === mounting) unmount = mountHandoffView(canvas, channel);
  };

  const refresh = async () => {
    try {
      info = await app.api.get('/api/setup');
    } catch (error) {
      if (error.status !== 404) throw error;
      $('setup-fixes').hidden = true; // a server without setup actions, such as the demo
      return;
    }
    if (info.consentWaiting) {
      busy = true;
      $('consent-cancel').hidden = false;
      if (!unmount) await mountView();
    }
    showActions();
  };

  const finished = (result) => {
    busy = false;
    unmountView();
    $('consent-cancel').hidden = true;
    $('setup-result').textContent = result.message;
    $('setup-result').classList.toggle('error', !result.ok);
    void app.attempt(async () => {
      await refresh();
      await run();
    });
  };

  /** Runs one of the actions that answer with their result. */
  const action = async (path, body, working) => {
    busy = true;
    $('setup-result').textContent = working;
    $('setup-result').classList.remove('error');
    showActions();
    try {
      finished(await app.api.post(path, body));
    } catch (error) {
      finished({ ok: false, message: error.message });
    }
  };

  $('extension-copy').addEventListener('click', () => action('/api/setup/copy-extension', undefined, 'Copying…'));
  $('extension-download').addEventListener('click', () => {
    if (!window.confirm('Download the rank extension from the Chrome Web Store?')) return;
    void action('/api/setup/download-extension', undefined, 'Downloading…');
  });
  $('extension-folder-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void action('/api/setup/extension-folder', { folder: $('extension-folder').value }, 'Copying…');
  });
  $('profile-reset').addEventListener('click', () => {
    const question = 'Reset the search profile? Google may show its consent page and more captchas afterwards.';
    if (window.confirm(question)) void action('/api/setup/reset-profile', undefined, 'Resetting…');
  });
  $('consent-open').addEventListener('click', async () => {
    busy = true;
    $('consent-cancel').hidden = false;
    $('setup-result').classList.remove('error');
    showActions();
    try {
      const result = await app.api.post('/api/setup/consent');
      // The outcome may already have arrived over the socket.
      if (busy) $('setup-result').textContent = result.message;
    } catch (error) {
      finished({ ok: false, message: error.message });
    }
  });
  $('consent-cancel').addEventListener('click', () => app.attempt(() => app.api.post('/api/setup/consent/cancel')));
  app.on('setup', (event) => {
    if (event.state === 'ended') return finished(event);
    busy = true;
    $('consent-cancel').hidden = false;
    $('setup-result').textContent = 'Google is asking. Answer on the page below.';
    showActions();
    void app.attempt(mountView);
  });
  app.on('handoff', (msg) => {
    for (const listener of listeners) listener(msg);
  });
  // After a lost connection: the step may have ended meanwhile, and frames sent then are gone.
  app.on('connected', () => {
    if (listeners.size === 0) return;
    void app.attempt(async () => {
      await refresh();
      if (info.consentWaiting) return channel.send({ type: 'ack', seq: 0 });
      busy = false;
      unmountView();
      $('consent-cancel').hidden = true;
      showActions();
    });
  });

  const notifications = () => {
    if (app.config?.ui.desktop_notifications === false) {
      return { id: 'notifications', ok: true, detail: 'turned off in the settings' };
    }
    const permission = globalThis.Notification?.permission ?? 'denied';
    return permission === 'granted'
      ? { id: 'notifications', ok: true, detail: 'allowed' }
      : {
          id: 'notifications',
          ok: false,
          detail: permission === 'denied' ? 'blocked' : 'not allowed yet',
          fix:
            permission === 'denied'
              ? "Allow notifications for this window in Chrome's site settings, so that a captcha can call you."
              : 'Press “Allow notifications”, so that a captcha can call you.',
        };
  };

  const render = () => {
    const all = checks ? [...checks, notifications()] : [];
    $('checks').replaceChildren(
      ...all.map((check) => {
        const li = document.createElement('li');
        li.className = check.ok ? 'good' : 'bad';
        li.append(
          span('mark', check.ok ? '✓ OK' : '✗ Problem'),
          span('name', NAMES[check.id] ?? check.id),
          span('detail', check.detail),
        );
        if (!check.ok && check.fix) li.append(span('fix', `Fix: ${check.fix}`));
        return li;
      }),
    );
    const failures = all.filter((check) => !check.ok).length;
    $('setup-badge').hidden = failures === 0;
    $('setup-badge').textContent = `${failures} problem${failures === 1 ? '' : 's'}`;
    if (!running && checks) {
      const verdict = failures ? `${failures} to fix.` : 'Everything is ready.';
      const note = app.active ? ' Stop the run to check again.' : '';
      $('setup-status').textContent = verdict + note;
    }
    $('setup-notify').hidden = globalThis.Notification?.permission !== 'default';
  };

  const run = async () => {
    if (running) return;
    running = true;
    showActions();
    $('setup-status').textContent = 'Checking… this starts the search browser once and can take a few seconds.';
    try {
      checks = await app.api.get('/api/preflight');
      running = false;
      render();
    } catch (error) {
      $('setup-status').textContent = error.message;
    } finally {
      running = false;
      showActions();
      // The first check may have filled the extension folder.
      if (app.screen === 'setup') void app.attempt(refresh);
    }
  };

  $('setup-run').addEventListener('click', () => {
    $('setup-anyway').hidden = true;
    void run();
  });
  $('setup-notify').addEventListener('click', async () => {
    await Notification.requestPermission();
    render();
  });
  $('setup-anyway').addEventListener('click', () => {
    $('setup-anyway').hidden = true;
    app.emit('start-anyway');
  });

  app.on('check-setup', () => void run());
  app.on('preflight', (result) => {
    checks = result;
    $('setup-anyway').hidden = true;
    render();
  });
  app.on('start-blocked', () => {
    app.show('setup');
    $('setup-anyway').hidden = false;
    $('setup-run').focus();
  });
  app.on('screen', (screen) => {
    if (screen !== 'setup') return;
    void app.attempt(refresh);
    if (!checks && !app.active && !busy) void run();
    else render();
  });
  app.on('status', () => {
    showActions();
    if (app.active) $('setup-anyway').hidden = true;
    if (app.screen === 'setup') render();
  });
}
