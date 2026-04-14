/**
 * DockerLens — Lightweight Docker Management Dashboard
 */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

// ─── State ───

const state = {
    containers: [],
    images: [],
    volumes: [],
    networks: [],
    overview: null,
    currentView: 'dashboard',
    containerStats: {},   // id -> latest stats
    logWs: null,
    execWs: null,
    execTerm: null,
    execFit: null,
    statsIntervals: {},
    autoRefresh: null,
};

// ─── Init ───

document.addEventListener('DOMContentLoaded', () => {
    refreshAll();
    // Auto-refresh every 10s
    state.autoRefresh = setInterval(() => {
        if (state.currentView === 'dashboard') refreshAll();
    }, 10000);
});

// ─── Navigation ───

function switchView(view) {
    state.currentView = view;
    $$('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.view === view));
    $$('.view').forEach(v => v.classList.toggle('active', v.id === `view-${view}`));

    if (view === 'containers') loadContainers();
    else if (view === 'images') loadImages();
    else if (view === 'volumes') loadVolumes();
    else if (view === 'networks') loadNetworks();
    else if (view === 'dashboard') refreshAll();
}

// ─── API Helpers ───

async function api(path, opts = {}) {
    try {
        const resp = await fetch(path, opts);
        const data = await resp.json();
        if (data.error) {
            console.error(`API error (${path}):`, data.error);
            return null;
        }
        return data;
    } catch (e) {
        console.error(`API fetch error (${path}):`, e);
        return null;
    }
}

function esc(str) {
    if (!str) return '';
    const d = document.createElement('div');
    d.textContent = String(str);
    return d.innerHTML;
}

function formatBytes(bytes) {
    if (!bytes || bytes === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return (bytes / Math.pow(1024, i)).toFixed(i > 0 ? 1 : 0) + ' ' + units[i];
}

function timeAgo(dateStr) {
    if (!dateStr) return '';
    const d = new Date(dateStr);
    const now = new Date();
    const secs = Math.floor((now - d) / 1000);
    if (secs < 60) return 'just now';
    if (secs < 3600) return Math.floor(secs / 60) + 'm ago';
    if (secs < 86400) return Math.floor(secs / 3600) + 'h ago';
    if (secs < 604800) return Math.floor(secs / 86400) + 'd ago';
    return d.toLocaleDateString();
}

// ─── Overview / Dashboard ───

async function refreshAll() {
    const [overview, containers] = await Promise.all([
        api('/api/overview'),
        api('/api/containers?all=true'),
    ]);

    if (overview) {
        state.overview = overview;
        $('#stat-containers').textContent = overview.containers.total;
        $('#stat-running').textContent = overview.containers.running;
        $('#stat-stopped').textContent = overview.containers.stopped;
        $('#stat-images').textContent = overview.images.total;
        $('#stat-volumes').textContent = overview.volumes.total;
        $('#stat-networks').textContent = overview.networks.total;

        $('#badge-containers').textContent = overview.containers.total;
        $('#badge-images').textContent = overview.images.total;
        $('#badge-volumes').textContent = overview.volumes.total;
        $('#badge-networks').textContent = overview.networks.total;

        if (overview.docker_available === false) {
            $('#docker-info').innerHTML = '<span style="color:var(--red);">Docker: Not Connected</span>';
            $('#dashboard-containers').innerHTML = `
                <div class="empty-state" style="grid-column: 1 / -1;">
                    <div class="empty-icon">🐳</div>
                    <p style="font-size: 16px; margin-bottom: 8px;">Cannot connect to Docker</p>
                    <p style="font-size: 13px;">Make sure Docker Desktop is running, or specify socket path:</p>
                    <code style="display: block; margin-top: 8px; padding: 8px 16px; background: var(--bg-card); border-radius: 6px; font-size: 12px; color: var(--cyan);">
                        dockerlens --docker-host unix:///var/run/docker.sock
                    </code>
                </div>`;
            return;
        }

        $('#docker-info').textContent = `Docker Engine: v${overview.docker_version}`;
    }

    if (containers) {
        state.containers = containers;
        renderDashboardContainers(containers.filter(c => c.status === 'running'));
    }
}

function renderDashboardContainers(running) {
    const grid = $('#dashboard-containers');
    if (running.length === 0) {
        grid.innerHTML = `
            <div class="empty-state" style="grid-column: 1 / -1;">
                <div class="empty-icon">⬡</div>
                <p>No running containers</p>
            </div>`;
        return;
    }

    grid.innerHTML = running.map(c => {
        const stats = state.containerStats[c.id] || {};
        const cpuPct = stats.cpu_pct || 0;
        const memPct = stats.mem_pct || 0;
        const memStr = stats.mem_usage ? `${formatBytes(stats.mem_usage)} / ${formatBytes(stats.mem_limit)}` : '--';

        const portStr = Object.entries(c.ports || {}).map(([cp, hps]) =>
            hps ? hps.map(hp => `${hp} → ${cp}`).join(', ') : ''
        ).filter(Boolean).join(', ');

        return `
        <div class="container-card">
            <div class="container-card-header">
                <div class="container-status-dot ${c.status}"></div>
                <div class="container-card-name">${esc(c.name)}</div>
            </div>
            <div class="container-card-image">${esc(c.image)}</div>
            <div class="container-card-stats">
                <div class="container-card-stat">
                    CPU
                    <div class="bar"><div class="bar-fill cpu" style="width: ${Math.min(cpuPct, 100)}%"></div></div>
                    ${cpuPct.toFixed(1)}%
                </div>
                <div class="container-card-stat">
                    MEM
                    <div class="bar"><div class="bar-fill mem" style="width: ${Math.min(memPct, 100)}%"></div></div>
                    ${memPct.toFixed(1)}%
                </div>
            </div>
            ${portStr ? `<div class="container-card-ports">${esc(portStr)}</div>` : ''}
            <div class="container-card-actions">
                <button class="btn btn-sm" onclick="openLogs('${c.full_id}', '${esc(c.name)}')">📋 Logs</button>
                <button class="btn btn-sm" onclick="openExec('${c.full_id}', '${esc(c.name)}')">⬡ Shell</button>
                <button class="btn btn-sm" onclick="inspectContainer('${c.full_id}', '${esc(c.name)}')">🔍</button>
                <button class="btn btn-sm btn-danger" onclick="containerAction('${c.full_id}', 'stop')">⏹ Stop</button>
                <button class="btn btn-sm" onclick="containerAction('${c.full_id}', 'restart')">⟳</button>
            </div>
        </div>`;
    }).join('');

    // Fetch live stats for each running container
    running.forEach(c => fetchContainerStats(c.full_id));
}

async function fetchContainerStats(containerId) {
    const stats = await api(`/api/containers/${containerId}/stats`);
    if (stats) {
        state.containerStats[containerId] = stats;
        // Re-render if on dashboard (lightweight)
        if (state.currentView === 'dashboard') {
            renderDashboardContainers(state.containers.filter(c => c.status === 'running'));
        }
    }
}

// ─── Containers View ───

async function loadContainers() {
    const showAll = $('#show-all-containers')?.checked ?? true;
    const containers = await api(`/api/containers?all=${showAll}`);
    if (!containers) return;
    state.containers = containers;

    const tbody = $('#containers-tbody');
    if (containers.length === 0) {
        tbody.innerHTML = `<tr><td colspan="8" class="empty-state"><p>No containers found</p></td></tr>`;
        return;
    }

    tbody.innerHTML = containers.map(c => {
        const stats = state.containerStats[c.full_id] || {};
        const portStr = Object.entries(c.ports || {}).map(([cp, hps]) =>
            hps ? hps.map(hp => `${hp} → ${cp}`).join(', ') : ''
        ).filter(Boolean).join('<br>') || '-';

        const isRunning = c.status === 'running';
        const isPaused = c.status === 'paused';

        return `
        <tr>
            <td><div class="container-status-dot ${c.status}" style="width:8px;height:8px;"></div></td>
            <td class="cell-name">${esc(c.name)}</td>
            <td class="cell-image" title="${esc(c.image)}">${esc(c.image)}</td>
            <td><span class="status-badge ${c.status}"><span class="status-dot-sm"></span>${c.status}</span></td>
            <td class="cell-ports">${portStr}</td>
            <td class="cell-metric">${isRunning ? (stats.cpu_pct ?? '--') + '%' : '-'}</td>
            <td class="cell-metric">${isRunning && stats.mem_usage ? formatBytes(stats.mem_usage) : '-'}</td>
            <td>
                <div class="actions-cell">
                    ${!isRunning ? `<button class="btn btn-sm btn-success" onclick="containerAction('${c.full_id}','start')">▶</button>` : ''}
                    ${isRunning ? `<button class="btn btn-sm btn-danger" onclick="containerAction('${c.full_id}','stop')">⏹</button>` : ''}
                    ${isRunning && !isPaused ? `<button class="btn btn-sm" onclick="containerAction('${c.full_id}','pause')">⏸</button>` : ''}
                    ${isPaused ? `<button class="btn btn-sm btn-success" onclick="containerAction('${c.full_id}','unpause')">▶</button>` : ''}
                    <button class="btn btn-sm" onclick="containerAction('${c.full_id}','restart')">⟳</button>
                    ${isRunning ? `<button class="btn btn-sm" onclick="openLogs('${c.full_id}','${esc(c.name)}')">📋</button>` : ''}
                    ${isRunning ? `<button class="btn btn-sm" onclick="openExec('${c.full_id}','${esc(c.name)}')">⬡</button>` : ''}
                    <button class="btn btn-sm" onclick="inspectContainer('${c.full_id}','${esc(c.name)}')">🔍</button>
                    <button class="btn btn-sm btn-danger" onclick="if(confirm('Remove ${esc(c.name)}?')) containerAction('${c.full_id}','remove')">🗑</button>
                </div>
            </td>
        </tr>`;
    }).join('');

    // Fetch stats for running containers
    containers.filter(c => c.status === 'running').forEach(c => fetchContainerStats(c.full_id));
}

async function containerAction(id, action) {
    const result = await api(`/api/containers/${id}/${action}`, { method: 'POST' });
    if (result?.ok) {
        // Refresh current view
        if (state.currentView === 'dashboard') refreshAll();
        else if (state.currentView === 'containers') loadContainers();
    }
}

// ─── Inspect ───

async function inspectContainer(id, name) {
    $('#inspect-container-name').textContent = name;
    const info = await api(`/api/containers/${id}`);
    if (info) {
        $('#inspect-output').textContent = JSON.stringify(info, null, 2);
    }
    $('#inspect-modal').classList.add('visible');
}

// ─── Log Viewer ───

function openLogs(id, name) {
    closeLogModal();
    $('#log-container-name').textContent = name;
    $('#log-output').textContent = '';
    $('#log-modal').classList.add('visible');

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws/logs/${id}`);
    state.logWs = ws;

    ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type === 'log') {
            const output = $('#log-output');
            output.textContent += msg.data;
            if ($('#log-autoscroll')?.checked) {
                output.parentElement.scrollTop = output.parentElement.scrollHeight;
            }
        }
    };

    ws.onerror = () => {
        $('#log-output').textContent += '\n--- Connection error ---\n';
    };

    ws.onclose = () => {
        $('#log-output').textContent += '\n--- Stream closed ---\n';
    };
}

function closeLogModal() {
    if (state.logWs) {
        state.logWs.close();
        state.logWs = null;
    }
    $('#log-modal').classList.remove('visible');
}

// ─── Exec Terminal ───

function openExec(id, name) {
    closeExecModal();
    $('#exec-container-name').textContent = name;
    $('#exec-modal').classList.add('visible');

    const termEl = $('#exec-terminal');
    termEl.innerHTML = '';

    const term = new window.Terminal({
        cursorBlink: true,
        fontSize: 14,
        fontFamily: "'SF Mono', 'Fira Code', 'Cascadia Code', monospace",
        theme: {
            background: '#0d1117',
            foreground: '#e6edf3',
            cursor: '#58a6ff',
            selectionBackground: 'rgba(56, 139, 253, 0.3)',
        },
    });

    const fitAddon = new window.FitAddon.FitAddon();
    term.loadAddon(fitAddon);
    term.open(termEl);

    setTimeout(() => fitAddon.fit(), 50);

    state.execTerm = term;
    state.execFit = fitAddon;

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws/exec/${id}`);
    state.execWs = ws;

    ws.onopen = () => {
        setTimeout(() => {
            fitAddon.fit();
            ws.send(JSON.stringify({
                type: 'resize',
                cols: term.cols,
                rows: term.rows,
            }));
        }, 100);
    };

    ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type === 'output') {
            term.write(msg.data);
        } else if (msg.type === 'connected') {
            term.write(`\r\n\x1b[1;34m${msg.message}\x1b[0m\r\n\r\n`);
        } else if (msg.type === 'error') {
            term.write(`\r\n\x1b[1;31mError: ${msg.message}\x1b[0m\r\n`);
        }
    };

    ws.onerror = () => {
        term.write('\r\n\x1b[1;31mWebSocket error\x1b[0m\r\n');
    };

    ws.onclose = () => {
        term.write('\r\n\x1b[1;33mConnection closed\x1b[0m\r\n');
    };

    term.onData((data) => {
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'input', data }));
        }
    });

    // Handle resize
    const ro = new ResizeObserver(() => {
        fitAddon.fit();
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
                type: 'resize',
                cols: term.cols,
                rows: term.rows,
            }));
        }
    });
    ro.observe(termEl);
}

function closeExecModal() {
    if (state.execWs) {
        state.execWs.close();
        state.execWs = null;
    }
    if (state.execTerm) {
        state.execTerm.dispose();
        state.execTerm = null;
    }
    $('#exec-modal').classList.remove('visible');
}

// ─── Images ───

async function loadImages() {
    const images = await api('/api/images');
    if (!images) return;
    state.images = images;

    const tbody = $('#images-tbody');
    if (images.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="empty-state"><p>No images found</p></td></tr>`;
        return;
    }

    tbody.innerHTML = images.map(img => {
        const tagStr = img.tags.length > 0
            ? img.tags.map(t => `<div>${esc(t)}</div>`).join('')
            : '<span style="color:var(--text-muted)">&lt;none&gt;</span>';

        return `
        <tr>
            <td>${tagStr}</td>
            <td style="font-family: monospace; font-size: 12px; color: var(--text-dim);">${esc(img.id)}</td>
            <td>${formatBytes(img.size)}</td>
            <td style="color: var(--text-dim);">${timeAgo(img.created)}</td>
            <td>
                <button class="btn btn-sm btn-danger" onclick="removeImage('${esc(img.full_id)}')">🗑</button>
            </td>
        </tr>`;
    }).join('');
}

async function removeImage(id) {
    if (!confirm('Remove this image?')) return;
    const result = await api(`/api/images/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (result?.ok) loadImages();
}

// ─── Volumes ───

async function loadVolumes() {
    const volumes = await api('/api/volumes');
    if (!volumes) return;
    state.volumes = volumes;

    const tbody = $('#volumes-tbody');
    if (volumes.length === 0) {
        tbody.innerHTML = `<tr><td colspan="4" class="empty-state"><p>No volumes found</p></td></tr>`;
        return;
    }

    tbody.innerHTML = volumes.map(v => `
        <tr>
            <td class="cell-name" style="max-width: 300px; overflow: hidden; text-overflow: ellipsis;">${esc(v.name)}</td>
            <td style="color: var(--text-dim);">${esc(v.driver)}</td>
            <td style="font-family: monospace; font-size: 11px; color: var(--text-muted); max-width: 400px; overflow: hidden; text-overflow: ellipsis;">${esc(v.mountpoint)}</td>
            <td>
                <button class="btn btn-sm btn-danger" onclick="removeVolume('${esc(v.name)}')">🗑</button>
            </td>
        </tr>
    `).join('');
}

async function removeVolume(name) {
    if (!confirm(`Remove volume "${name}"?`)) return;
    const result = await api(`/api/volumes/${encodeURIComponent(name)}`, { method: 'DELETE' });
    if (result?.ok) loadVolumes();
}

// ─── Networks ───

async function loadNetworks() {
    const networks = await api('/api/networks');
    if (!networks) return;
    state.networks = networks;

    const tbody = $('#networks-tbody');
    if (networks.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="empty-state"><p>No networks found</p></td></tr>`;
        return;
    }

    tbody.innerHTML = networks.map(n => `
        <tr>
            <td class="cell-name">${esc(n.name)}</td>
            <td style="font-family: monospace; font-size: 12px; color: var(--text-dim);">${esc(n.id)}</td>
            <td>${esc(n.driver)}</td>
            <td>${esc(n.scope)}</td>
            <td>${n.containers?.length || 0}</td>
        </tr>
    `).join('');
}

// ─── Keyboard Shortcuts ───

document.addEventListener('keydown', (e) => {
    // Escape — close modals
    if (e.key === 'Escape') {
        closeLogModal();
        closeExecModal();
        $('#inspect-modal').classList.remove('visible');
    }
    // Ctrl+1-5 — switch views
    if (e.ctrlKey && e.key >= '1' && e.key <= '5') {
        e.preventDefault();
        const views = ['dashboard', 'containers', 'images', 'volumes', 'networks'];
        switchView(views[parseInt(e.key) - 1]);
    }
    // Ctrl+R — refresh
    if (e.ctrlKey && e.key === 'r') {
        e.preventDefault();
        refreshAll();
    }
});

// Close modals on overlay click
document.addEventListener('click', (e) => {
    if (e.target.classList.contains('modal-overlay')) {
        e.target.classList.remove('visible');
        if (e.target.id === 'log-modal') closeLogModal();
        if (e.target.id === 'exec-modal') closeExecModal();
    }
});
