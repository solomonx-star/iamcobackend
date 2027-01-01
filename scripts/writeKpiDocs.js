// Writes docs/KPIS.md from the KPI list. Run it after changing src/reporting/kpis.js.
import { writeFileSync } from 'fs';
import db from '../src/config/db.js';
import { describe } from '../src/reporting/engine.js';
import { AREAS, KPIS } from '../src/reporting/kpis.js';

const TIME = { period: 'Period', now: 'Now', end_of_period: 'End of period' };
const sections = Object.entries(AREAS).map(([area, name]) => `## ${name}\n\n| KPI | Code | Unit | Formula | Time | Group by | Source tables |\n| --- | --- | --- | --- | --- | --- | --- |\n${
  Object.values(KPIS).filter((k) => k.area === area).map(describe).map((k) => `| ${k.name}${k.aboutPeople ? ' *' : ''} | \`${k.code}\` | ${k.unit} | ${k.formula} | ${TIME[k.time]} | ${k.groupBy.join(', ') || 'None'} | ${k.sources.map((s) => `\`${s}\``).join(', ')} |`).join('\n')}`);
writeFileSync(new URL('../docs/KPIS.md', import.meta.url), `# KPI definitions

This file is written by \`npm run docs:kpis\` from \`src/reporting/kpis.js\`. Do not edit it by hand.

- **Time**: *Period* counts records dated inside \`from\` and \`to\`. *Now* is the position at this moment and ignores the dates. *End of period* is the position on the \`to\` date.
- A star marks a figure about people. It is hidden when fewer people than the setting \`reporting.minimum_group\` stand behind it.
- A share or an average also returns its \`numerator\` and \`denominator\`, so it can be checked.

${sections.join('\n\n')}
`);
await db.destroy();
