// The live view of the hand-off: draws the worker tab on a canvas and sends the person's input back.
// Plain ES module, no dependencies. The messages are those of src/contracts/handoff.ts.

const BUTTONS = ['left', 'middle', 'right'];
const LABELS = { connecting: 'Connecting…', live: 'Live', ended: 'Ended' };
const RETRY_MS = 1000;
const LINE_PX = 40;
const PAGE_PX = 800;

/** CDP's modifier bits. */
export const modifiersOf = (event) =>
  (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);

/**
 * Where a pointer position falls on a frame drawn into `box` with `object-fit: contain`, in frame pixels.
 * Outside the drawn picture, `inside` is false and the point is clamped to its edge.
 */
export function framePoint(clientX, clientY, box, frame) {
  const scale = Math.min(box.width / frame.width, box.height / frame.height);
  const x = (clientX - box.left - (box.width - frame.width * scale) / 2) / scale;
  const y = (clientY - box.top - (box.height - frame.height * scale) / 2) / scale;
  const inside = x >= 0 && y >= 0 && x <= frame.width && y <= frame.height;
  return { x: Math.min(Math.max(x, 0), frame.width), y: Math.min(Math.max(y, 0), frame.height), inside };
}

/** The message for a key press or release, or null when there is nothing to send. */
export function keyMessage(action, event) {
  const { key, code } = event;
  if (key === 'Dead' || key === 'Process' || key === 'Unidentified') return null;
  // Left to the browser: the paste event that follows carries the text.
  if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'v') return null;
  const altGraph = event.getModifierState?.('AltGraph') === true;
  const typed = [...key].length === 1 && (altGraph || !(event.ctrlKey || event.metaKey || event.altKey));
  // Space stays a key press, so that it still ticks a focused checkbox.
  if (typed && key !== ' ') return action === 'down' ? { type: 'text', text: key } : null;
  const text = typed && action === 'down' ? { text: key } : {};
  return { type: 'key', action, key, code, modifiers: modifiersOf(event), ...text };
}

function contentBox(canvas) {
  const rect = canvas.getBoundingClientRect();
  const style = getComputedStyle(canvas);
  const [left, top, right, bottom] = ['Left', 'Top', 'Right', 'Bottom'].map((side) =>
    parseFloat(style[`padding${side}`]),
  );
  return {
    left: rect.left + canvas.clientLeft + left,
    top: rect.top + canvas.clientTop + top,
    width: canvas.clientWidth - left - right,
    height: canvas.clientHeight - top - bottom,
  };
}

/**
 * Shows the live view on `canvas`. `channel` is the page's side of the hand-off:
 * `send(HandoffClientMsg)` and `onMessage(listener(HandoffServerMsg))`, which returns its own removal.
 * Input is forwarded only while the canvas has focus; Ctrl+M leaves it. The state is shown in a
 * `.handoff-state` element placed after the canvas and in `canvas.dataset.handoffState`.
 * Returns a function that unmounts the view.
 */
export function mountHandoffView(canvas, channel) {
  const context = canvas.getContext('2d');
  const abort = new AbortController();
  const label = canvas.ownerDocument.createElement('span');
  label.className = 'handoff-state';
  label.setAttribute('role', 'status');
  canvas.after(label);
  if (!canvas.hasAttribute('tabindex')) canvas.tabIndex = 0;
  canvas.style.objectFit = 'contain'; // keeps the aspect ratio however the page sizes the canvas
  canvas.setAttribute('aria-label', 'Live view of the search page. Press Ctrl+M to leave it.');

  let state;
  let frame = null; // size of the picture on the canvas
  let held = null; // the button now down on the remote page, and where it last was
  let drawing = Promise.resolve(); // frames are drawn, and acknowledged, in the order they came

  const setState = (next) => {
    state = next;
    canvas.dataset.handoffState = next;
    label.textContent = LABELS[next];
    if (next !== 'live') held = null;
  };

  const focused = () => canvas.ownerDocument.activeElement === canvas;

  const point = (event) => framePoint(event.clientX, event.clientY, contentBox(canvas), frame);

  const mouse = (action, { x, y }, button, event, extra = {}) => {
    channel.send({
      type: 'mouse',
      action,
      x,
      y,
      button,
      clickCount: action === 'down' || action === 'up' ? Math.max(event.detail, 1) : 0,
      modifiers: modifiersOf(event),
      ...extra,
    });
  };

  const release = (event, at) => {
    if (!held) return;
    const { button } = held;
    const last = at ?? held.at;
    held = null;
    mouse('up', last, button, event);
  };

  async function draw({ seq, jpegBase64 }) {
    try {
      const bytes = Uint8Array.from(atob(jpegBase64), (char) => char.charCodeAt(0));
      const picture = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      if (abort.signal.aborted) return;
      if (canvas.width !== picture.width || canvas.height !== picture.height) {
        canvas.width = picture.width;
        canvas.height = picture.height;
      }
      context.drawImage(picture, 0, 0);
      frame = { width: picture.width, height: picture.height };
      picture.close();
      setState('live');
    } finally {
      // Even an unreadable frame is acknowledged, or the stream would stop.
      if (!abort.signal.aborted) channel.send({ type: 'ack', seq });
    }
  }

  const unsubscribe = channel.onMessage((msg) => {
    drawing = drawing
      .then(() => (msg.type === 'frame' ? draw(msg) : setState('ended')))
      .catch((error) => console.error('hand-off view:', error));
  });

  const listen = (target, type, listener, options = {}) =>
    target.addEventListener(type, listener, { signal: abort.signal, ...options });

  listen(canvas, 'mousedown', (event) => {
    event.preventDefault();
    canvas.focus();
    const button = BUTTONS[event.button];
    if (state !== 'live' || !button || held) return;
    const at = point(event);
    if (!at.inside) return;
    held = { button, at };
    mouse('down', at, button, event);
  });
  // On the window, so that a drag which leaves the canvas still ends.
  listen(window, 'mousemove', (event) => {
    if (state !== 'live' || !focused()) return;
    const at = point(event);
    if (held) held.at = at;
    else if (event.target !== canvas || !at.inside) return;
    mouse('move', at, held?.button ?? 'none', event);
  });
  listen(window, 'mouseup', (event) => {
    if (held && BUTTONS[event.button] === held.button) release(event, point(event));
  });
  listen(canvas, 'blur', (event) => release(event));
  listen(canvas, 'contextmenu', (event) => event.preventDefault());
  listen(
    canvas,
    'wheel',
    (event) => {
      if (state !== 'live' || !focused()) return;
      event.preventDefault();
      const at = point(event);
      if (!at.inside) return;
      const unit = event.deltaMode === 1 ? LINE_PX : event.deltaMode === 2 ? PAGE_PX : 1;
      mouse('wheel', at, 'none', event, { deltaX: event.deltaX * unit, deltaY: event.deltaY * unit });
    },
    { passive: false },
  );

  for (const [type, action] of [
    ['keydown', 'down'],
    ['keyup', 'up'],
  ]) {
    listen(canvas, type, (event) => {
      if (event.ctrlKey && event.key.toLowerCase() === 'm') {
        event.preventDefault();
        canvas.blur();
        return;
      }
      if (state !== 'live') return;
      const msg = keyMessage(action, event);
      if (!msg) return;
      event.preventDefault();
      channel.send(msg);
    });
  }
  listen(canvas, 'paste', (event) => {
    const text = event.clipboardData?.getData('text/plain');
    if (state !== 'live' || !text) return;
    event.preventDefault();
    channel.send({ type: 'text', text });
  });

  setState('connecting');
  // seq 0 asks for the newest frame again: it may have been sent before this view existed.
  const askForFrame = () => {
    if (state === 'connecting') channel.send({ type: 'ack', seq: 0 });
  };
  askForFrame();
  const retry = setInterval(askForFrame, RETRY_MS);

  return () => {
    abort.abort();
    clearInterval(retry);
    unsubscribe();
    label.remove();
    delete canvas.dataset.handoffState;
  };
}
