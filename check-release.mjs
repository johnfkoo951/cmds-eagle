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

// `if (requireApiVersion('1.13.0'))`: what runs inside may need that much.
function guarded(node) {
  const call = ts.isIfStatement(node) && ts.isCallExpression(node.expression) ? node.expression : null;
  const version = call && ts.isIdentifier(call.expression) && call.expression.text === 'requireApiVersion' ? call.arguments[0] : null;
  return version && ts.isStringLiteral(version) ? version.text : null;
}

function declarationsOf(node) {
  let symbol = checker.getSymbolAtLocation(node);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const declarations = symbol?.declarations ?? [];
  // Of a function declared several times, only the form that is called counts.
  const callee = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
  if (declarations.length > 1 && ts.isCallExpression(callee.parent) && callee.parent.expression === callee) {
    const used = checker.getResolvedSignature(callee.parent)?.declaration;
    if (used) return [used];
  }
  return declarations;
}

function visit(node, available) {
  if (ts.isIdentifier(node)) {
    for (const declaration of declarationsOf(node)) {
      if (!declaration.getSourceFile().fileName.includes('node_modules/obsidian/')) continue;
      // Gone after the build: only what runs can be missing in an older app.
      if (ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration)) continue;
      const since = ts.getJSDocTags(declaration).find(tag => tag.tagName.text === 'since')?.comment;
      const required = typeof since === 'string' && since.trim().match(/^\d+\.\d+\.\d+/)?.[0];
      if (required && compare.compare(required, available) > 0) {
        const { line } = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart());
        throw new Error(`${node.text} (${node.getSourceFile().fileName}:${line + 1}) needs Obsidian ${required}, minimum is ${minAppVersion}`);
      }
    }
  }
  const version = guarded(node);
  if (!version) return ts.forEachChild(node, child => visit(child, available));
  visit(node.thenStatement, compare.compare(version, available) > 0 ? version : available);
  if (node.elseStatement) visit(node.elseStatement, available);
}
for (const source of program.getSourceFiles()) if (!source.isDeclarationFile) visit(source, minAppVersion);
console.log(`Validated release ${version}, minimum Obsidian ${minAppVersion}`);
