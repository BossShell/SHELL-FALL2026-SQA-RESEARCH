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
      construct: () => ({ dispose: () => {} }),
    });
  }

  Module.prototype.require = function (id: string) {
    if (id === 'vscode' || ['mocha', 'jasmine', 'gulp', 'chai', 'sinon'].includes(id)) {
      return createUniversalMock();
    }
    return originalRequire.apply(this, arguments);
  };

  console.log = () => {};
  console.warn = () => {};
  console.info = () => {};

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

  try {
    const mod = require(filePath);
    const fn = mod[functionName];

    if (typeof fn !== 'function') {
      throw new Error(`TypeError: Exported member ${functionName} is not callable`);
    }

    const arbitraries =
      paramTypes.length > 0 ? paramTypes.map((t) => getArbitraryForType(t)) : [fc.constant(undefined)];

    fc.assert(
      fc.property(...(arbitraries as [fc.Arbitrary<any>, ...fc.Arbitrary<any>[]]), (...args: any[]) => {
        const res = paramTypes.length > 0 ? fn(...args) : fn();
        if (res && typeof res.then === 'function') {
          res.catch(() => {});
        }
        return true;
      }),
      { numRuns: 50, timeout: 800 }
    );

    process.stderr.write(`__RESULT__:${JSON.stringify({ status: 'Passed' })}\n`);
    process.exit(0);

  } catch (err: any) {
    const rawErr = err?.message || String(err);
    const causedByMatch = rawErr.match(/Caused by:\s*([A-Za-z0-9_]+)/);
    const nativeCategory = causedByMatch
      ? causedByMatch[1]
      : err?.code && typeof err.code === 'string'
        ? `${err.name || 'Error'} (${err.code})`
        : err?.name || 'Error';

    const counterMatch = rawErr.match(/Counterexample:\s*(\[.*?\])/);
    process.stderr.write(
      `__RESULT__:${JSON.stringify({
        status: 'Failed',
        errorMessage: rawErr.split('\n')[0],
        failureCategory: nativeCategory,
        providedValue: counterMatch ? counterMatch[1] : 'Module load / runtime input',
      })}\n`
    );
    process.exit(1);
  }
}

// ============================================================================
// PARENT ORCHESTRATOR MODE
// ============================================================================
interface TargetFunction {
  filePath: string;
  functionName: string;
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

    } else if (entry.isFile() &&
          entry.name.endsWith('.ts') &&
          !entry.name.endsWith('.d.ts')) {
      fileList.push(fullPath);
    }
  }

  return fileList;
}

function extractOneExportedFunction(filePath: string): TargetFunction | null {
  const sourceText = fs.readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ES2020, true);

  let found: TargetFunction | null = null;

  function visit(node: ts.Node) {
    if (found) return;

    if (ts.isFunctionDeclaration(node) && node.name) {
      const isExported = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      const isDefault = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      
      if (isExported && !isDefault) {
        const params = node.parameters.map((p, idx) => ({
          name: p.name.getText(sourceFile) || `arg${idx}`,
          typeText: p.type ? p.type.getText(sourceFile) : 'any',
        }));
      
        found = { filePath, functionName: node.name.text, params };
        return;
      }
    }

    if (ts.isVariableStatement(node)) {
      const isExported = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      
      if (isExported) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) &&
              decl.initializer &&
              (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
          ) {
            const params = decl.initializer.parameters.map((p, idx) => ({
              name: p.name.getText(sourceFile) || `arg${idx}`,
              typeText: p.type ? p.type.getText(sourceFile) : 'any',
            }));
            found = { filePath, functionName: decl.name.text, params };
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

function main() {
  const repoPaths = loadRunnableRepoPaths();
  console.log(`[*] Loaded ${repoPaths.length} runnable repositories.`);

  const targets: TargetFunction[] = [];
  
  for (const repoPath of repoPaths) {
    const tsFiles = walkTsFiles(repoPath);
  
    for (const file of tsFiles) {
      const target = extractOneExportedFunction(file);
  
      if (target) targets.push(target);
    }
  }

  console.log(`[*] Discovered ${targets.length} target functions (1 per qualifying .ts file).\n`);

  const outCsv = path.resolve(__dirname, '../task3_generic_defects.csv');
  const headers = [
    'FilePath',
    'TestCaseName',
    'FunctionName',
    'Status',
    'ExpectedValue',
    'ProvidedValue',
    'ErrorMessage',
    'FailureCategory',
    'InputParamater',
  ];
  fs.writeFileSync(outCsv, headers.join(',') + '\n', 'utf8');

  const tsxBin = path.resolve(__dirname, '../node_modules/.bin/tsx');
  let passedCount = 0;
  let failedCount = 0;

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    const testCaseName = `fc_prop_${target.functionName}`;
    const paramNames = target.params.length > 0 ? target.params.map((p) => p.name) : ['<none>'];
    const paramTypes = JSON.stringify(target.params.map((p) => p.typeText));

    const child = spawnSync(
      tsxBin,
      [__filename, '--worker', target.filePath, target.functionName, paramTypes],
      { timeout: 3000, encoding: 'utf8' }
    );

    let status = 'Failed';
    const expectedValue = 'No unhandled exception';
    let providedValue = 'Module load / runtime input';
    let errorMessage = 'NA';
    let failureCategory = 'NA';

    const stderr = child.stderr || '';
    const markerMatch = stderr.match(/__RESULT__:(\{.*\})/);

    if (markerMatch) {
      const parsed = JSON.parse(markerMatch[1]);
      status = parsed.status;
  
      if (status === 'Passed') {
        passedCount++;
  
      } else {
        failedCount++;
        errorMessage = parsed.errorMessage || 'Unhandled exception';
        providedValue = parsed.providedValue || providedValue;
        failureCategory = parsed.failureCategory || 'Error';
      }
  
    } else if (child.error && (child.error as any).code === 'ETIMEDOUT') {
      failedCount++;
      errorMessage = 'Execution Timed out (3000ms)';
      failureCategory = 'Timeout / Infinite Loop';
  
    } else {
      failedCount++;
      const cleanErr = stderr
        .split('\n')
        .filter((l) => l.trim() && !l.includes('at '))
        .slice(0, 2)
        .join(' | ');
  
      errorMessage = cleanErr || `Process terminated early (exit code ${child.status})`;
      failureCategory = classifyError(errorMessage);
    }

    const rowsToAppend: string[] = [];
    
    for (const param of paramNames) {
      rowsToAppend.push([
          escapeCsv(target.filePath),
          escapeCsv(testCaseName),
          escapeCsv(target.functionName),
          escapeCsv(status),
          escapeCsv(expectedValue),
          escapeCsv(providedValue),
          escapeCsv(errorMessage),
          escapeCsv(failureCategory),
          escapeCsv(param),
        ].join(',')
      );
    }
    fs.appendFileSync(outCsv, rowsToAppend.join('\n') + '\n', 'utf8');

    if ((i + 1) % 25 === 0 || i === targets.length - 1) {
      console.log(`[*] Progress: ${i + 1}/${targets.length} (Passed: ${passedCount}, Failed: ${failedCount})`);
    }
  }

  console.log('\n====================================================');
  console.log(`Task-3 Complete: ${targets.length} functions tested`);
  console.log(`Passed: ${passedCount} | Failed: ${failedCount}`);
  console.log(`CSV Output: ${outCsv}`);
  console.log('====================================================');
}

if (process.argv[2] !== '--worker') {
  main();
}
