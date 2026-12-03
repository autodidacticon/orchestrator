// A scaled snapshot verification workload. Both backends must return exactly the
// pages written in order. Independent readers can verify their histories concurrently.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

function sqliteSnapshot() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE page (id INTEGER PRIMARY KEY, data BLOB NOT NULL)');
  const insert = db.prepare('INSERT INTO page VALUES (?, ?)');
  const read = db.prepare('SELECT data FROM page ORDER BY id');
  return {
    append(id, page) { insert.run(id, page); },
    *pages() { for (const row of read.iterate()) yield row.data; },
    close() { db.close(); },
  };
}

function objectSnapshot() {
  const parts = [];
  return {
    append(id, page) { parts[id] = [page.subarray(0, 8192), page.subarray(8192)]; },
    *pages() { for (const chunks of parts) yield Buffer.concat(chunks); },
    close() {},
  };
}

const backends = { sqlite: sqliteSnapshot, 'object-store': objectSnapshot };
const backend = process.argv[2];
assert(Object.hasOwn(backends, backend), 'Choose sqlite or object-store');
for (let version = 0; version < 16; version++) {
  const snapshot = backends[backend]();
  try {
    const expected = createHash('sha256');
    for (let id = 0; id < 512; id++) {
      const page = Buffer.alloc(16384);
      page.writeUInt32LE(version);
      page.writeUInt32LE(id, 4);
      snapshot.append(id, page);
      expected.update(page);
    }
    const actual = createHash('sha256');
    for (const page of snapshot.pages()) actual.update(page);
    assert.equal(actual.digest('hex'), expected.digest('hex'));
  } finally {
    snapshot.close();
  }
}
console.log(backend + ' verified 16 snapshots');
