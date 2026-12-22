/**
 * Minimal .xlsx writer and reader (values, not formulas or charts). It exists
 * because the common libraries carry known vulnerabilities; it only needs a zip
 * library and an XML parser.
 *
 * All text is written as text cells, so nothing from a spec can run as a formula.
 */
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import { SaxesParser } from 'saxes';

const MAX_UNZIPPED_BYTES = 300 * 1024 * 1024;
const MAX_ROWS = 1_048_576; // Excel's own limits
const MAX_COLUMNS = 16_384;
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

/** Cell styles, in the order of cellXfs below. */
export const STYLE = { normal: 0, header: 1, text: 2, fault: 3, muted: 4, title: 5, wrap: 6, inputHeader: 7, expectHeader: 8 };

const xml = value => String(value)
  // Characters XML 1.0 cannot hold are written the way Excel does: _x0000_
  // eslint-disable-next-line no-control-regex
  .replace(/_x[0-9a-fA-F]{4}_/g, m => `_x005F${m}`).replace(/[\u0000-\u0008\u000b\u000c\u000d\u000e-\u001f\ufffe\uffff]/g, c => `_x${c.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()}_`)
  .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unescapeX = text => text.replace(/_x([0-9a-fA-F]{4})_/g, (m, hex) => String.fromCharCode(parseInt(hex, 16)));

export function columnName(index) {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

function columnIndex(reference) {
  let n = 0;
  for (const ch of reference.replace(/[^A-Z]/gi, '').toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="${NS}">
<fonts count="5"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><sz val="11"/><color rgb="FF6B7280"/><name val="Calibri"/></font><font><b/><sz val="16"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FF9A3412"/><name val="Calibri"/></font></fonts>
<fills count="6"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF334155"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFEDD5"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0F766E"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1D4ED8"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="9">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="49" fontId="1" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/>
<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="49" fontId="4" fillId="3" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/>
<xf numFmtId="49" fontId="2" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>
<xf numFmtId="49" fontId="3" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>
<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf>
<xf numFmtId="49" fontId="1" fillId="4" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/>
<xf numFmtId="49" fontId="1" fillId="5" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

/** Valid, unique worksheet names (Excel: 31 characters, no []:*?/\ and no leading or trailing quote). */
export function sheetNamer(reserved = []) {
  const used = new Set(['history', ...reserved.map(n => n.toLowerCase())]);
  return name => {
    const base = String(name).replace(/[[\]:*?/\\\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^'+|'+$/g, '').slice(0, 31).trim() || 'Sheet'; // eslint-disable-line no-control-regex
    let unique = base;
    for (let n = 2; used.has(unique.toLowerCase()); n++) unique = `${base.slice(0, 31 - String(n).length - 1)} ${n}`;
    used.add(unique.toLowerCase());
    return unique;
  };
}

/**
 * @param {Array<{ name, rows: Array<Array<*|{ v, s }>>, widths?: number[], columnStyles?: number[], frozen?: { rows, columns },
 *   filter?: boolean, hidden?: boolean, lists?: Array<{ column: number, formula: string }> }>} sheets
 */
export function writeXlsx(sheets) {
  const files = {};
  const add = (name, text) => { files[name] = strToU8(text); };
  add('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`);
  add('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  add('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${REL}/styles" Target="styles.xml"/></Relationships>`);
  const quoted = name => `'${name.replace(/'/g, "''")}'`;
  const range = sheet => `$A$1:$${columnName(Math.max(sheet.rows[0].length, 1) - 1)}$${Math.max(sheet.rows.length, 2)}`;
  const names = sheets.map((sheet, i) => (sheet.filter ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">${xml(`${quoted(sheet.name)}!${range(sheet)}`)}</definedName>` : '')).join('');
  add('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="${NS}" xmlns:r="${REL}"><sheets>${sheets.map((s, i) => `<sheet name="${xml(s.name)}" sheetId="${i + 1}"${s.hidden ? ' state="hidden"' : ''} r:id="rId${i + 1}"/>`).join('')}</sheets>${names ? `<definedNames>${names}</definedNames>` : ''}</workbook>`);
  add('xl/styles.xml', STYLES);
  sheets.forEach((sheet, i) => add(`xl/worksheets/sheet${i + 1}.xml`, sheetXml(sheet, i === 0)));
  return Buffer.from(zipSync(files, { level: 6 }));
}

function sheetXml(sheet, selected) {
  const { rows, widths = [], columnStyles = [], frozen, lists = [] } = sheet;
  const out = [`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="${NS}">`];
  out.push(`<sheetViews><sheetView workbookViewId="0"${selected ? ' tabSelected="1"' : ''}>`);
  if (frozen) {
    const { rows: ySplit = 0, columns: xSplit = 0 } = frozen;
    out.push(`<pane${xSplit ? ` xSplit="${xSplit}"` : ''}${ySplit ? ` ySplit="${ySplit}"` : ''} topLeftCell="${columnName(xSplit)}${ySplit + 1}" activePane="${xSplit && ySplit ? 'bottomRight' : xSplit ? 'topRight' : 'bottomLeft'}" state="frozen"/>`);
  }
  out.push('</sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/>');
  if (widths.length > 0) {
    out.push(`<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" style="${columnStyles[i] ?? STYLE.normal}" customWidth="1"/>`).join('')}</cols>`);
  }
  out.push('<sheetData>');
  rows.forEach((row, r) => {
    out.push(`<row r="${r + 1}">`);
    row.forEach((entry, c) => {
      const cell = entry !== null && typeof entry === 'object' ? entry : { v: entry };
      const style = cell.s ?? columnStyles[c] ?? STYLE.normal;
      const ref = `r="${columnName(c)}${r + 1}" s="${style}"`;
      if (cell.v === undefined || cell.v === null || cell.v === '') { if (style) out.push(`<c ${ref}/>`); }
      else if (typeof cell.v === 'number' && Number.isFinite(cell.v)) out.push(`<c ${ref}><v>${cell.v}</v></c>`);
      else if (typeof cell.v === 'boolean') out.push(`<c ${ref} t="b"><v>${cell.v ? 1 : 0}</v></c>`);
      else out.push(`<c ${ref} t="inlineStr"><is><t xml:space="preserve">${xml(cell.v)}</t></is></c>`);
    });
    out.push('</row>');
  });
  out.push('</sheetData>');
  if (sheet.filter) out.push(`<autoFilter ref="A1:${columnName(Math.max(rows[0].length, 1) - 1)}${Math.max(rows.length, 2)}"/>`);
  if (lists.length > 0) {
    out.push(`<dataValidations count="${lists.length}">${lists.map(l => {
      const column = columnName(l.column);
      return `<dataValidation type="list" allowBlank="1" showErrorMessage="1" errorTitle="Not in the list" error="Choose a value from the list." sqref="${column}2:${column}5000"><formula1>${xml(l.formula)}</formula1></dataValidation>`;
    }).join('')}</dataValidations>`);
  }
  out.push('</worksheet>');
  return out.join('');
}

function parse(text, handlers) {
  const parser = new SaxesParser({ xmlns: false });
  const local = name => name.replace(/^.*:/, '');
  parser.on('error', error => { throw new Error(`Damaged workbook: ${error.message.split('\n')[0]}`); });
  parser.on('opentag', tag => handlers.open?.(local(tag.name), tag.attributes));
  parser.on('closetag', tag => handlers.close?.(local(tag.name)));
  parser.on('text', value => handlers.text?.(value));
  parser.on('cdata', value => handlers.text?.(value));
  parser.write(text).close();
}

const attribute = (attributes, name) => attributes[name] ?? Object.entries(attributes).find(([k]) => k.endsWith(`:${name}`))?.[1];

const BUILT_IN_DATES = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

/** Which cell formats show a number as a date. */
function dateStyles(text) {
  const custom = new Map();
  const formats = [];
  let inCellXfs = false;
  parse(text, {
    open(name, a) {
      if (name === 'numFmt') custom.set(Number(a.numFmtId), /[ymdhs]/i.test(String(a.formatCode).replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')));
      if (name === 'cellXfs') inCellXfs = true;
      if (name === 'xf' && inCellXfs) { const id = Number(a.numFmtId || 0); formats.push(BUILT_IN_DATES.has(id) || custom.get(id) === true); }
    },
    close(name) { if (name === 'cellXfs') inCellXfs = false; },
  });
  return formats;
}

function serialToIso(serial, date1904) {
  const time = Math.round((serial + (date1904 ? 1462 : 0) - 25569) * 86_400_000 / 1000) * 1000;
  const iso = new Date(time).toISOString();
  return Number.isInteger(serial) ? iso.slice(0, 10) : iso.replace('.000', '');
}

/** @returns {Array<{ name, hidden, rows: Array<Array<string|number|boolean|undefined>> }>} */
export function readXlsx(buffer) {
  let total = 0;
  let files;
  try {
    files = unzipSync(new Uint8Array(buffer), {
      filter: file => {
        if (!/^(xl\/|\[Content)/.test(file.name) || !/\.(xml|rels)$/.test(file.name)) return false;
        total += file.originalSize;
        if (total > MAX_UNZIPPED_BYTES) throw new Error('The workbook is too large when unpacked');
        return true;
      },
    });
  } catch (error) {
    throw new Error(`Cannot read the workbook: ${error.message}`);
  }
  const read = name => (files[name] ? strFromU8(files[name]).replace(/^\ufeff/, '') : null);
  const workbook = read('xl/workbook.xml');
  if (!workbook) throw new Error('Not an Excel .xlsx workbook');

  const targets = new Map();
  parse(read('xl/_rels/workbook.xml.rels') || '<x/>', { open: (n, a) => { if (n === 'Relationship') targets.set(a.Id, a.Target); } });
  const sheets = [];
  let date1904 = false;
  parse(workbook, {
    open(n, a) {
      if (n === 'workbookPr') date1904 = ['1', 'true'].includes(a.date1904);
      if (n === 'sheet') sheets.push({ name: a.name, hidden: !!a.state && a.state !== 'visible', target: targets.get(attribute(a, 'id')) });
    },
  });
  const dates = dateStyles(read('xl/styles.xml') || '<x/>');

  const strings = [];
  if (files['xl/sharedStrings.xml']) {
    let value = null;
    let inText = false;
    let phonetic = false;
    parse(read('xl/sharedStrings.xml'), {
      open(n) { if (n === 'si') value = ''; else if (n === 'rPh') phonetic = true; else if (n === 't') inText = !phonetic; },
      close(n) { if (n === 'si') strings.push(unescapeX(value)); else if (n === 'rPh') phonetic = false; else if (n === 't') inText = false; },
      text(t) { if (inText) value += t; },
    });
  }

  return sheets.map(({ name, hidden, target }) => {
    const file = target ? (target.startsWith('/') ? target.slice(1) : `xl/${target}`) : null;
    const rows = [];
    const text = file && read(file);
    if (!text) return { name, hidden, rows };
    let rowIndex = -1;
    let cell = null;
    let capture = false;
    let phonetic = false;
    parse(text, {
      open(n, a) {
        if (n === 'row') {
          rowIndex = a.r ? Number(a.r) - 1 : rowIndex + 1;
          if (!(rowIndex >= 0 && rowIndex < MAX_ROWS)) throw new Error('Damaged workbook: a row number is out of range');
          rows[rowIndex] = [];
          cell = null;
        } else if (n === 'c') {
          cell = { column: a.r ? columnIndex(a.r) : rows[rowIndex].length, type: a.t || 'n', style: Number(a.s || 0), value: '' };
          if (!(cell.column >= 0 && cell.column < MAX_COLUMNS)) throw new Error('Damaged workbook: a column is out of range');
        }
        else if (n === 'rPh') phonetic = true;
        else if ((n === 'v' || n === 't') && cell) capture = !phonetic;
      },
      close(n) {
        if (n === 'v' || n === 't') capture = false;
        else if (n === 'rPh') phonetic = false;
        else if (n === 'c' && cell) {
          const { type, value, column } = cell;
          if (value !== '') {
            rows[rowIndex][column] = type === 's' ? strings[Number(value)]
              : type === 'b' ? value === '1'
                : type === 'n' ? (dates[cell.style] ? serialToIso(Number(value), date1904) : Number(value))
                  : unescapeX(value);
          }
          cell = null;
        }
      },
      text(t) { if (capture && cell) cell.value += t; },
    });
    return { name, hidden, rows: Array.from(rows, row => Array.from(row || [])) };
  });
}
