/**
 * Отдельный процесс, который пишет в общий hub.json (как CLI `dis-hive invite` рядом с Hub):
 * `store-writer.ts <файл> <метка> <сколько>` выдаёт столько приглашений и заводит столько проектов.
 */
import { Store } from '../../src/store';

const [file = '', label = 'w', count = '0'] = process.argv.slice(2);
const store = new Store(file);
for (let i = 0; i < Number(count); i += 1) {
  store.issue({ userId: `${label}-${i}`, userName: label, project: 'p', role: 'operator' });
  store.addProject(`${label}-${i}`);
}
