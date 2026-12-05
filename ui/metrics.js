// The Metrics screen: headline tiles, page loads per minute as inline SVG, health figures and history.csv.
import { clockTime, duration, figure, percent } from './format.js';

const $ = (id) => document.getElementById(id);

const REFRESH_MS = 10_000;
const SVG = 'http://www.w3.org/2000/svg';
const STEP = 8; // pixels per minute
const PLOT = { left: 32, top: 16, height: 140, bottom: 20 };

const svg = (name, attributes = {}, text) => {
  const element = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  if (text !== undefined) element.textContent = String(text);
  return element;
};

const row = (cells, header = false) => {
  const tr = document.createElement('tr');
  tr.append(
    ...cells.map((value) => {
      const element = document.createElement(header ? 'th' : 'td');
      if (header) element.scope = 'col';
      element.textContent = value;
      return element;
    }),
  );
  return tr;
};

const terms = (pairs) =>
  pairs.flatMap(([term, text]) => {
    const dt = document.createElement('dt');
    dt.textContent = term;
    const dd = document.createElement('dd');
    dd.textContent = text;
    return [dt, dd];
  });

const describe = (bucket) =>
  `${clockTime(Date.parse(bucket.minute))}: ${bucket.pageLoads} page loads, ${bucket.captchas} captchas, ${bucket.state}`;

function drawChart(container, minutes) {
  const most = Math.max(4, ...minutes.map((m) => m.pageLoads));
  const plotWidth = Math.max(minutes.length * STEP, 600);
  const width = PLOT.left + plotWidth + 8;
  const height = PLOT.top + PLOT.height + PLOT.bottom;
  const base = PLOT.top + PLOT.height;
  const y = (value) => base - (value / most) * PLOT.height;
  const chart = svg('svg', { width, height, role: 'img' });
  const loads = minutes.reduce((sum, m) => sum + m.pageLoads, 0);
  const captchas = minutes.reduce((sum, m) => sum + m.captchas, 0);
  chart.setAttribute(
    'aria-label',
    `${loads} page loads and ${captchas} captchas over ${minutes.length} minutes. The table below has each minute.`,
  );

  minutes.forEach((bucket, i) => {
    if (bucket.state === 'running') return;
    chart.append(
      svg('rect', {
        class: `band-${bucket.state}`,
        x: PLOT.left + i * STEP,
        y: PLOT.top,
        width: STEP,
        height: PLOT.height,
      }),
    );
  });
  for (const value of [0, Math.round(most / 2), most]) {
    chart.append(
      svg('line', { class: 'rule', x1: PLOT.left, x2: PLOT.left + plotWidth, y1: y(value), y2: y(value) }),
      svg('text', { x: PLOT.left - 6, y: y(value) + 4, 'text-anchor': 'end' }, value),
    );
  }
  minutes.forEach((bucket, i) => {
    const x = PLOT.left + i * STEP;
    // Minutes without a session are left out: a dashed line marks the jump.
    if (i > 0 && Date.parse(bucket.minute) - Date.parse(minutes[i - 1].minute) > 60_000) {
      chart.append(svg('line', { class: 'jump', x1: x, x2: x, y1: PLOT.top, y2: base }));
    }
    if (bucket.pageLoads > 0) {
      const top = y(bucket.pageLoads);
      chart.append(svg('rect', { class: 'bar', x: x + 1, y: top, width: STEP - 2, height: base - top, rx: 1 }));
    }
    if (bucket.captchas > 0) {
      const tip = Math.max(PLOT.top, y(bucket.pageLoads) - 4);
      chart.append(
        svg('path', { class: 'captcha', d: `M${x + STEP / 2} ${tip}l-5 -9h10z` }),
        ...(bucket.captchas > 1
          ? [svg('text', { x: x + STEP / 2, y: tip - 11, 'text-anchor': 'middle' }, bucket.captchas)]
          : []),
      );
    }
    if (i % 15 === 0) chart.append(svg('text', { x, y: base + 14 }, clockTime(Date.parse(bucket.minute))));
    const hit = svg('rect', { class: 'hit', x, y: PLOT.top, width: STEP, height: PLOT.height });
    hit.append(svg('title', {}, describe(bucket)));
    hit.addEventListener('pointerenter', () => ($('chart-tip').textContent = describe(bucket)));
    chart.append(hit);
  });

  const atEnd = container.scrollWidth - container.scrollLeft - container.clientWidth < STEP;
  container.replaceChildren(chart);
  if (atEnd) container.scrollLeft = container.scrollWidth;
}

function render({ run, last10m, minutes }) {
  const judged = run.outcomes.FOUND + run.outcomes.NOT_IN_TOP_20;
  const tiles = [
    ['Rows per minute', figure(run.rowsPerMin), `last 10 min: ${figure(last10m.rowsPerMin)}`],
    [
      'Captchas per 100 searches',
      figure(run.captchasPer100Loads),
      `last 10 min: ${figure(last10m.captchasPer100Loads)}`,
    ],
    ['Captchas per hour', figure(run.captchasPerHour), `${run.captchas} so far, ${figure(run.captchasPerMin, 3)}/min`],
    ['Page loads per row', figure(run.pageLoadsPerRow, 2), `${run.pageLoads} loads, ${run.rowsDone} rows done`],
    ['Found', percent(judged ? run.outcomes.FOUND / judged : null), `${run.outcomes.FOUND} of ${judged} searched`],
    ['Waiting for you', duration(run.waitingForPersonMs), `time left: ${duration(run.etaMs)}`],
  ];
  $('tiles').replaceChildren(
    ...tiles.map(([name, value, detail]) => {
      const li = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = name;
      const strong = document.createElement('strong');
      strong.textContent = value;
      const small = document.createElement('span');
      small.textContent = detail;
      li.append(label, strong, small);
      return li;
    }),
  );

  drawChart($('chart'), minutes);
  $('minutes').tBodies[0].replaceChildren(
    ...minutes.map((m) => row([clockTime(Date.parse(m.minute)), m.pageLoads, m.captchas, m.state])),
  );

  const { gapS, canary, loadsBetweenCaptchas: between } = run;
  const failures = Object.entries(run.failuresByReason).map(([reason, count]) => `${reason} ${count}`);
  const { FOUND, NOT_IN_TOP_20, FAILED, SKIPPED } = run.outcomes;
  $('health').replaceChildren(
    ...terms([
      ['Extension agrees with rankcheck', percent(run.extensionAgreement)],
      ['Extension highlight agrees', percent(run.highlightAgreement)],
      ['Numbered items per page (median)', figure(run.numberedPerPageMedian)],
      ['Page load time (p50 / p90)', `${duration(run.loadMs.p50)} / ${duration(run.loadMs.p90)}`],
      [
        'Gap between searches',
        `mean ${figure(gapS.mean)} s, p10 ${figure(gapS.p10)} s, p90 ${figure(gapS.p90)} s (configured ${gapS.configuredMin} to ${gapS.configuredMax} s)`,
      ],
      [
        'Canary',
        `${canary.checks} checks, ${canary.misses} misses, last ${canary.last === null ? '–' : canary.last ? 'passed' : 'missed'}`,
      ],
      ['Page loads between captchas', `last ${figure(between.last, 0)}, mean ${figure(between.mean)}`],
      ['Time to solve a captcha', `median ${duration(run.solveMs.median)}, max ${duration(run.solveMs.max)}`],
      ['Breaks / cooldowns / backoffs', `${run.breaks} / ${run.cooldowns} / ${run.backoffs}`],
      ['Storms / hard blocks', `${run.storms} / ${run.hardBlocks}`],
      ['Outcomes', `found ${FOUND}, not in top 20 ${NOT_IN_TOP_20}, failed ${FAILED}, skipped ${SKIPPED}`],
      ['Failures by reason', failures.join(', ') || 'none'],
    ]),
  );
}

function renderHistory(sessions) {
  const table = $('history');
  if (sessions.length === 0) {
    table.replaceChildren(row(['No sessions have been recorded yet.']));
    return;
  }
  const names = [...new Set(sessions.flatMap(Object.keys))];
  const head = document.createElement('thead');
  head.append(row(names, true));
  const body = document.createElement('tbody');
  // Newest first.
  body.append(...sessions.toReversed().map((session) => row(names.map((name) => session[name] ?? ''))));
  table.replaceChildren(head, body);
}

export function setupMetrics(app) {
  let timer = null;

  const refresh = () =>
    app.attempt(async () => {
      $('metrics-empty').hidden = app.run !== null;
      $('metrics-run').hidden = app.run === null;
      if (app.run) render(await app.api.get('/api/metrics'));
    });
  const history = () => app.attempt(async () => renderHistory(await app.api.get('/api/history')));

  app.on('screen', (screen) => {
    clearInterval(timer);
    if (screen !== 'metrics') return;
    void refresh();
    void history();
    timer = setInterval(refresh, REFRESH_MS);
  });
}
