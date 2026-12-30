// Packaging only. Never execute application code, discover extra files or update a browser's storage.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Reuse the worker workspace's declared compiler to parse multiline and side-effect imports.
import ts from 'typescript';
const assets = [
  'index.html', 'luffman-evo.jpg', 'admin.html', 'salesman.html', 'css/app.css', 'css/club.css', 'css/customer.css', 'css/admin.css',
  'css/salesman.css', 'js/admin.js', 'js/staff.js', 'js/admin-pools.js', 'js/vouchers.js', 'js/qr.js', 'js/api.js', 'js/app.js', 'js/customer-flow.js', 'js/customer-i18n.js',
  'js/sales-attribution.js', 'js/salesman-flow.js', 'js/salesman.js', 'js/redemptions.js', 'js/turnstile.js',
];
const entries = new Map([
  ['index.html', ['js/app.js']],
  ['admin.html', ['js/staff.js', 'js/admin.js']],
  ['salesman.html', ['js/staff.js', 'js/salesman.js']],
]);

// The source copy is opt-in, local to this clone and never discovered by timestamp.
export function priorSnapshot(args) {
  const prior = args.filter(arg => arg.startsWith('--previous'));
  if (!prior.length && !args.includes('--ready') && !args.includes('--keep')) return;
  assert.ok(prior.length === 1 && /^--previous=offline-[a-zA-Z0-9]{6}$/.test(prior[0]),
    'A retained or readiness build requires one reviewed --previous=offline-XXXXXX snapshot');
  return prior[0].slice('--previous='.length);
}

export function readPublic(dir) {
  for (const sub of ['', 'js', 'css']) {
    assert.ok(lstatSync(join(dir, sub)).isDirectory(), 'Invalid public directory ' + sub);
  }
  return new Map(assets.map(name => {
    const file = join(dir, name);
    assert.ok(lstatSync(file).isFile(), 'Expected regular file ' + name);
    return [name, readFileSync(file)];
  }));
}

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// Check the literal path before any URL decoding, slash folding or dot-segment normalization.
function reference(url, prefix, ext, source) {
  const match = /^([^?#]+)(?:\?v=[1-9][0-9]{0,9})?$/.exec(url);
  assert.ok(match && match[1].startsWith(prefix), 'Invalid resource in ' + source);
  const name = (prefix === './' ? 'js/' : '') + match[1].slice(prefix.length);
  assert.ok(name.endsWith(ext) && assets.includes(name), 'Missing or invalid resource in ' + source);
  return name;
}

// This bundle uses only named static imports and direct exports. Reject other
// module forms until the packaging check understands their linking semantics.
function inspectModule(name, text) {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  assert.equal(file.parseDiagnostics.length, 0, 'Invalid JavaScript in ' + name);
  const imports = [];
  const exports = new Set();
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      assert.ok(ts.isStringLiteral(spec) && !spec.getText(file).includes('\\'), 'Invalid import in ' + name);
      const target = reference(spec.text, './', '.js', name);
      const clause = node.importClause;
      if (!clause) return;
      assert.ok(!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings),
        'Expected named imports in ' + name);
      for (const item of clause.namedBindings.elements) imports.push([target, (item.propertyName ?? item.name).text]);
    }
    assert.ok(!ts.isExportDeclaration(node) && !ts.isExportAssignment(node) && node.kind !== ts.SyntaxKind.ImportKeyword,
      'Unsupported module syntax in ' + name);
    if (node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      assert.ok(!node.modifiers.some(m => m.kind === ts.SyntaxKind.DefaultKeyword), 'Default export in ' + name);
      const declarations = ts.isVariableStatement(node) ? node.declarationList.declarations : [node];
      for (const decl of declarations) {
        assert.ok(decl.name && ts.isIdentifier(decl.name), 'Unsupported export in ' + name);
        exports.add(decl.name.text);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return { imports, exports };
}

// The three fixed templates use quoted root-relative resources. Navigation and SVG anchors stay intact.
const embeddedAsset = /\b(?:src|href)\s*=\s*["']?\/(?:css|js)\//i;
function renderPage(name, text, prefix) {
  const scripts = [];
  assert.doesNotMatch(text, /<base\b/i, 'Unexpected base URL in ' + name);
  assert.doesNotMatch(text, /<!--(?:(?!-->)[\s\S])*?<(?:script|link|img)\b/i, 'Commented asset tag in ' + name);
  const html = text.replace(/<(script|link|img)\b[^>]*>/gi, (tag, kind) => {
    const type = kind.toLowerCase();
    const attr = type === 'link' ? 'href' : 'src';
    const matches = [...tag.matchAll(/\s(src|href)\s*=\s*(["'])(.*?)\2/gi)];
    assert.ok((tag.match(/\s(?:src|href)\s*=/gi) || []).length === 1 &&
      matches.length === 1 && matches[0][1].toLowerCase() === attr, 'Invalid resource tag in ' + name);
    const url = matches[0][3];
    const path = reference(url, '/', { script: '.js', link: '.css', img: '.jpg' }[type], name);
    if (type === 'script') {
      assert.ok((tag.match(/\stype\s*=/gi) || []).length === 1 && /\stype\s*=\s*(["'])module\1/i.test(tag),
        'Expected module entry in ' + name);
      scripts.push(path);
    }
    return tag.replace(matches[0][0], matches[0][0].replace(url, prefix + url));
  });
  // Unhandled asset-bearing tags must not bypass the original src/href checks.
  const other = text.replace(/<(script|link|img)\b[^>]*>/gi, '');
  assert.doesNotMatch(other, embeddedAsset, 'Unpackaged resource in ' + name);
  assert.deepEqual(scripts, entries.get(name), 'Unexpected module entries in ' + name);
  return Buffer.from(html);
}

function validate(files) {
  const modules = new Map();
  assert.equal(files.size, assets.length, 'Unexpected staging asset count');
  for (const name of assets) {
    const bytes = files.get(name);
    assert.ok(Buffer.isBuffer(bytes) && bytes.length, 'Missing or empty asset ' + name);
    // Inline resource markup outside the HTML templates would use the old, unversioned URLs.
    if (!entries.has(name) && !name.endsWith('.jpg')) {
      assert.doesNotMatch(bytes.toString(), embeddedAsset, 'Unpackaged resource in ' + name);
    }
    if (name.endsWith('.js')) modules.set(name, inspectModule(name, bytes.toString()));
    if (name.endsWith('.css')) assert.doesNotMatch(bytes.toString(), /@import\b|url\s*\(/i, 'Review CSS dependencies in ' + name);
  }
  for (const [name, mod] of modules) {
    for (const [target, symbol] of mod.imports) {
      assert.ok(modules.get(target).exports.has(symbol), name + ' requires missing ' + symbol + ' from ' + target);
    }
  }
  return hash([...assets].sort().map(name => name + ' ' + hash(files.get(name))).join('\n'));
}

// A pair differs only in HTML. Relative JS imports automatically stay inside their release.
// With no verified predecessor this is an isolated build check, never a rollback candidate.
export function buildAssets(files, previous, expected) {
  const version = validate(files);
  const dir = 'assets/' + version;
  const forward = new Map();
  if (previous) {
    assert.equal(validate(previous), expected, 'Previous public asset digest mismatch');
    for (const [name, bytes] of previous) {
      if (entries.has(name)) renderPage(name, bytes.toString(), '');
      else forward.set(name, bytes);
    }
  } else assert.equal(expected, undefined, 'Missing previous assets');
  for (const [name, bytes] of files) {
    if (entries.has(name)) forward.set(name, renderPage(name, bytes.toString(), '/' + dir));
    else forward.set(dir + '/' + name, bytes);
  }
  const rollback = previous && new Map(forward);
  if (rollback) for (const name of entries.keys()) rollback.set(name, previous.get(name));
  return { version, forward, rollback };
}
