#!/usr/bin/env bun
process.argv.splice(2, 0, 'pi');
await import('../hosted/login.mjs');
