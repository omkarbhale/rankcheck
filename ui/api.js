// The local server: HTTP with the token header, and one WebSocket that reconnects.

/** `onRejected` runs once, when the server does not accept the token: there is nothing this page can do after that. */
export function createApi(token, { onRejected } = {}) {
  let rejected = false;

  async function call(method, path, body, headers = {}) {
    if (rejected) throw new Error('this page has no access to rankcheck');
    const init = { method, headers: { 'x-rankcheck-token': token, ...headers } };
    if (body instanceof Blob) {
      init.body = body;
    } else if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers['content-type'] = 'application/json';
    }
    let response;
    try {
      response = await fetch(path, init);
    } catch {
      throw new Error('rankcheck is not answering. Is it still running?');
    }
    if (response.status === 401) {
      rejected = true;
      onRejected?.();
    }
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      const error = new Error(data?.error ?? `the request failed (HTTP ${response.status})`);
      error.errors = data?.errors;
      error.status = response.status;
      throw error;
    }
    return response;
  }

  const json = async (...args) => (await call(...args)).json();
  return {
    get: (path) => json('GET', path),
    post: (path, body, headers) => json('POST', path, body, headers),
    put: (path, body) => json('PUT', path, body),
    blob: async (path) => (await call('GET', path)).blob(),
  };
}

/** `onOpen` runs after every (re)connection, `onClose` whenever the connection is lost. */
export function openSocket(token, { onOpen, onClose, onMessage }) {
  let socket = null;
  let closed = false;
  let wait = 500;

  const connect = () => {
    socket = new WebSocket(`ws://${location.host}/ws?token=${encodeURIComponent(token)}`);
    socket.addEventListener('open', () => {
      wait = 500;
      onOpen();
    });
    socket.addEventListener('message', (event) => onMessage(JSON.parse(event.data)));
    socket.addEventListener('close', () => {
      if (closed) return;
      onClose();
      setTimeout(connect, wait);
      wait = Math.min(wait * 2, 5000);
    });
  };
  connect();

  return {
    send(msg) {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
    },
    close() {
      closed = true;
      socket.close();
    },
  };
}
