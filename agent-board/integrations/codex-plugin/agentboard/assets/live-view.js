/* This viewer only consumes bounded local projections. Board links never carry the viewer key. */
(() => {
  let token = location.hash.slice(1);
  try {
    token ||= sessionStorage.getItem('agentboard-view-key');
    if (token) sessionStorage.setItem('agentboard-view-key', token);
  } catch { /* A private launch still works when tab storage is unavailable. */ }
  history.replaceState(null, '', location.pathname + location.search);
  const el = id => document.getElementById(id);
  const node = (tag, text = '') => { const n = document.createElement(tag); n.textContent = text; return n; };
  const time = value => value ? new Date(typeof value === 'number' ? value * 1000 : value).toLocaleString() : 'Unavailable';
  const params = () => new URLSearchParams(location.search);
  // Durations are computed by the local service from recorded transitions (#102); this only formats them,
  // so a timer here can never run on for a worker the service did not see running.
  const dur = value => {
    if (value == null) return null;
    const s = Math.max(0, Math.round(value)), d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), r = s % 60;
    return d ? d + 'd ' + h + 'h' : h ? h + 'h ' + String(m).padStart(2, '0') + 'm' : m ? m + 'm ' + String(r).padStart(2, '0') + 's' : r + 's';
  };
  const clock = t => t?.working_seconds != null ? 'Working for ' + dur(t.working_seconds)
    : t?.idle_seconds != null ? 'Idle for ' + dur(t.idle_seconds) + ' (since ' + time(t.idle_since) + ')' : null;
  const runLength = t => !t ? 'Duration unavailable'
    : t.counting ? 'Running for ' + dur(t.wall_seconds) + ' so far'
    : t.wall_seconds != null ? 'Took ' + dur(t.wall_seconds)
    : t.at_least_seconds != null ? 'At least ' + dur(t.at_least_seconds) + '; stopped reporting, end not recorded'
    : 'Duration unavailable: no end was recorded';
  const requestLength = t => !t ? '' : t.counting ? ' · running ' + dur(t.wall_seconds)
    : t.wall_seconds != null ? ' · took ' + dur(t.wall_seconds) : t.started_at == null && t.received_at != null && t.finished_at == null ? ' · waiting' : '';
  let worker = params().get('worker'), view = params().get('view') || 'active';
  let selectedRun = params().get('run');
  let selected = Number(params().get('request')) || null, before = null, last = null, generation = 0;
  if (selected) before = selected + 1;
  let popup = null, popupAnchor = null, closeTimer = null, suppressFocus = false;
  const overviewExpanded = new Set();
  function cancelClose() { clearTimeout(closeTimer); closeTimer = null; }
  function dismiss(restore = false) {
    cancelClose(); const anchor = popupAnchor;
    popup?.remove(); popup = null; popupAnchor = null;
    anchor?.querySelector('button')?.setAttribute('aria-expanded', 'false');
    if (restore && anchor?.isConnected) {
      suppressFocus = true; anchor.querySelector('button')?.focus(); suppressFocus = false;
    }
  }
  function leave() { if (!closeTimer) closeTimer = setTimeout(() => dismiss(), 300); }
  function blur(e) { if (!popup?.contains(e.relatedTarget) && !popupAnchor?.contains(e.relatedTarget)) leave(); }
  document.addEventListener('mousemove', e => {
    if (!popup) return;
    const near = n => { const r = n.getBoundingClientRect(); return e.clientX >= r.left-12 && e.clientX <= r.right+12 && e.clientY >= r.top-12 && e.clientY <= r.bottom+12; };
    if (near(popup) || near(popupAnchor)) cancelClose(); else leave();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') dismiss(true); });
  document.addEventListener('pointerdown', e => { if (!popup?.contains(e.target) && !e.target.closest('.ref-group')) dismiss(); });
  window.addEventListener('resize', () => dismiss());
  window.addEventListener('scroll', e => { if (!popup?.contains(e.target)) dismiss(); }, true);

  function url(w, v, request, runKey) {
    const query = new URLSearchParams({ worker: w, view: v });
    if (request) query.set('request', request);
    if (runKey) query.set('run', runKey);
    return '?' + query;
  }
  function navigate(w, v = 'active') {
    dismiss(); worker = w; view = v; before = null; selected = null; selectedRun = null; last = null; generation++;
    el('events').replaceChildren();
    history.pushState(null, '', w ? url(w, v) : location.pathname); refresh();
  }
  window.onpopstate = () => {
    dismiss(); worker = params().get('worker'); view = params().get('view') || 'active';
    selected = Number(params().get('request')) || null; before = selected ? selected + 1 : null;
    selectedRun = params().get('run');
    el('events').replaceChildren(); last = null; generation++; refresh();
  };
  el('overview-link').onclick = () => navigate(null);
  el('active-link').onclick = () => navigate(worker || 'current', 'active');
  el('handled-link').onclick = () => navigate(worker || 'current', 'handled');
  el('filter').onchange = e => navigate(worker || 'current', e.target.value);
  el('newest').onclick = () => { before = null; selected = null; generation++; refresh(); };
  el('older').onclick = () => { if (last?.has_more) { before = last.next_before; selected = null; generation++; refresh(); } };

  function preview(anchor, ref, state) {
    if (popupAnchor === anchor && popup) { cancelClose(); return; }
    dismiss(); popupAnchor = anchor; popup = node('div'); popup.className = 'reference-preview'; popup.setAttribute('role', 'dialog');
    popup.setAttribute('aria-label', 'Preview ' + ref.token); popup.id = 'worker-reference-preview';
    anchor.querySelector('button')?.setAttribute('aria-expanded', 'true');
    popup.onmouseenter = cancelClose; popup.onmouseleave = leave; popup.onfocusin = cancelClose; popup.onfocusout = blur;
    const close = node('button', '×'); close.setAttribute('aria-label', 'Close preview'); close.onclick = () => dismiss(true);
    const title = node('strong', ref.preview?.title || ref.label || ref.token);
    const detail = node('p', !ref.exists ? 'Broken reference in saved board data.' : ref.preview?.detail || 'Details unavailable in this saved record.');
    detail.tabIndex = 0; detail.setAttribute('role', 'region'); detail.setAttribute('aria-label', 'Reference details');
    const freshness = node('small', 'Saved board data · ' + time(ref.preview?.observed) + ' · not current board state');
    popup.append(close, title, detail, freshness);
    const link = anchor.querySelector('a');
    if (link) { const open = link.cloneNode(true); open.textContent = 'Open on board'; const row = node('p'); row.append(open); popup.append(row); }
    const current = popup;
    if (state.live_previews) {
      freshness.textContent = 'Reading current board details…';
      api('/api/preview?' + new URLSearchParams({worker: state.id || worker || 'current',kind:ref.kind,target:ref.target}), 15000).then(value => {
        if (popup !== current) return;
        title.textContent = value.title; detail.textContent = value.detail;
        freshness.textContent = 'Board snapshot read ' + time(value.observed) + ' · reopen to refresh';
      }, () => { if(popup === current) freshness.textContent = 'Current preview unavailable. Showing saved data · ' + time(ref.preview?.observed); });
    }
    document.body.append(popup);
    const rect = anchor.getBoundingClientRect();
    popup.style.left = Math.max(8, Math.min(rect.left, innerWidth - popup.offsetWidth - 8)) + 'px';
    popup.style.top = Math.max(8, Math.min(rect.bottom + 6, innerHeight - popup.offsetHeight - 8)) + 'px';
  }
  function boardReference(parent, ref, state) {
    const group = node('span'); group.className = 'ref-group';
    if (ref.exists && ['task','message','page','agent','channel'].includes(ref.kind)) {
      const link = node('a', ref.token); link.href = state.board_url + '/#' + ref.kind + '/' + encodeURIComponent(ref.target);
      link.target = '_blank'; link.rel = 'noopener noreferrer'; group.append(link);
    } else group.append(node('span', ref.token + (ref.exists ? '' : ' (unavailable)')));
    const details = node('button', 'ⓘ'); details.setAttribute('aria-label', 'Preview ' + ref.token);
    details.setAttribute('aria-expanded','false'); details.setAttribute('aria-controls','worker-reference-preview');
    details.onclick = e => { preview(group, ref, state); if(e.detail === 0) popup?.querySelector('[role=region]')?.focus(); }; group.append(details);
    group.onmouseenter = () => preview(group, ref, state); group.onmouseleave = leave;
    group.addEventListener('focusin', () => { if(!suppressFocus) preview(group, ref, state); }); group.addEventListener('focusout',blur);
    parent.append(group);
  }
  function block(parent, title, value) {
    parent.append(node('div', title)); parent.lastChild.className = 'activity-label';
    const output = node('pre', value === undefined ? 'Unavailable: runtime did not provide this field.' :
      value === '' ? '(empty output)' : typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    output.className = 'terminal'; parent.append(output);
  }
  function recordedDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0 || ms > Number.MAX_SAFE_INTEGER) return null;
    if (ms < 1000) return '<1 s';
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return seconds + ' s';
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60 + ' s';
    if (minutes < 60) return minutes + ' min ' + remainder;
    return Math.floor(minutes / 60) + ' h ' + minutes % 60 + ' min ' + remainder;
  }

  function activity(parent, entry) {
    const d = node('details'), detail = entry.detail || {};
    d.dataset.key = (detail.id || '') + '/' + entry.event + '/' + entry.at;
    const name = detail.tool || (entry.kind === 'agentMessage' ? 'Visible assistant explanation' : entry.kind);
    const status = detail.status || (entry.event === 'started' ? 'running' : entry.event);
    const duration = recordedDuration(detail.durationMs);
    d.append(node('summary', time(entry.at) + ' · ' + name + ' · ' + status +
      (detail.exitCode != null ? ' · exit ' + detail.exitCode : '') + (detail.durationMs != null ? ' · ' + (duration ?? 'Unavailable') : '')));
    if (duration !== null) block(d, 'Recorded duration (ms)', detail.durationMs);
    if (detail.notice) d.append(node('p', detail.notice));
    else if (entry.kind === 'agentMessage') {
      const explanation = node('div'); explanation.className = 'markdown'; renderMarkdown(explanation, detail.text || 'No visible text.'); d.append(explanation);
    } else {
      if (entry.kind === 'commandExecution') {
        block(d, 'Command', detail.command);
        if ('aggregatedOutput' in detail) block(d, 'Combined output', detail.aggregatedOutput);
        else { block(d, 'stdout', detail.stdout); block(d, 'stderr', detail.stderr); }
      } else {
        if ('command' in detail) block(d, 'Command', detail.command);
        block(d, 'Arguments', detail.arguments);
        block(d, 'Result', detail.result ?? detail.changes ?? detail.summary);
      }
      if ('error' in detail) block(d, 'Error', detail.error);
    }
    if (detail.truncated) d.append(node('p', 'Detail truncated by the local retention limit.'));
    parent.append(d);
  }
  function render(state) {
    last = state;
    el('identity').textContent = state.agent + ' · this PC'; el('mode').textContent = state.mode;
    el('budget').textContent = state.attempts + ' / ' + (state.limit ?? 'unknown'); el('reports').textContent = state.reports_pending;
    el('status').className = ''; el('status').textContent = state.status;
    const timer = clock(state.timers);
    el('freshness').textContent = (timer ? timer + ' · wall clock · ' : '') + 'Observed ' + time(state.observed_at) + ' · ' +
      (state.running ? 'Listener lock held locally' : 'Saved history; listener not confirmed running, so no timer is counting');
    el('filter').value = view;
    el('request-heading').textContent = ['handled', 'completed', 'cancelled', 'attention'].includes(view) ? 'Handled / finished requests' : 'Requests';
    el('older').disabled = !state.has_more;
    // Keep reading status while someone inspects a tool or preview, without replacing their selection.
    if (popup && state.requests.some(r => r.id === selected)) return;
    if (popup) dismiss();
    const expanded = new Set([...el('events').querySelectorAll('details[open]')].map(d => d.dataset.key));
    const scrollPositions = new Map([...el('events').querySelectorAll('details')].map(d => [d.dataset.key, [...d.querySelectorAll('pre')].map(p => [p.scrollLeft, p.scrollTop])]));
    const list = el('requests'); list.replaceChildren(); list.className = '';
    if (!state.requests.length) {
      list.textContent = 'No requests match this view.'; list.className = 'content muted';
      el('title').textContent = 'No request selected'; el('request').replaceChildren();
      delete el('request').markdownSource; delete el('answer').markdownSource;
      el('answer').textContent = 'No saved output.'; el('events').replaceChildren(); return;
    }
    if (!state.requests.some(r => r.id === selected)) selected = state.requests[0].id;
    for (const r of state.requests) {
      const b = node('button'); b.className = r.id === selected ? 'selected' : '';
      b.append(node('b', 'Request ^' + r.id + ' · ' + r.sender), node('small', r.status + requestLength(r.timing) + ' · ' + time(r.created_at)), node('span', r.body.slice(0, 100)));
      b.onclick = () => { dismiss(); el('events').replaceChildren(); selected = r.id; selectedRun = null; history.replaceState(null, '', url(worker, view, selected)); refresh(); }; list.append(b);
    }
    const request = state.requests.find(r => r.id === selected);
    const run = request.run || (state.live?.source === request.id ? state.live : null);
    el('title').textContent = 'Request ^' + request.id + ' · ' + request.status;
    for (const oldRef of el('request').querySelectorAll(':scope > .ref-group')) oldRef.remove();
    renderMarkdown(el('request'), request.body);
    const refs = [{ kind: 'message', target: String(request.id), token: '^' + request.id, exists: true, preview: request.preview }, ...request.references];
    if (run?.task_snapshot) {
      const t = run.task_snapshot;
      let ref = refs.find(r => r.kind === 'task' && r.target === String(t.id));
      if (!ref && /^[1-9][0-9]{0,14}$/.test(String(t.id))) { ref = {kind:'task',target:String(t.id),token:'#'+t.id,exists:true}; refs.push(ref); }
      if (ref) ref.preview = { title: t.title, detail: t.state + ' · Assignee: ' + (t.assignee || 'unassigned') + '\n' + t.body, observed: t.updatedAt };
    }
    const seenReferences = new Set();
    for (const ref of refs) {
      const key = ref.kind + '/' + ref.target;
      if (!seenReferences.has(key)) boardReference(el('request'), ref, state);
      seenReferences.add(key);
    }
    renderMarkdown(el('answer'), run?.answer || request.answer || 'No saved assistant output.');
    const events = el('events'); events.replaceChildren();
    // One request's whole story in time: when it arrived, how long it waited, how long it ran, and across
    // retries a total that counts overlapping attempts once. Exact timestamps beside every duration.
    const t = request.timing;
    if (t) {
      const lines = ['Received ' + time(t.received_at), 'started ' + time(t.started_at) + (t.queued_seconds != null ? ' after waiting ' + dur(t.queued_seconds) : ''),
        t.finished_at != null ? 'finished ' + time(t.finished_at) : t.counting ? 'still running' : 'no finish recorded'];
      if (t.attempts > 1) lines.push(t.attempts + ' attempts' + (t.attempts_wall_seconds != null ? ', ' + dur(t.attempts_wall_seconds) + ' in total with overlapping time counted once' : '') +
        (t.attempts_incomplete ? ' (an attempt with no recorded end is not included)' : ''));
      events.append(node('p', lines.join(' · ')));
    }
    if (!run) { events.append(node('p', 'No run record available. Historical requests can have a saved answer without detailed activity.')); return; }
    events.append(node('p', (run.label || 'Worker run') + ' · ' + run.status + ' · Started ' + time(run.started_at) +
      (run.ended_at ? ' · Ended ' + time(run.ended_at) : '') + ' · ' + runLength(run.timing)));
    events.append(node('p', 'All times are wall clock. Active compute and time spent waiting for approval are not measured separately.' +
      (request.status === 'completed' ? ' Finished execution is not acceptance of any board task; that is a separate review.' : '')));
    const link = node('a', 'Link to this local request / run'); link.className = 'run-link'; link.href = url(worker, 'all', request.id, request.run_key); events.append(link);
    if (request.runs?.length > 1) {
      const label = node('label', ' Retained attempts (saved status) '), select = node('select');
      select.setAttribute('aria-label', 'Retained attempts');
      for (const attempt of request.runs) {
        const option = node('option', (attempt.label || 'Worker run') + ' · ' + attempt.status + ' · ' + time(attempt.started_at) + ' · ' + runLength(attempt.timing));
        option.value = attempt.key; option.selected = attempt.key === request.run_key; select.append(option);
      }
      select.onchange = () => { selectedRun = select.value; el('events').replaceChildren(); history.replaceState(null, '', url(worker, view, request.id, selectedRun)); refresh(); };
      label.append(select); events.append(label);
    }
    const metadata = node('details'); metadata.dataset.key = 'metadata'; metadata.append(node('summary', 'Run metadata and authorized scope'));
    block(metadata, 'Recorded metadata (unreported fields remain unavailable)', { ...run, items: undefined, answer: undefined, request: undefined, task_snapshot: undefined }); events.append(metadata);
    for (const entry of run.items || []) activity(events, entry);
    if (run.items_truncated) events.append(node('p', 'Earlier activity omitted: only the latest 60 events are retained.'));
    if (!run.items?.length) events.append(node('p', 'Activity detail unavailable for this historical run.'));
    for (const d of events.querySelectorAll('details')) {
      d.open = expanded.has(d.dataset.key);
      const positions = scrollPositions.get(d.dataset.key) || [];
      [...d.querySelectorAll('pre')].forEach((p, i) => { if (positions[i]) { p.scrollLeft = positions[i][0]; p.scrollTop = positions[i][1]; } });
    }
    events.append(node('p', 'Activity updates automatically; expanded details stay open.'));
  }
  async function api(path, timeout = 4000) {
    if (!token) throw Error('Open the private launch link to connect.');
    const response = await fetch(path, { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store', signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw Error('View unavailable (' + response.status + ').');
    return response.json();
  }
  async function refresh() {
    const current = ++generation;
    el('overview').hidden = !!worker; el('worker-view').hidden = !worker;
    for (const id of ['overview-link', 'active-link', 'handled-link']) el(id).removeAttribute('aria-current');
    el(!worker ? 'overview-link' : ['handled', 'completed', 'cancelled', 'attention'].includes(view) ? 'handled-link' : 'active-link').setAttribute('aria-current', 'page');
    try {
      if (!worker) {
        const state = await api('/api/workers'); if (current !== generation || popup) return;
        el('workers').replaceChildren();
        const groups = new Map();
        for (const w of state.workers) {
          if (!groups.has(w.agent)) groups.set(w.agent, []);
          groups.get(w.agent).push(w);
        }
        for (const [agent, sessions] of groups) {
          const w = sessions.find(s => s.status !== 'Historical') || sessions[0];
          const card = node('div'); card.className = 'worker-card';
          const timer = clock(w.timers);
          card.append(node('h3', agent), node('p', '@' + agent + ' · ' + w.status + ' · ' + (w.mode || 'unknown mode')),
            node('p', (timer ? timer + ' · ' : '') + 'Last activity: ' + time(w.last_activity_at)));
          if (w.current_request) {
            boardReference(card, { kind: 'message', target: String(w.current_request.id), token: '^' + w.current_request.id, exists: true }, w);
            for (const r of w.current_request.references) boardReference(card, r, w);
          }
          const live = node('button', 'Open live view'); live.onclick = () => navigate(w.id);
          const handled = node('button', 'Handled / finished requests'); handled.onclick = () => navigate(w.id, 'handled');
          card.append(live, handled);
          const previous = sessions.filter(s => s.id !== w.id);
          if (previous.length) {
            const history = node('details'); history.dataset.agent = agent;
            history.open = overviewExpanded.has(agent);
            history.ontoggle = () => { if (history.open) overviewExpanded.add(agent); else overviewExpanded.delete(agent); };
            history.append(node('summary', 'Previous worker sessions (' + previous.length + ')'));
            for (const old of previous) {
              const row = node('p');
              row.append(node('span', (old.label || old.id) + ' · ' + old.status + ' '));
              const inspect = node('button', 'View requests'); inspect.onclick = () => navigate(old.id, 'all');
              row.append(inspect); history.append(row);
            }
            card.append(history);
          }
          el('workers').append(card);
        }
        el('identity').textContent = 'Configured local workers'; el('status').textContent = 'Overview'; el('status').className = '';
        el('freshness').textContent = 'Observed ' + new Date().toLocaleTimeString();
      } else {
        const state = await api('/api/state?worker=' + encodeURIComponent(worker) + '&view=' + encodeURIComponent(view) +
          (before ? '&before=' + before : '') + (selectedRun ? '&run=' + encodeURIComponent(selectedRun) : ''));
        if (current === generation) render(state);
      }
    } catch (error) {
      if (current !== generation) return;
      el('status').textContent = 'Disconnected'; el('status').className = 'error';
      el('freshness').textContent = error.message + ' Saved content may be stale.';
    }
  }
  // Long polling carries actual runner invalidations, not repeated file reads. Timeouts
  // reconcile listener-only transitions and dropped UDP notifications from durable snapshots.
  let stopped = false, streamController, streamEpoch = 0;
  window.addEventListener('pagehide', () => { stopped = true; streamEpoch++; streamController?.abort(); });
  window.addEventListener('pageshow', e => { if (e.persisted) { stopped = false; void listen(); } });
  async function listen() {
    const epoch = ++streamEpoch;
    let cursor = '';
    while (!stopped && epoch === streamEpoch) {
      streamController = new AbortController();
      try {
        const response = await fetch('/api/events?' + new URLSearchParams({cursor}), {
          headers: {Authorization: 'Bearer ' + token}, cache: 'no-store', signal: AbortSignal.any([streamController.signal, AbortSignal.timeout(25000)]),
        });
        if (!response.ok) throw Error('Activity connection unavailable.');
        cursor = (await response.json()).cursor;
        if (!stopped && epoch === streamEpoch) await refresh();
      } catch {
        if (stopped || epoch !== streamEpoch) break;
        el('status').textContent = 'Reconnecting';
        el('freshness').textContent = 'Saved content may be stale. Reconnecting to local activity…';
        await new Promise(resolve => setTimeout(resolve, 3000));
        cursor = '';
      }
    }
  }
  refresh(); void listen();
})();
