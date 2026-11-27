const $ = (selector) => document.querySelector(selector);
const TOKEN_KEY = 'rlh.token';
const SYSTEM_KEY = 'rlh.system';

/** Accept ?token=… once (phone on mobile data), then scrub it from the URL bar. */
function tokenFromUrl() {
  let url;
  try {
    url = new URL(location.href);
  } catch {
    return '';
  }
  const token = url.searchParams.get('token');
  if (!token) return '';
  url.searchParams.delete('token');
  try {
    history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    /* history is unavailable on some in-app browsers */
  }
  return token;
}

const state = {
  token: tokenFromUrl() || localStorage.getItem(TOKEN_KEY) || '',
  status: null,
  ports: [],
  events: [],
  editing: null,
  showSystem: localStorage.getItem(SYSTEM_KEY) === '1',
  filter: '',
  reveal: false,
  loading: false,
  logKey: '',
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);
}

async function api(path, options = {}) {
  const headers = { 'x-auth-token': state.token, ...(options.headers || {}) };
  if (options.body) headers['content-type'] = 'application/json';
  const res = await fetch(path, { ...options, headers });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* empty body */
  }
  if (res.status === 401) {
    showLogin('That token was rejected.');
    const error = new Error('unauthorized');
    error.code = 401;
    throw error;
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer = null;
function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function showLogin(message) {
  $('#login').classList.remove('hidden');
  $('#login-error').textContent = message || '';
  $('#login-token').focus();
}

function hideLogin() {
  $('#login').classList.add('hidden');
}

async function refresh() {
  if (!state.token || state.loading) return;
  state.loading = true;
  try {
    const [status, ports, events] = await Promise.all([
      api('/api/status'),
      api('/api/ports'),
      api('/api/events'),
    ]);
    state.status = status;
    state.ports = ports.ports || [];
    state.events = events.events || [];
    hideLogin();
    render();
  } catch (error) {
    if (error.code !== 401) {
      const pill = $('#client-pill');
      pill.classList.remove('online');
      pill.classList.add('offline');
      $('#client-text').textContent = 'server unreachable';
    }
  } finally {
    state.loading = false;
  }
}

function listenerFor(port) {
  const clients = state.status?.clients || [];
  for (const client of clients) {
    const info = client.status?.listeners?.[String(port)];
    if (info) return info;
  }
  return null;
}

function render() {
  renderHeader();
  renderRoutes();
  renderPorts();
  renderSetup();
  renderLog();
}

function renderHeader() {
  const clients = state.status?.clients || [];
  const online = clients.length > 0;
  const pill = $('#client-pill');
  pill.classList.toggle('online', online);
  pill.classList.toggle('offline', !online);
  $('#client-text').textContent = online
    ? clients.length === 1
      ? `${clients[0].name} · ${clients[0].channels} open · ${(clients[0].transport || 'tcp').toUpperCase()}`
      : `${clients.length} phones connected`
    : 'no phone connected';
  $('#disconnect-btn').classList.toggle('hidden', !online);
  $('#footer-host').textContent = state.status
    ? `${state.status.server.name} · ${state.status.server.lanIp}:${state.status.server.tunnelPort}`
    : '';

  const androidInput = $('#add-android');
  if (androidInput && !androidInput.value) {
    androidInput.placeholder = String(state.status?.nextAndroidPort || 1101);
  }
}

function routeRow(route) {
  const info = listenerFor(route.android);
  const lowPort = route.android < 1024;
  let statusClass = 'wait';
  let statusText = lowPort
    ? 'needs 1024+ on Android'
    : 'waiting for phone';
  if (lowPort) statusClass = 'error';
  if ((state.status?.clients || []).length > 0) {
    if (!info) {
      statusText = 'applying…';
    } else if (info.ok) {
      statusClass = 'ok';
      statusText = 'listening';
    } else {
      statusClass = 'error';
      statusText = info.error || 'bind failed';
    }
  }

  return `<div class="route">
    <div class="route-main">
      <span class="port-chip">${route.android}</span>
      <span class="route-arrow">→</span>
      <span class="target" title="${esc(route.host)}:${route.target}">${esc(route.host)}:${route.target}</span>
      ${route.name ? `<span class="route-name" title="${esc(route.name)}">${esc(route.name)}</span>` : ''}
    </div>
    <div class="route-side">
      <span class="status-dot ${statusClass}"></span>
      <span class="status-text ${statusClass === 'error' ? 'error' : ''}" title="${esc(statusText)}">${esc(statusText)}</span>
      <button class="icon-btn" data-edit="${route.android}" type="button">Edit</button>
      <button class="icon-btn danger" data-del="${route.android}" type="button" title="Remove">✕</button>
    </div>
  </div>`;
}

function editRow(route, editing) {
  return `<form class="edit-form" data-edit-form="${route.android}" autocomplete="off">
    <div class="field grow">
      <label>Target host</label>
      <input name="host" value="${esc(editing.host)}" spellcheck="false">
    </div>
    <div class="field">
      <label>Port</label>
      <input name="target" type="number" min="1" max="65535" value="${editing.target}" required>
    </div>
    <div class="field grow">
      <label>Label</label>
      <input name="name" value="${esc(editing.name)}" maxlength="60">
    </div>
    <div class="edit-actions">
      <button class="btn primary small" type="submit">Save</button>
      <button class="btn ghost small" type="button" data-cancel>Cancel</button>
    </div>
  </form>`;
}

function renderRoutes(force = false) {
  if (state.editing && !force) return;
  const routes = state.status?.routes || [];
  $('#route-count').textContent = `${routes.length} route${routes.length === 1 ? '' : 's'}`;
  const wrap = $('#routes');
  if (routes.length === 0) {
    wrap.innerHTML = '<div class="empty">No routes yet. Add one below, or expose a detected port on the right.</div>';
    return;
  }
  wrap.innerHTML = routes
    .map((route) =>
      state.editing && state.editing.android === route.android
        ? editRow(route, state.editing)
        : routeRow(route),
    )
    .join('');
}

function renderPorts() {
  const filter = state.filter.trim().toLowerCase();
  const list = state.ports.filter((entry) => {
    if (!state.showSystem && entry.system) return false;
    if (!filter) return true;
    return String(entry.port).includes(filter) || entry.process.toLowerCase().includes(filter);
  });

  const wrap = $('#ports');
  if (list.length === 0) {
    wrap.innerHTML = '<div class="empty">No matching listening ports.</div>';
    return;
  }

  wrap.innerHTML = list
    .map(
      (entry) => `<div class="port-row">
        <span class="port-num">${entry.port}</span>
        <span class="port-proc">${esc(entry.process)}${entry.system ? '<span class="sys">system</span>' : ''}</span>
        <button class="btn small ghost port-add" data-expose="${entry.port}" data-proc="${esc(entry.process)}" type="button">Expose</button>
      </div>`,
    )
    .join('');
}

function setupBase() {
  const server = state.status?.server;
  if (!server) return null;
  const pageHost = location.hostname;
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(pageHost);
  const base = loopback ? `http://${server.lanIp}:${server.httpPort}` : location.origin;
  return { server, base, loopback };
}

function renderSetup() {
  const info = setupBase();
  if (!info) return;
  const { server, base, loopback } = info;
  const token = encodeURIComponent(state.token);
  const host = loopback ? server.lanIp : location.hostname;
  const install = `curl -fsSL "${base}/install.sh?token=${token}" | bash`;
  const download = `curl -fsSL "${base}/client.py" -o rlh-client.py`;
  // Through the Cloudflare tunnel the TCP port is unreachable: use the WSS URL.
  const manual =
    location.protocol === 'https:'
      ? `${download}\npython rlh-client.py --url "wss://${location.host}/tunnel?token=${token}"`
      : `${download}\npython rlh-client.py --host ${host} --port ${server.tunnelPort} --token ${state.token}`;

  $('#install-cmd').textContent = install;
  $('#manual-cmd').textContent = manual;

  const cloudflareCommand = $('#cloudflare-cmd');
  if (cloudflareCommand) {
    const publicUrl = server.publicUrl;
    if (publicUrl) {
      const ws = `wss://${publicUrl.replace(/^https?:\/\//, '')}/tunnel?token=${token}`;
      cloudflareCommand.textContent = `rlh --url "${ws}"`;
      const hint = $('#cloudflare-state');
      if (hint) hint.textContent = `Public: ${publicUrl}`;
    } else {
      cloudflareCommand.textContent = 'start-cloudflare.cmd';
    }
  }

  $('#setup-state').textContent = loopback
    ? 'open this page via your LAN IP for the phone commands'
    : server.name;
}

function formatTime(timestamp) {
  const date = new Date(timestamp);
  return date.toTimeString().slice(0, 8);
}

function renderLog() {
  const list = state.events.slice(-120);
  const key = list.length ? `${list[0].t}:${list[list.length - 1].t}:${list.length}` : 'empty';
  if (key === state.logKey) return;
  state.logKey = key;
  const el = $('#log');
  const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
  el.innerHTML = list
    .map(
      (entry) =>
        `<li class="${esc(entry.level)}"><time>${formatTime(entry.t)}</time><span>${esc(entry.text)}</span></li>`,
    )
    .join('');
  if (atBottom) el.scrollTop = el.scrollHeight;
}

function startEdit(port) {
  const route = state.status?.routes?.find((item) => item.android === port);
  if (!route) return;
  state.editing = { ...route };
  renderRoutes(true);
  const input = $('.edit-form input[name="host"]');
  if (input) input.focus();
}

async function saveEdit(form) {
  const android = Number(form.dataset.editForm);
  const data = new FormData(form);
  const body = {
    host: String(data.get('host') || '').trim(),
    target: Number(data.get('target')),
    name: String(data.get('name') || '').trim(),
  };
  try {
    await api(`/api/routes/${android}`, { method: 'PATCH', body: JSON.stringify(body) });
    state.editing = null;
    toast('Route updated');
    await refresh();
    renderRoutes(true);
  } catch (error) {
    toast(error.message, true);
  }
}

async function removeRoute(port) {
  if (!window.confirm(`Remove Android port ${port}?`)) return;
  try {
    await api(`/api/routes/${port}`, { method: 'DELETE' });
    toast(`Removed Android port ${port}`);
    await refresh();
    renderRoutes(true);
  } catch (error) {
    toast(error.message, true);
  }
}

function bindEvents() {
  $('#login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const value = $('#login-token').value.trim();
    if (!value) return;
    state.token = value;
    try {
      await api('/api/status');
      localStorage.setItem(TOKEN_KEY, value);
      $('#login-token').value = '';
      hideLogin();
      await refresh();
    } catch (error) {
      if (error.code === 401) {
        localStorage.removeItem(TOKEN_KEY);
        state.token = '';
        $('#login-error').textContent = 'That token was rejected.';
      } else {
        $('#login-error').textContent = error.message;
      }
    }
  });

  $('#routes').addEventListener('click', (event) => {
    const edit = event.target.closest('[data-edit]');
    if (edit) {
      startEdit(Number(edit.dataset.edit));
      return;
    }
    const remove = event.target.closest('[data-del]');
    if (remove) {
      removeRoute(Number(remove.dataset.del));
      return;
    }
    if (event.target.closest('[data-cancel]')) {
      state.editing = null;
      renderRoutes(true);
    }
  });

  $('#routes').addEventListener('submit', (event) => {
    if (!event.target.matches('[data-edit-form]')) return;
    event.preventDefault();
    saveEdit(event.target);
  });

  $('#add-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.target;
    const data = new FormData(form);
    const body = {
      android: Number(data.get('android')),
      host: String(data.get('host') || '').trim(),
      target: Number(data.get('target')),
      name: String(data.get('name') || '').trim(),
    };
    try {
      const result = await api('/api/routes', { method: 'POST', body: JSON.stringify(body) });
      form.reset();
      form.elements.host.value = '127.0.0.1';
      toast(`Android ${result.route.android} → ${result.route.host}:${result.route.target}`);
      await refresh();
    } catch (error) {
      toast(error.message, true);
    }
  });

  $('#ports').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-expose]');
    if (!button) return;
    button.disabled = true;
    const target = Number(button.dataset.expose);
    try {
      const result = await api('/api/routes/auto', {
        method: 'POST',
        body: JSON.stringify({ target, host: '127.0.0.1', name: button.dataset.proc }),
      });
      toast(`Android ${result.route.android} → localhost:${target}`);
      await refresh();
    } catch (error) {
      button.disabled = false;
      toast(error.message, true);
    }
  });

  $('#mirror-btn').addEventListener('click', async () => {
    try {
      const result = await api('/api/routes/mirror', {
        method: 'POST',
        body: JSON.stringify({ from: 1101, to: 1110 }),
      });
      toast(result.added ? `Added ${result.added} mirror routes` : 'Nothing to add');
      await refresh();
    } catch (error) {
      toast(error.message, true);
    }
  });

  $('#port-filter').addEventListener('input', (event) => {
    state.filter = event.target.value;
    renderPorts();
  });

  $('#show-system').addEventListener('change', (event) => {
    state.showSystem = event.target.checked;
    localStorage.setItem(SYSTEM_KEY, state.showSystem ? '1' : '0');
    renderPorts();
  });

  $('#reveal-token').addEventListener('click', () => {
    state.reveal = !state.reveal;
    $('#token-chip').textContent = state.reveal ? state.token : '••••••••';
    $('#reveal-token').textContent = state.reveal ? 'hide' : 'reveal';
  });

  $('#disconnect-btn').addEventListener('click', async () => {
    const clients = state.status?.clients || [];
    if (clients.length === 0) return;
    if (!window.confirm(`Disconnect ${clients.length} phone${clients.length === 1 ? '' : 's'}? They will reconnect automatically.`)) return;
    for (const client of clients) {
      try {
        await api(`/api/clients/${client.id}/disconnect`, { method: 'POST' });
      } catch {
        /* already gone */
      }
    }
    toast('Disconnected');
    await refresh();
  });

  $('#copy-cmd').addEventListener('click', () => {
    copyText($('#install-cmd').textContent, 'Installer command copied');
  });
  $('#copy-manual').addEventListener('click', () => {
    copyText($('#manual-cmd').textContent, 'Manual command copied');
  });
  $('#copy-cloudflare')?.addEventListener('click', () => {
    copyText($('#cloudflare-cmd').textContent, 'Cloudflare command copied');
  });
  document.querySelectorAll('[data-copy]').forEach((button) => {
    button.addEventListener('click', () => copyText(button.dataset.copy, 'Copied'));
  });

  $('#clear-log').addEventListener('click', async () => {
    try {
      await api('/api/events/clear', { method: 'POST' });
      state.events = [];
      state.logKey = '';
      renderLog();
    } catch (error) {
      toast(error.message, true);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
}

async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message || 'Copied');
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
    toast(message || 'Copied');
  }
}

function boot() {
  if (state.showSystem) $('#show-system').checked = true;
  bindEvents();
  if (!state.token) {
    showLogin();
    return;
  }
  if (localStorage.getItem(TOKEN_KEY) !== state.token) {
    try {
      localStorage.setItem(TOKEN_KEY, state.token);
    } catch {
      /* private mode */
    }
  }
  refresh();
  // Stop polling a background tab; visibilitychange refreshes on return.
  setInterval(() => {
    if (!document.hidden) refresh();
  }, 2000);
}

boot();
