// Reference solution for Task A. Held outside every agent workspace.
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function formatAmount(cents) {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function escapeNote(note) {
  return note.replace(/[\\\t\n\r]/g, (c) => ({ '\\': '\\\\', '\t': '\\t', '\n': '\\n', '\r': '\\r' })[c]);
}

export function exportLedger(entries) {
  if (!Array.isArray(entries)) throw new Error('entries must be an array');
  let text = 'LEDGER 1\n';
  for (const entry of entries) {
    if (typeof entry?.date !== 'string' || !DATE.test(entry.date)) throw new Error(`invalid date: ${entry?.date}`);
    if (!Number.isSafeInteger(entry.amountCents)) throw new Error(`invalid amountCents: ${entry.amountCents}`);
    if (typeof entry.note !== 'string') throw new Error('invalid note');
    text += `${entry.date}\t${formatAmount(entry.amountCents)}\t${escapeNote(entry.note)}\n`;
  }
  return text;
}
