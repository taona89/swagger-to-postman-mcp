/**
 * Test cases as documents for people: a section of the technical specification
 * and Gherkin scenarios. Both are written from the rows of the test data, so
 * they list exactly the cases in the Excel workbook, with the same ids.
 */
import { gherkinText, gherkinCell, mdCell, mdCode, oneLine } from '../core/escape.js';
import { FIXED, faultText } from './data-file.js';

const BEGIN = '<!-- test cases: begin -->';
const END = '<!-- test cases: end -->';
const isBlank = v => v === undefined || v === null || v === '';
/** Table cell text: "<missing>" must stay visible instead of becoming an HTML tag. */
const cellText = value => mdCell(value).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const codeCell = value => (isBlank(value) ? '-' : mdCell(mdCode(value)));
const runs = row => String(row.run ?? 'Y').trim().toUpperCase() !== 'N';

function byOperation(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.operation)) groups.set(row.operation, []);
    groups.get(row.operation).push(row);
  }
  return groups;
}

/** "field is value" checks a tester added to a row. */
function ownChecks(row) {
  return [
    !isBlank(row.expect_field) && `${row.expect_field} ${isBlank(row.expect_value) ? 'is present' : `= ${row.expect_value}`}`,
    !isBlank(row.expect_text) && `contains "${row.expect_text}"`,
  ].filter(Boolean).join('; ');
}

/** The "Test Cases" section of the technical specification. */
export function caseSection(rows) {
  const count = type => rows.filter(r => r.type === type).length;
  const out = rows.filter(r => !runs(r)).length;
  const groups = byOperation(rows);
  const parts = [
    BEGIN,
    '## Test Cases',
    '',
    `${rows.length} test cases: ${count('positive')} positive and ${count('negative')} negative${out > 0 ? `, of which ${out} do not run` : ''}. They come from the rows of the Excel test data, with the same case ids. Change them there and run sync; changes made here are replaced.`,
    '',
    '| Operation | Positive | Negative | Total |',
    '|-----------|----------|----------|-------|',
    ...[...groups].map(([operation, list]) => `| ${mdCell(operation)} | ${list.filter(r => r.type === 'positive').length} | ${list.filter(r => r.type === 'negative').length} | ${list.length} |`),
  ];
  for (const [operation, list] of groups) {
    parts.push('', `### ${mdCode(operation)}`, '', '| Case | Type | Scenario | Data under test | Expected status | Contract | Other checks |', '|------|------|----------|-----------------|-----------------|----------|--------------|');
    for (const row of list) {
      parts.push(`| ${cellText(row.case_id)}${runs(row) ? '' : ' (does not run)'} | ${cellText(row.type)} | ${cellText(row.scenario)} | ${codeCell(faultText(row))} | ${cellText(row.expected_status)} | ${String(row.check_contract ?? 'Y').toUpperCase() === 'N' ? 'no' : 'yes'} | ${codeCell(ownChecks(row))} |`);
    }
  }
  return [...parts, END].join('\n');
}

/** Replace the test case section of a generated specification; null when it has none. */
export function replaceCaseSection(markdown, rows) {
  const from = markdown.indexOf(BEGIN);
  const to = markdown.indexOf(END, from);
  return from === -1 || to === -1 ? null : markdown.slice(0, from) + caseSection(rows) + markdown.slice(to + END.length);
}

const tag = text => String(text).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');

function scenario(row) {
  const method = String(row.operation).split(' ')[0].toLowerCase();
  const lines = [
    `  @${tag(row.case_id)} @${tag(row.type)} @${tag(method)}${runs(row) ? '' : ' @not-run'}`,
    `  Scenario: ${gherkinText(row.case_id)} ${gherkinText(row.operation)} - ${gherkinText(row.scenario)}`,
  ];
  if (row.auth === 'none') lines.push('    Given I send no credentials');
  else if (row.auth) lines.push('    Given I am authenticated');
  const inputs = Object.entries(row).filter(([name, cell]) => !FIXED.has(name) && !isBlank(cell));
  lines.push(`    When I send "${gherkinText(row.operation)}"${inputs.length > 0 ? ' with:' : ' with its default data'}`);
  for (const [name, cell] of inputs) lines.push(`      | ${gherkinCell(name)} | ${gherkinCell(cell)} |`);
  const statuses = String(row.expected_status).split(/[^0-9a-z]+/i).filter(Boolean);
  lines.push(`    Then the response status code should be ${statuses.length > 1 ? 'one of ' : ''}${gherkinText(statuses.join('/'))}`);
  if (String(row.check_contract ?? 'Y').toUpperCase() !== 'N') lines.push('    And the response body should match the contract documented for its status code');
  if (!isBlank(row.expect_field)) lines.push(`    And the response field "${gherkinText(row.expect_field)}" should ${isBlank(row.expect_value) ? 'be present' : `be "${gherkinText(row.expect_value)}"`}`);
  if (!isBlank(row.expect_text)) lines.push(`    And the response should contain "${gherkinText(row.expect_text)}"`);
  return lines.join('\n');
}

const feature = (group, rows) => [`Feature: ${gherkinText(group)}`, '', rows.map(scenario).join('\n\n'), ''].join('\n');

function groupRows(rows, groups) {
  const result = new Map();
  for (const row of rows) {
    const group = groups.get(row.operation) ?? 'Other';
    if (!result.has(group)) result.set(group, []);
    result.get(group).push(row);
  }
  return result;
}

/**
 * All scenarios in one file. Gherkin allows one Feature per file, so the parts of
 * the API follow each other inside it.
 */
export function singleFeature(title, rows, groups) {
  const parts = [...groupRows(rows, groups)].map(([group, list]) => `  # ${oneLine(group)}\n\n${list.map(scenario).join('\n\n')}`);
  return `# Written from the test data: one scenario per row, with the same case id.\n# Step definitions are not generated.\n\nFeature: ${gherkinText(title)}\n\n${parts.join('\n\n')}\n`;
}

/** One file per part of the API: Map of file name → content. */
export function featureFiles(rows, groups) {
  const files = new Map();
  const used = new Set();
  for (const [group, list] of groupRows(rows, groups)) {
    const base = tag(group) || 'root';
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}_${n}`;
    used.add(name.toLowerCase());
    files.set(`${name}.feature`, feature(group, list));
  }
  return files;
}
