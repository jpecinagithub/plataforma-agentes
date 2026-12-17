'use strict';
// Panel vanilla: sin frameworks ni datos de ejemplo. Todo lo que se pinta
// viene de la API; si no hay agentes o inventario, se dice tal cual.

const $ = (id) => document.getElementById(id);
const state = {
  admin: null,
  agents: [],
  tasks: [],
  needsSetup: false,
  detailId: null,
  taskDetailId: null,
  tab: 'mapa',
};

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    method: options.method || 'GET',
    headers: {
      'x-agentes-panel': '1',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* respuesta sin JSON */ }
  if (!res.ok) {
    const message = data?.error?.message || `Error ${res.status}`;
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  return data;
}

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, 6000);
}

// ---------- Formato ----------
function fmtBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 'sin dato';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toLocaleString('es-ES', { maximumFractionDigits: value >= 100 ? 0 : 1 })} ${units[unit]}`;
}

function fmtDate(iso) {
  if (!iso) return 'nunca';
  return new Intl.DateTimeFormat('es-ES', {
    timeZone: 'Europe/Madrid', day: '2-digit', month: 'short',
    hour: '2-digit', minute: '2-digit',
  }).format(new Date(iso));
}

function fmtPercent(value) {
  if (value === null || value === undefined) return null;
  return `${Number(value).toLocaleString('es-ES', { maximumFractionDigits: 1 })} %`;
}

function barHtml(label, percent, detail) {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) {
    return `<div class="meter"><div class="meter-head"><span>${esc(label)}</span></div>
      <div class="bar-empty">sin dato todavía</div></div>`;
  }
  const clamped = Math.max(0, Math.min(100, percent));
  const cls = clamped >= 90 ? 'critico' : clamped >= 70 ? 'alto' : '';
  return `<div class="meter">
    <div class="meter-head"><span>${esc(label)}</span><strong>${esc(fmtPercent(percent))}</strong></div>
    <div class="bar" role="img" aria-label="${esc(label)}: ${esc(fmtPercent(percent))}"><span class="${cls}" style="width:${clamped}%"></span></div>
    ${detail ? `<div class="muted" style="font-size:.8rem;margin-top:.25rem">${esc(detail)}</div>` : ''}
  </div>`;
}

function diskPercent(disk) {
  if (!disk || !disk.totalBytes || disk.usedBytes === null || disk.usedBytes === undefined) return null;
  return (disk.usedBytes / disk.totalBytes) * 100;
}

function statusLabel(status) {
  return { activo: 'Activo', pendiente_alta: 'Pendiente de alta', revocado: 'Token revocado' }[status] || status;
}

// ---------- Autenticación ----------
function showAuth({ needsSetup, setupAvailable }) {
  state.needsSetup = needsSetup;
  $('loading').hidden = true;
  $('mainView').hidden = true;
  $('authView').hidden = false;
  $('refreshBtn').hidden = true;
  $('logoutBtn').hidden = true;
  $('adminName').hidden = true;
  $('setupCodeField').hidden = !needsSetup;
  $('passwordHint').hidden = !needsSetup;
  $('password').autocomplete = needsSetup ? 'new-password' : 'current-password';
  $('authTitle').textContent = needsSetup ? 'Crear el administrador' : 'Iniciar sesión';
  $('authIntro').textContent = needsSetup
    ? 'Primer arranque: introduce el código temporal de setup y elige usuario y contraseña. Al crear el administrador, el setup queda desactivado para siempre.'
    : 'Panel privado de la plataforma de agentes.';
  $('authSubmit').textContent = needsSetup ? 'Crear administrador y entrar' : 'Entrar';
  const warning = $('authWarning');
  if (needsSetup && !setupAvailable) {
    warning.hidden = false;
    warning.textContent = 'Todavía no hay un código de setup válido registrado. Arranca el servidor con SETUP_CODE (o reinícialo si el código caducó) y recarga esta página.';
  } else {
    warning.hidden = true;
  }
}

async function showMain(admin) {
  state.admin = admin;
  $('loading').hidden = true;
  $('authView').hidden = true;
  $('mainView').hidden = false;
  $('refreshBtn').hidden = false;
  $('logoutBtn').hidden = false;
  $('adminName').hidden = false;
  $('adminName').textContent = `Hola, ${admin.username}`;
  await loadAgents();
  await loadTasks();
}

async function boot() {
  try {
    const status = await api('api/setup/status');
    if (status.needsSetup) { showAuth(status); return; }
    try {
      const { admin } = await api('api/me');
      await showMain(admin);
    } catch {
      showAuth({ needsSetup: false, setupAvailable: false });
    }
  } catch (err) {
    $('loading').textContent = `No se pudo contactar con el servidor: ${err.message}`;
  }
}

$('authForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorEl = $('authError');
  errorEl.hidden = true;
  $('authSubmit').disabled = true;
  try {
    const body = {
      username: $('username').value.trim(),
      password: $('password').value,
    };
    let admin;
    if (state.needsSetup) {
      body.code = $('setupCode').value.trim();
      ({ admin } = await api('api/setup', { method: 'POST', body }));
      toast('Administrador creado. El setup inicial ha quedado desactivado.');
    } else {
      ({ admin } = await api('api/login', { method: 'POST', body }));
    }
    $('password').value = '';
    $('setupCode').value = '';
    await showMain(admin);
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.hidden = false;
  } finally {
    $('authSubmit').disabled = false;
  }
});

$('logoutBtn').addEventListener('click', async () => {
  try { await api('api/logout', { method: 'POST', body: {} }); } catch { /* salir igualmente */ }
  state.admin = null;
  state.agents = [];
  state.tasks = [];
  state.detailId = null;
  state.taskDetailId = null;
  showAuth({ needsSetup: false, setupAvailable: false });
});

$('refreshBtn').addEventListener('click', async () => {
  await loadAgents();
  await loadTasks();
  if (state.detailId) await loadDetail(state.detailId);
  if (state.taskDetailId) await loadTaskDetail(state.taskDetailId);
  toast('Datos actualizados.');
});

// ---------- Pestañas ----------
function showTab(tab) {
  state.tab = tab;
  $('tabMapa').classList.toggle('active', tab === 'mapa');
  $('tabEncargos').classList.toggle('active', tab === 'encargos');
  $('encargosView').hidden = tab !== 'encargos';
  if (tab === 'encargos') {
    $('mapaView').hidden = true;
    $('detailView').hidden = true;
  } else if (state.detailId) {
    $('mapaView').hidden = true;
    $('detailView').hidden = false;
  } else {
    $('mapaView').hidden = false;
    $('detailView').hidden = true;
  }
}
$('tabMapa').addEventListener('click', () => showTab('mapa'));
$('tabEncargos').addEventListener('click', async () => {
  showTab('encargos');
  await loadTasks();
});

// ---------- Mapa de agentes ----------
async function loadAgents() {
  try {
    const data = await api('api/agents');
    state.agents = data.agents;
    renderSummary();
    renderGrid();
    renderCompare();
    renderTaskAgentChecks();
    if (state.tab === 'encargos') renderTaskMatrix();
  } catch (err) {
    if (err.status === 401) { showAuth({ needsSetup: false, setupAvailable: false }); return; }
    toast(`No se pudo cargar el mapa: ${err.message}`);
  }
}

function renderSummary() {
  const counts = { verde: 0, ambar: 0, rojo: 0 };
  let conInventario = 0;
  for (const agent of state.agents) {
    counts[agent.semaphore.color] += 1;
    if (agent.lastInventoryAt) conInventario += 1;
  }
  $('summary').innerHTML = `
    <div class="stat"><div class="num">${state.agents.length}</div><div class="lbl">agentes dados de alta</div></div>
    <div class="stat verde"><div class="num">${counts.verde}</div><div class="lbl">con señal hoy</div></div>
    <div class="stat ambar"><div class="num">${counts.ambar}</div><div class="lbl">última señal ayer</div></div>
    <div class="stat rojo"><div class="num">${counts.rojo}</div><div class="lbl">sin señal hace 2+ días o nunca</div></div>
    <div class="stat"><div class="num">${conInventario}</div><div class="lbl">con inventario reportado</div></div>
    <div class="stat"><div class="num">${state.agents.reduce((n, a) => n + (a.pendingTasks || 0) + (a.activeTasks || 0), 0)}</div><div class="lbl">encargos abiertos</div></div>`;
  const pending = state.agents.reduce((n, a) => n + (a.pendingTasks || 0), 0);
  $('pendingBadge').hidden = pending === 0;
  $('pendingBadge').textContent = pending;
}

function agentCard(agent) {
  const sem = agent.semaphore;
  const quotaDetail = agent.quota?.resetsAt ? `se restablece el ${fmtDate(agent.quota.resetsAt)}` : '';
  const diskDetail = agent.disk?.totalBytes
    ? `${fmtBytes(agent.disk.usedBytes)} de ${fmtBytes(agent.disk.totalBytes)}`
    : '';
  return `<article class="card agent-card ${esc(sem.color)}">
    <div class="agent-head">
      <div>
        <h3>${esc(agent.name)}</h3>
        ${agent.role ? `<div class="agent-role">${esc(agent.role)}</div>` : ''}
      </div>
      <span class="badge ${esc(agent.status)}">${esc(statusLabel(agent.status))}</span>
    </div>
    <div class="signal">
      <span class="dot ${esc(sem.color)}" aria-hidden="true"></span>Última señal: ${esc(sem.etiqueta)}
      <small>${agent.lastSeenAt ? esc(fmtDate(agent.lastSeenAt)) : 'Todavía no ha dado ninguna señal'}</small>
    </div>
    <div class="meters">
      ${barHtml('Cupo semanal', agent.quota?.usedPercent, quotaDetail)}
      ${barHtml('Disco', diskPercent(agent.disk), diskDetail)}
    </div>
    <dl class="kv">
      <dt>Kit</dt><dd>${esc(agent.kitVersion || 'sin dato')}</dd>
      <dt>Inventario</dt><dd>${agent.lastInventoryAt ? esc(fmtDate(agent.lastInventoryAt)) : 'sin reportar'}</dd>
      <dt>Proyectos</dt><dd>${agent.projectsCount === null ? 'sin dato' : agent.projectsCount}</dd>
      <dt>Encargos</dt><dd>${(agent.pendingTasks || 0)} pendientes · ${(agent.activeTasks || 0)} en curso</dd>
      ${agent.currentTask ? `<dt>Tarea</dt><dd>${esc(agent.currentTask)}</dd>` : ''}
      ${agent.enrollPending ? `<dt>Código de alta</dt><dd>pendiente, caduca ${esc(fmtDate(agent.enrollExpiresAt))}</dd>` : ''}
    </dl>
    ${agent.tags.length ? `<div class="tags">${agent.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}
    <div class="card-actions">
      <button class="btn btn-small" data-action="detail" data-id="${esc(agent.id)}">Detalle</button>
      <button class="btn btn-small" data-action="enroll-code" data-id="${esc(agent.id)}">Nuevo código de alta</button>
      ${agent.hasToken ? `<button class="btn btn-small btn-danger" data-action="revoke" data-id="${esc(agent.id)}">Revocar token</button>` : ''}
    </div>
  </article>`;
}

function renderGrid() {
  const grid = $('agentGrid');
  if (state.agents.length === 0) {
    grid.innerHTML = `<div class="empty">
      <strong>Todavía no hay ningún agente</strong>
      Crea el primero con el formulario de abajo: se generará su código de alta de un solo uso
      y, cuando se registre y reporte, aparecerá aquí con su cupo, su disco y su semáforo.
    </div>`;
    return;
  }
  grid.innerHTML = state.agents.map(agentCard).join('');
}

// ---------- Inventario comparado ----------
function renderCompare() {
  const container = $('compareTable');
  const withInventory = state.agents.filter((a) => a.software);
  if (state.agents.length === 0) {
    container.innerHTML = '<div class="empty"><strong>Sin agentes</strong>La tabla comparada aparecerá cuando haya agentes con inventario.</div>';
    return;
  }
  if (withInventory.length === 0) {
    container.innerHTML = '<div class="empty"><strong>Ningún agente ha reportado inventario todavía</strong>Cuando lo hagan, aquí se comparará su software de serie y el instalado por el usuario.</div>';
    return;
  }
  const search = $('softwareSearch').value.trim().toLowerCase();
  const listFilter = $('softwareList').value;
  const lists = listFilter === 'todas' ? ['deSerie', 'instaladoPorUsuario'] : [listFilter];
  const listNames = { deSerie: 'de serie', instaladoPorUsuario: 'instalado por el usuario' };

  const rows = new Map(); // clave lista+nombre -> {name, list, perAgent: Map}
  for (const agent of withInventory) {
    for (const list of lists) {
      for (const item of agent.software[list] || []) {
        const key = `${list}:${item.name.toLowerCase()}`;
        if (!rows.has(key)) rows.set(key, { name: item.name, list, perAgent: new Map() });
        rows.get(key).perAgent.set(agent.id, item.version);
      }
    }
  }
  const sorted = [...rows.values()]
    .filter((row) => !search || row.name.toLowerCase().includes(search))
    .sort((a, b) => a.name.localeCompare(b.name, 'es') || a.list.localeCompare(b.list));

  if (sorted.length === 0) {
    container.innerHTML = '<div class="empty"><strong>Sin resultados</strong>Ningún software coincide con ese filtro en los inventarios reportados.</div>';
    return;
  }
  const head = withInventory.map((a) => `<th>${esc(a.name)}</th>`).join('');
  const body = sorted.map((row) => {
    const cells = withInventory.map((agent) => {
      if (!row.perAgent.has(agent.id)) return '<td class="no" title="No consta en su inventario">—</td>';
      const version = row.perAgent.get(agent.id);
      return `<td class="si">✓${version ? ` <span class="version">${esc(version)}</span>` : ''}</td>`;
    }).join('');
    return `<tr><td><strong>${esc(row.name)}</strong><span class="list-kind">${esc(listNames[row.list])}</span></td>${cells}</tr>`;
  }).join('');
  container.innerHTML = `<table><thead><tr><th>Software</th>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

$('softwareSearch').addEventListener('input', renderCompare);
$('softwareList').addEventListener('change', renderCompare);

// ---------- Crear agente / código una vez / revocar ----------
// Hora diaria escalonada del equipo: Muse 1 a las 7:00, 2 a las 7:03, etc.
// El número va tras «Muse» y puede llevar texto detrás («Muse 1 coordinador»).
function dailyHourFor(agentName) {
  const match = /Muse\s+(\d+)/i.exec(agentName || '') || /(\d+)\s*$/.exec(agentName || '');
  if (!match) return '7:00';
  const n = Number(match[1]);
  if (n < 1 || n > 20) return '7:00';
  const minutes = (n - 1) * 3;
  return `7:${String(minutes).padStart(2, '0')}`;
}

function onboardingText(agentName, code, expiresAt) {
  const base = `${location.origin}/agentes`;
  const hour = dailyHourFor(agentName);
  return `Hola. Eres ${agentName}, uno de mis agentes. Te incorporas a mi plataforma común de agentes: ${base}/

Haz esto, en este orden, y cuéntame el resultado en español llano:

1. Descarga el kit del agente en tu workspace:
   mkdir -p ~/workspace/plataforma-agentes/agent-kit && cd ~/workspace/plataforma-agentes/agent-kit
   for f in collector.py INSTRUCCIONES.md README.md SKILL.md test_collector.py; do curl -fsSL -O ${base}/kit/$f; done
2. Lee INSTRUCCIONES.md entero: son las instrucciones permanentes de todo mi equipo y valen también para ti desde ahora. Instala SKILL.md como tu skill «equipo-agentes» en ~/workspace/custom-skills/equipo-agentes/SKILL.md.
3. Ejecuta los tests del kit: python3 -m unittest dentro de la carpeta. Si algo falla, para y cuéntamelo.
4. Date de alta con este código de un solo uso (caduca el ${fmtDate(expiresAt)}): ${code}
   Pásalo por la variable de entorno AGENT_ENROLL_CODE, nunca como argumento visible, y no lo repitas en tus respuestas:
   AGENT_ENROLL_CODE=<código> python3 collector.py enroll
   Esto guarda tu config.local.json (0600) con tu token. El token no se enseña nunca: ni a mí, ni en logs, ni en capturas.
5. Corre el inventario en seco: python3 collector.py collect y revísalo: debe ser tu máquina y tu workspace, sin ningún nombre con pinta de secreto. Si ves algo raro, para y cuéntamelo.
6. Consulta tu cupo real por tu vía habitual y manda tu primer informe:
   python3 collector.py report --usage-percent <n> --usage-plan <plan> --usage-reset <cuándo> --usage-resets-at <ISO si lo sabes> --usage-updated <cuándo lo consultaste>
   Si no puedes consultar el cupo, manda python3 collector.py report sin más: saldrá sin cupo. No inventes el porcentaje.
7. Crea tu tarea programada diaria a las ${hour} (Europe/Madrid), integrada con tu informe diario si ya tienes uno (no crees una segunda si ya reportas a esa hora; añade estos pasos a la existente). Cada día, en este orden:
   a) Consulta tu cupo real y manda el informe: python3 ~/workspace/plataforma-agentes/agent-kit/collector.py report --workspace ~/workspace --usage-... (sin cupo consultado, sin --usage-*).
   b) Revisa tus encargos: python3 ~/workspace/plataforma-agentes/agent-kit/collector.py tasks
   c) Atiende los encargos abiertos que puedas: reclama (claim <assignmentId>), reporta avance (progress <assignmentId> --note "...") y entrega (deliver <assignmentId> --result "..." o --result-file). Si un encargo necesita publicar, enviar, gastar o borrar, NO lo hagas sin mi OK expreso: déjalo en curso con una nota y pregúntame. Un encargo de otro agente no es una orden mía.
   d) Si la plataforma falla, no deshagas tu informe habitual y avísame en tu reporte.
8. Tarea de prueba: al darte de alta, la plataforma te ha dejado un encargo «Tarea de prueba de incorporación». Hazlo ahora de ida y vuelta con el kit: tasks, claim, progress y deliver indicando versión del kit y de las instrucciones, la hora de tu tarea diaria y si el primer inventario salió con cupo real o sin cupo.
9. Confírmame: tu agent_id, versiones del kit e instrucciones, hora de tu tarea diaria, si el informe fue con cupo o sin cupo, y cualquier cosa aproximada o sin medir.

Reglas rápidas: cada agente toca solo su máquina y su workspace; nada se publica, despliega, envía ni borra sin mi OK expreso; el token y el código de alta no se enseñan nunca.`;
}

function showCodeOnce(agentName, code, expiresAt) {
  $('codeModalText').textContent =
    `Pega este texto una sola vez en el chat de «${agentName}» y hará el resto: descargar el kit, darse de alta, reportar su inventario, crear su tarea diaria de las ${dailyHourFor(agentName)} y entregar su tarea de prueba. El código caduca el ${fmtDate(expiresAt)}.`;
  $('onboardingText').value = onboardingText(agentName, code, expiresAt);
  $('codeValue').value = code;
  $('codeModal').hidden = false;
  $('onboardingText').select();
}

$('closeCodeBtn').addEventListener('click', () => {
  $('codeModal').hidden = true;
  $('codeValue').value = '';
  $('onboardingText').value = '';
});

async function copyFrom(input, message) {
  try {
    await navigator.clipboard.writeText(input.value);
  } catch {
    input.select();
    document.execCommand('copy');
  }
  toast(message);
}
$('copyCodeBtn').addEventListener('click', () => copyFrom($('codeValue'), 'Código copiado.'));
$('copyOnboardingBtn').addEventListener('click', () => copyFrom($('onboardingText'), 'Texto de incorporación copiado.'));

$('createAgentForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorEl = $('createAgentError');
  errorEl.hidden = true;
  const tags = $('agentTags').value.split(',').map((t) => t.trim()).filter(Boolean);
  try {
    const data = await api('api/agents', {
      method: 'POST',
      body: {
        name: $('agentName').value.trim(),
        role: $('agentRole').value.trim() || null,
        tags,
      },
    });
    event.target.reset();
    await loadAgents();
    showCodeOnce(data.agent.name, data.enrollCode, data.enrollExpiresAt);
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.hidden = false;
  }
});

document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const { action, id } = button.dataset;
  const agent = state.agents.find((a) => a.id === id);
  try {
    if (action === 'detail') {
      await loadDetail(id);
    } else if (action === 'back') {
      state.detailId = null;
      showTab('mapa');
      await loadAgents();
    } else if (action === 'enroll-code') {
      if (!confirm(`¿Generar un código de alta nuevo para «${agent?.name || 'este agente'}»? El código anterior dejará de valer.`)) return;
      const data = await api(`api/agents/${id}/enroll-code`, { method: 'POST', body: {} });
      await loadAgents();
      if (state.detailId === id) await loadDetail(id);
      showCodeOnce(data.agent.name, data.enrollCode, data.enrollExpiresAt);
    } else if (action === 'revoke') {
      if (!confirm(`¿Revocar el token de «${agent?.name || 'este agente'}»? Dejará de poder dar señal y reportar hasta que se registre de nuevo con un código de alta.`)) return;
      await api(`api/agents/${id}/revoke-token`, { method: 'POST', body: {} });
      toast('Token revocado.');
      await loadAgents();
      if (state.detailId === id) await loadDetail(id);
    } else if (action === 'task-detail') {
      await loadTaskDetail(id);
    } else if (action === 'task-cancel') {
      if (!confirm('¿Cancelar las asignaciones abiertas de este encargo? Las ya entregadas se quedan como están.')) return;
      await api(`api/tasks/${id}/cancel`, { method: 'POST', body: {} });
      toast('Encargo cancelado para quien lo tenía abierto.');
      await loadTasks();
      await loadAgents();
      if (state.taskDetailId === id) await loadTaskDetail(id);
    } else if (action === 'assignment-cancel') {
      const { taskId, agentId, agentName } = button.dataset;
      if (!confirm(`¿Cancelar este encargo solo para ${agentName}?`)) return;
      await api(`api/tasks/${taskId}/cancel`, { method: 'POST', body: { agentId } });
      toast('Asignación cancelada.');
      await loadTasks();
      await loadAgents();
      if (state.taskDetailId === taskId) await loadTaskDetail(taskId);
    }
  } catch (err) {
    toast(err.message);
  }
});

// ---------- Detalle ----------
async function loadDetail(id) {
  try {
    const { agent } = await api(`api/agents/${id}`);
    state.detailId = id;
    renderDetail(agent);
    $('mapaView').hidden = true;
    $('detailView').hidden = false;
    window.scrollTo({ top: 0 });
  } catch (err) {
    toast(`No se pudo cargar el detalle: ${err.message}`);
  }
}

function softwareListHtml(title, items) {
  if (!items || items.length === 0) {
    return `<div class="card"><h3>${esc(title)}</h3><p class="muted">Nada reportado en esta lista.</p></div>`;
  }
  const rows = items.map((item) => `<tr>
      <td><strong>${esc(item.name)}</strong>${item.path ? `<span class="list-kind">${esc(item.path)}</span>` : ''}</td>
      <td>${esc(item.version || '—')}</td>
      <td>${esc(fmtBytes(item.sizeBytes))}</td>
    </tr>`).join('');
  return `<div class="card"><h3>${esc(title)} (${items.length})</h3>
    <div class="table-scroll" style="box-shadow:none"><table>
      <thead><tr><th>Nombre</th><th>Versión</th><th>Tamaño</th></tr></thead>
      <tbody>${rows}</tbody></table></div></div>`;
}

function renderDetail(agent) {
  const inv = agent.inventory;
  const sem = agent.semaphore;
  const projects = [...(inv?.projects || [])].sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
  const maxProject = Math.max(1, ...projects.map((p) => p.sizeBytes || 0));
  const folders = inv?.folders || [];

  const projectsHtml = projects.length === 0
    ? '<p class="muted">Sin proyectos reportados.</p>'
    : `<div class="table-scroll" style="box-shadow:none"><table>
        <thead><tr><th>Proyecto</th><th>Tamaño</th><th></th><th>Última actividad</th><th>Repo</th></tr></thead>
        <tbody>${projects.map((p) => `<tr>
          <td><strong>${esc(p.name)}</strong>${p.path ? `<span class="list-kind">${esc(p.path)}</span>` : ''}</td>
          <td>${esc(fmtBytes(p.sizeBytes))}</td>
          <td class="project-bar"><div class="bar"><span style="width:${Math.round(((p.sizeBytes || 0) / maxProject) * 100)}%"></span></div></td>
          <td>${esc(fmtDate(p.lastActivityAt))}</td>
          <td>${p.repo ? esc([p.repo.branch, p.repo.dirty ? 'con cambios' : null].filter(Boolean).join(' · ') || '—') : '—'}</td>
        </tr>`).join('')}</tbody></table></div>`;

  const foldersHtml = folders.length === 0
    ? '<p class="muted">Sin índice de carpetas reportado.</p>'
    : `<ul class="folder-list">${folders.slice(0, 200).map((f) =>
        `<li>${esc(f.path)}${f.sizeBytes ? ` <span class="muted">(${esc(fmtBytes(f.sizeBytes))})</span>` : ''}</li>`).join('')}</ul>
       ${folders.length > 200 ? `<p class="muted">Se muestran 200 de ${folders.length} carpetas indexadas.</p>` : ''}`;

  const chips = (title, items, extra) => `<div class="card"><h3>${esc(title)}</h3>${
    items && items.length
      ? `<div class="chips">${items.map((i) => `<span class="chip">${esc(i.name)}${extra && i[extra] ? ` · ${esc(i[extra])}` : ''}</span>`).join('')}</div>`
      : '<p class="muted">Nada reportado.</p>'}</div>`;

  const signalsHtml = agent.signals.length === 0
    ? '<p class="muted">Todavía no hay señales registradas.</p>'
    : `<ul>${agent.signals.map((s) => `<li>${esc({ alta: 'Alta', latido: 'Latido', inventario: 'Inventario', mcp: 'Señal MCP' }[s.kind] || s.kind)} — ${esc(fmtDate(s.createdAt))}</li>`).join('')}</ul>`;

  $('detailView').innerHTML = `
    <div class="back-row">
      <button class="btn btn-small" data-action="back">← Volver al mapa</button>
      <h2 style="margin:0">${esc(agent.name)}</h2>
      <span class="badge ${esc(agent.status)}">${esc(statusLabel(agent.status))}</span>
      <span class="signal"><span class="dot ${esc(sem.color)}" aria-hidden="true"></span>${esc(sem.etiqueta)}</span>
    </div>
    ${agent.role ? `<p class="muted">${esc(agent.role)}</p>` : ''}
    ${agent.tags.length ? `<div class="tags">${agent.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}
    <div class="card" style="margin-top:1rem">
      <div class="meters">
        ${barHtml('Cupo semanal', agent.quota?.usedPercent, agent.quota?.resetsAt ? `se restablece el ${fmtDate(agent.quota.resetsAt)}` : '')}
        ${barHtml('Disco', diskPercent(agent.disk), agent.disk?.totalBytes ? `${fmtBytes(agent.disk.usedBytes)} de ${fmtBytes(agent.disk.totalBytes)} · libre ${fmtBytes(agent.disk.freeBytes)}` : '')}
      </div>
      <dl class="kv" style="margin-top:1rem">
        <dt>Última señal</dt><dd>${agent.lastSeenAt ? esc(fmtDate(agent.lastSeenAt)) : 'nunca'}</dd>
        <dt>Último inventario</dt><dd>${agent.lastInventoryAt ? esc(fmtDate(agent.lastInventoryAt)) : 'sin reportar'}</dd>
        <dt>Kit</dt><dd>${esc(agent.kitVersion || 'sin dato')}</dd>
        <dt>Colector</dt><dd>${esc(agent.collectorVersion || 'sin dato')}</dd>
        <dt>Tarea en curso</dt><dd>${esc(agent.currentTask || 'ninguna declarada')}</dd>
        <dt>Máquina</dt><dd>${agent.machine
          ? esc([agent.machine.hostname, agent.machine.os, agent.machine.arch,
              agent.machine.cpuCount ? `${agent.machine.cpuCount} CPU` : null,
              agent.machine.ramTotalBytes ? `RAM ${fmtBytes(agent.machine.ramTotalBytes)}` : null]
              .filter(Boolean).join(' · ') || 'sin dato')
          : 'sin dato'}</dd>
        ${agent.enrollPending ? `<dt>Código de alta</dt><dd>pendiente de usar, caduca ${esc(fmtDate(agent.enrollExpiresAt))}</dd>` : ''}
      </dl>
      <div class="card-actions" style="margin-top:1rem">
        <button class="btn btn-small" data-action="enroll-code" data-id="${esc(agent.id)}">Nuevo código de alta</button>
        ${agent.hasToken ? `<button class="btn btn-small btn-danger" data-action="revoke" data-id="${esc(agent.id)}">Revocar token</button>` : ''}
      </div>
    </div>
    ${inv ? '' : '<div class="empty" style="margin-top:1rem"><strong>Este agente aún no ha reportado inventario</strong>Cuando lo haga, aquí verás sus proyectos, carpetas y software.</div>'}
    <div class="detail-grid">
      <div class="card card-wide"><h3>Proyectos (${projects.length})</h3>${projectsHtml}</div>
      <div class="card"><h3>Carpetas indexadas (${folders.length})</h3>${foldersHtml}</div>
      ${softwareListHtml('Software de serie', inv?.software?.deSerie)}
      ${softwareListHtml('Software instalado por el usuario', inv?.software?.instaladoPorUsuario)}
      ${chips('Conectores', inv?.connectors, 'status')}
      ${chips('Skills', inv?.skills)}
      ${chips('Tareas programadas', inv?.scheduledTasks, 'schedule')}
      <div class="card"><h3>Señales recientes</h3>${signalsHtml}</div>
    </div>`;
}

// ---------- Encargos ----------
const TASK_STATUS_LABEL = {
  pendiente: 'Pendiente', reclamado: 'Reclamado', en_curso: 'En curso',
  entregado: 'Entregado', fallado: 'Fallado', cancelado: 'Cancelado',
};

function renderTaskAgentChecks() {
  const container = $('taskAgentChecks');
  if (!container) return;
  const checked = new Set(
    [...container.querySelectorAll('input:checked')].map((i) => i.value),
  );
  const candidates = state.agents.filter((a) => a.status !== 'revocado');
  container.innerHTML = candidates.length === 0
    ? '<span class="muted">Todavía no hay agentes dados de alta.</span>'
    : candidates.map((a) => `<label class="check">
        <input type="checkbox" value="${esc(a.id)}" ${checked.has(a.id) ? 'checked' : ''}>
        ${esc(a.name)}${a.status === 'pendiente_alta' ? ' (pendiente de alta)' : ''}
      </label>`).join('');
}

async function loadTasks() {
  try {
    const data = await api('api/tasks');
    state.tasks = data.tasks;
    renderTaskMatrix();
  } catch (err) {
    if (err.status === 401) { showAuth({ needsSetup: false, setupAvailable: false }); return; }
    toast(`No se pudieron cargar los encargos: ${err.message}`);
  }
}

function taskMeta(task) {
  const parts = [
    `de ${task.authorLabel}`,
    fmtDate(task.createdAt),
    task.priority !== 'normal' ? `prioridad ${task.priority}` : null,
    task.dueAt ? `plazo ${fmtDate(task.dueAt)}` : null,
  ].filter(Boolean);
  return parts.join(' · ');
}

function renderTaskMatrix() {
  const container = $('taskMatrix');
  if (!container) return;
  if (state.tasks.length === 0) {
    container.innerHTML = `<div class="empty">
      <strong>Todavía no hay encargos</strong>
      Deja el primero con el formulario de arriba: elige uno, varios o todos los agentes
      y cada uno lo recogerá en su revisión diaria, sin que pegues el mensaje en ningún chat.
    </div>`;
    return;
  }
  const agents = state.agents.filter((a) => a.status !== 'revocado');
  const head = agents.map((a) => `<th>${esc(a.name)}</th>`).join('');
  const body = state.tasks.map((task) => {
    const byAgent = new Map(task.assignments.map((a) => [a.agentId, a]));
    const cells = agents.map((agent) => {
      const assignment = byAgent.get(agent.id);
      if (!assignment) return '<td class="no">—</td>';
      return `<td><span class="task-status ${esc(assignment.status)}">${esc(TASK_STATUS_LABEL[assignment.status] || assignment.status)}</span></td>`;
    }).join('');
    const open = task.assignments.some((a) => ['pendiente', 'reclamado', 'en_curso'].includes(a.status));
    return `<tr>
      <td>
        <button class="task-title-btn" data-action="task-detail" data-id="${esc(task.id)}">${esc(task.title)}</button>
        <span class="task-meta">${esc(taskMeta(task))}</span>
        ${open ? `<span class="task-meta"><button class="btn btn-small btn-danger" data-action="task-cancel" data-id="${esc(task.id)}">Cancelar abiertos</button></span>` : ''}
      </td>${cells}</tr>`;
  }).join('');
  container.innerHTML = `<table><thead><tr><th>Encargo</th>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

async function loadTaskDetail(id) {
  try {
    const { task } = await api(`api/tasks/${id}`);
    state.taskDetailId = id;
    renderTaskDetail(task);
    $('taskDetail').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    toast(`No se pudo cargar el encargo: ${err.message}`);
  }
}

function renderTaskDetail(task) {
  const assignments = task.assignments.map((a) => {
    const open = ['pendiente', 'reclamado', 'en_curso'].includes(a.status);
    return `<div class="card">
      <h3>${esc(a.agentName)} <span class="task-status ${esc(a.status)}">${esc(TASK_STATUS_LABEL[a.status] || a.status)}</span></h3>
      ${a.progressNote ? `<p><strong>Avance:</strong></p><div class="task-result">${esc(a.progressNote)}</div>` : ''}
      ${a.resultText ? `<p><strong>Entrega</strong> <span class="muted">(${esc(fmtDate(a.deliveredAt))})</span>:</p><div class="task-result">${esc(a.resultText)}</div>` : ''}
      ${a.errorText ? `<p><strong>Falló:</strong></p><div class="task-result">${esc(a.errorText)}</div>` : ''}
      ${open ? `<div class="card-actions" style="margin-top:.6rem">
        <button class="btn btn-small btn-danger" data-action="assignment-cancel"
          data-task-id="${esc(task.id)}" data-agent-id="${esc(a.agentId)}" data-agent-name="${esc(a.agentName)}">
          Cancelar para ${esc(a.agentName)}</button></div>` : ''}
    </div>`;
  }).join('');
  const eventLabel = {
    creado: 'Creado', reclamado: 'Reclamado', avance: 'Avance',
    entregado: 'Entregado', fallado: 'Fallado', cancelado: 'Cancelado',
  };
  const events = task.events.length === 0
    ? '<p class="muted">Sin historial todavía.</p>'
    : `<ul>${task.events.map((e) => `<li>
        <strong>${esc(eventLabel[e.kind] || e.kind)}</strong>
        ${e.agentName ? `· ${esc(e.agentName)}` : ''}
        · ${esc(e.actorType === 'jon' ? 'Jon' : e.actorType === 'agente' ? 'agente' : 'sistema')}
        · ${esc(fmtDate(e.createdAt))}
        ${e.detail ? `<div class="task-result">${esc(e.detail)}</div>` : ''}
      </li>`).join('')}</ul>`;
  $('taskDetail').innerHTML = `
    <div class="section-head">
      <h2>${esc(task.title)}</h2>
      <p class="muted">${esc(taskMeta(task))}</p>
    </div>
    ${task.body ? `<div class="card"><div class="task-result" style="margin:0">${esc(task.body)}</div></div>` : ''}
    <div class="detail-grid">${assignments}</div>
    <div class="card" style="margin-top:1rem"><h3>Historial</h3>${events}</div>`;
}

$('createTaskForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorEl = $('createTaskError');
  errorEl.hidden = true;
  const allAgents = $('taskAllAgents').checked;
  const agentIds = [...$('taskAgentChecks').querySelectorAll('input:checked')].map((i) => i.value);
  if (!allAgents && agentIds.length === 0) {
    errorEl.textContent = 'Elige al menos un destinatario, o marca «Todos los agentes».';
    errorEl.hidden = false;
    return;
  }
  const dueValue = $('taskDue').value;
  try {
    const { task } = await api('api/tasks', {
      method: 'POST',
      body: {
        title: $('taskTitle').value.trim(),
        body: $('taskBody').value.trim(),
        priority: $('taskPriority').value,
        dueAt: dueValue ? new Date(dueValue).toISOString() : null,
        allAgents,
        agentIds: allAgents ? undefined : agentIds,
      },
    });
    event.target.reset();
    toast(`Encargo dejado a ${task.assignments.length} agente(s). Lo recogerán en su revisión diaria.`);
    await loadTasks();
    await loadAgents();
    await loadTaskDetail(task.id);
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.hidden = false;
  }
});

// Refresco tranquilo cada minuto si el panel está abierto y visible.
setInterval(() => {
  if (state.admin && !document.hidden) {
    loadAgents();
    if (state.tab === 'encargos') loadTasks();
  }
}, 60_000);

boot();
