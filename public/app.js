// Everything shown comes from prompts, transcripts or generated output, so it
// is only ever inserted as text (never innerHTML).
const $ = (id) => document.getElementById(id);
const DEVICES = { desktop: { width: 1280 }, tablet: { width: 820, height: 1180 }, phone: { width: 390, height: 844 } };
const SITE_SANDBOX = 'allow-scripts allow-forms allow-popups allow-same-origin';
const narrow = matchMedia('(max-width: 760px)');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

const panels = [...document.querySelectorAll('.side')].map((root) => ({ root, position: root.dataset.position }));
let run = null;
let view = 'both';
let device = narrow.matches ? 'phone' : 'desktop';

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

async function api(path, body) {
  let res;
  try {
    res = await fetch(`/api${path}`, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch {
    throw new Error('The tastetest server is not responding. Start it again in your terminal, then reload this page.');
  }
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
  return data;
}

// ---------- formatting ----------

const skillNames = (skills) => (skills.length ? skills.join(', ') : 'No skills');
const shortDate = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const orDash = (value, format) => (value == null ? 'Unknown' : format(value));

function duration(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** Sessions may report a plugin skill as "plugin:skill". */
const sameSkill = (used, name) => used === name || used.split(':').pop() === name.split(':').pop();
const wasUsed = (side, name) => side.usedSkills.some((used) => sameSkill(used, name));

// ---------- sites ----------

const isBuilding = (side) => side.status === 'pending' || side.status === 'running';

function renderPane(panel, side) {
  // Rebuilding an iframe reloads the site, so only do it when something changed.
  const signature = JSON.stringify([side.url, side.status, side.error]);
  if (panel.signature === signature) return;
  panel.signature = signature;

  panel.stage = el('div', { className: 'stage' });
  panel.frame = null;
  const label = panel.position === 'left' ? 'Left site' : 'Right site';
  let notice = null;
  if (side.status === 'failed') {
    notice = el('div', { className: 'notice' },
      el('h3', { textContent: side.url ? 'This build stopped early' : 'This site was not built' }),
      el('p', { textContent: side.error || 'No reason was recorded.' }));
  } else if (isBuilding(side)) {
    notice = el('div', { className: 'notice' },
      el('h3', { textContent: 'Still building' }),
      el('p', { textContent: 'The site appears here when it is ready.' }));
  } else if (!side.url) {
    notice = el('div', { className: 'notice' },
      el('h3', { textContent: 'No page to show' }),
      el('p', { textContent: 'The build finished, but its HTML file is missing.' }));
  }
  if (side.url) {
    panel.frame = el('iframe', { title: label, referrerPolicy: 'no-referrer' });
    panel.frame.setAttribute('sandbox', SITE_SANDBOX);
    panel.frame.src = side.url;
    panel.sizer = el('div', { className: 'sizer' }, panel.frame);
    panel.stage.append(panel.sizer);
  }
  panel.plate = el('div', { className: 'plate' });
  panel.sleeve = null;
  panel.root.classList.toggle('empty', !side.url);
  panel.root.replaceChildren(...[side.url && notice, panel.stage, panel.plate].filter(Boolean));
  if (!side.url) panel.stage.append(notice);
}

function openLink(side, position) {
  return side.url && el('a', {
    className: 'open', href: side.url, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open in new tab',
    ariaLabel: `Open in new tab: ${position} site`,
  });
}

/** The label under a site: covered by a sleeve until the reveal takes it off. */
function renderPlate(panel, side, animate) {
  const position = panel.position === 'left' ? 'Left' : 'Right';
  if (!run.revealed) {
    panel.sleeve = el('div', { className: 'sleeve' },
      el('strong', { textContent: position }),
      el('span', { className: 'covered', textContent: 'Skills hidden until you vote' }),
      openLink(side, panel.position));
    panel.plate.replaceChildren(panel.sleeve);
    return;
  }
  const picked = run.vote && run.vote === side.key;
  const label = el('div', { className: 'label' },
    el('span', { className: 'where', textContent: position }),
    el('strong', { textContent: skillNames(side.skills) }),
    picked && el('span', { className: 'pick', textContent: 'Your pick' }),
    openLink(side, panel.position));
  const { sleeve } = panel;
  panel.sleeve = null;
  panel.plate.replaceChildren(label);
  if (sleeve && animate && !reducedMotion.matches) {
    sleeve.inert = true;
    sleeve.classList.add('off');
    panel.plate.append(sleeve);
    sleeve.addEventListener('animationend', () => sleeve.remove());
  }
}

/** Gives each iframe a true device width and scales it down to fit its stage. */
function fit() {
  if (!run) return;
  const target = DEVICES[device];
  let shown = null;
  for (const panel of panels) {
    if (!panel.frame) continue;
    const { clientWidth: w, clientHeight: h } = panel.stage;
    if (!w || !h) continue;
    const width = device === 'desktop' ? Math.max(target.width, w) : target.width;
    const scale = Math.min(1, w / width);
    const height = Math.min(h / scale, target.height ?? Infinity);
    Object.assign(panel.frame.style, { width: `${width}px`, height: `${height}px`, transform: `scale(${scale})` });
    Object.assign(panel.sizer.style, { width: `${width * scale}px`, height: `${height * scale}px` });
    if (view !== panel.position && view !== 'both') continue;
    shown ??= { width, scale };
  }
  const percent = shown && Math.round(shown.scale * 100);
  $('scale').textContent = shown ? `${shown.width} px wide${percent < 100 ? `, shown at ${percent}%` : ''}` : '';
}

function setView(next) {
  view = next;
  $('sides').dataset.view = view;
  for (const input of document.querySelectorAll('[name=view]')) input.checked = input.value === view;
  fit();
}
function setDevice(next) {
  device = next;
  $('sides').dataset.device = device;
  for (const input of document.querySelectorAll('[name=device]')) input.checked = input.value === device;
  fit();
}
const flip = () => setView(view === 'left' ? 'right' : 'left');

// ---------- results ----------

function skillsCell(side) {
  if (!side.skills.length) return 'None given';
  return el('ul', {}, ...side.skills.map((name) => el('li', {},
    el('span', { textContent: name }),
    el('span', { className: wasUsed(side, name) ? 'used' : 'unused', textContent: wasUsed(side, name) ? 'Used' : 'Not used' }))));
}

function renderResults() {
  $('results').hidden = !run.revealed;
  if (!run.revealed) return;
  const [left, right] = run.sides;
  const winner = run.sides.find((s) => s.key === run.vote);
  $('verdict').textContent = winner ? `You picked ${winner.skills.length ? skillNames(winner.skills) : 'the site with no skills'}`
    : run.vote === 'tie' ? 'You called it a tie'
      : run.blind ? 'Revealed without a vote' : 'How they were built';

  const idle = run.sides.filter((s) => s.status === 'done' && s.skills.length && !s.skills.some((n) => wasUsed(s, n)));
  $('caution').hidden = !idle.length;
  $('caution').textContent = idle.length === 2
    ? 'Neither side opened the skills it was given, so this result says little about them.'
    : idle.length ? `The ${idle[0].position} side never opened ${skillNames(idle[0].skills)}, so this result says little about ${idle[0].skills.length > 1 ? 'those skills' : 'that skill'}.` : '';

  const extras = (s) => s.usedSkills.filter((used) => !s.skills.some((name) => sameSkill(used, name)));
  const rows = [
    ['Skills', skillsCell],
    run.sides.some((s) => extras(s).length) && ['Other skills used', (s) => extras(s).join(', ') || 'None'],
    ['Time', (s) => orDash(s.durationMs, duration)],
    ['Cost', (s) => orDash(s.costUsd, (n) => `$${n.toFixed(2)}`)],
    ['Turns', (s) => orDash(s.turns, (n) => n.toLocaleString())],
    ['Output tokens', (s) => orDash(s.outputTokens, (n) => n.toLocaleString())],
    ['Model', (s) => s.model ?? 'Unknown'],
  ].filter(Boolean);
  $('facts').replaceChildren(...rows.map(([name, value]) => el('tr', {},
    el('td', {}, value(left)), el('th', { scope: 'row', textContent: name }), el('td', {}, value(right)))));
}

// ---------- run ----------

function render(next, { animate = false } = {}) {
  run = next;
  $('run').hidden = false;
  document.title = `${run.prompt.slice(0, 60)} | tastetest`;
  $('prompt').textContent = run.prompt;
  const building = run.sides.some(isBuilding);
  const nothing = run.sides.every((s) => !s.url);
  panels.forEach((panel, i) => {
    renderPane(panel, run.sides[i]);
    renderPlate(panel, run.sides[i], animate);
  });
  $('ballot').hidden = run.blind && run.revealed;
  $('question').textContent = building ? 'You can vote when both sites are ready'
    : nothing ? 'There is nothing to compare in this run' : 'Which site is better?';
  for (const button of document.querySelectorAll('[data-choice]')) {
    button.disabled = building || nothing;
    if (run.revealed) {
      const side = run.sides.find((s) => s.position === button.dataset.choice);
      button.setAttribute('aria-pressed', String(!!run.vote && run.vote === (side?.key ?? 'tie')));
    }
  }
  $('reveal').hidden = run.revealed || building;
  renderResults();
  setView(view);
  setDevice(device);
  clampPrompt();
}

function clampPrompt() {
  const h1 = $('prompt');
  if (!h1.classList.contains('full')) $('prompt-toggle').hidden = h1.scrollHeight <= h1.clientHeight + 2;
}

async function submit(action, body) {
  const buttons = [...document.querySelectorAll('.ballot button')];
  for (const b of buttons) b.disabled = true;
  $('problem').textContent = '';
  try {
    render(await api(`/runs/${run.id}/${action}`, body), { animate: true });
    if (run.blind) {
      setView('both');
      $('verdict').focus({ preventScroll: true });
      $('results').scrollIntoView({ block: 'end', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
    }
  } catch (e) {
    $('problem').textContent = e.status === 409 ? `${e.message}. Reload to see where it stands.` : e.message;
  } finally {
    // Also after a success: a vote on a run that is not blind can be changed.
    for (const b of buttons) b.disabled = false;
  }
}

/** While the builder is still working, keep the page up to date. */
async function poll() {
  if (!run.sides.some(isBuilding)) return;
  await new Promise((resolve) => { setTimeout(resolve, 3000); });
  try {
    const next = await api(`/runs/${run.id}`);
    if (JSON.stringify(next) !== JSON.stringify(run)) render(next);
  } catch { /* the server may be back on the next try */ }
  poll();
}

function showMessage(title, text, command) {
  $('message').hidden = false;
  $('message-title').textContent = title;
  $('message-text').textContent = text;
  $('message-command').hidden = !command;
  $('message-command').firstChild.textContent = command ?? '';
}

// ---------- past runs ----------

const outcome = (r) => (r.winner ? `Picked ${skillNames(r.winner)}` : r.vote === 'tie' ? 'Tie' : 'No vote');

async function openRuns() {
  try {
    const runs = await api('/runs');
    $('runs-list').replaceChildren(...runs.map((r) => {
      const link = el('a', { href: `/runs/${r.id}` },
        el('span', { className: 'runs-prompt', textContent: r.prompt }),
        el('span', { className: 'runs-meta' },
          el('span', { textContent: outcome(r) }), el('time', { dateTime: r.createdAt, textContent: shortDate(r.createdAt) })));
      if (r.id === run?.id) link.setAttribute('aria-current', 'page');
      return el('li', {}, link);
    }));
    $('runs').showModal();
  } catch (e) { $('problem').textContent = e.message; }
}

// ---------- wiring ----------

for (const input of document.querySelectorAll('[name=view]')) input.addEventListener('change', () => setView(input.value));
for (const input of document.querySelectorAll('[name=device]')) input.addEventListener('change', () => setDevice(input.value));
$('flip').addEventListener('click', flip);
for (const button of document.querySelectorAll('[data-choice]')) {
  button.addEventListener('click', () => submit('vote', { choice: button.dataset.choice }));
}
$('reveal').addEventListener('click', () => submit('reveal', {}));
$('prompt-toggle').addEventListener('click', () => {
  const full = $('prompt').classList.toggle('full');
  $('prompt-toggle').textContent = full ? 'Show less' : 'Show full prompt';
  $('prompt-toggle').setAttribute('aria-expanded', String(full));
});
$('open-runs').addEventListener('click', openRuns);
$('close-runs').addEventListener('click', () => $('runs').close());
$('runs').addEventListener('click', (e) => { if (e.target === $('runs')) $('runs').close(); });

const SHORTCUTS = {
  1: () => setView('left'), 2: () => setView('right'), 3: () => setView('both'), f: flip,
  d: () => setDevice('desktop'), t: () => setDevice('tablet'), p: () => setDevice('phone'),
};
addEventListener('keydown', (e) => {
  if (!run || e.ctrlKey || e.metaKey || e.altKey || e.repeat || $('runs').open) return;
  SHORTCUTS[e.key.toLowerCase()]?.();
});
new ResizeObserver(() => { fit(); clampPrompt(); }).observe($('sides'));

async function start() {
  try {
    const runs = await api('/runs');
    $('open-runs').hidden = !runs.length;
    const id = location.pathname.match(/^\/runs\/([^/]+)/)?.[1] ?? runs[0]?.id;
    if (!id) {
      showMessage('Nothing to taste yet', 'Run this in your terminal. Claude builds the site twice, once with the skill and once without, and both appear here for you to judge.',
        'tastetest "a landing page for a bakery" --a frontend-design');
      return;
    }
    render(await api(`/runs/${id}`));
    poll();
  } catch (e) {
    if (e.status === 404) showMessage('This run does not exist', 'It may have been deleted. Choose another from Past runs, or start a new one from your terminal.');
    else showMessage('The run could not be loaded', e.message);
  }
}
start();
