'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** Private CI staging only. Never inject IDs or change already-hashed runtime bytes. */
function prepareSentrySourcemaps(root = process.cwd()) {
  const browser = path.join(root, 'dist/browser');
  const staging = path.join(root, 'tmp/sentry-sourcemaps');
  if (fs.realpathSync(browser) !== browser || fs.existsSync(staging)) throw new Error('sentry-map-unsafe-path');
  const names = fs.readdirSync(browser);
  const scripts = names.filter(name => /^(?:main|polyfills|chunk|worker|runtime)-[A-Z0-9]+\.js$/.test(name));
  if (!scripts.some(name => name.startsWith('main-'))) throw new Error('sentry-map-main-missing');
  // Validate the entire bundle before moving anything. Missing maps block release.
  for (const name of scripts) {
    for (const file of [name, `${name}.map`]) {
      const stat = fs.lstatSync(path.join(browser, file));
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('sentry-map-invalid-file');
    }
    const map = JSON.parse(fs.readFileSync(path.join(browser, `${name}.map`), 'utf8'));
    if (map.version !== 3 || !Array.isArray(map.sources) || typeof map.mappings !== 'string') {
      throw new Error('sentry-map-invalid-schema');
    }
    if (/sourceMappingURL\s*=/.test(fs.readFileSync(path.join(browser, name), 'utf8'))) {
      throw new Error('sentry-map-not-hidden');
    }
  }
  // No recursive deletion and no changes to business data or runtime JS.
  fs.mkdirSync(staging, { recursive: true });
  for (const name of scripts) {
    fs.copyFileSync(path.join(browser, name), path.join(staging, name), fs.constants.COPYFILE_EXCL);
    fs.copyFileSync(path.join(browser, `${name}.map`), path.join(staging, `${name}.map`), fs.constants.COPYFILE_EXCL);
  }
  for (const name of scripts) fs.unlinkSync(path.join(browser, `${name}.map`));
  return { scripts: scripts.length, staging };
}

if (require.main === module) console.log(JSON.stringify(prepareSentrySourcemaps()));
module.exports = { prepareSentrySourcemaps };
