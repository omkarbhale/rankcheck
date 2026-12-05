// The Attention overlay: the live view of the search tab (ui/handoff-view.js), with sound, a flashing title and a
// desktop notification to bring the person over.
import { duration } from './format.js';

const $ = (id) => document.getElementById(id);

const TITLE = 'rankcheck';
const ALERT_TITLE = '⚠ Your help is needed';

const TEXT = {
  captcha: 'Solve the check below; rankcheck continues by itself.',
  consent: 'Accept or reject on the Google page below; rankcheck continues by itself.',
  'unexpected-page':
    'Google shows an unexpected page below. Get it back to the results; rankcheck continues by itself.',
};

export function setupAttention(app) {
  const dialog = $('attention');
  const listeners = new Set();
  let unmount = null;
  let mount = 0; // which mounting is current
  let since = 0;
  let timedOut = false;
  let flashing = null;
  let notification = null;
  let timer = null;
  let audio = null;

  /** The channel given to mountHandoffView: the person's input one way, frames and the outcome the other. */
  const channel = {
    send(msg) {
      app.socket.send({ topic: 'handoff', data: msg });
    },
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  const beep = () => {
    if (app.config?.ui.sound === false) return;
    try {
      audio ??= new AudioContext();
      void audio.resume();
      for (const [delay, pitch] of [
        [0, 880],
        [0.25, 660],
        [0.5, 880],
      ]) {
        const oscillator = audio.createOscillator();
        const gain = audio.createGain();
        oscillator.frequency.value = pitch;
        gain.gain.value = 0.15;
        oscillator.connect(gain).connect(audio.destination);
        oscillator.start(audio.currentTime + delay);
        oscillator.stop(audio.currentTime + delay + 0.18);
      }
    } catch {
      // No audio device: the title and the notification remain.
    }
  };

  const quiet = () => {
    clearInterval(flashing);
    flashing = null;
    document.title = TITLE;
    notification?.close();
    notification = null;
  };

  const alarm = (body) => {
    quiet();
    beep();
    let on = false;
    const flash = () => (document.title = (on = !on) ? ALERT_TITLE : TITLE);
    flash();
    flashing = setInterval(flash, 1000);
    if (app.config?.ui.desktop_notifications !== false && globalThis.Notification?.permission === 'granted') {
      notification = new Notification('rankcheck needs you', { body, tag: 'rankcheck', requireInteraction: true });
      notification.addEventListener('click', () => window.focus());
    }
  };

  const showButtons = (reason) => {
    $('attention-reload').hidden = timedOut || reason !== 'captcha';
    $('attention-visible').hidden = timedOut;
    $('attention-stop').hidden = false;
    $('attention-resume').hidden = !timedOut;
    $('attention-close').hidden = !timedOut;
  };

  const unmountView = () => {
    mount++;
    try {
      unmount?.();
    } catch (error) {
      console.error(error);
    }
    unmount = null;
    listeners.clear();
    $('attention-view').replaceChildren();
  };

  const mountView = async () => {
    unmountView();
    const number = mount;
    const canvas = document.createElement('canvas');
    canvas.tabIndex = 0;
    canvas.width = 1366;
    canvas.height = 900;
    $('attention-view').append(canvas);
    try {
      const { mountHandoffView } = await import('./handoff-view.js');
      if (number !== mount) return;
      unmount = mountHandoffView(canvas, channel);
    } catch (error) {
      console.error(error);
      if (number !== mount) return;
      const note = document.createElement('p');
      note.textContent = 'The live view is not available. Use “Open in a visible window”.';
      $('attention-view').replaceChildren(note);
    }
  };

  const tick = () => ($('attention-time').textContent = duration(Date.now() - since));

  const open = (reason, sinceMs) => {
    since = sinceMs;
    timedOut = false;
    $('attention-title').textContent = 'Your help is needed';
    $('attention-text').textContent = TEXT[reason] ?? TEXT.captcha;
    showButtons(reason);
    $('viewer').close();
    if (!dialog.open) dialog.showModal();
    clearInterval(timer);
    timer = setInterval(tick, 1000);
    tick();
    void mountView();
    alarm(TEXT[reason] ?? TEXT.captcha);
  };

  const close = () => {
    since = 0;
    timedOut = false;
    clearInterval(timer);
    quiet();
    unmountView();
    if (dialog.open) dialog.close();
  };

  /** Nobody answered in time: the run is paused, and the panel stays up until the person is back. */
  const expire = () => {
    timedOut = true;
    clearInterval(timer);
    $('attention-title').textContent = 'The check was not solved in time';
    $('attention-text').textContent = 'The run is paused. Resume when you can solve it; nothing runs meanwhile.';
    unmountView();
    showButtons();
    alarm('The run is paused: the captcha was not solved in time.');
  };

  app.on('status', ({ attention, phase }) => {
    if (attention) {
      // A new request, not the one already on screen.
      if (!dialog.open || since !== attention.sinceMs) open(attention.reason, attention.sinceMs);
    } else if (dialog.open && !(timedOut && (phase === 'paused' || phase === 'pausing'))) {
      close();
    }
  });

  app.on('handoff', (msg) => {
    for (const listener of listeners) listener(msg);
    if (msg.type === 'ended' && msg.outcome === 'timeout' && dialog.open) expire();
  });
  // Frames sent while the connection was down are lost, and the stream waits for their ack: ask for the newest.
  app.on('connected', () => {
    if (listeners.size > 0) channel.send({ type: 'ack', seq: 0 });
  });

  // Escape must not hide a request that is still waiting.
  dialog.addEventListener('cancel', (event) => {
    if (!timedOut) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    if (since !== 0 && !timedOut && app.status.attention) dialog.showModal();
    else if (since !== 0) close();
  });
  // The person is here: stop flashing.
  dialog.addEventListener('pointerdown', quiet);
  dialog.addEventListener('keydown', quiet);

  $('attention-reload').addEventListener('click', () => channel.send({ type: 'reload' }));
  $('attention-visible').addEventListener('click', () => {
    channel.send({ type: 'open-visible' });
    $('attention-text').textContent =
      'Solve the check in the visible window that opens. rankcheck continues by itself; closing it continues too.';
  });
  const act = (action) =>
    app.attempt(async () => {
      const result = await app.api.post(`/api/run/${action}`);
      if (!result.ok) app.toast(result.reason);
      await app.refreshState();
    });
  $('attention-stop').addEventListener('click', () => act('stop'));
  $('attention-resume').addEventListener('click', () => {
    close();
    void act('resume');
  });
  $('attention-close').addEventListener('click', close);
}
