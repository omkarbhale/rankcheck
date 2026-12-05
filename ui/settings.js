// The Settings screen, built from the schema the server gives. Only changed settings are sent. During a run only
// the live ones can be edited.
const $ = (id) => document.getElementById(id);

const dotted = (setting) => `${setting.section}.${setting.key}`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const lines = (text) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/** The control of one setting: `{ element, read() }`. */
function control(setting, value) {
  const { type } = setting;
  if (type === 'enum-list') {
    const element = document.createElement('div');
    element.className = 'choices';
    element.setAttribute('role', 'group');
    // Chosen items first, in their order, which is the order they are written in.
    const ordered = [...value, ...setting.values.filter((item) => !value.includes(item))];
    const boxes = ordered.map((item) => {
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = item;
      box.checked = value.includes(item);
      label.append(box, ` ${item}`);
      element.append(label);
      return box;
    });
    return { element, read: () => boxes.filter((box) => box.checked).map((box) => box.value) };
  }
  if (type === 'boolean') {
    const element = document.createElement('input');
    element.type = 'checkbox';
    element.checked = value;
    return { element, read: () => element.checked };
  }
  if (type === 'enum') {
    const element = document.createElement('select');
    for (const item of setting.values) element.add(new Option(item, item));
    element.value = value;
    return { element, read: () => element.value };
  }
  if (type === 'string-list' || type === 'path-list' || type === 'string-table') {
    const element = document.createElement('textarea');
    element.rows = 3;
    element.spellcheck = false;
    if (type === 'string-table') {
      element.placeholder = 'name = value, one per line';
      element.value = Object.entries(value)
        .map(([key, item]) => `${key} = ${item}`)
        .join('\n');
      const read = () =>
        Object.fromEntries(
          lines(element.value).map((line) => {
            const at = line.indexOf('=');
            return at < 0 ? [line, ''] : [line.slice(0, at).trim(), line.slice(at + 1).trim()];
          }),
        );
      return { element, read };
    }
    element.placeholder = 'one per line';
    element.value = value.join('\n');
    return { element, read: () => lines(element.value) };
  }
  const element = document.createElement('input');
  if (type === 'integer' || type === 'number') {
    element.type = 'number';
    element.step = type === 'integer' ? '1' : 'any';
    if (setting.min !== undefined) element.min = setting.min;
    if (setting.max !== undefined) element.max = setting.max;
    element.value = value;
    // An empty field is sent as is, so that the server says what is wrong with it.
    return { element, read: () => (element.value.trim() === '' ? '' : Number(element.value)) };
  }
  element.type = 'text';
  element.spellcheck = false;
  element.value = value;
  return { element, read: () => element.value };
}

export function setupSettings(app) {
  const form = $('settings');
  let fields = []; // { setting, element, read, loaded, error }

  const changed = () => fields.filter((field) => !same(field.read(), field.loaded));

  const lock = () => {
    const active = app.active;
    for (const { setting, element } of fields) {
      const inputs = element.matches('div') ? element.querySelectorAll('input') : [element];
      for (const input of inputs) input.disabled = active && !setting.live;
    }
    $('settings-note').textContent = active
      ? 'A run is active: only the settings marked live can be changed. They apply from the next search.'
      : 'Settings are saved to config.toml.';
  };

  const load = async () => {
    const [schema, config] = await Promise.all([app.api.get('/api/config/schema'), app.api.get('/api/config')]);
    app.config = config;
    $('settings-warnings').replaceChildren(
      ...schema.warnings.map((warning) => {
        const li = document.createElement('li');
        li.textContent = warning;
        return li;
      }),
    );
    const groups = new Map();
    fields = schema.settings.map((setting) => {
      const name = dotted(setting);
      const value = config[setting.section][setting.key];
      const { element, read } = control(setting, value);
      element.id = `set-${name}`;

      if (!groups.has(setting.section)) {
        const group = document.createElement('fieldset');
        const legend = document.createElement('legend');
        legend.textContent = `[${setting.section}]`;
        group.append(legend);
        groups.set(setting.section, group);
      }
      const wrapper = document.createElement('div');
      wrapper.className = 'setting';
      const label = document.createElement(setting.type === 'enum-list' ? 'span' : 'label');
      if (setting.type === 'enum-list') {
        label.className = 'name';
        label.id = `label-${name}`;
        element.setAttribute('aria-labelledby', label.id);
      } else {
        label.htmlFor = element.id;
      }
      label.textContent = setting.key;
      if (setting.live) {
        const badge = document.createElement('span');
        badge.className = 'live-badge';
        badge.textContent = 'live';
        label.append(badge);
      }
      const side = document.createElement('div');
      const help = document.createElement('p');
      help.id = `help-${name}`;
      const standard = JSON.stringify(setting.default);
      help.textContent = `${setting.description} Default: ${standard}.`;
      const error = document.createElement('p');
      error.className = 'error';
      error.id = `error-${name}`;
      element.setAttribute('aria-describedby', `${help.id} ${error.id}`);
      side.append(element, help, error);
      wrapper.append(label, side);
      groups.get(setting.section).append(wrapper);
      return { setting, element, read, loaded: read(), error };
    });
    form.replaceChildren(...groups.values());
    lock();
  };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    for (const { error, element } of fields) {
      error.textContent = '';
      element.removeAttribute('aria-invalid');
    }
    const patch = {};
    for (const field of changed()) {
      const { section, key } = field.setting;
      (patch[section] ??= {})[key] = field.read();
    }
    if (Object.keys(patch).length === 0) {
      $('settings-status').textContent = 'Nothing has changed.';
      return;
    }
    try {
      await app.api.put('/api/config', patch);
      await load();
      $('settings-status').textContent = 'Saved.';
    } catch (error) {
      const errors = Object.entries(error.errors ?? {});
      const others = [];
      let first = null;
      for (const [name, text] of errors) {
        const field = fields.find((f) => dotted(f.setting) === name);
        if (!field) {
          others.push(`${name}: ${text}`);
          continue;
        }
        field.error.textContent = text;
        field.element.setAttribute('aria-invalid', 'true');
        first ??= field.element;
      }
      first?.focus();
      $('settings-status').textContent =
        errors.length === 0 ? error.message : `Not saved. ${others.join('; ') || 'See the marked settings.'}`;
    }
  });

  form.addEventListener('input', () => ($('settings-status').textContent = ''));
  $('settings-revert').addEventListener('click', () => {
    $('settings-status').textContent = '';
    void app.attempt(load);
  });

  app.on('screen', (screen) => {
    // Edits that are not saved yet are kept while the person looks elsewhere.
    if (screen === 'settings' && changed().length === 0) void app.attempt(load);
  });
  app.on('status', () => {
    if (app.screen === 'settings') lock();
  });
}
