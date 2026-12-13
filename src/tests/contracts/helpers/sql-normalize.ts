const DOLLAR_TAG = /^(?:\$[A-Za-z_][A-Za-z0-9_]*\$|\$\$)/;

/**
 * Normalize SQL for provenance comparison without changing literal contents.
 *
 * Line/block comments are removed, whitespace outside literals is collapsed to
 * one space, and single-quoted, E-string, U& string, double-quoted identifier
 * and dollar-quoted literal bodies are preserved verbatim. This is deliberately
 * not a SQL parser: it exists to make the four historical alias identities
 * reproducible and to keep same-name revisions as a negative control.
 */
export function normalizeSql(input: string): string {
  const source = input.replace(/\r\n?/g, '\n');
  let output = '';
  let index = 0;
  let pendingSpace = false;

  const push = (chunk: string): void => {
    if (pendingSpace && output.length > 0 && !output.endsWith(' ')) {
      output += ' ';
    }
    pendingSpace = false;
    output += chunk;
  };

  while (index < source.length) {
    const char = source[index];

    if (char === '-' && source[index + 1] === '-') {
      index += 2;
      while (index < source.length && source[index] !== '\n') index += 1;
      pendingSpace = true;
      continue;
    }

    if (char === '/' && source[index + 1] === '*') {
      index += 2;
      let depth = 1;
      while (index < source.length && depth > 0) {
        if (source[index] === '/' && source[index + 1] === '*') {
          depth += 1;
          index += 2;
        } else if (source[index] === '*' && source[index + 1] === '/') {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      pendingSpace = true;
      continue;
    }

    if (char === '$') {
      const match = DOLLAR_TAG.exec(source.slice(index));
      if (match) {
        const tag = match[0];
        const end = source.indexOf(tag, index + tag.length);
        if (end !== -1) {
          push(source.slice(index, end + tag.length));
          index = end + tag.length;
          continue;
        }
      }
    }

    let quoteStart = -1;
    let escapeString = false;
    if (char === "'") {
      quoteStart = index;
    } else if ((char === 'E' || char === 'e') && source[index + 1] === "'") {
      quoteStart = index + 1;
      escapeString = true;
    } else if ((char === 'U' || char === 'u') && source[index + 1] === '&' && source[index + 2] === "'") {
      quoteStart = index + 2;
    }

    if (quoteStart !== -1) {
      let cursor = quoteStart + 1;
      let literal = source.slice(index, quoteStart + 1);
      while (cursor < source.length) {
        if (source[cursor] === "'") {
          if (source[cursor + 1] === "'") {
            literal += "''";
            cursor += 2;
            continue;
          }
          literal += "'";
          cursor += 1;
          break;
        }
        if (escapeString && source[cursor] === '\\') {
          literal += source[cursor] + (source[cursor + 1] ?? '');
          cursor += 2;
          continue;
        }
        literal += source[cursor];
        cursor += 1;
      }
      push(literal);
      index = cursor;
      continue;
    }

    if (char === '"') {
      let cursor = index + 1;
      let literal = '"';
      while (cursor < source.length) {
        if (source[cursor] === '"') {
          if (source[cursor + 1] === '"') {
            literal += '""';
            cursor += 2;
            continue;
          }
          literal += '"';
          cursor += 1;
          break;
        }
        literal += source[cursor];
        cursor += 1;
      }
      push(literal);
      index = cursor;
      continue;
    }

    if (/\s/.test(char)) {
      pendingSpace = true;
      index += 1;
      continue;
    }

    push(char);
    index += 1;
  }

  return output.trim();
}
