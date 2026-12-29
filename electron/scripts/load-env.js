// Load Apple credentials from electron/.env (git-ignored) into process.env.
const fs = require('node:fs');
const path = require('node:path');

module.exports = function loadEnv() {
  const envPath = path.join(__dirname, '..', '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!match) continue;
      const [, key, rawValue] = match;
      if (process.env[key]) continue; // a real env var always wins
      process.env[key] = rawValue.trim().replace(/^["']|["']$/g, '');
    }
  }
  if (!process.env.APPLE_TEAM_ID) process.env.APPLE_TEAM_ID = '257JN3YM2Y';
};
