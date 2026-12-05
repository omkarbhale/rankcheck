// Pure helpers: what the banner says, which buttons make sense, and how figures are written.

/** The same id as `rowKeyId` in src/contracts, which the server uses in `status.current`. */
export const rowKeyId = (k) => `${k.sheet}\u0000${k.row}\u0000${k.keyword}\u0000${k.domain}`;

const two = (n) => String(n).padStart(2, '0');

export const clockTime = (ms, seconds = false) => {
  const d = new Date(ms);
  return `${two(d.getHours())}:${two(d.getMinutes())}${seconds ? `:${two(d.getSeconds())}` : ''}`;
};

export function duration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '–';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return seconds < 600 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${two(minutes % 60)} min`;
}

export const figure = (value, digits = 1) =>
  value === null || value === undefined || !Number.isFinite(value) ? '–' : String(Number(value.toFixed(digits)));

export const percent = (share) =>
  share === null || share === undefined || !Number.isFinite(share) ? '–' : `${figure(share * 100)}%`;

export const ACTIVE_PHASES = ['running', 'pausing', 'paused', 'attention', 'stopping'];

function running(policy, now) {
  const waiting = policy.untilMs > now;
  if (policy.s === 'waiting-gap' && waiting) {
    return { tone: 'ok', text: `Running · next search in ${Math.ceil((policy.untilMs - now) / 1000)} s` };
  }
  if (policy.s === 'break' && waiting) return { tone: 'info', text: `Break until ${clockTime(policy.untilMs)}` };
  if (policy.s === 'cooldown' && waiting) {
    return { tone: 'info', text: `Cooling down until ${clockTime(policy.untilMs)}` };
  }
  if (policy.s === 'outside-hours' && waiting) {
    return { tone: 'info', text: `Outside active hours, waiting until ${clockTime(policy.untilMs)}` };
  }
  return { tone: 'ok', text: 'Running' };
}

/** The state banner: `tone` is one of idle, ok, info, warn, bad. */
export function banner(status, hasRun, now) {
  const { phase, policy, message, attention } = status;
  if (attention) {
    const what = attention.reason === 'consent' ? 'consent page' : 'captcha';
    return { tone: 'warn', text: `Waiting for you (${what})` };
  }
  switch (phase) {
    case 'running': {
      const state = running(policy, now);
      // A message while running is a notice, such as a workbook that cannot be saved. It stays in front of what
      // the run is waiting for.
      if (!message) return state;
      return { tone: 'warn', text: state.text === 'Running' ? message : `${message} · ${state.text}` };
    }
    case 'pausing':
      return { tone: 'warn', text: 'Pausing after the page in progress' };
    case 'paused':
      return { tone: 'warn', text: message ?? 'Paused' };
    case 'stopping':
      return { tone: 'warn', text: message ?? 'Stopping' };
    case 'stopped':
      return { tone: policy.s === 'stopped' ? 'bad' : 'warn', text: message ?? 'Stopped' };
    case 'finished':
      return { tone: 'ok', text: message ?? 'Finished' };
    default:
      return { tone: 'idle', text: message ?? (hasRun ? 'Ready to start' : 'Load a workbook to begin') };
  }
}

/** Which run controls apply to this status. */
export function actions(status, hasRun) {
  const { phase, counts } = status;
  const idle = phase === 'idle' || phase === 'stopped' || phase === 'finished';
  return {
    start: hasRun && idle && counts.pending > 0,
    pause: phase === 'running' || phase === 'attention',
    resume: phase === 'pausing' || phase === 'paused',
    stop: ACTIVE_PHASES.includes(phase) && phase !== 'stopping',
    retry: hasRun && phase !== 'stopping' && counts.FAILED > 0,
    openFolder: hasRun,
    newSheet: idle,
  };
}
