// Everything shown comes from prompts, transcripts or generated output, so it
// is only ever inserted as text (never innerHTML).
import type { Position, RevealedSideView, RunSummary, RunView, SideView } from '../api.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const DEVICES: Record<'desktop' | 'tablet' | 'phone', { width: number; height?: number }> = { desktop: { width: 1280 }, tablet: { width: 820, height: 1180 }, phone: { width: 390, height: 844 } };
const SITE_SANDBOX = 'allow-scripts allow-forms allow-popups allow-same-origin';
const narrow = matchMedia('(max-width: 760px)');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

type View = Position | 'both';
type Device = keyof typeof DEVICES;

interface Panel {
  root: HTMLElement;
  position: Position;
  /** What the pane currently shows, to avoid reloading the site for nothing. */
  signature: string;
  stage: HTMLElement;
  sizer: HTMLElement;
  plate: HTMLElement;
  frame: HTMLIFrameElement | null;
  sleeve: HTMLElement | null;
}

const panels = [...document.querySelectorAll<HTMLElement>('.side')].map((root): Panel => ({
  root, position: root.dataset.position as Position, signature: '',
  stage: el('div'), sizer: el('div'), plate: el('div'), frame: null, sleeve: null,
}));
const viewInputs = document.querySelectorAll<HTMLInputElement>('[name=view]');
const deviceInputs = document.querySelectorAll<HTMLInputElement>('[name=device]');
const choiceButtons = document.querySelectorAll<HTMLButtonElement>('[data-choice]');
let run: RunView | null = null;
let view: View = 'both';
let device: Device = narrow.matches ? 'phone' : 'desktop';

type Child = Node | string | null | undefined | false;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function api<T>(path: string, body?: object): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch {
    throw new Error('The tastetest server is not responding. Start it again in your terminal, then reload this page.');
  }
  const data: unknown = await res.json();
  if (!res.ok) throw new ApiError((data as { error: string }).error, res.status);
  return data as T;
}

// ---------- formatting ----------

const skillNames = (skills: string[]) => (skills.length ? skills.join(', ') : 'No skills');
const shortDate = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const orDash = <T>(value: T | null, format: (value: T) => string) => (value == null ? 'Unknown' : format(value));

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** Sessions may report a plugin skill as "plugin:skill". */
const sameSkill = (used: string, name: string) => used === name || used.split(':').pop() === name.split(':').pop();
const wasUsed = (side: RevealedSideView, name: string) => side.usedSkills.some((used) => sameSkill(used, name));

// ---------- sites ----------

const isBuilding = (side: SideView) => side.status === 'pending' || side.status === 'running';

function renderPane(panel: Panel, side: SideView): void {
  // Rebuilding an iframe reloads the site, so only do it when something changed.
  const signature = JSON.stringify([side.url, side.status, side.error]);
  if (panel.signature === signature) return;
  panel.signature = signature;

  panel.stage = el('div', { className: 'stage' });
  panel.frame = null;
  const label = panel.position === 'left' ? 'Left site' : 'Right site';
  let notice: HTMLElement | null = null;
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
  panel.root.replaceChildren(...[side.url ? notice : null, panel.stage, panel.plate].filter((n) => n !== null));
  if (!side.url && notice) panel.stage.append(notice);
}

function openLink(side: SideView): Child {
  return side.url !== null && el('a', {
    className: 'open', href: side.url, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open in new tab',
    ariaLabel: `Open in new tab: ${side.position} site`,
  });
}

/** The label under a site: covered by a sleeve until the reveal takes it off. */
function renderPlate(panel: Panel, run: RunView, index: number, animate: boolean): void {
  const position = panel.position === 'left' ? 'Left' : 'Right';
  if (!run.revealed) {
    const side = run.sides[index]!;
    panel.sleeve = el('div', { className: 'sleeve' },
      el('strong', { textContent: position }),
      el('span', { className: 'covered', textContent: 'Skills hidden until you vote' }),
      openLink(side));
    panel.plate.replaceChildren(panel.sleeve);
    return;
  }
  const side = run.sides[index]!;
  const picked = run.vote === side.key;
  const label = el('div', { className: 'label' },
    el('span', { className: 'where', textContent: position }),
    el('strong', { textContent: skillNames(side.skills) }),
    picked && el('span', { className: 'pick', textContent: 'Your pick' }),
    openLink(side));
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

function describeScale({ width, scale }: { width: number; scale: number }): string {
  const percent = Math.round(scale * 100);
  return `${width} px wide${percent < 100 ? `, shown at ${percent}%` : ''}`;
}

/** Gives each iframe a true device width and scales it down to fit its stage. */
function fit() {
  if (!run) return;
  const target = DEVICES[device];
  let shown: { width: number; scale: number } | null = null;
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
  $('scale').textContent = shown ? describeScale(shown) : '';
}

function setView(next: View): void {
  view = next;
  $('sides').dataset.view = view;
  for (const input of viewInputs) input.checked = input.value === view;
  fit();
}
function setDevice(next: Device): void {
  device = next;
  $('sides').dataset.device = device;
  for (const input of deviceInputs) input.checked = input.value === device;
  fit();
}
const flip = () => setView(view === 'left' ? 'right' : 'left');

// ---------- results ----------

function skillsCell(side: RevealedSideView): Child {
  if (!side.skills.length) return 'None given';
  return el('ul', {}, ...side.skills.map((name) => el('li', {},
    el('span', { textContent: name }),
    el('span', { className: wasUsed(side, name) ? 'used' : 'unused', textContent: wasUsed(side, name) ? 'Used' : 'Not used' }))));
}

function renderResults(run: RunView): void {
  $('results').hidden = !run.revealed;
  if (!run.revealed) return;
  const [left, right] = run.sides as [RevealedSideView, RevealedSideView];
  const winner = run.sides.find((s) => s.key === run.vote);
  $('verdict').textContent = winner ? `You picked ${winner.skills.length ? skillNames(winner.skills) : 'the site with no skills'}`
    : run.vote === 'tie' ? 'You called it a tie'
      : run.blind ? 'Revealed without a vote' : 'How they were built';

  const idle = run.sides.filter((s) => s.status === 'done' && s.skills.length && !s.skills.some((n) => wasUsed(s, n)));
  $('caution').hidden = !idle.length;
  $('caution').textContent = idle.length === 2
    ? 'Neither side opened the skills it was given, so this result says little about them.'
    : idle[0] ? `The ${idle[0].position} side never opened ${skillNames(idle[0].skills)}, so this result says little about ${idle[0].skills.length > 1 ? 'those skills' : 'that skill'}.` : '';

  const extras = (s: RevealedSideView) => s.usedSkills.filter((used) => !s.skills.some((name) => sameSkill(used, name)));
  const rows: [string, (side: RevealedSideView) => Child][] = [
    ['Skills', skillsCell],
    ['Time', (s) => orDash(s.durationMs, duration)],
    ['Cost', (s) => orDash(s.costUsd, (n) => `$${n.toFixed(2)}`)],
    ['Turns', (s) => orDash(s.turns, (n) => n.toLocaleString())],
    ['Output tokens', (s) => orDash(s.outputTokens, (n) => n.toLocaleString())],
    ['Model', (s) => s.model ?? 'Unknown'],
  ];
  if (run.sides.some((s) => extras(s).length)) rows.splice(1, 0, ['Other skills used', (s) => extras(s).join(', ') || 'None']);
  $('facts').replaceChildren(...rows.map(([name, value]) => el('tr', {},
    el('td', {}, value(left)), el('th', { scope: 'row', textContent: name }), el('td', {}, value(right)))));
}

// ---------- run ----------

function render(next: RunView, { animate = false } = {}): void {
  run = next;
  $('run').hidden = false;
  document.title = `${run.prompt.slice(0, 60)} | tastetest`;
  $('prompt').textContent = run.prompt;
  const building = run.sides.some(isBuilding);
  const nothing = run.sides.every((s) => !s.url);
  panels.forEach((panel, i) => {
    renderPane(panel, next.sides[i]!);
    renderPlate(panel, next, i, animate);
  });
  $('ballot').hidden = run.blind && run.revealed;
  $('question').textContent = building ? 'You can vote when both sites are ready'
    : nothing ? 'There is nothing to compare in this run' : 'Which site is better?';
  for (const button of choiceButtons) {
    button.disabled = building || nothing;
    if (run.revealed) {
      const side = run.sides.find((s) => s.position === button.dataset.choice);
      button.setAttribute('aria-pressed', String(!!run.vote && run.vote === (side?.key ?? 'tie')));
    }
  }
  $('reveal').hidden = run.revealed || building;
  renderResults(run);
  setView(view);
  setDevice(device);
  clampPrompt();
}

function clampPrompt() {
  const h1 = $('prompt');
  if (!h1.classList.contains('full')) $('prompt-toggle').hidden = h1.scrollHeight <= h1.clientHeight + 2;
}

async function submit(action: 'vote' | 'reveal', body: object): Promise<void> {
  if (!run) return;
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('.ballot button')];
  for (const b of buttons) b.disabled = true;
  $('problem').textContent = '';
  try {
    render(await api<RunView>(`/runs/${run.id}/${action}`, body), { animate: true });
    if (run.blind) {
      setView('both');
      $('verdict').focus({ preventScroll: true });
      $('results').scrollIntoView({ block: 'end', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
    }
  } catch (e) {
    $('problem').textContent = e instanceof ApiError && e.status === 409 ? `${e.message}. Reload to see where it stands.` : messageOf(e);
  } finally {
    // Also after a success: a vote on a run that is not blind can be changed.
    for (const b of buttons) b.disabled = false;
  }
}

/** While the builder is still working, keep the page up to date. */
async function poll(): Promise<void> {
  if (!run?.sides.some(isBuilding)) return;
  await new Promise((resolve) => { setTimeout(resolve, 3000); });
  try {
    const next = await api<RunView>(`/runs/${run.id}`);
    if (JSON.stringify(next) !== JSON.stringify(run)) render(next);
  } catch { /* the server may be back on the next try */ }
  void poll();
}

function showMessage(title: string, text: string, command?: string): void {
  $('message').hidden = false;
  $('message-title').textContent = title;
  $('message-text').textContent = text;
  $('message-command').hidden = !command;
  $('message-command').firstChild!.textContent = command ?? '';
}

// ---------- past runs ----------

const outcome = (r: RunSummary) => (r.winner ? `Picked ${skillNames(r.winner)}` : r.vote === 'tie' ? 'Tie' : 'No vote');

const runsDialog = $<HTMLDialogElement>('runs');

async function openRuns(): Promise<void> {
  try {
    const runs = await api<RunSummary[]>('/runs');
    $('runs-list').replaceChildren(...runs.map((r) => {
      const link = el('a', { href: `/runs/${r.id}` },
        el('span', { className: 'runs-prompt', textContent: r.prompt }),
        el('span', { className: 'runs-meta' },
          el('span', { textContent: outcome(r) }), el('time', { dateTime: r.createdAt, textContent: shortDate(r.createdAt) })));
      if (r.id === run?.id) link.setAttribute('aria-current', 'page');
      return el('li', {}, link);
    }));
    runsDialog.showModal();
  } catch (e) { $('problem').textContent = messageOf(e); }
}

// ---------- wiring ----------

for (const input of viewInputs) input.addEventListener('change', () => setView(input.value as View));
for (const input of deviceInputs) input.addEventListener('change', () => setDevice(input.value as Device));
$('flip').addEventListener('click', flip);
for (const button of choiceButtons) {
  button.addEventListener('click', () => submit('vote', { choice: button.dataset.choice }));
}
$('reveal').addEventListener('click', () => submit('reveal', {}));
$('prompt-toggle').addEventListener('click', () => {
  const full = $('prompt').classList.toggle('full');
  $('prompt-toggle').textContent = full ? 'Show less' : 'Show full prompt';
  $('prompt-toggle').setAttribute('aria-expanded', String(full));
});
$('open-runs').addEventListener('click', openRuns);
$('close-runs').addEventListener('click', () => runsDialog.close());
runsDialog.addEventListener('click', (e) => { if (e.target === runsDialog) runsDialog.close(); });

const SHORTCUTS: Record<string, (() => void) | undefined> = {
  1: () => setView('left'), 2: () => setView('right'), 3: () => setView('both'), f: flip,
  d: () => setDevice('desktop'), t: () => setDevice('tablet'), p: () => setDevice('phone'),
};
addEventListener('keydown', (e) => {
  if (!run || e.ctrlKey || e.metaKey || e.altKey || e.repeat || runsDialog.open) return;
  SHORTCUTS[e.key.toLowerCase()]?.();
});
new ResizeObserver(() => { fit(); clampPrompt(); }).observe($('sides'));

async function start(): Promise<void> {
  try {
    const runs = await api<RunSummary[]>('/runs');
    $('open-runs').hidden = !runs.length;
    const id = location.pathname.match(/^\/runs\/([^/]+)/)?.[1] ?? runs[0]?.id;
    if (!id) {
      showMessage('Nothing to taste yet', 'Run this in your terminal. Claude builds the site twice, once with the skill and once without, and both appear here for you to judge.',
        'tastetest "a landing page for a bakery" --a frontend-design');
      return;
    }
    render(await api<RunView>(`/runs/${id}`));
    void poll();
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) showMessage('This run does not exist', 'It may have been deleted. Choose another from Past runs, or start a new one from your terminal.');
    else showMessage('The run could not be loaded', messageOf(e));
  }
}
void start();
