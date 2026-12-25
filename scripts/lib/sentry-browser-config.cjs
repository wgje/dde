'use strict';

function sentryIngestOrigin(dsn) {
  if (!dsn || !dsn.trim()) return null;
  let parsed;
  try {
    parsed = new URL(dsn.trim());
  } catch {
    throw new Error('Invalid Sentry browser DSN');
  }
  const valid = parsed.protocol === 'https:'
    && /^[a-f0-9]{32}$/i.test(parsed.username)
    && !parsed.password
    && !parsed.port
    && /^o[0-9]+\.ingest(?:\.(?:us|de))?\.sentry\.io$/i.test(parsed.hostname)
    && /^\/[0-9]+\/?$/.test(parsed.pathname)
    && !parsed.search
    && !parsed.hash;
  if (!valid) throw new Error('Invalid Sentry browser DSN');
  return parsed.origin;
}

function configureSentryCsp(html, dsn) {
  const origin = sentryIngestOrigin(dsn);
  if (!origin) return html;
  let updated = false;
  const result = html.replace(/connect-src\s+([^;]+);/g, (directive, sources) => {
    updated = true;
    const values = sources.trim().split(/\s+/);
    if (!values.includes(origin)) values.push(origin);
    return `connect-src ${values.join(' ')};`;
  });
  if (!updated) throw new Error('Sentry CSP requires an existing connect-src directive');
  return result;
}

module.exports = { sentryIngestOrigin, configureSentryCsp };
