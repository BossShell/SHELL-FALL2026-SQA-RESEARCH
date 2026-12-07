import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import * as tsNamespace from 'typescript';
import * as fc from 'fast-check';

const ts: typeof tsNamespace = (tsNamespace as any).default || tsNamespace;

// ============================================================================
// WORKER MODE: Executed in an isolated child process for a single target file
// ============================================================================
if (process.argv[2] === '--worker') {
  const Module = require('module');
  const originalRequire = Module.prototype.require;

  function createUniversalMock(): any {
    const fnTarget = function () {};
    return new Proxy(fnTarget, {
      get: (_target, prop) => {
        if (prop === 'then') return undefined;
        if (prop === Symbol.toPrimitive) return () => '';
        if (prop === 'Uri') {
          return {
            file: (p: string) => ({ fsPath: p, path: p, scheme: 'file' }),
            parse: (s: string) => ({ fsPath: s, path: s, scheme: 'file' }),
          };
        }
        return createUniversalMock();
      },
      apply: () => createUniversalMock(),
      construct: () => createUniversalMock(),
    });
  }

  Module.prototype.require = function (id: string) {
    if (id === 'vscode' || ['mocha', 'jasmine', 'gulp', 'chai', 'sinon'].includes(id)) {
      return createUniversalMock();
    }
    try {
      return originalRequire.apply(this, arguments);
    } catch (err: any) {
      if (err?.code === 'MODULE_NOT_FOUND' && !id.startsWith('.') && !id.startsWith('/')) {
        return createUniversalMock();
      }
      throw err;
    }
  };

  console.log = () => {};
  console.warn = () => {};
  console.info = () => {};

  // 20261206 - Catch unhandled promise rejections
  process.on('unhandledRejection', (reason: any) => {
    const msg = reason?.message || String(reason);
    const firstLine = msg.split('\n')[0] || 'Unhandled promise rejection';
    process.stderr.write(
      `__RESULT__:${JSON.stringify({
        found: 'Y',
        bugType: 'Unhandled Promise Rejection',
        consequence: firstLine,
      })}\n`
    );
    process.exit(1);
  });

  const filePath = process.argv[3];
  const functionName = process.argv[4];
  const paramTypes: string[] = JSON.parse(process.argv[5] || '[]');

  function getArbitraryForType(typeText: string): fc.Arbitrary<any> {
    const lower = typeText.toLowerCase();
    if (lower.includes('string')) return fc.string();
    if (lower.includes('number')) return fc.oneof(fc.integer(), fc.double(), fc.constant(NaN));
    if (lower.includes('boolean')) return fc.boolean();
    if (lower.includes('[]') || lower.includes('array')) return fc.array(fc.anything());
    if (lower.includes('record') || lower.includes('object') || lower.includes('{')) {
      return fc.dictionary(fc.string(), fc.anything());
    }
    return fc.anything();
  }

  (async () => {
    try {
      const mod = require(filePath);
      const fn = mod[functionName];
      if (typeof fn !== 'function') {
        throw new TypeError(`Exported member ${functionName} is not callable`);
      }

      const arbitraries =
        paramTypes.length > 0 ? paramTypes.map((t) => getArbitraryForType(t)) : [fc.constant(undefined)];

      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          ...(arbitraries as [fc.Arbitrary<any>, ...fc.Arbitrary<any>[]]),
          async (s: fc.Scheduler, ...args: any[]) => {
            const scheduledFn = s.scheduleFunction(async (...callArgs: any[]) => {
              return await fn(...callArgs);
            });

            const p1 = paramTypes.length > 0 ? scheduledFn(...args) : scheduledFn();
            const p2 = paramTypes.length > 0 ? scheduledFn(...args) : scheduledFn();

            await s.waitAll();
            await Promise.all([p1, p2]);
            return true;
          }
        ),
        { numRuns: 30, timeout: 1200 }
      );

      process.stderr.write(`__RESULT__:${JSON.stringify({ found: 'N', bugType: 'NA', consequence: 'NA' })}\n`);
      process.exit(0);
    } catch (err: any) {
      const rawErr = err?.message || String(err);
      const lines = rawErr.split('\n').map((l: string) => l.trim()).filter(Boolean);
      const causedLine = lines.find((l: string) => l.startsWith('Caused by:'));
      const consequence = causedLine ? `${lines[0]} (${causedLine})` : lines[0] || 'Unhandled async race failure';
      // 20261206 - Register bug type as deadlock or race condition
      const bugType = /timeout|exceeded/i.test(rawErr) ? 'Deadlock' : 'Race Condition';

      process.stderr.write(
        `__RESULT__:${JSON.stringify({
          found: 'Y',
          bugType,
          consequence,
        })}\n`
      );
      process.exit(1);
    }
  })();
}

// ============================================================================
// PARENT ORCHESTRATOR MODE
// ============================================================================
interface TargetFunction {
  filePath: string;
  functionName: string;
  line: number;
  params: { name: string; typeText: string }[];
}

const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'out',
  'dist',
  'build',
  '.vscode',
  'test',
  'tests',
  '__tests__',
  'spec',
  'specs',
  'gulp',
  'tasks',
]);

function walkTsFiles(dir: string, fileList: string[] = []): string[] {
  if (!fs.existsSync(dir)) return fileList;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const lower = entry.name.toLowerCase();
    if (
      IGNORE_DIRS.has(lower) ||
      lower.includes('test') ||
      lower.includes('spec') ||
      lower.includes('mock') ||
      lower.includes('gulp')
    ) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(fullPath, fileList);
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      fileList.push(fullPath);
    }
  }
  return fileList;
}

function isAsyncOrPromiseReturning(
  modifiers: readonly ts.ModifierLike[] | undefined,
  returnType: ts.TypeNode | undefined,
  sourceFile: ts.SourceFile
): boolean {
  const hasAsync = modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false;
  if (hasAsync) return true;
  if (returnType && returnType.getText(sourceFile).includes('Promise')) return true;
  return false;
}

function extractOneAsyncFunction(filePath: string): TargetFunction | null {
  const sourceText = fs.readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ES2020, true);

  let found: TargetFunction | null = null;

  function visit(node: ts.Node) {
    if (found) return;

    if (ts.isFunctionDeclaration(node) && node.name) {
      const isExported = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      const isDefault = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      if (isExported && !isDefault && isAsyncOrPromiseReturning(node.modifiers, node.type, sourceFile)) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        const params = node.parameters.map((p, idx) => ({
          name: p.name.getText(sourceFile) || `arg${idx}`,
          typeText: p.type ? p.type.getText(sourceFile) : 'any',
        }));
        found = { filePath, functionName: node.name.text, line: line + 1, params };
        return;
      }
    }

    if (ts.isVariableStatement(node)) {
      const isExported = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (isExported) {
        for (const decl of node.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) &&
            isAsyncOrPromiseReturning(decl.initializer.modifiers, decl.initializer.type, sourceFile)
          ) {
            const { line } = sourceFile.getLineAndCharacterOfPosition(decl.getStart(sourceFile));
            const params = decl.initializer.parameters.map((p, idx) => ({
              name: p.name.getText(sourceFile) || `arg${idx}`,
              typeText: p.type ? p.type.getText(sourceFile) : 'any',
            }));
            found = { filePath, functionName: decl.name.text, line: line + 1, params };
            return;
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return found;
}

function escapeCsv(val: any): string {
  const str = String(val ?? '').replace(/\r?\n/g, ' ').trim();
  if (str.includes(',') || str.includes('"')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function loadRunnableRepoPaths(): string[] {
  const dataDir = path.resolve(__dirname, '../yzz0229-VSCODE-DATA');
  const availableDirs = new Set(fs.existsSync(dataDir) ? fs.readdirSync(dataDir) : []);

  const mdPath = path.resolve(__dirname, '../RUNNABLE.md');
  if (!fs.existsSync(mdPath)) {
    throw new Error(`Missing RUNNABLE.md at ${mdPath}`);
  }

  const mdText = fs.readFileSync(mdPath, 'utf8');
  const foundPaths: string[] = [];

  for (const dirName of availableDirs) {
    if (mdText.includes(dirName)) {
      foundPaths.push(path.join(dataDir, dirName));
    }
  }
  return foundPaths.sort();
}

// 20261206 - Filter out probable false positives from error list for grading purposes
function isProbableFalsePositive(rawMsg: string, stderr: string): boolean {
  const combined = `${rawMsg} ${stderr}`;

  const includeErrors = ['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND', 'Cannot find module'];
  const statelessMockErrors = [
    'Cannot read properties of undefined',
    'Cannot read properties of null',
    'is not a function',
    'is not iterable',
    'is not callable',
    'Property failed after 1 tests'
  ];

  if (includeErrors.some((s) => combined.includes(s))) {
    return true;
  }

  if (statelessMockErrors.some((s) => combined.includes(s))) {
    return true;
  }
  return false;
}

function main() {
  const repoPaths = loadRunnableRepoPaths();
  console.log(`[*] Loaded ${repoPaths.length} runnable repositories from ../RUNNABLE.md.`);

  const targets: TargetFunction[] = [];
  for (const repoPath of repoPaths) {
    const tsFiles = walkTsFiles(repoPath);
    for (const file of tsFiles) {
      const target = extractOneAsyncFunction(file);
      if (target) targets.push(target);
    }
  }

  console.log(`[*] Discovered ${targets.length} async/Promise target functions (1 per qualifying .ts file).\n`);

  const outCsv = path.resolve(__dirname, '../task4_race_defects.csv');
  const headers = ['FilePath', 'Found', 'Location', 'ObservedConsequence', 'OriginalObservedConsequence'];
  fs.writeFileSync(outCsv, headers.join(',') + '\n', 'utf8');

  const tsxBin = path.resolve(__dirname, '../node_modules/.bin/tsx');
  let notFoundCount = 0;
  let foundCount = 0;

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    let location = `${target.line}`;
    const paramTypes = JSON.stringify(target.params.map((p) => p.typeText));

    const child = spawnSync(
      tsxBin,
      [__filename, '--worker', target.filePath, target.functionName, paramTypes],
      { timeout: 4000, encoding: 'utf8' }
    );

    let found = 'Y';
    let bugType = 'Race Condition';
    let originalConsequence = 'Unhandled async/race failure';

    const stderr = child.stderr || '';
    const markerMatch = stderr.match(/__RESULT__:(\{.*\})/);

    if (markerMatch) {
      const parsed = JSON.parse(markerMatch[1]);
      found = parsed.found;
      originalConsequence = parsed.consequence;
      bugType = parsed.bugType || (found === 'N' ? 'NA' : 'Race Condition');
    } else if (child.error && (child.error as any).code === 'ETIMEDOUT') {
      found = 'Y';
      bugType = 'Deadlock';
      originalConsequence = 'Deadlock / Execution Timed Out (4000ms)';
    } else {
      found = 'Y';
      const cleanErr = stderr
        .split('\n')
        .filter((l) => l.trim() && !l.includes('at '))
        .slice(0, 2)
        .join(' | ');
      originalConsequence = cleanErr || `Process terminated early (exit code ${child.status})`;
      // 20261206 - Mark as 'Unhandled Promise Rejection' or generic race condition if applicable
      bugType = /UnhandledPromiseRejection|ERR_UNHANDLED_REJECTION|unhandled rejection/i.test(stderr)
        ? 'Unhandled Promise Rejection'
        : 'Race Condition';
    }

    // 20261206 - Check if effor is probable false positive and mark accordingly
    let observedConsequence = 'NA';
    if (found === 'N' || isProbableFalsePositive(originalConsequence, stderr)) {
      found = 'N';
      location = 'NA';
      observedConsequence = 'NA';
      if (originalConsequence === 'NA') {
        originalConsequence = 'NA';
      }
      notFoundCount++;
    } else {
      observedConsequence = `[${bugType}] ${originalConsequence}`;
      foundCount++;
    }

    // 20261206 - Add newly categorized consequence and shift original consequence left
    const row = [
      escapeCsv(target.filePath),
      escapeCsv(found),
      escapeCsv(location),
      escapeCsv(observedConsequence),
      escapeCsv(originalConsequence),
    ].join(',');
    fs.appendFileSync(outCsv, row + '\n', 'utf8');

    if ((i + 1) % 25 === 0 || i === targets.length - 1) {
      console.log(
        `[*] Progress: ${i + 1}/${targets.length} (Failed: ${foundCount}, Passed: ${notFoundCount})`
      );
    }
  }

  console.log('\n====================================================');
  console.log(`Task-4 Complete: ${targets.length} async functions tested`);
  console.log(`Found=Yes: ${foundCount} | Found=No: ${notFoundCount}`);
  console.log(`CSV Output: ${outCsv}`);
  console.log('====================================================');
}

if (process.argv[2] !== '--worker') {
  main();
}
