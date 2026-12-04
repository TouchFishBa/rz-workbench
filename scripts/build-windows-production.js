'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { build, Platform, Arch } = require('electron-builder');
const { version, build: base } = require('../package.json');
const { publicConfig } = require('./supabase-public-config');

async function main() {
  const projectDir = fs.realpathSync(path.join(__dirname, '..'));
  const config = publicConfig(process.env, false);
  if (config.url !== 'https://unvsimhnnfzqbrhmtvdj.supabase.co') throw new Error('Use the MYDESK production Supabase project for this package.');
  config.replaceDesktopConnectionFrom = 'https://zkisbnqfnzlgsyxnhxik.supabase.co';
  const dist = path.join(projectDir, 'dist');
  if (!fs.existsSync(dist)) fs.mkdirSync(dist);
  if (fs.realpathSync(dist) !== dist) throw new Error('The build output must be inside this project.');
  const output = path.join(dist, 'windows-production');
  if (fs.existsSync(output) && fs.realpathSync(output) !== output) throw new Error('Unexpected Windows output directory.');
  const overlay = fs.mkdtempSync(path.join(dist, '.windows-cloud-config-'));
  const file = path.join(overlay, 'cloud-config.js');
  try {
    fs.writeFileSync(file, `'use strict';\nglobalThis.MYDESK_CLOUD_CONFIG = Object.freeze(${JSON.stringify(config)});\n`, { flag: 'wx' });
    const name = `MYDESK-${version}-Windows-x64`;
    await build({
      projectDir, targets: Platform.WINDOWS.createTarget(['nsis', 'portable'], Arch.x64), publish: 'never',
      config: {
        ...base,
        directories: { ...base.directories, output },
        files: [...base.files, '!renderer/cloud-config.js', { from: overlay, to: 'renderer', filter: ['cloud-config.js'] }],
        nsis: { ...base.nsis, artifactName: `${name}-Setup.exe` },
        portable: { ...base.portable, artifactName: `${name}-Portable.exe` },
      },
    });
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(overlay);
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
