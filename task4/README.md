# Task 4: Automated Race-Condition Detection (`fc.scheduler()`)

## Overview
`task4_runner.ts` automatically scans the 53 runnable repositories in `RUNNABLE.md` for exported `async` and `Promise`-returning functions (one per qualifying `.ts` file) and executes concurrent invocations under `fast-check`'s deterministic scheduler (`fc.scheduler()`) inside isolated child processes to detect race conditions, unhandled promise rejections, and deadlocks.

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
Run the automated race-condition harness from the `task4/` directory:
```bash
cd task4
npx tsx task4_runner.ts 2>&1 | tee task4_output.log
```

## Output Schema (`task4_race_defects.csv`)
Generates `task4/task4_race_defects.csv` matching the exact 4-column rubric specification:
```text
FilePath,Found,Location,ObservedConsequence
```
- **`FilePath`:** Full file path where the target asynchronous function is located.
- **`Found`:** `Y` if a concurrency/asynchronous defect or unhandled failure was observed under `fc.scheduler()`, `N` otherwise.
- **`Location`:** Source line number where the vulnerable function is defined (`NA` if `Found` is `N`).
- **`ObservedConsequence`:** Symptom or runtime failure observed under interleaved execution (`NA` if `Found` is `N`).