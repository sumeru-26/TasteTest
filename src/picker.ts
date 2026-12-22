// Interactive skill lists, shown when neither side is given on the command line.
import { paint } from './progress.ts';
import { discoverSkills, planInstall, sameSkills, skillFromPath } from './skills.ts';
import { messageOf, type Key, type SkillRef } from './store.ts';
import { ask, select, type Terminal } from './terminal.ts';

interface Item {
  label: string;
  skill: SkillRef;
}

const names = (skills: SkillRef[]) => skills.map((s) => s.name).join(', ') || 'no skills';

/**
 * Lists every known skill for one side. `items` is shared between sides, so an added path shows up in both.
 * Returns false for Esc, true when done; `checked` holds the choice.
 */
async function pickSide(title: string, items: Item[], checked: Set<Item>, canGoBack: boolean, io: Terminal): Promise<boolean> {
  const hint = `Up/Down to move, Enter to check or uncheck${canGoBack ? ', Esc to go back' : ''}`;
  let index = 0;
  for (;;) {
    const rows = items.map((item) => `[${checked.has(item) ? '✓' : ' '}] ${item.label}`);
    const picked = await select(title, [...rows, 'Specify path...', `Done (${checked.size || 'no skills'}${checked.size ? ' selected' : ''})`], { index, hint, io });
    if (picked === null) {
      if (canGoBack) return false;
      continue;
    }
    index = picked;
    const item = items[index];
    if (item) {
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
        io.output.write(`${messageOf(err)}\n`);
      }
    }
  }
}

async function askPath(items: Item[], io: Terminal): Promise<Item | null> {
  for (;;) {
    const text = await ask('Path to skill folder: ', io);
    if (!text) return null;
    try {
      const label = text.replace(/^(["'])(.*)\1$/, '$2'); // dragging a folder into a terminal quotes it
      const skill = skillFromPath(label);
      const known = items.find((i) => i.skill.source === skill.source);
      if (known) return known;
      const item = { label, skill };
      items.push(item);
      return item;
    } catch (err) {
      io.output.write(`${messageOf(err)}\n`);
    }
  }
}

/** Asks for A, then B. */
export async function pickSkills(io: Terminal = { input: process.stdin, output: process.stdout }): Promise<Record<Key, SkillRef[]>> {
  const items: Item[] = discoverSkills().map(({ name, source }) => ({ label: name, skill: { name, source } }));
  const checked: Record<Key, Set<Item>> = { a: new Set(), b: new Set() };
  const chosen = (key: Key) => items.filter((i) => checked[key].has(i)).map((i) => i.skill);
  const pick = (key: Key, note = '') =>
    pickSide(paint(key, `Skills for ${key.toUpperCase()}`, io.output) + note, items, checked[key], key === 'b', io);

  await pick('a');
  for (;;) {
    if (!(await pick('b', ` (A has ${names(chosen('a'))})`))) await pick('a');
    else if (sameSkills(chosen('a'), chosen('b'))) io.output.write('Both sides have the same skills. Change one of them to compare\n');
    else return { a: chosen('a'), b: chosen('b') };
  }
}
