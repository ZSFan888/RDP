import { readFile, writeFile } from 'node:fs/promises';

const template = await readFile(new URL('../runner/cloud-pc.yml', import.meta.url), 'utf8');
await writeFile(new URL('../src/runner-template.generated.js', import.meta.url),
  `export default ${JSON.stringify(template)};\n`);
