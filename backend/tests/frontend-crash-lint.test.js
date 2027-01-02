/**
 * The frontend has no linter of its own, and mistakes such as using a variable
 * before it is declared build fine but blank the whole screen when a cashier
 * opens it (Split Bill did exactly that). This catches them before release.
 */
const fs = require('fs');
const path = require('path');
const { Linter } = require('eslint');
const globals = require('globals');

const ROOT = path.join(__dirname, '../..');

const CONFIG = [{
  files: ['**/*.js', '**/*.jsx'],
  languageOptions: {
    ecmaVersion: 'latest',
    sourceType: 'module',
    globals: { ...globals.browser, ...globals.node },
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
  rules: {
    'no-undef': 'error',
    'no-const-assign': 'error',
    'no-dupe-keys': 'error',
    'no-unreachable': 'error',
    'no-use-before-define': ['error', { functions: false, classes: false, variables: false }],
  },
}];

/**
 * Lists every .js/.jsx file under a directory.
 * @param {string} dir
 * @returns {string[]}
 */
const sourceFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) return sourceFiles(full);
  return /\.jsx?$/.test(entry.name) ? [full] : [];
});

test('no frontend or kitchen screen has a mistake that crashes at runtime', () => {
  const linter = new Linter({ configType: 'flat', cwd: ROOT });
  const files = ['frontend/src', 'kitchen/src'].flatMap((d) => sourceFiles(path.join(ROOT, d)));
  expect(files.length).toBeGreaterThan(100);
  const problems = files.flatMap((file) => linter
    .verify(fs.readFileSync(file, 'utf8'), CONFIG, { filename: file, allowInlineConfig: false })
    .map((m) => `${path.relative(ROOT, file)}:${m.line} ${m.message}`));
  expect(problems).toEqual([]);
}, 60000);
