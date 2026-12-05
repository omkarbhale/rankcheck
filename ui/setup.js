// The Setup check screen: the server's preflight, and the one check only the window can make (notifications).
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
    $('setup-run').disabled = true;
    $('setup-status').textContent = 'Checking… this starts the search browser once and can take a few seconds.';
    try {
      checks = await app.api.get('/api/preflight');
      running = false;
      render();
    } catch (error) {
      $('setup-status').textContent = error.message;
    } finally {
      running = false;
      $('setup-run').disabled = app.active;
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
    if (!checks && !app.active) void run();
    else render();
  });
  app.on('status', () => {
    $('setup-run').disabled = running || app.active;
    if (app.active) $('setup-anyway').hidden = true;
    if (app.screen === 'setup') render();
  });
}
