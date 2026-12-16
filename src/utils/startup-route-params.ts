/**
 * Lightweight startup URL query reader shared by the main-entry classifiers.
 * Intentionally imports no route-intent or Angular code so the main startup
 * closure can classify bootstrap routes without pulling the full startup graph.
 */
export function readStartupEntryParams(routeUrl: string | null): URLSearchParams | null {
  if (!routeUrl) {
    return null;
  }

  // Android launches the app shell as `?ts=...#/projects?...` (and older links
  // may use `#!/projects?...`). The route's real query is in the fragment, while
  // the top-level query only carries cache-busting parameters.
  const fragmentIndex = routeUrl.indexOf('#');
  if (fragmentIndex >= 0) {
    const fragment = routeUrl.slice(fragmentIndex + 1);
    const fragmentQueryIndex = fragment.indexOf('?');
    if (fragmentQueryIndex >= 0) {
      const fragmentQuery = fragment.slice(fragmentQueryIndex + 1);
      if (fragmentQuery) return new URLSearchParams(fragmentQuery);
    }
  }

  const queryIndex = routeUrl.indexOf('?');
  if (queryIndex < 0) {
    return null;
  }

  const query = routeUrl.slice(queryIndex + 1).split('#', 1)[0] ?? '';
  return query ? new URLSearchParams(query) : null;
}

export function hasWidgetBootstrapFlag(routeUrl: string | null): boolean {
  // Order-independent: any '1' must route to the minimal island, where strict
  // request parsing rejects a duplicate/corrupt bootstrap envelope.
  const values = readStartupEntryParams(routeUrl)?.getAll('widgetBootstrap') ?? [];
  return values.includes('1');
}

/** Exact worker-bypass trust predicate: entry=twa and the first bootstrap flag is '1'. */
export function isTrustedAndroidWidgetBootstrapRoute(routeUrl: string | null): boolean {
  const params = readStartupEntryParams(routeUrl);
  return params?.get('entry') === 'twa' && params.get('widgetBootstrap') === '1';
}
