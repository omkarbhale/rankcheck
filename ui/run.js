// The Run screen: loading a workbook and confirming its mapping, then the controls, the progress, a virtualised
// row table with the screenshot viewer, and the log.
import { actions, clockTime, duration, rowKeyId } from './format.js';

const $ = (id) => document.getElementById(id);

const ROW_HEIGHT = 32;
const OVERSCAN = 8;
const FETCH_ROWS = 2000;
const LOG_LINES = 200;
const ETA_EVERY_MS = 15_000;

const cell = (text, title) => {
  const td = document.createElement('td');
  td.textContent = text;
  if (title) td.title = title;
  return td;
};

const button = (text, onClick, className) => {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = text;
  if (className) element.className = className;
  element.addEventListener('click', onClick);
  return element;
};

export function setupRun(app) {
  let loading = false; // the person chose to load another sheet while a run is open

  // ---- Which part of the screen shows ----

  let upload = null; // the WorkbookUploadResponse plus the file name

  const layout = () => {
    const confirm = upload !== null;
    $('confirm').hidden = !confirm;
    $('load').hidden = confirm || (app.run !== null && !loading);
    $('run').hidden = confirm || app.run === null || loading;
    $('load-cancel').hidden = app.run === null;
  };

  // ---- What the workbook needs, and the template ----

  const named = (names) => {
    const shown = names.map((name) => `“${name === 'url' ? 'URL' : name.replace(/^./, (c) => c.toUpperCase())}”`);
    return shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} or ${shown.at(-1)}`;
  };

  const renderGuide = (guide) => {
    const items = [];
    const item = (label, text) => {
      const li = document.createElement('li');
      const strong = document.createElement('strong');
      strong.textContent = label;
      li.append(strong, ` ${text}`);
      items.push(li);
    };
    const by = Object.fromEntries(guide.columns.map((column) => [column.field, column]));
    const header = (column) =>
      column.configured
        ? `Set in Settings to “${column.configured}” (a header or a column letter).`
        : `Header ${named(column.names)}.`;
    item(
      'An Excel .xlsx file',
      `with the column headers in row ${guide.headerRow} (capitals do not matter) and one keyword per row below. Other file types are refused.`,
    );
    item('Keyword column:', header(by.keyword));
    item(
      'URL column:',
      `${header(by.url)} The website to look for; only its domain has to match, so www.example.com/shoes counts as example.com.`,
    );
    item(
      'Ranking column (optional):',
      `${header(by.ranking)} Without it, a “${guide.newRankingHeader}” column is added to the filled copy. ` +
        (guide.skipRowsWithRanking
          ? 'Rows that already have a ranking are skipped and keep it.'
          : 'A ranking already in a row is replaced by the new result (Settings can skip such rows instead).'),
    );
    item(
      'Sheet:',
      guide.sheet
        ? `“${guide.sheet}” is preselected (Settings); you can pick another on the next step.`
        : 'the first sheet is preselected; you can pick another on the next step.',
    );
    item(
      'Template:',
      'one grey example row, which rankcheck skips. Type over it, add a row per keyword, then drop the file here.',
    );
    $('needs-list').replaceChildren(...items);
    $('needs').hidden = false;
  };
  const loadGuide = () =>
    app.api.get('/api/workbook/guide').then(renderGuide, () => {
      $('needs').hidden = true;
    });
  app.on('connected', loadGuide);
  app.on('screen', (screenName) => screenName === 'run' && void loadGuide());

  $('template').addEventListener('click', () =>
    app.attempt(async () => {
      const guide = await app.api.get('/api/workbook/guide');
      const blob = await app.api.blob('/api/workbook/template');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = guide.templateName;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    }),
  );

  // ---- Loading and confirming ----

  const choose = (file) =>
    app.attempt(async () => {
      if (!file) return;
      if (app.active) throw new Error('Stop the current run before loading another workbook.');
      const response = await app.api.post('/api/workbook', file, { 'x-file-name': encodeURIComponent(file.name) });
      upload = { ...response, fileName: file.name };
      showConfirm();
    });

  $('file').addEventListener('change', (event) => {
    void choose(event.target.files[0]);
    event.target.value = '';
  });
  const drop = $('drop');
  const screen = $('screen-run');
  screen.addEventListener('dragover', (event) => {
    event.preventDefault();
    drop.classList.add('over');
  });
  screen.addEventListener('dragleave', () => drop.classList.remove('over'));
  screen.addEventListener('drop', (event) => {
    event.preventDefault();
    drop.classList.remove('over');
    void choose(event.dataTransfer.files[0]);
  });
  $('load-cancel').addEventListener('click', () => {
    loading = false;
    layout();
  });
  $('confirm-cancel').addEventListener('click', () => {
    upload = null;
    layout();
  });

  const columns = () => ({
    keyword: $('col-keyword').value.trim().toUpperCase(),
    url: $('col-url').value.trim().toUpperCase(),
    ranking: $('col-ranking').value.trim().toUpperCase() || null,
    headerRow: Number($('header-row').value),
  });

  const fillColumns = () => {
    const detected = upload.info.detected[$('sheet').value] ?? {};
    $('header-row').value = detected.headerRow ?? app.config?.input.header_row ?? 1;
    $('col-keyword').value = detected.keyword ?? '';
    $('col-url').value = detected.url ?? '';
    $('col-ranking').value = detected.ranking ?? '';
  };

  let previewNumber = 0;
  const preview = async () => {
    const number = ++previewNumber;
    const map = columns();
    const body = $('preview').tBodies[0];
    const clear = (error) => {
      body.replaceChildren();
      $('summary').replaceChildren();
      $('preview-error').textContent = error;
      $('create').disabled = true;
    };
    if (!map.keyword || !map.url) return clear('Enter the column letters of the keyword and URL columns.');
    let data;
    try {
      data = await app.api.post('/api/preview', {
        uploadId: upload.uploadId,
        sheet: $('sheet').value,
        columns: map,
      });
    } catch (error) {
      if (number === previewNumber) clear(error.message);
      return;
    }
    if (number !== previewNumber) return; // a later change has its own preview on the way
    $('preview-error').textContent = '';
    $('head-keyword').textContent = `${map.keyword}: ${data.headers.keyword || 'keyword'}`;
    $('head-url').textContent = `${map.url}: ${data.headers.url || 'URL'}`;
    $('head-ranking').textContent = map.ranking
      ? `${map.ranking}: ${data.headers.ranking || 'ranking'}`
      : 'Ranking (a new column)';
    body.replaceChildren(
      ...data.rows.map((row) => {
        const tr = document.createElement('tr');
        tr.append(
          cell(row.key.row),
          cell(row.key.keyword),
          cell(row.url),
          cell(row.existingRanking ?? ''),
          cell(row.key.domain ?? 'not a URL'),
        );
        return tr;
      }),
    );
    const shownDomains = data.domains.slice(0, 5).map((d) => `${d.domain} (${d.rows})`);
    if (data.domains.length > 5) shownDomains.push(`and ${data.domains.length - 5} more`);
    $('summary').replaceChildren(
      ...[
        ['Rows', `${data.total}, ${data.toSearch} to search`],
        ['Domains', shownDomains.join(', ') || 'none'],
        ['Estimate', `about ${duration(data.estimateMs)} for a new run, captchas not counted`],
      ].flatMap(([term, text]) => {
        const dt = document.createElement('dt');
        dt.textContent = term;
        const dd = document.createElement('dd');
        dd.textContent = text;
        return [dt, dd];
      }),
    );
    $('create').disabled = data.total === 0;
  };

  const showModes = () => {
    const field = $('modes');
    const legend = field.querySelector('legend');
    const choice = (value, text, runId) => {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'mode';
      input.value = value;
      if (runId) input.dataset.runId = runId;
      label.append(input, ` ${text}`);
      return label;
    };
    const earlier = upload.resumeCandidates.map((run) => {
      const when = new Date(run.createdAt).toLocaleString();
      const progress = `${run.finished} of ${run.total} rows finished, sheet ${run.sheet}, started ${when}`;
      const text = run.sameInput
        ? `Resume ${run.runId} (${progress}); it keeps that run’s sheet and columns`
        : `Carry over unchanged rows from ${run.runId}, made from an earlier version of this workbook (${progress})`;
      const label = choice(run.sameInput ? 'resume' : 'carry-over', text, run.runId);
      if (run.sameInput) {
        // Resuming keeps that run's own sheet and columns, so show its sheet.
        label.firstChild.addEventListener('change', () => {
          $('sheet').value = run.sheet;
          fillColumns();
          void preview();
        });
      }
      return label;
    });
    field.replaceChildren(legend, ...earlier, choice('new', 'New run'));
    field.hidden = earlier.length === 0;
    field.querySelector('input').checked = true;
  };

  function showConfirm() {
    const { info, fileName } = upload;
    $('confirm-name').textContent = fileName;
    $('warnings').replaceChildren(
      ...info.warnings.map((warning) => {
        const li = document.createElement('li');
        li.textContent = warning;
        return li;
      }),
    );
    $('sheet').replaceChildren(
      ...info.sheets.map((sheet) => {
        const option = document.createElement('option');
        option.value = sheet;
        option.textContent = `${sheet} (${info.rowCount[sheet] ?? 0} rows)`;
        return option;
      }),
    );
    const resumable = upload.resumeCandidates.find((run) => run.sameInput);
    const preferred = resumable?.sheet ?? app.config?.input.sheet;
    $('sheet').value = info.sheets.includes(preferred) ? preferred : info.sheets[0];
    fillColumns();
    showModes();
    layout();
    $('sheet').focus();
    void preview();
  }

  $('sheet').addEventListener('change', () => {
    fillColumns();
    void preview();
  });
  let previewTimer;
  for (const id of ['header-row', 'col-keyword', 'col-url', 'col-ranking']) {
    $(id).addEventListener('input', () => {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(preview, 300);
    });
  }

  $('confirm').addEventListener('submit', (event) => {
    event.preventDefault();
    const mode = $('modes').querySelector('input:checked');
    $('create').disabled = true;
    void app
      .attempt(async () => {
        await app.api.post('/api/run', {
          uploadId: upload.uploadId,
          sheet: $('sheet').value,
          columns: columns(),
          mode: mode?.value ?? 'new',
          ...(mode?.dataset.runId && { runId: mode.dataset.runId }),
        });
        upload = null;
        loading = false;
        await app.refreshState();
        // The same folder may be opened again, with the same id: load its rows all the same.
        await loadRows();
        layout();
        $('start').focus();
      })
      .finally(() => ($('create').disabled = false));
  });

  // ---- Controls ----

  const act = (action) =>
    app.attempt(async () => {
      const result = await app.api.post(`/api/run/${action}`);
      if (!result.ok) app.toast(result.reason ?? 'That is not possible now.');
      await app.refreshState();
    });

  let checking = false;
  const startRun = () =>
    app.attempt(async () => {
      if (checking) return;
      checking = true;
      renderControls();
      try {
        if (globalThis.Notification?.permission === 'default') void Notification.requestPermission();
        // The setup check runs before every run; a failure shows it instead of starting.
        const checks = await app.api.get('/api/preflight');
        app.emit('preflight', checks);
        if (checks.every((check) => check.ok)) await act('start');
        else app.emit('start-blocked');
      } finally {
        checking = false;
        renderControls();
      }
    });
  app.on('start-anyway', () => {
    app.show('run');
    void act('start');
  });

  $('start').addEventListener('click', startRun);
  $('pause').addEventListener('click', () => act('pause'));
  $('resume').addEventListener('click', () => act('resume'));
  $('stop').addEventListener('click', () => act('stop'));
  $('retry').addEventListener('click', () => act('retry-failed'));
  $('open-folder').addEventListener('click', () =>
    app.attempt(async () => {
      const result = await app.api.post('/api/open-folder');
      if (!result.ok) app.toast(result.reason);
    }),
  );
  $('new-sheet').addEventListener('click', () => {
    loading = true;
    layout();
    $('file').focus();
  });

  let eta = null;

  function renderControls() {
    const can = actions(app.status, app.run !== null);
    $('start').hidden = !can.start && app.active;
    $('start').disabled = !can.start || checking;
    $('start').textContent = checking ? 'Checking setup…' : 'Start';
    $('pause').disabled = !can.pause;
    $('resume').hidden = !can.resume;
    $('stop').disabled = !can.stop;
    $('retry').disabled = !can.retry;
    $('open-folder').disabled = !can.openFolder;
    $('new-sheet').disabled = !can.newSheet;
  }

  function renderProgress() {
    const { counts } = app.status;
    const done = counts.FOUND + counts.NOT_IN_TOP_20 + counts.FAILED + counts.SKIPPED;
    const total = done + counts.pending + counts['in-progress'];
    $('progress').max = Math.max(total, 1);
    $('progress').value = done;
    const parts = [
      `${done} / ${total}`,
      `found ${counts.FOUND}`,
      `not in top 20 ${counts.NOT_IN_TOP_20}`,
      `failed ${counts.FAILED}`,
      `skipped ${counts.SKIPPED}`,
    ];
    if (eta !== null && app.active) parts.push(`about ${duration(eta)} left`);
    $('counts').textContent = parts.join(' · ');
  }

  const refreshEta = async () => {
    if (!app.run || !app.active || !app.connected) return;
    try {
      eta = (await app.api.get('/api/metrics')).run.etaMs;
      renderProgress();
    } catch {
      eta = null;
    }
  };
  setInterval(refreshEta, ETA_EVERY_MS);
  // Coming back, perhaps from changing the pacing.
  app.on('screen', (screen) => screen === 'run' && void refreshEta());

  // ---- Row table ----

  let rows = []; // (InputRow & { result })[] in sheet order
  let byId = new Map(); // rowKeyId -> row
  let shown = []; // rows that pass the filter
  let current = new Map(); // rowKeyId -> { page, step }
  let followed = null;
  let drawing = false;
  let arriving = null; // results that come while the rows are being fetched

  const grid = $('grid');
  const table = $('rows');
  const body = table.tBodies[0];

  const stateOf = (row, id) => (current.has(id) ? 'in-progress' : (row.result?.status ?? 'pending'));

  const applyFilter = () => {
    const wanted = $('filter').value;
    shown = wanted === '' ? rows : rows.filter((row) => stateOf(row, rowKeyId(row.key)) === wanted);
  };

  async function loadRows() {
    const runId = app.run?.runId;
    const loaded = [];
    arriving = [];
    if (runId) {
      for (;;) {
        const page = await app.api.get(`/api/rows?offset=${loaded.length}&limit=${FETCH_ROWS}`);
        loaded.push(...page.rows);
        if (page.rows.length === 0 || loaded.length >= page.total) break;
      }
    }
    if (app.run?.runId !== runId) return;
    rows = loaded;
    byId = new Map(rows.map((row) => [rowKeyId(row.key), row]));
    for (const result of arriving ?? []) setResult(result);
    arriving = null;
    followed = null;
    const domains = new Map();
    for (const { key } of rows) if (key.domain) domains.set(key.domain, (domains.get(key.domain) ?? 0) + 1);
    const [domain] = [...domains].sort((a, b) => b[1] - a[1])[0] ?? [];
    $('run-title').textContent = app.run
      ? [app.run.fileName, app.run.sheet, `${rows.length} rows`, domain && `domain ${domain}`]
          .filter(Boolean)
          .join(' · ')
      : '';
    applyFilter();
    draw();
  }

  const setResult = (result) => {
    const row = byId.get(rowKeyId(result.key));
    if (row) row.result = result;
  };

  const checkedTime = (checkedAt) => (checkedAt ? clockTime(Date.parse(checkedAt), true) : '');

  const renderRow = (row, index) => {
    const id = rowKeyId(row.key);
    const { result } = row;
    const live = current.get(id);
    const state = stateOf(row, id);
    const tr = document.createElement('tr');
    tr.setAttribute('aria-rowindex', String(index + 2));
    if (live) tr.className = 'active';

    let rank = '';
    if (live) rank = '…';
    else if (result?.status === 'FOUND') rank = result.rank;
    else if (result?.status === 'NOT_IN_TOP_20') rank = app.config?.output.not_found_value ?? '';

    let status = state;
    if (live) status = `searching p${live.page}${live.step ? ` (${live.step})` : ''}`;
    else if (result?.failure) status = `FAILED: ${result.failure}`;
    else if (result?.skip) status = `SKIPPED: ${result.skip}`;
    const statusCell = cell(status, result?.notes.join('\n') || status);
    statusCell.className = `status-${state}`;

    const proof = document.createElement('td');
    const shots = (result?.pages ?? []).filter((page) => page.screenshot);
    if (shots.length > 0) {
      const view = button('view', () => openViewer(row, shots), 'link');
      view.dataset.row = id;
      view.setAttribute('aria-label', `View the screenshot of row ${row.key.row}`);
      proof.append(view);
    }
    tr.append(
      cell(row.key.row),
      cell(row.key.keyword, row.key.keyword),
      cell(rank),
      cell(live ? '' : (result?.match?.page ?? '')),
      statusCell,
      cell(live ? '' : checkedTime(result?.checkedAt)),
      proof,
    );
    return tr;
  };

  /** The row's element, made again only when something it shows has changed. */
  const element = (row, index) => {
    const live = current.get(rowKeyId(row.key));
    const key = JSON.stringify([index, live, app.config?.output.not_found_value, row.result]);
    if (row.drawn?.key !== key) row.drawn = { key, tr: renderRow(row, index) };
    return row.drawn.tr;
  };

  const spacer = () => {
    const tr = document.createElement('tr');
    tr.className = 'spacer';
    tr.setAttribute('aria-hidden', 'true');
    const td = document.createElement('td');
    td.colSpan = 7;
    tr.append(td);
    return tr;
  };
  const above = spacer();
  const below = spacer();

  /** Moves only what differs, so that a click or the focus on an unchanged row survives an update. */
  const patch = (nodes) => {
    const wanted = new Set(nodes);
    for (const node of [...body.children]) if (!wanted.has(node)) node.remove();
    nodes.forEach((node, i) => {
      if (body.children[i] !== node) body.insertBefore(node, body.children[i] ?? null);
    });
  };

  /** Only the rows in view (and a few around them) are in the document. */
  function draw() {
    drawing = false;
    const first = Math.max(0, Math.floor(grid.scrollTop / ROW_HEIGHT) - OVERSCAN);
    const count = Math.ceil((grid.clientHeight || 600) / ROW_HEIGHT) + 2 * OVERSCAN;
    const last = Math.min(shown.length, first + count);
    const focused = body.contains(document.activeElement) ? document.activeElement.dataset.row : null;
    table.setAttribute('aria-rowcount', String(shown.length + 1));
    above.firstChild.style.height = `${first * ROW_HEIGHT}px`;
    below.firstChild.style.height = `${(shown.length - last) * ROW_HEIGHT}px`;
    patch([above, ...shown.slice(first, last).map((row, i) => element(row, first + i)), below]);
    // A focused row that was made again keeps the focus.
    if (focused && !body.contains(document.activeElement)) {
      body.querySelector(`button[data-row="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    }
  }

  const redraw = () => {
    if (drawing) return;
    drawing = true;
    setTimeout(draw, 50);
  };

  const follow = () => {
    const id = current.keys().next().value;
    // A hidden grid cannot scroll: it catches up when the screen comes back.
    if (!$('follow').checked || id === undefined || id === followed || grid.clientHeight === 0) return;
    const index = shown.indexOf(byId.get(id));
    if (index < 0) return;
    followed = id;
    grid.scrollTop = Math.max(0, index * ROW_HEIGHT - grid.clientHeight / 2);
  };

  grid.addEventListener('scroll', redraw);
  app.on('screen', (screen) => {
    if (screen !== 'run') return;
    followed = null;
    follow();
    redraw();
  });
  window.addEventListener('resize', redraw);
  $('filter').addEventListener('change', () => {
    applyFilter();
    grid.scrollTop = 0;
    followed = null;
    draw();
  });
  $('follow').addEventListener('change', () => {
    followed = null;
    follow();
  });

  // ---- Screenshot viewer ----

  const viewer = $('viewer');
  const image = $('viewer-image');
  let imageUrl = null;
  let wanted = 0;

  const showShot = (row, page) =>
    app.attempt(async () => {
      const number = ++wanted;
      const file = page.screenshot.split(/[\\/]/).at(-1);
      const blob = await app.api.blob(
        `/runs/${encodeURIComponent(app.run.runId)}/screenshots/${encodeURIComponent(file)}`,
      );
      if (number !== wanted) return;
      if (imageUrl) URL.revokeObjectURL(imageUrl);
      imageUrl = URL.createObjectURL(blob);
      image.src = imageUrl;
      image.alt = `Screenshot of results page ${page.page} for "${row.key.keyword}"`;
      $('viewer-title').textContent = `Row ${row.key.row} · ${row.key.keyword} · page ${page.page}`;
      for (const element of $('viewer-pages').children) {
        element.setAttribute('aria-pressed', String(Number(element.dataset.page) === page.page));
      }
      if (!viewer.open) viewer.showModal();
    });

  function openViewer(row, shots) {
    $('viewer-pages').replaceChildren(
      ...(shots.length > 1 ? shots : []).map((page) => {
        const element = button(`Page ${page.page}`, () => showShot(row, page));
        element.dataset.page = page.page;
        return element;
      }),
    );
    // Open on the page that decided the result.
    void showShot(row, shots.find((page) => page.page === row.result.match?.page) ?? shots[0]);
  }
  $('viewer-close').addEventListener('click', () => viewer.close());

  // ---- Log ----

  const log = $('log');
  app.on('connected', () => log.replaceChildren()); // the server sends its recent lines again
  // Whether the newest line is followed. Lines also arrive while the screen is hidden, where nothing can scroll.
  let logAtEnd = true;
  log.addEventListener('scroll', () => (logAtEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 8));
  app.on('screen', (screen) => {
    if (screen === 'run' && logAtEnd) log.scrollTop = log.scrollHeight;
  });
  app.on('log', ({ at, level, text }) => {
    const li = document.createElement('li');
    li.className = level;
    li.textContent = `${clockTime(Date.parse(at), true)} ${level === 'warn' ? 'warning: ' : ''}${text}`;
    log.append(li);
    while (log.children.length > LOG_LINES) log.firstChild.remove();
    if (logAtEnd) log.scrollTop = log.scrollHeight;
  });

  // ---- Updates ----

  app.on('run', () => {
    loading = false;
    eta = null;
    rows = [];
    shown = [];
    layout();
    void app.attempt(async () => {
      await loadRows();
      await refreshEta();
    });
  });
  app.on('connected', () => {
    // Rows may have finished while the connection was down.
    if (app.run) void app.attempt(loadRows);
  });

  app.on('row', (result) => {
    arriving?.push(result);
    setResult(result);
    current.delete(rowKeyId(result.key));
    applyFilter();
    redraw();
  });

  app.on('status', (status) => {
    const next = new Map(status.current.map((c) => [c.rowId, c]));
    const moved = JSON.stringify([...next]) !== JSON.stringify([...current]);
    current = next;
    renderControls();
    renderProgress();
    layout();
    if (moved) {
      applyFilter();
      follow();
      redraw();
    }
  });

  app.on('screen', (name) => {
    if (name === 'run') redraw();
  });

  layout();
  renderControls();
}
