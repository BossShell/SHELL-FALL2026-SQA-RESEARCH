# Task 3: Automated Generic Defect Discovery (`fast-check`)

## Overview
`task3_runner.ts` automatically traverses every runnable repository listed in `RUNNABLE.md`, parses TypeScript files via the TypeScript Compiler API (`ts.createSourceFile`) to extract one exported function per qualifying `.ts` file, mocks the `vscode` extension host API and third-party modules via a constructible `Proxy` (`Module._load`), and executes property-based tests using `fast-check` inside isolated child processes.

## Prerequisites & Installation
- **Node.js:** v20.0.0 or higher (`node -v`)
- **Dataset & Repo List:** `RUNNABLE.md` and `yzz0229-VSCODE-DATA/` present in the parent project root (`../`)

Install dependencies from the project root using `package.json` or `requirements.txt`:
```bash
cd ..
npm install
# OR install directly from requirements.txt:
grep -v '^#' requirements.txt | xargs npm install
```

## How to Run
Run the automated harness from the `task3/` directory:
```bash
cd task3
npx tsx task3_runner.ts 2>&1 | tee task3_output.log
```

## Output Schema (`task3_generic_defects.csv`)
Generates `task3/task3_generic_defects.csv` matching the exact 9-column rubric specification (repeating rows per parameter when a target function accepts multiple parameters):
```text
FilePath,TestCaseName,FunctionName,Status,ExpectedValue,ProvidedValue,ErrorMessage,FailureCategory,InputParamater
```
- **`FilePath`:** Full file path where the target function is located.
- **`TestCaseName`:** Name of the generated `fast-check` property test (`fc_prop_<FunctionName>`).
- **`FunctionName`:** Name of the tested exported function.
- **`Status`:** `Passed` or `Failed`.
- **`ExpectedValue`:** Expected execution invariant (`No unhandled exception`).
- **`ProvidedValue`:** Minimal shrinking counterexample produced by `fast-check` (or runtime/module load context).
- **`ErrorMessage`:** First line of the runtime error message if `Status` is `Failed` (`NA` if `Passed`).
- **`FailureCategory`:** Native JavaScript/Node error constructor or error code (`TypeError`, `ReferenceError`, `TimeoutError`, `Error (MODULE_NOT_FOUND)`, etc.; `NA` if `Passed`).
- **`InputParamater`:** Parameter name tested (or `<none>` for zero-argument functions).