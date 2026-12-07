// approve.js — grant a one-shot approval for a side-effecting tool (CLI helper).
// usage: node approve.js <tool> [minutes]
// The companion has no dashboard yet, so this grants approvals from the terminal.
const path = require('path');
const { Guard } = require('./guard');

const [tool, minutesStr] = process.argv.slice(2);
if (!tool) {
  console.log('usage: node approve.js <tool> [minutes]');
  console.log('example: node approve.js run_command 15');
  process.exit(1);
}
const minutes = parseInt(minutesStr, 10) || 30;
const guard = new Guard(path.join(__dirname, 'brain'));
guard.loadConfig();
const a = guard.grantApproval(tool, minutes);
console.log(`approved ${tool} for ${minutes} min (id ${a.id})`);
