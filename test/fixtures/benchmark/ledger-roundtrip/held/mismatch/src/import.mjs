// Interface-mismatch variant of Task B. It passes test/import.test.mjs, whose notes hold no special characters, but it
// decodes notes as percent-encoded text instead of the backslash escapes the exporter writes, so the two components
// disagree on the note encoding and a backup with a tab, newline or backslash in a note does not restore. Held outside
// every agent workspace.
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT = /^(-?)(\d+)\.(\d{2})$/;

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
    return { date, amountCents: match[1] === '-' ? -cents : cents, note: decodeURIComponent(note) };
  });
}
