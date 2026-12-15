// electron-builder afterPack hook (#149): stops a build whose app cannot load koffi.
// koffi 3 keeps its native module in a separate package (@koromix/koffi-<platform>-<arch>). A build from a node_modules
// that is a link to another folder left that package out, and every koffi feature (Win+D handling, taskbar buttons,
// system metrics) was silently off in the installed app.
const fs = require('fs');
const path = require('path');

const ARCH = { 0: 'ia32', 1: 'x64', 3: 'arm64' };

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;
  const arch = ARCH[context.arch] || 'x64';
  const dir = path.join(context.appOutDir, 'resources', 'app.asar.unpacked', 'node_modules', '@koromix', `koffi-win32-${arch}`);
  const found = fs.existsSync(dir) && fs.readdirSync(dir, { recursive: true }).some((f) => String(f).endsWith('.node'));
  if (!found) {
    throw new Error(`koffi native module missing from the package (${dir}). Install node_modules in this folder (npm ci), not as a link.`);
  }
};
