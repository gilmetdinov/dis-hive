/**
 * A separate process writing to the shared hub.json (like the `dis-hive invite` CLI next to Hub):
 * `store-writer.ts <file> <label> <count>` issues that many invites and creates as many projects.
 */
import { Store } from '../../src/store';

const [file = '', label = 'w', count = '0'] = process.argv.slice(2);
const store = new Store(file);
for (let i = 0; i < Number(count); i += 1) {
  store.issue({ userId: `${label}-${i}`, userName: label, project: 'p', role: 'operator' });
  store.addProject(`${label}-${i}`);
}
