/* global document, sessionStorage, fetch, confirm, setTimeout, setInterval, clearInterval */
// Operator dashboard. Plain DOM, no frameworks, no inline code (the page's policy forbids it).
// Every value from the server is written with textContent, never as HTML.
(() => {
  const KEY = 'siramin.token';
  const $ = (id) => document.getElementById(id);
  let me = null;
  let timer = null;

  const show = (id, on) => { $(id).hidden = !on; };
  const note = (text, bad) => {
    const n = $('notice');
    n.textContent = text;
    n.className = bad ? 'notice bad' : 'notice';
    n.hidden = !text;
  };
  const token = () => sessionStorage.getItem(KEY);

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      method: opts.method || 'GET',
      headers: { Authorization: `Bearer ${token()}`, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store',
    });
    let data = {};
    try { data = await res.json(); } catch { /* empty body */ }
    if (res.status === 401) { logout('Sesi berakhir atau token tidak berlaku. Masuk lagi.'); throw new Error('401'); }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  const fmt = (v, unit, digits = 1) => (v === null || v === undefined ? '-' : `${Number(v).toFixed(digits)}${unit}`);
  const ago = (ms) => {
    if (!ms) return 'belum ada data';
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    return s < 90 ? `${s} detik lalu` : `${Math.round(s / 60)} menit lalu`;
  };
  const el = (tag, text, cls) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; };

  function renderZones(zones) {
    const box = $('zones');
    box.replaceChildren();
    const sel = $('ctl-zone');
    const keep = sel.value;
    sel.replaceChildren();
    for (const z of zones) {
      const l = z.live || {};
      const card = el('article', undefined, 'card' + (l.pump === 'fault' ? ' fault' : ''));
      card.append(el('h3', `${z.id}. ${z.name}`));
      const pumpText = { running: 'menyala', idle: 'mati', fault: 'FAULT', unknown: 'belum diketahui' }[l.pump] || '-';
      card.append(el('p', `Pompa: ${pumpText}${l.fault ? ` (${l.fault})` : ''}`));
      const dl = el('dl');
      const row = (k, v) => { dl.append(el('dt', k), el('dd', v)); };
      row('Kelembapan tanah', fmt(l.moisturePct, ' %'));
      row('Suhu', fmt(l.tempC, ' °C'));
      row('Kelembapan udara', fmt(l.humidityPct, ' %', 0));
      row('Debit', fmt(l.flowLpm, ' L/menit', 2));
      row('Pembacaan', ago(l.readingAtMs));
      row('Mode', z.enabled ? z.mode : `${z.mode} (perawatan)`);
      row('Ambang', `${z.onBelow} % / ${z.offAbove} %`);
      card.append(dl);
      box.append(card);
      const opt = el('option', `${z.id}. ${z.name}`);
      opt.value = String(z.id);
      sel.append(opt);
    }
    if (keep && [...sel.options].some((o) => o.value === keep)) sel.value = keep;
  }

  function renderAlerts(alerts) {
    const box = $('alerts');
    box.replaceChildren();
    if (!alerts.length) { box.append(el('p', 'Tidak ada peringatan aktif.', 'muted')); return; }
    const table = el('table');
    const head = el('tr');
    ['No', 'Jenis', 'Zona', 'Tingkat', 'Pesan', ''].forEach((h) => head.append(el('th', h)));
    table.append(head);
    for (const a of alerts) {
      const tr = el('tr', undefined, a.severity === 'critical' ? 'critical' : '');
      tr.append(el('td', String(a.id)), el('td', a.type), el('td', a.zoneId ?? '-'), el('td', a.severity), el('td', a.message));
      const td = el('td');
      if (a.status === 'raised' && (me.role === 'operator' || me.role === 'owner')) {
        const b = el('button', 'Akui', 'ghost');
        b.addEventListener('click', () => ack(a.id));
        td.append(b);
      } else {
        td.textContent = a.status === 'acknowledged' ? 'diakui' : a.status;
      }
      tr.append(td);
      table.append(tr);
    }
    box.append(table);
  }

  async function refresh() {
    try {
      const [zones, alerts] = await Promise.all([api('/api/zones'), api('/api/alerts')]);
      renderZones(zones.zones);
      renderAlerts(alerts.alerts);
      $('ctl-hint').textContent = `Maksimal ${me.maxManualMinutes} menit per perintah manual. Diperbarui ${new Date().toLocaleTimeString('id-ID')}.`;
    } catch (e) {
      if (e.message !== '401') note(`Gagal memuat data: ${e.message}`, true);
    }
  }

  async function ack(id) {
    try {
      await api(`/api/alerts/${id}/ack`, { method: 'POST' });
      note(`Peringatan ${id} diakui.`);
      refresh();
    } catch (e) { note(`Gagal mengakui: ${e.message}`, true); }
  }

  async function command(action) {
    const zone = Number($('ctl-zone').value);
    if (!zone) return note('Pilih zona dulu.', true);
    const name = $('ctl-zone').selectedOptions[0]?.textContent || `zona ${zone}`;
    let body;
    let path;
    if (action === 'on') {
      const minutes = Number($('ctl-minutes').value);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > me.maxManualMinutes) {
        return note(`Menit harus 1 sampai ${me.maxManualMinutes}.`, true);
      }
      if (!confirm(`Nyalakan pompa ${name} selama ${minutes} menit?`)) return;
      path = `/api/zones/${zone}/pump`; body = { action: 'on', minutes };
    } else if (action === 'off') {
      if (!confirm(`Matikan pompa ${name}?`)) return;
      path = `/api/zones/${zone}/pump`; body = { action: 'off' };
    } else {
      if (!confirm(`Bersihkan fault ${name}? Hanya berhasil bila penyebabnya sudah hilang.`)) return;
      path = `/api/zones/${zone}/clear-fault`;
    }
    try {
      const r = await api(path, { method: 'POST', body });
      note(`Perintah ${r.commandId} dikirim ke ${name}. Menunggu konfirmasi dari node.`);
      setTimeout(refresh, 1500);
    } catch (e) { note(`Ditolak: ${e.message}`, true); }
  }

  async function enter() {
    me = await api('/api/me');
    $('who').textContent = `${me.name} (${me.role})`;
    show('login', false); show('app', true); show('logout', true);
    $('ctl-on').disabled = me.role === 'admin';
    $('ctl-off').disabled = me.role === 'admin';
    $('ctl-clear').disabled = me.role === 'admin';
    await refresh();
    clearInterval(timer);
    timer = setInterval(refresh, 10_000);
  }

  function logout(message) {
    sessionStorage.removeItem(KEY);
    clearInterval(timer);
    me = null;
    $('who').textContent = '';
    show('app', false); show('logout', false); show('login', true);
    $('login-error').textContent = message || '';
    note('');
  }

  $('login-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const t = $('token').value.trim();
    $('token').value = '';
    sessionStorage.setItem(KEY, t);
    try {
      await enter();
      $('login-error').textContent = '';
    } catch (e) {
      sessionStorage.removeItem(KEY);
      if (e.message !== '401') $('login-error').textContent = `Tidak bisa masuk: ${e.message}`;
      else $('login-error').textContent = 'Token tidak dikenal, kedaluwarsa, atau dicabut.';
    }
  });
  $('logout').addEventListener('click', () => logout(''));
  $('ctl-on').addEventListener('click', () => command('on'));
  $('ctl-off').addEventListener('click', () => command('off'));
  $('ctl-clear').addEventListener('click', () => command('clear'));

  if (token()) enter().catch(() => logout(''));
})();
