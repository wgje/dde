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

function readHeaderRules(text) {
  const rules = [];
  let current = null;
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) continue;
    if (/^\S/.test(rawLine) && rawLine.startsWith('/')) {
      current = { pattern: rawLine.trim(), headers: new Map() };
      rules.push(current);
      continue;
    }
    if (!current) continue;
    const line = rawLine.trim();
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    const values = current.headers.get(name) || [];
    values.push(value);
    current.headers.set(name, values);
  }
  return rules;
}

function wildcardPatternMatches(pattern, requestPath) {
  const escaped = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${escaped}$`).test(requestPath);
}

function normalizeCacheControl(value) {
  return value.split(',').map((part) => part.trim().toLowerCase()).filter(Boolean);
}

function validateRecoveryCacheHeaders(headersText, requestPaths) {
  const rules = readHeaderRules(headersText || '');
  const expected = new Set(['public', 'max-age=31536000', 'immutable']);
  const errors = [];
  for (const requestPath of requestPaths) {
    const values = [];
    for (const rule of rules) {
      if (!wildcardPatternMatches(rule.pattern, requestPath)) continue;
      for (const value of rule.headers.get('cache-control') || []) values.push(value);
    }
    if (values.length === 0) {
      errors.push('recovery-assets-header-missing');
      continue;
    }
    if (values.length !== 1) {
      errors.push(`recovery-assets-header-conflict:${requestPath}`);
      continue;
    }
    const directives = normalizeCacheControl(values[0]);
    if (directives.length !== expected.size || new Set(directives).size !== expected.size ||
      directives.some((directive) => !expected.has(directive))
    ) {
      errors.push('recovery-assets-header-invalid');
    }
  }
  return { ok: errors.length === 0, errors };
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

  errors.push(...validateRecoveryCacheHeaders(headersText, [...expected]).errors);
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
  readHeaderRules,
  wildcardPatternMatches,
  validateRecoveryCacheHeaders,
  validateRecoveryEvidenceArtifacts,
};
