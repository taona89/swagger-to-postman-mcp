/**
 * How a value is written in one test data cell. Excel, CSV and JSON files all
 * use the same text, so a case behaves the same whichever file is run.
 *
 *   (blank)       use the valid default
 *   <missing>     leave the field out
 *   <empty>       an empty string
 *   <null>        null
 *   <json:...>    exactly this JSON value, whatever type the field has
 *   <text:...>    exactly this text, even if it looks like a number or a marker
 *
 * decodeCell is also embedded in the generated collection, so it must stay
 * self-contained.
 */

/** @returns {{ state: 'default'|'missing'|'value', value?: * }} */
export function decodeCell(cell, type) {
  if (cell === undefined || cell === null || cell === '') return { state: 'default' };
  const found = value => ({ state: 'value', value });
  if (typeof cell !== 'string') {
    // Newman turns unquoted CSV numbers into numbers; the field's own type wins.
    return found(type === 'string' && typeof cell !== 'object' ? String(cell) : cell);
  }
  if (cell === '<missing>') return { state: 'missing' };
  if (cell === '<empty>') return found('');
  if (cell === '<null>') return found(null);
  if (cell.slice(0, 6) === '<text:' && cell.slice(-1) === '>') return found(cell.slice(6, -1));
  if (cell.slice(0, 6) === '<json:' && cell.slice(-1) === '>') {
    try { return found(JSON.parse(cell.slice(6, -1))); } catch { return found(cell); }
  }
  if ((type === 'integer' || type === 'number') && cell.trim() !== '' && Number.isFinite(Number(cell))) return found(Number(cell));
  if (type === 'boolean' && /^(true|false)$/i.test(cell)) return found(cell.toLowerCase() === 'true');
  if (type === 'array' || type === 'object') {
    try {
      const parsed = JSON.parse(cell);
      if (parsed !== null && typeof parsed === 'object') return found(parsed);
    } catch { /* plain text */ }
  }
  return found(cell);
}

/** Cell for a value of a field; decodeCell(encodeCell(v, type), type) gives v back. */
export function encodeCell(value, type) {
  if (value === undefined) return '<missing>';
  if (value === null) return '<null>';
  if (value === '') return '<empty>';
  let cell;
  if (typeof value === 'string') cell = value;
  else if (typeof value === 'object') cell = type === 'array' || type === 'object' ? JSON.stringify(value) : `<json:${JSON.stringify(value)}>`;
  else if (typeof value === 'number' && (type === 'integer' || type === 'number')) return value;
  else if (typeof value === 'boolean' && type === 'boolean') return value;
  else return `<json:${JSON.stringify(value)}>`;
  if (typeof value !== 'string') return cell;
  const back = decodeCell(cell, type);
  return back.state === 'value' && back.value === value && cell.trim() === cell ? cell : `<text:${value}>`;
}

/** A cell that looks like a marker but is not one, e.g. "<mising>". */
export function isMarkerTypo(cell) {
  if (typeof cell !== 'string' || !/^<[a-z]+(:[\s\S]*)?>$/i.test(cell)) return false;
  if (/^<json:/.test(cell)) {
    try { JSON.parse(cell.slice(6, -1)); return false; } catch { return true; }
  }
  return !/^<(missing|empty|null|text:[\s\S]*)>$/.test(cell);
}
