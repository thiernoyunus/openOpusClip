// Versions 1.0.22 and 1.0.23 cannot install Mac update ZIPs of 1 GiB or more.
const fs = require('node:fs');
const path = require('node:path');

const MAX_UPDATE_ZIP_BYTES = 1024 ** 3;

module.exports = async function checkMacUpdateZip(event) {
  if (event.packager.platform.name !== 'mac' || event.target?.name !== 'zip') return;

  // electron-builder creates the blockmap before announcing the ZIP itself.
  // Check the ZIP during that first event too, before either can be published.
  const zip = event.file.endsWith('.blockmap')
    ? event.file.slice(0, -'.blockmap'.length)
    : event.file;
  const info = fs.statSync(zip);
  if (!info.isFile()) throw new Error(`Mac update ZIP is not a file: ${zip}`);
  if (info.size >= MAX_UPDATE_ZIP_BYTES) {
    throw new Error(
      `Mac update ZIP ${path.basename(zip)} is ${info.size} bytes; ` +
      `it must be smaller than ${MAX_UPDATE_ZIP_BYTES} bytes (1 GiB) ` +
      'so users on versions 1.0.22 and 1.0.23 can install the bridge update.'
    );
  }
  console.log(`  • Mac update ZIP size OK  file=${path.basename(zip)} bytes=${info.size}`);
};
