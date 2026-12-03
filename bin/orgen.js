#!/usr/bin/env node
import { run } from '../src/cli.js';

const args = process.argv.slice(2);
const controller = new AbortController();
const cancel = () => controller.abort();
let terminated = false;
const terminate = () => {
  terminated = true;
  cancel();
};
const generating = ['image', 'music'].includes(args[0]);
if (generating) {
  process.on('SIGINT', cancel);
  process.on('SIGTERM', terminate);
}
try {
  const code = await run(args, { signal: controller.signal });
  process.exitCode = terminated && code === 130 ? 143 : code;
} finally {
  if (generating) {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', terminate);
  }
}
