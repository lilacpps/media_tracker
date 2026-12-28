import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Usage: node scripts/research/export-perfectviewer.mjs [database] [output-directory]
// The source is always opened read-only. Exports contain private reading history.
const source = path.resolve(process.argv[2] ?? 'perfectviewer.db');
const output = path.resolve(process.argv[3] ?? '.local/perfectviewer');
const names = ['history.json', 'history.csv', 'summary.json'];
if (names.some(name => path.join(output, name).toLowerCase() === source.toLowerCase())) {
  throw new Error('Output must not overwrite the source database.');
}
const hash = () => createHash('sha256').update(readFileSync(source)).digest('hex');
const before = hash();
const db = new DatabaseSync(source, { readOnly: true });
let raw, tables, userVersion;
try {
  db.exec('PRAGMA query_only=ON');
  const checks = db.prepare('PRAGMA quick_check').all();
  if (checks.length !== 1 || checks[0].quick_check !== 'ok') {
    throw new Error('SQLite quick_check failed.');
  }
  userVersion = db.prepare('PRAGMA user_version').get().user_version;
  tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name").all()
    .map(table => ({
      ...table,
      count: db.prepare(`SELECT COUNT(*) AS n FROM "${table.name.replaceAll('"', '""')}"`).get().n,
    }));
  // Keep every source column, including viewport and direction settings.
  raw = db.prepare('SELECT * FROM bookhistory2 ORDER BY last_date DESC, book_index DESC').all();
} finally {
  db.close();
}
if (before !== hash()) throw new Error('The source changed during export; rerun on a stable backup.');

function utc(ms) {
  return Number.isSafeInteger(ms) ? new Date(ms).toISOString() : null;
}
function jst(ms) {
  return Number.isSafeInteger(ms)
    ? new Date(ms + 9 * 60 * 60 * 1000).toISOString().replace('Z', '+09:00') : null;
}
const history = raw.map(row => {
  const normalized = row.relative_path.replaceAll('\\', '/');
  return {
    ...row,
    book_file: path.posix.basename(normalized),
    parent_path: path.posix.dirname(normalized),
    last_date_utc: utc(row.last_date),
    last_date_jst: jst(row.last_date),
    saved_position_ratio: row.total_page > 0 ? row.read_page / row.total_page : null,
    at_end_position: row.total_page > 0 && row.read_page === row.total_page,
  };
});
const dates = raw.map(row => row.last_date).filter(Number.isSafeInteger);
const summary = {
  source: path.basename(source),
  source_sha256: before,
  source_unchanged: true,
  sqlite_quick_check: 'ok',
  user_version: userVersion,
  record_count: history.length,
  earliest_last_date_jst: dates.length ? jst(Math.min(...dates)) : null,
  latest_last_date_jst: dates.length ? jst(Math.max(...dates)) : null,
  at_end_position_count: history.filter(row => row.at_end_position).length,
  before_end_position_count: history.filter(row => row.read_page > 0 && row.read_page < row.total_page).length,
  extension_counts: history.reduce((counts, row) => {
    const ext = path.posix.extname(row.book_file).toLowerCase() || '(none)';
    counts[ext] = (counts[ext] ?? 0) + 1;
    return counts;
  }, {}),
  tables,
  interpretation_notes: [
    'One saved state per unique relative_path, not a log of every reading session.',
    'last_date is interpreted as Unix milliseconds; the exact update trigger is undocumented.',
    'file_name is a saved internal page identifier, not the book filename.',
    'read_page is consistent with one-based saved positions in this backup.',
    'EPUB total_page may represent text positions rather than physical pages.',
    'at_end_position does not prove the whole book was read; mark-as-read or seeking can produce it.',
    'saved_position_ratio is a position ratio, not the fraction of pages actually read.',
  ],
};
const columns = [
  'book_index', 'book_file', 'parent_path', 'relative_path', 'last_date_jst',
  'last_date_utc', 'last_date', 'read_page', 'total_page', 'saved_position_ratio',
  'at_end_position', 'file_name', 'scrollx', 'scrolly', 'scale', 'book_direction',
];
// Quoting preserves paths and commas. Prefix spreadsheet formulas in text cells.
const cell = value => {
  let text = value == null ? '' : String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r\n]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
};
const csv = [columns, ...history.map(row => columns.map(key => row[key]))]
  .map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'history.json'), JSON.stringify(history, null, 2) + '\n', 'utf8');
writeFileSync(path.join(output, 'history.csv'), '\uFEFF' + csv, 'utf8');
writeFileSync(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({
  output,
  records: summary.record_count,
  earliest_jst: summary.earliest_last_date_jst,
  latest_jst: summary.latest_last_date_jst,
  at_end_position: summary.at_end_position_count,
  before_end_position: summary.before_end_position_count,
  source_unchanged: summary.source_unchanged,
}, null, 2));
