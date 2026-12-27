import fs from 'node:fs';
import { acceptAdmin } from './adminserver.js';
import { forgetAdmin, setupDone } from './auth.js';
import { config } from './config.js';
import { startRenewing } from './letsencrypt.js';
import { startRoom, stopRoom } from './room.js';
import { startPorts } from './ports.js';
import { createRoomServer } from './roomserver.js';
import { finishLog, logEvent, startLog } from './security.js';
import { saveNow } from './store.js';
import { startTls } from './tls.js';
import { startTools } from './tools.js';
import { startUploads } from './uploads.js';
import { startWebProxy } from './webproxy.js';

if (fs.existsSync(config.resetFile)) {
  forgetAdmin();
  saveNow();
  fs.rmSync(config.resetFile);
  console.log('The admin account was reset.');
}
if (!setupDone()) console.log('Open the admin page to finish setting up.');

startLog();
startTls();
startUploads();
await startTools();
startRoom();
startWebProxy();
await startPorts(acceptAdmin, createRoomServer());
startRenewing();
logEvent('info', '', 'The server started');

function stop() {
  stopRoom();
  finishLog();
  saveNow();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
