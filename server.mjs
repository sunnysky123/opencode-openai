#!/usr/bin/env node
import { main } from './src/main.mjs';

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`fatal: ${error?.stack || error}\n`);
  process.exit(1);
});
