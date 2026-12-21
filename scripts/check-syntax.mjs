#!/usr/bin/env node
// Syntax-check every server/public/agent/mcp JS/MJS file. No dependencies.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const roots = ['server', 'public', 'agent', 'mcp'];
const files = [];
function walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('._')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(m?js)$/.test(entry.name)) files.push(full);
  }
}
for (const root of roots) walk(root);
let failed = 0;
for (const file of files.sort()) {
  try { execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }); }
  catch (error) {
    failed += 1;
    console.error(`syntax error: ${file}\n${String(error.stderr ?? error.message).slice(0, 600)}`);
  }
}
console.log(`checked ${files.length} JS files, ${failed} failed`);
process.exit(failed ? 1 : 0);
