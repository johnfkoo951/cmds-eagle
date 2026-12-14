import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

const json = name => JSON.parse(fs.readFileSync(name, 'utf8'));
const { version, minAppVersion } = json('manifest.json');
assert.equal(json('package.json').version, version);
assert.equal(json('package-lock.json').version, version);
assert.equal(json('versions.json')[version], minAppVersion);
if (process.env.GITHUB_REF_TYPE === 'tag') assert.equal(process.env.GITHUB_REF_NAME, version);
for (const asset of ['main.js', 'manifest.json', 'styles.css']) assert.ok(fs.statSync(asset).size > 0, asset);

// Check API declarations rather than method names shared by unrelated types.
const config = ts.parseJsonConfigFileContent(json('tsconfig.json'), ts.sys, process.cwd());
const program = ts.createProgram(config.fileNames, config.options);
const checker = program.getTypeChecker();
const compare = new Intl.Collator('en', { numeric: true });
function visit(node) {
  if (ts.isIdentifier(node)) {
    let symbol = checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    for (const declaration of symbol?.declarations ?? []) {
      if (!declaration.getSourceFile().fileName.includes('node_modules/obsidian/')) continue;
      const since = ts.getJSDocTags(declaration).find(tag => tag.tagName.text === 'since')?.comment;
      const required = typeof since === 'string' && since.trim().match(/^\d+\.\d+\.\d+/)?.[0];
      if (required && compare.compare(required, minAppVersion) > 0) {
        throw new Error(`${node.text} needs Obsidian ${required}, minimum is ${minAppVersion}`);
      }
    }
  }
  ts.forEachChild(node, visit);
}
for (const source of program.getSourceFiles()) if (!source.isDeclarationFile) visit(source);
console.log(`Validated release ${version}, minimum Obsidian ${minAppVersion}`);
