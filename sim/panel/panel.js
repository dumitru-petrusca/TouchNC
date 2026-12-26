// The simulator control panel ([R331]-[R339]): polls /__sim/api/state and posts actions to
// /__sim/api/<action>. Plain browser JavaScript, no build step.
(() => {
  'use strict';
  const POLL_MS = 250;
  const $ = id => document.getElementById(id);
  const fmt = v => v.map(n => n.toFixed(3)).join(', ');
  let multiplier = 1;
  let noticeTimer;
  let latencyEditing = false;

  function notice(text) {
    const el = $('notice');
    el.textContent = text;
    el.hidden = !text;
    clearTimeout(noticeTimer);
    if (text) noticeTimer = setTimeout(() => { el.hidden = true; }, 4000);
  }

  async function post(action, body) {
    try {
      const res = await fetch(`api/${action}`, {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
      });
      const js = await res.json().catch(() => ({ok: res.ok}));
      if (!js.ok) notice(js.error || `${action} failed`);
    } catch (e) {
      notice(`Simulator not reachable: ${e.message}`);
    }
    poll();
  }

  // ---- static controls ----
  for (const b of document.querySelectorAll('[data-pin]')) {
    b.onclick = () => post('pin', {pin: b.dataset.pin, on: b.getAttribute('aria-pressed') != 'true'});
  }
  for (const b of document.querySelectorAll('[data-button]')) {
    b.onclick = () => post('button', {button: b.dataset.button});
  }
  for (const b of document.querySelectorAll('[data-connection]')) {
    b.onclick = () => post('connection', {action: b.dataset.connection});
  }
  for (const b of document.querySelectorAll('[data-mult]')) {
    b.onclick = () => {
      multiplier = Number(b.dataset.mult);
      for (const o of document.querySelectorAll('[data-mult]')) {
        o.setAttribute('aria-pressed', String(o === b));
      }
    };
  }
  $('homing-fail').onclick = e =>
    post('set', {homing_switches_fail: e.currentTarget.getAttribute('aria-pressed') != 'true'});
  $('probe-z-set').onclick = () => {
    const z = Number($('probe-z').value);
    if (Number.isFinite(z)) post('set', {probe_z: z});
  };
  const latency = $('latency');
  latency.oninput = () => { latencyEditing = true; $('latency-out').textContent = `${latency.value} ms`; };
  latency.onchange = () => { latencyEditing = false; post('set', {latency_ms: Number(latency.value)}); };
  $('jog-limit-go').onclick = () => {
    const key = $('jog-limit').value;
    if (key) post('jog_limit', {axis: key[0], dir: key[1]});
  };
  const NOT_WIRED = 'Not wired in config.yaml';
  let wiredKeys = null;
  let noteSeq = null;

  // ---- per-axis controls, built once from the first state ----
  let built = false;
  function build(state) {
    const limits = $('limits');
    const mpgs = $('mpgs');
    for (const ax of state.axes) {
      const a = ax.axis;
      const row = document.createElement('div');
      row.className = 'limit-row';
      row.innerHTML = `<button class="toggle" data-limit="${a}-" aria-pressed="false">−${a}</button>
        <div class="axis">${a}<small id="lim-info-${a}"></small></div>
        <button class="toggle" data-limit="${a}+" aria-pressed="false">+${a}</button>`;
      limits.appendChild(row);

      const m = document.createElement('div');
      m.className = 'mpg-row';
      m.innerHTML = `<div><strong>${a}</strong> <span class="lock" id="mpg-lock-${a}"></span></div>
        <button class="btn" data-mpg="${a}" data-dir="-1" aria-label="${a} minus">−</button>
        <button class="btn" data-mpg="${a}" data-dir="1" aria-label="${a} plus">+</button>`;
      mpgs.appendChild(m);
    }
    for (const b of document.querySelectorAll('[data-limit]')) {
      b.onclick = () => post('limit', {
        axis: b.dataset.limit[0], dir: b.dataset.limit[1], on: b.getAttribute('aria-pressed') != 'true',
      });
    }
    for (const b of document.querySelectorAll('[data-mpg]')) {
      b.onclick = () => post('mpg', {axis: b.dataset.mpg, clicks: Number(b.dataset.dir), multiplier});
    }
    built = true;
  }

  const pressed = (el, on) => el && el.setAttribute('aria-pressed', String(!!on));

  function render(s) {
    if (!built) build(s);
    const badge = $('state');
    badge.textContent = s.state + (s.critical ? ' (critical)' : '');
    badge.className = 'badge ' + s.state.split(':')[0].toLowerCase();
    $('machine').textContent = `${s.machine} · speed ×${s.speed}`;
    $('r-mpos').textContent = fmt(s.mpos);
    $('r-wpos').textContent = fmt(s.wpos);
    $('r-wco').textContent = fmt(s.wco);
    $('r-tlo').textContent = s.tlo.toFixed(3);
    $('r-tool').textContent = `T${s.tool}`;
    $('r-pins').textContent = s.pins || '—';
    $('r-mpg').textContent = `${s.mpg_bits}${s.mpg_mode ? ' (MPG mode)' : ''}`;
    $('r-alarm').textContent = s.last_alarm ? `ALARM:${s.last_alarm}` : '—';
    $('r-job').textContent = s.job ? `${s.job.path} line ${s.job.line} (${s.job.percent}%)` : '—';
    $('r-clients').textContent = String(s.clients);

    for (const b of document.querySelectorAll('[data-pin]')) {
      const p = b.dataset.pin;
      pressed(b, p == 'P' ? s.probe.stuck : p == 'T' ? s.toolsetter.stuck : s.control[p]);
    }
    for (const b of document.querySelectorAll('[data-limit]')) {
      const key = b.dataset.limit;
      const wired = !!s.limits_wired[key];
      pressed(b, s.limits[key] && wired);
      b.disabled = !wired && !s.limits[key];  // a switch left on can still be turned off
      b.title = wired ? '' : NOT_WIRED;
    }
    const wired = Object.keys(s.limits_wired).filter(k => s.limits_wired[k]);
    if (wiredKeys !== wired.join()) {
      wiredKeys = wired.join();
      const sel = $('jog-limit');
      const keep = sel.value;
      sel.innerHTML = wired.map(k => `<option value="${k}">${k[1] == '-' ? '−' : '+'}${k[0]}</option>`).join('');
      if (wired.includes(keep)) sel.value = keep;
    }
    $('jog-limit-go').disabled = !wired.length || s.state != 'Idle' || !!s.job;
    if (noteSeq !== null && s.limit_note_seq != noteSeq && s.limit_note) notice(s.limit_note);
    noteSeq = s.limit_note_seq;
    pressed($('homing-fail'), s.homing_switches_fail);
    $('probe-led').classList.toggle('on', s.probe.active);
    $('toolsetter-led').classList.toggle('on', s.toolsetter.active);
    if (document.activeElement !== $('probe-z')) $('probe-z').value = s.probe.z;
    if (!latencyEditing) {
      latency.value = s.latency_ms;
      $('latency-out').textContent = `${s.latency_ms} ms`;
    }
    const anyMpg = s.axes.some(ax => ax.mpg);
    for (const ax of s.axes) {
      const info = [];
      if (!s.limits_wired[`${ax.axis}-`] && !s.limits_wired[`${ax.axis}+`]) {
        info.push('no switches wired');
      } else {
        info.push(`hard limits ${ax.hard_limits ? 'on' : 'off'}`);
        info.push(`at rest: ${anyMpg ? 'Pn only (MPG mode)' : 'alarms'}`);
        info.push(`moving: ${ax.hard_limits ? 'alarms' : 'Pn only'}`);
      }
      if (ax.homing) info.push(ax.homed ? 'homed' : 'unhomed');
      $(`lim-info-${ax.axis}`).innerHTML = info.join('<br>');
      const lock = $(`mpg-lock-${ax.axis}`);
      lock.textContent = !ax.mpg ? 'no MPG' : ax.unlocked ? 'unlocked' : 'locked';
      lock.className = 'lock' + (ax.mpg && ax.unlocked ? ' unlocked' : '');
      for (const b of document.querySelectorAll(`[data-mpg="${ax.axis}"]`)) b.disabled = !ax.mpg;
    }
    const log = $('log');
    const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
    log.textContent = s.lines.length ? s.lines.join('\n') : 'No controller output yet.';
    if (atBottom) log.scrollTop = log.scrollHeight;
  }

  let inFlight = false;
  async function poll() {
    if (inFlight) return;
    inFlight = true;
    try {
      const res = await fetch('api/state', {cache: 'no-store'});
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      render(await res.json());
    } catch (e) {
      const badge = $('state');
      badge.textContent = 'Offline';
      badge.className = 'badge offline';
    } finally {
      inFlight = false;
    }
  }
  poll();
  setInterval(poll, POLL_MS);
})();
