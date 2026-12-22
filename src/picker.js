// Interactive skill lists, shown when neither side is given on the command line.
import { paint } from './progress.js';
import { discoverSkills, planInstall, sameSkills, skillFromPath } from './skills.js';
import { ask, select } from './terminal.js';

const names = (skills) => skills.map((s) => s.name).join(', ') || 'no skills';

/**
 * Lists every known skill for one side. `items` is shared between sides, so an added path shows up in both.
 * Returns false for Esc, true when done; `checked` holds the choice.
 */
async function pickSide(title, items, checked, { canGoBack, input, output }) {
  const io = { input, output };
  const hint = `Up/Down to move, Enter to check or uncheck${canGoBack ? ', Esc to go back' : ''}`;
  let index = 0;
  for (;;) {
    const rows = items.map((item) => `[${checked.has(item) ? '✓' : ' '}] ${item.label}`);
    const picked = await select(title, [...rows, 'Specify path...', `Done (${checked.size || 'no skills'}${checked.size ? ' selected' : ''})`], { index, hint, ...io });
    if (picked === null) {
      if (canGoBack) return false;
      continue;
    }
    index = picked;
    if (index < items.length) {
      const item = items[index];
      if (!checked.delete(item)) checked.add(item);
    } else if (index === items.length) {
      const added = await askPath(items, io);
      if (!added) continue;
      checked.add(added);
      index = items.indexOf(added);
    } else {
      try {
        planInstall([...checked].map((i) => i.skill));
        return true;
      } catch (err) {
        output.write(`${err.message}\n`);
      }
    }
  }
}

async function askPath(items, io) {
  for (;;) {
    const text = await ask('Path to skill folder: ', io);
    if (!text) return null;
    try {
      const label = text.replace(/^(["'])(.*)\1$/, '$2'); // dragging a folder into a terminal quotes it
      const skill = skillFromPath(label);
      const known = items.find((i) => i.skill.source === skill.source);
      if (known) return known;
      items.push({ label, skill });
      return items.at(-1);
    } catch (err) {
      io.output.write(`${err.message}\n`);
    }
  }
}

/** Asks for A, then B. @returns {Promise<{a: SkillRef[], b: SkillRef[]}>} */
export async function pickSkills({ input = process.stdin, output = process.stdout } = {}) {
  const items = discoverSkills().map(({ name, source }) => ({ label: name, skill: { name, source } }));
  const checked = { a: new Set(), b: new Set() };
  const chosen = (key) => items.filter((i) => checked[key].has(i)).map((i) => i.skill);
  const pick = (key, note = '') =>
    pickSide(paint(key, `Skills for ${key.toUpperCase()}`, output) + note, items, checked[key], { canGoBack: key === 'b', input, output });

  await pick('a');
  for (;;) {
    if (!(await pick('b', ` (A has ${names(chosen('a'))})`))) await pick('a');
    else if (sameSkills(chosen('a'), chosen('b'))) output.write('Both sides have the same skills. Change one of them to compare\n');
    else return { a: chosen('a'), b: chosen('b') };
  }
}
