// Docker runs this to see whether the server answers.
import fs from 'node:fs';
import { config } from './config.js';

try {
  const res = await fetch(`http://127.0.0.1:${fs.readFileSync(config.portFile, 'utf8')}/health`);
  process.exit(res.ok ? 0 : 1);
} catch {
  process.exit(1);
}
