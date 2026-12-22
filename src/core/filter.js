/**
 * Narrows a parsed spec to the operations a caller asked for.
 */
import { detectAuthEndpoint } from './auth.js';
import { pathSegments } from './endpoints.js';

export class FilterError extends Error {}

const list = value => (Array.isArray(value) ? value : value ? [value] : []).map(v => String(v).trim()).filter(Boolean);

/** "/orders" matches "/orders" and everything below it, but not "/orders-archive". */
function underPath(path, prefix) {
  const wanted = pathSegments(prefix);
  const actual = pathSegments(path);
  return wanted.every((segment, i) => segment === actual[i]);
}

export function tagCounts(endpoints) {
  const counts = new Map();
  for (const endpoint of endpoints) for (const tag of endpoint.tags) counts.set(tag, (counts.get(tag) || 0) + 1);
  return [...counts].map(([name, operations]) => ({ name, operations }));
}

/** Operations matching every given filter (values within one filter are alternatives). */
export function selectEndpoints(endpoints, { tags, paths, methods, skipDeprecated = false } = {}) {
  const wantedTags = list(tags).map(t => t.toLowerCase());
  const wantedPaths = list(paths);
  const wantedMethods = list(methods).map(m => m.toUpperCase());
  return endpoints.filter(e =>
    (wantedTags.length === 0 || e.tags.some(t => wantedTags.includes(String(t).toLowerCase())))
    && (wantedPaths.length === 0 || wantedPaths.some(p => underPath(e.path, p)))
    && (wantedMethods.length === 0 || wantedMethods.includes(e.method))
    && !(skipDeprecated && e.deprecated));
}

/**
 * Spec restricted to the selected operations. The endpoint that issues
 * credentials is always kept, because the suites need it in setup.
 */
export function filterSpec(apiSpec, filters = {}) {
  if (apiSpec.endpoints.length === 0) {
    throw new FilterError('The spec has no HTTP operations under "paths", so there is nothing to generate.');
  }
  const selected = new Set(selectEndpoints(apiSpec.endpoints, filters));
  if (selected.size === 0) {
    const tags = tagCounts(apiSpec.endpoints).slice(0, 30).map(t => t.name);
    throw new FilterError(`No operations match the filters.${tags.length ? ` Tags in this spec: ${tags.join(', ')}` : ''}`);
  }
  if (selected.size === apiSpec.endpoints.length) return apiSpec;
  const auth = detectAuthEndpoint(apiSpec);
  return { ...apiSpec, endpoints: apiSpec.endpoints.filter(e => selected.has(e) || e === auth) };
}
