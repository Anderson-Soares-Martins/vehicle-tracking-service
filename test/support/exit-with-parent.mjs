import process from 'node:process';
import { setInterval } from 'node:timers';

const parentPid = process.ppid;

setInterval(() => {
  if (process.ppid !== parentPid) {
    process.exit(1);
  }
}, 500).unref();
