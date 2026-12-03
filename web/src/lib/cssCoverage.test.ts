import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import ts from 'typescript';

const src = fileURLToPath(new URL('../', import.meta.url));
function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? files(path.join(directory, entry.name)) : [path.join(directory, entry.name)]);
}
test('literal component class names have an authored CSS rule', () => {
  const all = files(src);
  const css = all.filter(file => file.endsWith('.css')).map(file => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')).join('\n');
  const missing = new Set<string>();
  for (const file of all.filter(file => file.endsWith('.tsx'))) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const classes = (node: ts.Node): void => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        for (const token of node.text.split(/\s+/).filter(Boolean)) {
          if (!/^[a-z][a-z0-9_-]*$/i.test(token)) continue;
          if (!new RegExp('\\.' + token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-])').test(css)) missing.add(token);
        }
      } else ts.forEachChild(node, classes);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isJsxAttribute(node) && node.name.getText(source) === 'className' && node.initializer) classes(node.initializer);
      else ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.deepEqual([...missing].sort(), []);
});
