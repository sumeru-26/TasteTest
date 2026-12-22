import { PassThrough } from 'node:stream';
import type { Terminal } from '../src/terminal.ts';

export interface FakeTerminal extends Terminal {
  type(keys: string): void;
  /** Everything printed so far, control codes included. */
  text(): string;
}

/** In-memory stand-in with just the parts of a terminal the menus use. */
export function fakeTerminal({ columns, rows = 24 }: { columns: number; rows?: number }): FakeTerminal {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns, rows });
  let printed = '';
  output.on('data', (chunk: Buffer) => { printed += chunk.toString(); });
  return {
    input: input as unknown as Terminal['input'],
    output: output as unknown as Terminal['output'],
    type: (keys) => { input.write(keys); },
    text: () => printed,
  };
}
