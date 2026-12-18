/**
 * RFC 4180-ish CSV loader with delimiter sniffing.
 *
 * The C++ tree has no dedicated CSV parser (its TxtLoader handles comma as just
 * another separator). A real CSV parser is added here because the web frontend
 * advertises CSV support: quoted fields containing the delimiter, embedded
 * newlines and doubled quotes all need to survive, which a split() cannot do.
 */
import { MatrixData } from '../core/MatrixData.ts';
import { decodeText, gridToMatrix, type FileLoader } from '../core/FileLoader.ts';

type Delimiter = ',' | ';' | '\t' | '|';

/**
 * Pick the delimiter by counting candidates outside quotes and preferring the one
 * that explains the most lines with the widest consistent column count.
 *
 * The column count must be taken from the **modal** field count of the lines that
 * actually contain the candidate, never from the first line: instrument exports
 * routinely start with a preamble (`####…` fences, `Key : value` blocks) whose
 * lines hold no separator. Anchoring on that first line let a rarely-used
 * separator win over the real one, and the file was then split into a
 * wrong-but-plausible table instead of being rejected.
 */
export function sniffDelimiter(text: string): Delimiter {
  const candidates: Delimiter[] = [',', ';', '\t', '|'];
  const sample = text.split(/\r\n|\n|\r/).filter((l) => l.trim() !== '').slice(0, 20);
  if (sample.length === 0) return ',';

  let best: Delimiter = ',';
  let bestScore = -1;
  for (const delim of candidates) {
    const counts = sample.map((line) => countOutsideQuotes(line, delim));
    const withDelimiter = counts.filter((c) => c > 0);
    // A candidate that appears on no line carries no evidence at all.
    if (withDelimiter.length === 0) continue;

    // Modal column count among the lines that do contain this candidate; on a tie
    // prefer the wider table (more separators = more evidence of a real column set).
    const frequency = new Map<number, number>();
    for (const c of withDelimiter) {
      const cols = c + 1;
      frequency.set(cols, (frequency.get(cols) ?? 0) + 1);
    }
    let modeCols = 0;
    let modeHits = 0;
    for (const [cols, hits] of frequency) {
      if (hits > modeHits || (hits === modeHits && cols > modeCols)) {
        modeHits = hits;
        modeCols = cols;
      }
    }

    // Coverage is measured against the whole sample, so a separator that only
    // appears in the preamble cannot outvote one that structures the data.
    const coverage = modeHits / sample.length;
    const score = coverage * 100 + modeCols;
    if (score > bestScore) {
      bestScore = score;
      best = delim;
    }
  }
  return best;
}

function countOutsideQuotes(line: string, delim: string): number {
  let inQuotes = false;
  let count = 0;
  for (let i = 0; i < line.length; ++i) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') i += 1;
      else inQuotes = !inQuotes;
    } else if (ch === delim && !inQuotes) {
      count += 1;
    }
  }
  return count;
}

/** Parse the whole text into a grid plus the count of interior blank records. */
export function parseCsvDetailed(
  text: string,
  delimiter: Delimiter,
): { rows: string[][]; blankRows: number } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; ++i) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }

  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  // Drop only trailing blank lines produced by a final newline. An interior blank line is a
  // record (a one-field row), not padding; deleting it silently shifts every row after it.
  let end = rows.length;
  while (end > 0 && rows[end - 1].length === 1 && rows[end - 1][0].trim() === '') --end;
  const kept = rows.slice(0, end);
  let blankRows = 0;
  for (const row of kept) {
    if (row.length === 1 && row[0].trim() === '') ++blankRows;
  }
  return { rows: kept, blankRows };
}

/** Parse the whole text into a grid of raw cell strings. */
export function parseCsv(text: string, delimiter: Delimiter): string[][] {
  return parseCsvDetailed(text, delimiter).rows;
}

export class CsvLoader implements FileLoader {
  async load(file: File): Promise<MatrixData> {
    const text = await decodeText(file);
    const delimiter = sniffDelimiter(text);
    const { rows, blankRows } = parseCsvDetailed(text, delimiter);
    const matrix = gridToMatrix(rows);
    if (blankRows > 0) matrix.addImportNotice({ kind: 'blankRows', count: blankRows });
    return matrix;
  }
}
