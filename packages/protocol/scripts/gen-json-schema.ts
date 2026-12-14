import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import * as protocol from '../src/index';

/**
 * Генерирует JSON Schema (draft 2020-12) из zod-схем протокола.
 * Файлы коммитятся: дрейф между кодом и схемами виден в диффе.
 */
const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'schemas');

const schemas: Record<string, z.ZodType> = {
  capabilities: protocol.capabilitiesSchema,
  session_info: protocol.sessionInfoSchema,
  'ui.event': protocol.uiEventSchema,
  'ui.grant': protocol.grantSchema,
  'ui.staffing_request': protocol.staffingRequestSchema,
  stop_report: protocol.stopReportSchema,
  agent_message: protocol.agentMessageSchema,
  delivery_receipt: protocol.deliveryReceiptSchema,
  bridge_to_hub: protocol.bridgeToHubMessageSchema,
  hub_to_bridge: protocol.hubToBridgeMessageSchema,
};

mkdirSync(outDir, { recursive: true });

for (const [name, schema] of Object.entries(schemas)) {
  const json = z.toJSONSchema(schema, { target: 'draft-2020-12' });
  writeFileSync(join(outDir, `${name}.json`), `${JSON.stringify(json, null, 2)}\n`);
}

console.log(`wrote ${Object.keys(schemas).length} schemas to ${outDir}`);
