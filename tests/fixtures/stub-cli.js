import { appendFileSync } from 'node:fs';

appendFileSync(
  process.env.STUB_LOG,
  `${JSON.stringify({ argv: process.argv.slice(2), shell: process.env.GIT_WORKFLOW_SHELL ?? null })}\n`,
);
process.exitCode = Number(process.env.STUB_EXIT ?? 0);
