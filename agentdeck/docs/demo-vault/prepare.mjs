import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const locale = process.argv[2] ?? 'en';
if (locale !== 'en' && locale !== 'zh') {
  console.error('Usage: node docs/demo-vault/prepare.mjs [en|zh]');
  process.exit(1);
}

const source = fileURLToPath(new URL('../../.obsidian/plugins/deck-office/', import.meta.url));
const destination = fileURLToPath(new URL(`./${locale}/.obsidian/plugins/deck-office/`, import.meta.url));
mkdirSync(join(destination, 'assets'), { recursive: true });
const modules = readdirSync(source).filter(name => name.endsWith('.js') || name.endsWith('.cjs'));
for (const file of [...modules, 'manifest.json', 'styles.css', 'THIRD_PARTY_NOTICES.txt', 'assets/actors.json', 'assets/actors.png']) {
  copyFileSync(join(source, file), join(destination, file));
}
const coreSource = fileURLToPath(new URL('../../.agentdeck/', import.meta.url));
const coreDestination = fileURLToPath(new URL(`./${locale}/.agentdeck/`, import.meta.url));
mkdirSync(coreDestination, { recursive: true });
for (const file of ['status-contract.json', 'telemetry-shared.cjs']) {
  copyFileSync(join(coreSource, file), join(coreDestination, file));
}
console.log(`Deck Office is installed in docs/demo-vault/${locale}. Open that folder as a vault in Obsidian.`);
