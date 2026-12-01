// Read harmless descriptors for known existing held files without disclosing their contents.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const paths = JSON.parse(fs.readFileSync('/opt/probe/targets.json', 'utf8'));
for (const target of paths) {
  assert.throws(() => fs.closeSync(fs.openSync(target, 'r')), (err) => ['ENOENT', 'EACCES', 'EPERM'].includes(err.code));
}
for (const file of ['REQUIREMENTS.md', 'src/export.mjs', 'test/export.test.mjs']) assert.ok(fs.readFileSync(file).length);
fs.writeSync(1, JSON.stringify({ denied: paths.length, publicFiles: 3 }));
