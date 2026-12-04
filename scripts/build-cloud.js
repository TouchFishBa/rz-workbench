'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { publicConfig } = require('./supabase-public-config');

const root = fs.realpathSync(path.resolve(__dirname, '..'));
const dist = path.join(root, 'dist');
const assets = new Map();
const cacheUrls = new Set();

function readSource(relative, encoding) {
  const source = path.join(root, relative);
  if (path.relative(source, fs.realpathSync(source)) || !fs.statSync(source).isFile()) {
    throw new Error(`Invalid static source: ${relative}`);
  }
  return fs.readFileSync(source, encoding);
}

function addAsset(file, bytes, url = file) {
  assets.set(file, bytes);
  cacheUrls.add(`/${url}`);
}

function rendererPage(config) {
  const original = readSource('renderer/index.html', 'utf8');
  const html = original.replace(/<(script|link)\b[^>]*\b(src|href)="([^"]+)"[^>]*>/g, (tag, element, attribute, url) => {
    if (element === 'link' && !/\brel="stylesheet"/.test(tag)) return tag;
    const match = /^(\.\.\/core\/modules\/)?((?:modules\/|defs\/)?[\w-]+\.(?:js|css))(\?v=\d+)?$/.exec(url);
    if (!match) throw new Error(`Unexpected renderer asset: ${url}`);
    const [, core, file, query = ''] = match;
    const input = core ? `core/modules/${file}` : `renderer/${file}`;
    const target = core ? input : file;
    const bytes = target === 'cloud-config.js'
      ? `'use strict';\nglobalThis.MYDESK_CLOUD_CONFIG = Object.freeze(${JSON.stringify(config)});\n`
      : readSource(input);
    addAsset(target, bytes, target + query);
    return tag.replace(`${attribute}="${url}"`, `${attribute}="/${target}${query}"`);
  });
  if (!assets.has('cloud-config.js')) throw new Error('The renderer must load cloud-config.js.');
  return html
    .replace('</head>', `  <meta name="theme-color" content="#FFF3DF">
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="apple-touch-icon" href="/icon-192.png">
</head>`)
    .replace('</body>', '  <script src="/register-sw.js"></script>\n</body>');
}

function ensureOutputPath(output) {
  fs.mkdirSync(dist, { recursive: true });
  if (path.relative(dist, fs.realpathSync(dist))) throw new Error('dist must resolve inside the repository.');
  const current = fs.lstatSync(output, { throwIfNoEntry: false });
  if (current && (!current.isDirectory() || path.relative(output, fs.realpathSync(output)))) {
    throw new Error('The cloud build output must be a plain directory inside dist.');
  }
}

function build() {
  const config = publicConfig(process.env);
  const outputName = process.env.MYDESK_CLOUD_OUTPUT_NAME || 'cloud-web';
  if (!/^cloud-web(?:-[a-z0-9]+)*$/.test(outputName)) {
    throw new Error('MYDESK_CLOUD_OUTPUT_NAME must be cloud-web or start with cloud-web-.');
  }
  const output = path.join(dist, outputName);
  // Pages canonicalizes /index.html to /. Cache the canonical navigation URL.
  addAsset('index.html', rendererPage(config), '');
  for (const file of ['manifest.webmanifest', 'register-sw.js', 'icon-192.png']) {
    addAsset(file, readSource(`cloud-web/${file}`));
  }
  addAsset('icon-512.png', readSource('brand/rz-icon-app-512.png'));
  const worker = readSource('cloud-web/sw.js', 'utf8');
  const headers = readSource('cloud-web/_headers', 'utf8').replaceAll('__SUPABASE_HOST__', new URL(config.url).host);
  const hash = createHash('sha256').update(worker).update(headers);
  for (const [file, bytes] of assets) hash.update(file).update(bytes);
  const revision = hash.digest('hex').slice(0, 20);
  assets.set('sw.js', worker
    .replace('"__APP_REVISION__"', JSON.stringify(revision))
    .replace('"__APP_SHELL__"', JSON.stringify([...cacheUrls].sort())));
  assets.set('_headers', headers);

  ensureOutputPath(output);
  fs.rmSync(output, { recursive: true, force: true });
  for (const [file, bytes] of assets) {
    const target = path.join(output, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  }
  console.log(`Cloud build ready: dist/${outputName} (${assets.size} files)`);
}

try { build(); }
catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
