/**
 * Column-position policy, mirrored by backend/src/matrix_store.h (`normalizePositionNames`).
 *
 * A position name is the stable column identity that appears before the annotation in a
 * display label. It must be one bare identifier token: whitespace, tabs, commas (including
 * the enumeration comma), operators and brackets would split it into a different identity.
 *
 * Non-`Pos.` names are allowed while they are unique (ASCII case-folded, like the engine's
 * column map). If any two position names collide, the whole table falls back to
 * `Pos.1..Pos.N` — a duplicate cannot be resolved by picking a winner. Annotations are
 * preserved; a discarded custom name becomes the annotation only when there was none, so
 * the visible label does not lose every human-readable word.
 */
import { isColumnIdentifier } from './expression.ts';

export interface PositionNamedColumn {
  posName: string;
  annotation: string;
}

export interface PositionNameFailure {
  /** 0-based column index. */
  column: number;
  name: string;
}

export interface PositionNameNormalization<T extends PositionNamedColumn> {
  columns: T[];
  renamed: boolean;
  failure?: PositionNameFailure;
}

function asciiFold(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32));
}

function isStandardPosNumber(name: string): boolean {
  return /^Pos\.[0-9]+$/.test(name);
}

export function normalizePositionNames<T extends PositionNamedColumn>(
  columns: readonly T[],
): PositionNameNormalization<T> {
  for (let index = 0; index < columns.length; ++index) {
    if (!isColumnIdentifier(columns[index].posName)) {
      return {
        columns: [...columns],
        renamed: false,
        failure: { column: index, name: columns[index].posName },
      };
    }
  }

  const seen = new Set<string>();
  let duplicate = false;
  for (const column of columns) {
    const key = asciiFold(column.posName);
    if (seen.has(key)) {
      duplicate = true;
      break;
    }
    seen.add(key);
  }
  if (!duplicate) return { columns: [...columns], renamed: false };

  return {
    columns: columns.map((column, index) => {
      const posName = `Pos.${index + 1}`;
      return {
        ...column,
        posName,
        annotation:
          column.annotation === '' && !isStandardPosNumber(column.posName)
            ? column.posName
            : column.annotation,
      };
    }),
    renamed: true,
  };
}
