#!/usr/bin/env node
import { doctorBridge, statusBridge } from './doctor-bridge.js';

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const command = process.argv[2] ?? 'doctor';
const configPath = flag('--config') ?? process.env['DISHIVE_CONFIG'] ?? 'bridge.yaml';
const dataDir = process.env['DISHIVE_DATA_DIR'] ?? 'data';
const quiet = process.argv.includes('--quiet');

if (command === 'doctor') {
  const report = doctorBridge({ configPath, dataDir, quiet });
  if (report.text.length > 0) console.log(report.text);
  process.exit(report.exitCode);
}

if (command === 'status') {
  const status = statusBridge({ configPath });
  console.log(status.text);
  process.exit(status.exitCode);
}

console.error('usage: dis-hive-bridge <doctor|status> [--config <bridge.yaml>] [--quiet]');
process.exit(2);
