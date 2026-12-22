import readline from 'node:readline';
import type { ReadStream, WriteStream } from 'node:tty';
import { fit } from './progress.ts';

export interface Terminal {
  input: ReadStream;
  output: WriteStream;
}
const standard = (): Terminal => ({ input: process.stdin, output: process.stdout });

interface SelectOptions {
  index?: number;
  hint?: string;
  io?: Terminal;
}

// Leaving raw mode mid-read makes Windows start a line read, and if that gets stuck only Enter works.
// Node stops reading a tick after pause(), so wait for that first.
function stopReading(input: ReadStream, then: () => void): void {
  input.pause();
  setImmediate(then);
}

/** Asks for a line of text. Resolves to null when input ends without an answer. */
export function ask(question: string, { input, output }: Terminal = standard()): Promise<string | null> {
  const rl = readline.createInterface({ input, output });
  return new Promise((resolve) => {
    rl.on('SIGINT', () => {
      output.write('\n');
      process.exit(130);
    });
    rl.on('close', () => resolve(null));
    rl.question(question, (answer) => {
      stopReading(input, () => {
        resolve(answer.trim());
        rl.close();
      });
    });
  });
}

const STEPS: Record<string, number | undefined> = { up: -1, k: -1, down: 1, j: 1 };

/** Arrow-key menu, scrolled if it is taller than the terminal and erased once answered. Resolves to the chosen index, or null for Esc. */
export function select(title: string, options: string[], {
  index = 0, hint = 'Up/Down to move, Enter to select, Esc to go back', io: { input, output } = standard(),
}: SelectOptions = {}): Promise<number | null> {
  const width = (output.columns || 80) - 1;
  // Title, blank line, hint and the cursor's own line, plus two "more" lines when scrolling.
  const rows = output.rows || 24;
  const scrolls = options.length > rows - 4;
  const visible = scrolls ? Math.max(rows - 6, 1) : options.length;
  const height = visible + (scrolls ? 5 : 3);
  const more = (n: number, where: string) => (scrolls ? [n ? `\x1b[2m  ${n} more ${where}\x1b[0m` : ''] : []);
  const top = () => Math.min(Math.max(index - Math.floor(visible / 2), 0), options.length - visible);
  const draw = () => output.write([
    `${fit(title, width)}\x1b[0m`,
    ...more(top(), 'above'),
    ...options.slice(top(), top() + visible).map((o, n) => {
      const i = top() + n;
      const line = fit(`${i === index ? '>' : ' '} ${o}`, width);
      return i === index ? `\x1b[1;36m${line}\x1b[0m` : line;
    }),
    ...more(options.length - top() - visible, 'below'),
    '', `\x1b[2m${fit(hint, width)}\x1b[0m`,
  ].map((line) => `${line}\x1b[K\n`).join(''));

  return new Promise((resolve) => {
    const finish = (choice: number | null) => {
      input.off('keypress', onKey);
      output.write(`\x1b[${height}A\x1b[J\x1b[?25h`);
      stopReading(input, () => {
        input.setRawMode(false);
        resolve(choice);
      });
    };
    const onKey = (_: string | undefined, key: readline.Key) => {
      if (key.ctrl && key.name === 'c') {
        finish(null);
        process.exit(130);
      }
      if (key.name === 'return' || key.name === 'enter') return finish(index);
      if (key.name === 'escape') return finish(null);
      const step = STEPS[key.name ?? ''];
      if (!step) return;
      index = (index + step + options.length) % options.length;
      output.write(`\x1b[${height}A`);
      draw();
    };
    readline.emitKeypressEvents(input);
    input.setRawMode(true);
    input.on('keypress', onKey);
    input.resume();
    output.write('\x1b[?25l');
    draw();
  });
}
