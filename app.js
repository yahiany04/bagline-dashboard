'use strict';

const get = id => document.getElementById(id);
const publicView = location.hostname.endsWith('.github.io');
const field = (parent, name) => parent.querySelector(`[data-field="${name}"]`);
const cards = [get('board-1'), get('board-2')];
const charts = [get('chart-0'), get('chart-1')];
const lanes = [get('lane-a'), get('lane-b')];
const controls = [...document.querySelectorAll('[data-mode]')];
const traces = [[], []];
const range = 60_000;
let pending = false;
let controlError = '';
let operationsBusy = false;
let liveState = null;
let editorInitialized = false;
let lastManifest = null;
let selectedTag = '';
let scanAwaiting = null;
const bagCards = new Map();
const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
let liveUrl = publicView ? null : '/api/live';

function setState(node, up, label = up ? 'Up' : 'Down') {
  node.textContent = label;
  node.dataset.state = up ? 'up' : 'down';
}

function renderBoard(board, index) {
  const card = cards[index];
  const app = board.app;
  card.classList.toggle('online', board.online);
  card.classList.toggle('offline', !board.online);
  card.querySelector('.board-status b').textContent = board.online ? 'Online' : 'Offline';
  setState(field(card, 'process'), Boolean(app));
  setState(field(card, 'routing'), Boolean(app?.registered && app?.routing));
  const readiness = Boolean(app?.service_ready || (index === 1 && board.fresh_rx));
  setState(field(card, 'service'), readiness,
    readiness ? (index === 0 ? 'Discovered' : 'Serving requests') : 'Unavailable');
}

function drawChart(index, now = performance.now()) {
  const panel = charts[index];
  const canvas = field(panel, 'chart');
  const {width, height} = canvas.getBoundingClientRect();
  if (!width || !height) return;
  const density = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * density);
  canvas.height = Math.round(height * density);
  const ctx = canvas.getContext('2d');
  ctx.scale(density, density);
  const points = traces[index];
  const tint = getComputedStyle(panel).getPropertyValue('--trace').trim();
  const maxValue = Math.max(.1, ...points.map(point => point.value));
  const scale = 10 ** Math.floor(Math.log10(maxValue));
  const ceiling = Math.ceil(maxValue * 1.07 / scale * 2) / 2 * scale;
  const left = 35;
  const right = width - 8;
  const top = 8;
  const bottom = height - 20;
  const x = time => left + (right - left) * (1 - (now - time) / range);
  const y = value => bottom - (bottom - top) * value / ceiling;
  ctx.strokeStyle = '#e5e1f1';
  ctx.fillStyle = '#696683';
  ctx.font = '10px Consolas, monospace';
  for (const fraction of [0, .5, 1]) {
    const tick = y(ceiling * fraction);
    ctx.beginPath();
    ctx.moveTo(left, tick);
    ctx.lineTo(right, tick);
    ctx.stroke();
    ctx.fillText(Number((ceiling * fraction).toFixed(2)).toString(), 0, tick + 3);
  }
  ctx.fillText('−60 s', left, height - 3);
  ctx.textAlign = 'right';
  ctx.fillText('now', right, height - 3);
  if (!points.length) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(left, 0, right - left + 4, bottom + 1);
  ctx.clip();
  ctx.beginPath();
  points.forEach((point, position) => {
    if (position === 0) ctx.moveTo(x(point.time), y(point.value));
    else ctx.lineTo(x(point.time), y(point.value));
  });
  ctx.strokeStyle = tint;
  ctx.lineWidth = 2;
  ctx.stroke();
  const end = points.at(-1);
  ctx.lineTo(x(end.time), bottom);
  ctx.lineTo(x(points[0].time), bottom);
  ctx.closePath();
  const fill = ctx.createLinearGradient(0, top, 0, bottom);
  fill.addColorStop(0, `${tint}45`);
  fill.addColorStop(1, `${tint}02`);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(x(end.time), y(end.value), 3, 0, Math.PI * 2);
  ctx.fillStyle = tint;
  ctx.fill();
  ctx.restore();
}

function animateBoarding(card, before) {
  if (!before || motion.matches || !card.animate) return;
  const after = card.getBoundingClientRect();
  const visible = after.left >= 0 && after.right <= window.innerWidth && before.top < window.innerHeight;
  if (!visible) return;
  const copy = card.cloneNode(true);
  copy.tabIndex = -1;
  copy.setAttribute('aria-hidden', 'true');
  copy.classList.add('bag-in-flight');
  Object.assign(copy.style, {left: `${before.left}px`, top: `${before.top}px`, width: `${before.width}px`});
  document.body.append(copy);
  const animation = copy.animate([
    {transform: 'translate(0, 0) rotate(-3deg)', opacity: 1},
    {transform: `translate(${after.left - before.left}px, ${after.top - before.top}px)`, opacity: .2},
  ], {duration: 320, easing: 'cubic-bezier(.22,.8,.35,1)'});
  animation.onfinish = () => copy.remove();
}

function makeBagCard(tag) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'bag';
  card.dataset.tag = tag;
  const suitcase = document.createElement('i');
  suitcase.className = 'case';
  suitcase.setAttribute('aria-hidden', 'true');
  const id = document.createElement('strong');
  id.textContent = tag;
  const label = document.createElement('small');
  card.append(suitcase, id, label);
  card.addEventListener('click', () => {
    const input = get('tag-input');
    if (!card.classList.contains('loaded')) input.value = tag;
    else if (input.value === selectedTag) input.value = '';
    selectedTag = tag;
    renderBags(liveState || unavailable);
  });
  return card;
}

function showBagDetails(data, baggage) {
  const tag = baggage?.tags.find(bag => bag.tag === selectedTag);
  const ramp = data.boards[1].app?.baggage;
  const seenAtGate = Boolean(tag?.loaded);
  const seenAtRamp = seenAtGate || (baggage?.revision === ramp?.revision && Boolean(
    ramp?.tags.some(bag => bag.tag === selectedTag && bag.loaded)));
  get('selected-tag').textContent = tag ? tag.tag : 'Bag status';
  get('bag-details-empty').hidden = Boolean(tag);
  get('bag-steps').hidden = !tag;
  for (const [id, done] of [['step-manifest', Boolean(tag)], ['step-ramp', seenAtRamp], ['step-gate', seenAtGate]]) {
    const step = get(id);
    if (step.dataset.done === String(done)) continue;
    step.dataset.done = String(done);
    step.setAttribute('aria-label', `${step.textContent}: ${done ? 'complete' : 'pending'}`);
  }
  if (scanAwaiting && baggage?.revision === scanAwaiting.revision &&
      baggage.tags.some(bag => bag.tag === scanAwaiting.tag && bag.loaded)) {
    get('notice').textContent = `${scanAwaiting.tag} confirmed at the gate.`;
    scanAwaiting = null;
  }
}

function renderBags(data) {
  const received = data.baggage;
  if (received && (received.revision !== lastManifest?.revision || received.ramp_synced)) {
    if (received.revision !== lastManifest?.revision) {
      if (get('tag-input').value === selectedTag) get('tag-input').value = '';
      if (lastManifest) get('notice').textContent = '';
      selectedTag = '';
      scanAwaiting = null;
    }
    lastManifest = received;
  }
  const baggage = lastManifest;
  const tags = baggage?.tags || [];
  const flight = baggage?.flight;
  const loaded = tags.filter(bag => bag.loaded).length;
  get('flight-label').textContent = flight ? `FLIGHT ${flight}` : 'FLIGHT DESK';
  get('flight-summary').textContent = !flight ? (publicView ? 'Waiting for a live flight manifest.' : 'Publish a manifest to start confirming bags.')
    : !data.scan_ready ? 'Showing the last status received at the gate.'
    : loaded === tags.length ? 'Every bag has a loading confirmation.'
    : `${tags.length - loaded} of ${tags.length} bags still need a loading confirmation.`;
  const progress = get('progress');
  const total = tags.length || 1;
  if (progress.max !== total) progress.max = total;
  if (progress.value !== loaded) progress.value = loaded;
  get('progress-label').textContent = flight ? `${loaded} / ${tags.length} loaded` : 'No manifest';
  get('manifest-state').textContent = !flight ? 'Waiting for manifest' : data.scan_ready ? 'Ramp synced' : 'Waiting for ramp';
  get('manifest-state').classList.toggle('ready', data.scan_ready);
  get('pending-count').textContent = tags.length - loaded;
  get('loaded-count').textContent = loaded;
  get('empty').textContent = tags.length ? 'The ramp is clear.'
    : publicView ? 'Waiting for a live manifest.' : 'Publish a manifest to add bags.';
  get('empty').hidden = tags.length > loaded;
  get('hold-empty').hidden = loaded > 0;
  get('scan-submit').disabled = operationsBusy || !data.scan_ready;
  get('manifest-submit').disabled = operationsBusy || !data.boards[0].app?.baggage || Boolean(data.switching);
  if (!editorInitialized && data.boards[0].app?.baggage) {
    get('manifest-editor').open = !flight;
    editorInitialized = true;
  }
  for (const [tag, card] of bagCards) {
    if (tags.some(bag => bag.tag === tag)) continue;
    card.remove();
    bagCards.delete(tag);
  }
  tags.forEach(({tag, loaded: confirmed}, index) => {
    const card = bagCards.get(tag) || makeBagCard(tag);
    bagCards.set(tag, card);
    card.classList.toggle('loaded', confirmed);
    card.dataset.color = index % 3;
    card.setAttribute('aria-pressed', String(selectedTag === tag));
    const label = confirmed ? 'Loaded' : 'Pending scan';
    const small = card.querySelector('small');
    if (small.textContent !== label) small.textContent = label;
    const destination = get(confirmed ? 'loaded-bags' : 'bags');
    if (card.parentElement !== destination) {
      const before = confirmed && card.parentElement?.id === 'bags' ? card.getBoundingClientRect() : null;
      const focused = document.activeElement === card;
      destination.append(card);
      if (focused) card.focus({preventScroll: true});
      animateBoarding(card, before);
    }
  });
  showBagDetails(data, baggage);
}

function render(data) {
  liveState = data;
  const now = performance.now();
  const mode = data.mode;
  const systemLive = mode === 'tcp' || mode === 'udp';
  const bothOnline = data.boards.every(board => board.online);
  get('system-status').textContent = systemLive ? 'Traffic live' : bothOnline ? 'Boards reachable' : 'Board offline';
  get('system-dot').className = `dot ${systemLive ? 'up' : bothOnline ? '' : 'down'}`;
  get('link-dot').classList.toggle('up', data.deliveries.some(delivery => delivery.active));
  const modeLabel = get('active-mode');
  modeLabel.textContent = data.switching ? `Switching to ${data.switching.toUpperCase()}…`
    : systemLive ? `${mode.toUpperCase()} on wire` : mode === 'mismatch' ? 'Transport mismatch' : 'No active transport';
  modeLabel.classList.toggle('live', systemLive);
  const notice = get('transport-notice');
  notice.textContent = controlError || data.error || '';
  notice.dataset.error = String(Boolean(notice.textContent));
  for (const button of controls) {
    button.disabled = Boolean(pending || data.switching || !bothOnline);
    button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  }

  data.boards.forEach(renderBoard);
  renderBags(data);

  data.deliveries.forEach((delivery, index) => {
    const panel = charts[index];
    const value = delivery.bytes_per_sec / 1000;
    lanes[index].classList.toggle('active', delivery.active);
    field(panel, 'goodput').textContent = value.toFixed(1);
    field(panel, 'submitted').textContent = `${(data.boards[index].rates.tx_bytes / 1000).toFixed(1)} kB/s`;
    field(panel, 'messages').textContent = `${delivery.messages_per_sec.toFixed(0)} msg/s`;
    field(panel, 'ratio').textContent = delivery.ratio == null ? '—' : `${(delivery.ratio * 100).toFixed(1)}%`;
    const points = traces[index];
    points.push({time: now, value});
    while (points.length && now - points[0].time > range) points.shift();
    drawChart(index, now);
  });
  get('last-update').textContent = `Updated ${new Date().toLocaleTimeString()}`;
}

const unavailable = {
  boards: [1, 2].map(() => ({online: false, app: null, rates: {tx_bytes: 0}})),
  deliveries: [1, 2].map(() => ({active: false, bytes_per_sec: 0, messages_per_sec: 0, ratio: null})),
  baggage: null, scan_ready: false,
};

async function poll() {
  try {
    if (!liveUrl) {
      const source = await fetch('live-source.json', {cache: 'no-store', signal: AbortSignal.timeout(3000)});
      if (!source.ok) throw new Error(`HTTP ${source.status}`);
      const {url} = await source.json();
      liveUrl = new URL(url);
      if (liveUrl.protocol !== 'https:') throw new Error('Expected an HTTPS live feed');
    }
    const response = await fetch(liveUrl, {cache: 'no-store', signal: AbortSignal.timeout(publicView ? 2500 : 700)});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    render(await response.json());
  } catch {
    render(unavailable);
    if (publicView) liveUrl = null;
    get('system-status').textContent = publicView ? 'Live feed unavailable' : 'Dashboard disconnected';
    get('last-update').textContent = 'Waiting for live counters';
  } finally {
    window.setTimeout(poll, publicView ? 1000 : 250);
  }
}

const messages = {
  invalid_input: 'Enter a flight code and unique tags using letters, numbers, or hyphens.',
  invalid_tag: 'Use letters, numbers, or hyphens for the bag tag.',
  unknown_tag: 'This tag is missing from the current manifest.',
  wrong_manifest: 'Wait for the ramp to receive this manifest, then try again.',
  application_unavailable: 'The board did not confirm the request. Check its status and retry.',
  storage_failure: 'The board could not save this change. Check its log and retry.',
};

async function submit(path, payload, success) {
  if (operationsBusy) return;
  operationsBusy = true;
  get('notice').textContent = '';
  renderBags(liveState || unavailable);
  try {
    const response = await fetch(path, {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload), signal: AbortSignal.timeout(3000)});
    const result = await response.json();
    if (!response.ok) throw new Error(messages[result.error] || 'Could not save this change. Try again.');
    get('notice').dataset.error = 'false';
    get('notice').textContent = success(result);
  } catch (error) {
    get('notice').dataset.error = 'true';
    get('notice').textContent = error.message;
  } finally {
    operationsBusy = false;
    renderBags(liveState || unavailable);
  }
}

get('manifest-form').addEventListener('submit', event => {
  event.preventDefault();
  if (publicView) return;
  const flight = get('flight-input').value.trim().toUpperCase();
  const tags = get('tags-input').value.toUpperCase().split(/[\s,]+/).filter(Boolean);
  submit('/api/manifest', {flight, tags}, () => {
    get('manifest-editor').open = false;
    return `Flight ${flight} saved at the gate. Waiting for the ramp to confirm the manifest.`;
  });
});

get('scan-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (publicView || !liveState?.scan_ready || operationsBusy) return;
  const tag = get('tag-input').value.trim().toUpperCase();
  const revision = liveState.baggage.revision;
  selectedTag = tag;
  await submit('/api/scan', {tag, revision}, result => {
    get('tag-input').value = '';
    if (result.duplicate) return `${tag} already recorded at the ramp.`;
    scanAwaiting = {tag, revision};
    return `${tag} saved at the ramp. Waiting for the gate confirmation.`;
  });
  get('tag-input').focus();
});

for (const button of controls) {
  button.addEventListener('click', async () => {
    if (publicView || pending || button.getAttribute('aria-pressed') === 'true') return;
    pending = true;
    controlError = '';
    controls.forEach(control => { control.disabled = true; });
    try {
      const response = await fetch('/api/transport', {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({transport: button.dataset.mode}), signal: AbortSignal.timeout(2000)});
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch {
      controlError = 'Could not switch transport. Check both boards and try again.';
    } finally {
      pending = false;
    }
  });
}

async function showComparison() {
  try {
    const response = await fetch(publicView ? 'comparison.json' : '/api/comparison',
      {cache: 'no-store', signal: AbortSignal.timeout(publicView ? 3000 : 1500)});
    if (!response.ok) return;
    const {runs} = await response.json();
    if (!Array.isArray(runs) || runs.length !== 2) return;
    const rows = runs.map(run => {
      const row = document.createElement('div');
      row.className = 'comparison-row';
      const mode = document.createElement('strong');
      mode.textContent = run.mode;
      const goodput = document.createElement('span');
      goodput.textContent = `${run.board_2.goodput_kB_s.toFixed(2)} kB/s delivered at ${run.board_1.submitted_msg_s.toFixed(2)} requests/s`;
      const share = document.createElement('span');
      share.textContent = `${(run.approx_payload_efficiency * 100).toFixed(1)}% payload share`;
      row.append(mode, goodput, share);
      return row;
    });
    get('comparison-results').replaceChildren(...rows);
    get('comparison').hidden = false;
  } catch {
    // Live board status still works when no saved comparison is available.
  }
}

window.addEventListener('resize', () => charts.forEach((_, index) => drawChart(index)));
if (publicView) {
  document.documentElement.classList.add('public-view');
  get('scanner-title').textContent = 'Live visitor view';
  get('scan-help').textContent = 'Select a suitcase to follow its loading status. The demo operator controls scans and transport.';
}
showComparison();
poll();
