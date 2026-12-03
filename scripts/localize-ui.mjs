// Mechanical migration of literal UI copy only. Never touch wire values,
// user messages, tool results, model IDs, or arbitrary text nodes at runtime.
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const root = new URL('../', import.meta.url).pathname;
const messages = JSON.parse(readFileSync(root + 'web/src/lib/messages.ru.json', 'utf8'));
const quote = JSON.stringify;
function patch(file, old, next) {
  if (old === next) return;
  const body = old.split('\n').map(line => '-' + line).join('\n') + '\n' + next.split('\n').map(line => '+' + line).join('\n');
  execFileSync('apply_patch', [], { input: '*** Begin Patch\n*** Update File: ' + file + '\n@@\n' + body + '\n*** End Patch\n' });
}
const native = root + 'mobile/composeApp/src/commonMain/kotlin/online/luchik/helm/ui/';
const strings = 'package online.luchik.helm.ui\n\nimport online.luchik.helm.state.AppPreferences\n\n/** Only UI-owned copy is translated. Unknown values are preserved. */\nfun tr(text: String): String = if (AppPreferences.language == "ru") russian[text] ?: text else text\n\nprivate val russian = mapOf(\n' + Object.entries(messages).map(([a,b]) => '    ' + quote(a) + ' to ' + quote(b) + ',').join('\n') + '\n)\n';
execFileSync('apply_patch', [], { input: '*** Begin Patch\n*** Add File: ' + native + 'Strings.kt\n' + strings.trimEnd().split('\n').map(line => '+' + line).join('\n') + '\n*** End Patch\n' });
for (const name of ['ChatScreen.kt', 'ThreadsScreen.kt', 'Sheets.kt', 'GateScreen.kt', 'HomeSheet.kt', 'CallsSheet.kt', 'TurnView.kt']) {
  const file = native + name, old = readFileSync(file, 'utf8');
  let next = old.replace(/(\bText\(\s*|\b(?:title|sub|contentDescription)\s*=\s*)("(?:[^"\\]|\\.)*")/g, (all, prefix, literal) => {
    let text; try { text = JSON.parse(literal); } catch { return all; }
    return messages[text] ? prefix + 'tr(' + literal + ')' : all;
  });
  patch(file, old, next);
}
for (const name of readdirSync(root + 'web/src/components').filter(name => name.endsWith('.tsx'))) {
  const file = root + 'web/src/components/' + name, old = readFileSync(file, 'utf8');
  let next = old.replace(/(>)([^<>{}\n]+)(<)/g, (all, a, text, b) => messages[text.trim()] ? a + '{tr(' + quote(text.trim()) + ')}' + b : all)
    .replace(/\b(aria-label|placeholder|title)="([^"]+)"/g, (all, attr, text) => messages[text] ? attr + '={tr(' + quote(text) + ')}' : all);
  if (next !== old && !old.includes("import { tr")) next = "import { tr } from '../lib/i18n';\n" + next;
  patch(file, old, next);
}
