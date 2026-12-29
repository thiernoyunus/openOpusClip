// Give every bundled Python file a date that depends only on what is in it.
//
// Every release copies about 43,000 small Python files into the app, dated the
// moment they were copied. Those dates end up inside the update ZIP, so an
// update downloaded unchanged files again just because their date had moved:
// about 100 of the 150 MB that a small release needed. A changed file still
// gets a new date, which is what Python looks at to drop its compiled copy.
//
// Runs after signing. A signature covers what is in a file, not its date.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const START = Date.UTC(2000, 0, 1) / 1000;
const TWENTY_YEARS = 20 * 365 * 24 * 3600;

function dateFor(content) {
  const number = crypto.createHash('sha256').update(content).digest().readUInt32BE(0);
  // Even seconds: a ZIP cannot store odd ones.
  return START + 2 * (number % (TWENTY_YEARS / 2));
}

module.exports = function stablePythonDates(appPath) {
  let files = 0;
  const python = path.join(appPath, 'Contents', 'Resources', 'stage', 'python');
  const pending = fs.existsSync(python) ? [python] : [];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(filename);
      } else if (entry.isFile()) {
        // Both dates: the ZIP stores when a file was last read, too.
        const date = dateFor(fs.readFileSync(filename));
        fs.utimesSync(filename, date, date);
        files += 1;
      }
    }
  }
  console.log(`  • Python file dates set from their content  files=${files}`);
  return files;
};
