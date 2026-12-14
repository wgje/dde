#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');

const RECOVERY_ASSETS_PREFIX = '/recovery-assets/';
const RECOVERY_EVIDENCE_SCRIPT_RE = /^\/recovery-assets\/recovery-evidence-[a-f0-9]{16}\.js$/;
const AUTH_BOOTSTRAP_SCRIPT_RE = /^\/recovery-assets\/auth-canonical-storage-bootstrap-[a-f0-9]{16}\.js$/;
const SCRIPT_SRC_RE = /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;

function digest16(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

function readScriptSources(html) {
  const sources = [];
  for (const match of html.matchAll(SCRIPT_SRC_RE)) sources.push(match[1]);
  return sources;
}

function readHeaderBlock(text, pattern) {
  const headers = {};
  let current = null;
  let seen = false;
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) continue;
    if (/^\S/.test(rawLine) && rawLine.startsWith('/')) {
      current = rawLine.trim();
      if (current === pattern) seen = true;
      continue;
    }
    if (current !== pattern) continue;
    const line = rawLine.trim();
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { seen, headers };
}

function validateRecoveryEvidenceArtifacts({ headersText, recoveryHtml, files }) {
  const errors = [];
  const refs = readScriptSources(recoveryHtml || '');
  const recoveryRefs = refs.filter((src) => RECOVERY_EVIDENCE_SCRIPT_RE.test(src));
  const authRefs = refs.filter((src) => AUTH_BOOTSTRAP_SCRIPT_RE.test(src));

  if (recoveryRefs.length !== 1) errors.push('recovery-evidence-html-script-count');
  if (authRefs.length !== 1) errors.push('recovery-evidence-auth-script-count');
  if (refs.includes('/assets/auth-canonical-storage-bootstrap-v1.js')) {
    errors.push('recovery-evidence-stable-auth-script');
  }
  if (refs.includes('/assets/recovery-evidence-v1.js')) {
    errors.push('recovery-evidence-stable-entry-script');
  }

  const expected = new Set([...recoveryRefs, ...authRefs]);
  const actual = [...files.keys()].filter((requestPath) => requestPath.startsWith(RECOVERY_ASSETS_PREFIX));

  // Historical content-addressed files may remain. Every file in the owned directory must still
  // carry one of the two supported names and match its own bytes; only the current refs must exist.
  for (const requestPath of actual) {
    if (!RECOVERY_EVIDENCE_SCRIPT_RE.test(requestPath) && !AUTH_BOOTSTRAP_SCRIPT_RE.test(requestPath)) {
      errors.push(`recovery-assets-unowned-file:${requestPath}`);
      continue;
    }
    const bytes = files.get(requestPath);
    const match = requestPath.match(/-([a-f0-9]{16})\.js$/);
    if (!bytes) errors.push(`recovery-assets-missing:${requestPath}`);
    else if (!match || digest16(bytes) !== match[1]) errors.push(`recovery-assets-hash-mismatch:${requestPath}`);
  }

  for (const scriptUrl of expected) {
    if (!files.has(scriptUrl)) errors.push(`recovery-assets-missing:${scriptUrl}`);
  }

  const header = readHeaderBlock(headersText || '', '/recovery-assets/*.js');
  if (!header.seen) errors.push('recovery-assets-header-missing');
  const cacheControl = header.headers['cache-control'] || '';
  if (!/immutable/i.test(cacheControl) || !/max-age=31536000/i.test(cacheControl) || /no-store/i.test(cacheControl)) {
    errors.push('recovery-assets-header-invalid');
  }
  if (String(headersText || '').includes('/assets/recovery-evidence-')) {
    errors.push('recovery-assets-overlaps-assets-rule');
  }

  return { ok: errors.length === 0, errors };
}

module.exports = {
  RECOVERY_ASSETS_PREFIX,
  RECOVERY_EVIDENCE_SCRIPT_RE,
  AUTH_BOOTSTRAP_SCRIPT_RE,
  digest16,
  readScriptSources,
  readHeaderBlock,
  validateRecoveryEvidenceArtifacts,
};
