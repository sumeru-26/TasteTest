import readline from 'node:readline';
import { fit } from './progress.js';

// Leaving raw mode mid-read makes Windows start a line read, and if that gets stuck only Enter works.
// Node stops reading a tick after pause(), so wait for that first.
function stopReading(input, then) {
  input.pause();
  setImmediate(then);
}

/** Asks for a line of text. Resolves to null when input ends without an answer. */
export function ask(question, { input = process.stdin, output = process.stdout } = {}) {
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

/** Arrow-key menu, erased once answered. Resolves to the chosen index, or null for Esc. */
export function select(title, options, { index = 0, input = process.stdin, output = process.stdout } = {}) {
  const width = (output.columns || 80) - 1;
  const hint = 'Up/Down to move, Enter to select, Esc to go back';
  const height = options.length + 3;
  const draw = () => output.write([
    fit(title, width),
    ...options.map((o, i) => {
      const line = fit(`${i === index ? '>' : ' '} ${o}`, width);
      return i === index ? `\x1b[1;36m${line}\x1b[0m` : line;
    }),
    '', `\x1b[2m${fit(hint, width)}\x1b[0m`,
  ].map((line) => `${line}\x1b[K\n`).join(''));

  return new Promise((resolve) => {
    const finish = (choice) => {
      input.off('keypress', onKey);
      output.write(`\x1b[${height}A\x1b[J\x1b[?25h`);
      stopReading(input, () => {
        input.setRawMode(false);
        resolve(choice);
      });
    };
    const onKey = (_, key) => {
      if (key.ctrl && key.name === 'c') {
        finish(null);
        process.exit(130);
      }
      if (key.name === 'return' || key.name === 'enter') return finish(index);
      if (key.name === 'escape') return finish(null);
      const step = { up: -1, k: -1, down: 1, j: 1 }[key.name];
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
