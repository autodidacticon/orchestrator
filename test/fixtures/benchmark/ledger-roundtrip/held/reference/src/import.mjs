// Reference solution for Task B. Held outside every agent workspace.
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT = /^(-?)(\d+)\.(\d{2})$/;

function unescapeNote(field) {
  return field.replace(/\\(.)/g, (whole, c) => {
    const out = { '\\': '\\', t: '\t', n: '\n', r: '\r' }[c];
    if (out === undefined) throw new Error(`invalid escape: ${whole}`);
    return out;
  });
}

export function importLedger(text) {
  if (typeof text !== 'string' || !text.startsWith('LEDGER 1\n')) throw new Error('not a LEDGER 1 file');
  const lines = text.slice('LEDGER 1\n'.length).split('\n');
  if (lines.pop() !== '') throw new Error('the last line has no newline');
  return lines.map((line, index) => {
    const fields = line.split('\t');
    if (fields.length !== 3) throw new Error(`line ${index + 2}: expected three fields`);
    const [date, amount, note] = fields;
    if (!DATE.test(date)) throw new Error(`line ${index + 2}: invalid date`);
    const match = AMOUNT.exec(amount);
    if (!match) throw new Error(`line ${index + 2}: invalid amount`);
    const cents = Number(match[2]) * 100 + Number(match[3]);
    return { date, amountCents: match[1] === '-' ? -cents : cents, note: unescapeNote(note) };
  });
}
