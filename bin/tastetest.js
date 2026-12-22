#!/usr/bin/env node
// Plain JavaScript on purpose: this path is what npm links to. The program itself is built into dist/.
import fs from 'node:fs';

const entry = new URL('../dist/cli.js', import.meta.url);
if (!fs.existsSync(entry)) {
  console.error('tastetest: not built yet. Run "npm install" in the tastetest folder first');
  process.exit(1);
}
const { main } = await import(entry.href);
main(process.argv.slice(2)).catch((err) => {
  console.error(`tastetest: ${err.message}`);
  process.exitCode = 1;
});
