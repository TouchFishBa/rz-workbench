'use strict';

const { inspectPackage, VersionLauncher } = require('./versions');
const runtime = require('./electron');

async function main(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('inspect <win-unpacked> <版本>\nactivate <宿主目录> <win-unpacked> <版本> <批准的候选摘要> [初始业务数据目录]\nstatus <宿主目录>\nstart <宿主目录>');
    return;
  }
  if (process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 22) throw new Error('版本启动器需要 Windows 和 Node.js 22 或更新版本');
  const [command, root, folder, version, candidateId, seed] = args;
  if (command === 'inspect' && args.length === 3) {
    const info = inspectPackage(root, folder);
    return { version: info.version, candidateId: info.candidateId, files: info.files.length };
  }
  if (command === 'queue' && args.length === 7) {
    return new VersionLauncher(root, runtime).enqueue({ folder, version, candidateId, id: seed, baseSlot: args[6] });
  }
  if (command === 'receipt' && args.length === 3) {
    const launcher = new VersionLauncher(root, runtime);
    return launcher.receipt(folder) || { state: launcher.pendingUpdate()?.id === folder ? 'queued' : 'pending' };
  }
  if (command === 'drain' && args.length === 2) return await new VersionLauncher(root, runtime).drainUpdate() || { state: 'empty' };
  if (!((command === 'activate' && (args.length === 5 || args.length === 6)) ||
      (['status', 'start'].includes(command) && args.length === 2))) throw new Error('参数无效，请用 --help 查看用法');
  const launcher = new VersionLauncher(root, runtime);
  if (command === 'activate') {
    const result = await launcher.activate(folder, version, candidateId, seed);
    if (result.state !== 'activated') process.exitCode = 1;
    return result;
  }
  if (command === 'status') return launcher.status();
  for (;;) {
    if (launcher.pendingUpdate()) await launcher.drainUpdate();
    const closed = await launcher.start();
    if (!launcher.pendingUpdate()) return closed;
  }
}

if (require.main === module) main(process.argv.slice(2)).then((result) => {
  if (result) console.log(JSON.stringify(result, null, 2));
}).catch((err) => { console.error(err.message); process.exitCode = 1; });
