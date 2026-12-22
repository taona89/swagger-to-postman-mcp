/**
 * Recognises a server error from the status code and from the response body,
 * because some APIs answer 200 with an error inside. Self-contained: it is
 * copied into the generated scripts.
 *
 * @returns {string|null} what went wrong, or null
 */
export function serverErrorIn(status, text) {
  const isServerError = value => /^5\d\d$/.test(String(value));
  if (isServerError(status)) return `the server failed with status ${status}`;
  const phrase = /internal server error|unhandled exception/i;
  const trace = /Traceback \(most recent call last\)|^\s+at [\w$.<>]+ ?\([^)\n]*:\d+(:\d+)?\)|^goroutine \d+ \[|^panic: /m;
  let body;
  try { body = JSON.parse(text); } catch {
    const found = phrase.exec(text || '') || trace.exec(text || '');
    return found ? `the response body shows a server error: ${found[0].trim().slice(0, 80)}` : null;
  }
  if (typeof body === 'string') return phrase.test(body) ? `the response body shows a server error: ${body.slice(0, 80)}` : null;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  // Only the places where APIs describe an error: a field such as "price": 500 is ordinary data
  const nested = body.error !== null && typeof body.error === 'object' ? body.error : {};
  for (const [node, keys] of [[body, ['status', 'statusCode', 'status_code', 'httpStatus']], [nested, ['status', 'statusCode', 'status_code', 'httpStatus', 'code']]]) {
    for (const key of keys) if (isServerError(node[key])) return `the response body reports ${key} ${node[key]}`;
  }
  for (const value of [body.error, body.message, body.title, body.detail, nested.message, nested.title, nested.detail]) {
    if (typeof value === 'string' && (phrase.test(value) || trace.test(value))) return `the response body shows a server error: ${value.slice(0, 80)}`;
  }
  return null;
}

/**
 * Recognises database internals in a response: SQL errors, driver errors,
 * queries, connection strings and password hashes. They tell an attacker how
 * the system is built, so they are a security fault whatever the status code.
 * Self-contained: it is copied into the generated scripts.
 *
 * @returns {string|null} what leaked (never the leaked text itself), or null
 */
export function databaseLeakIn(text) {
  const source = String(text || '');
  const leaks = [
    ['a database connection string', /\b(?:jdbc:[a-z]+|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|mssql|sqlserver|oracle):(?:\/\/|thin:|[a-z]+:)[^\s"'<>]+/i],
    ['a database connection string', /\b(?:Data Source|Server|Host)=[^;"']+;[^"']*\b(?:Password|Pwd|User Id|Uid)=/i],
    ['a SQL error', /SQLSTATE\[?\s*\w{5}|You have an error in your SQL syntax|ORA-\d{5}|PLS-\d{5}|SQLITE_(?:ERROR|CONSTRAINT|BUSY|MISMATCH|CANTOPEN)|\bsqlite3?\.\w*Error|(?:UNIQUE|NOT NULL|CHECK|FOREIGN KEY) constraint failed|no such (?:column|table): \w+|near "[^"]*": syntax error|syntax error at or near "|unterminated quoted string at or near|duplicate key value violates unique constraint|violates (?:foreign key|not-null|check) constraint|(?:relation|column) "[^"]+" does not exist|Unknown column '[^']*' in|Table '[^']+' doesn't exist|Duplicate entry '[^']*' for key|Unclosed quotation mark after the character string|Invalid (?:object|column) name '|E11000 duplicate key error/i],
    ['a database driver error', /\b(?:Sequelize\w*Error|QueryFailedError|PrismaClient\w*Error|MongoServerError|MongoError|CastError: Cast to|psycopg2?\.|sqlalchemy\.exc|django\.db\.utils|PDOException|SqlException|SQLSyntaxErrorException|java\.sql\.|org\.hibernate|org\.postgresql|com\.mysql|Npgsql\.|ActiveRecord::|pq: |ER_[A-Z]+_[A-Z_]+)/],
    ['a SQL query', /\b(?:SELECT|select)\s+(?:\*|[\w.`"[\], ]+)\s+(?:FROM|from)\s+[\w.`"[\]]+\s+(?:WHERE|where|JOIN|join|ORDER BY|order by|LIMIT|limit|GROUP BY|group by)\b|\bINSERT\s+INTO\s+[\w.`"[\]]+\s*\([^)]*\)\s*VALUES\b|\bUPDATE\s+[\w.`"[\]]+\s+SET\s+[\w.`"[\]]+\s*=|\bDELETE\s+FROM\s+[\w.`"[\]]+\s+WHERE\b/],
    ['a password hash', /\$2[abxy]\$\d\d\$[./A-Za-z0-9]{53}|\$argon2(?:id|i|d)\$v=|\bpbkdf2_sha\d+\$\d+\$/],
  ];
  const found = leaks.find(([, pattern]) => pattern.test(source));
  return found ? `the response exposes ${found[0]}` : null;
}
