import { appendFile } from "node:fs/promises";
import type { File, Task } from "vitest";
import { defineConfig } from "vitest/config";
import type { Reporter } from "vitest/reporters";

// Longer than any fence the model might emit, so its output cannot end the block early.
const FENCE = "``````";

function testsIn(task: Task): Task[] {
  return "tasks" in task ? task.tasks.flatMap(testsIn) : [task];
}

function fullName(task: Task): string {
  return task.suite && task.suite !== task.file ? `${fullName(task.suite)} > ${task.name}` : task.name;
}

/** Prints what the classifier logged (including the raw model output) for each failed test, and writes the results to the GitHub step summary. */
class ClassifierReporter implements Reporter {
  async onFinished(files: File[] = [], unhandledErrors: unknown[] = []): Promise<void> {
    const tests = files.flatMap(testsIn);
    const failed = tests.filter((t) => t.result?.state === "fail");
    const brokenFiles = files.filter((f) => f.result?.errors?.length);
    const passed = tests.filter((t) => t.result?.state === "pass").length;
    const ok = failed.length + brokenFiles.length + unhandledErrors.length === 0;

    const summary = [`## ${ok ? "✅" : "❌"} LLM Classifier Tests: ${failed.length} failed, ${passed} passed, ${tests.length} total`];
    for (const task of [...brokenFiles, ...failed]) {
      const message = task.result?.errors?.map((e) => [e.message, e.diff].filter(Boolean).join("\n\n")).join("\n\n") ?? "";
      const logs = task.meta.logs?.join("\n") ?? "";
      summary.push(`### ❌ ${fullName(task)}`, `\`${task.file.name}\``, `${FENCE}\n${message}\n${FENCE}`);
      if (logs) {
        summary.push(`**Classifier log**\n\n${FENCE}\n${logs}\n${FENCE}`);
        console.error(`\nClassifier log for failed test: ${fullName(task)}\n${logs}`);
      }
    }
    for (const error of unhandledErrors) {
      summary.push("### ❌ Unhandled error", `${FENCE}\n${error instanceof Error ? error.stack : (error as { message?: string }).message ?? String(error)}\n${FENCE}`);
    }

    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary.join("\n\n")}\n`);
  }
}

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["llm-tests/**/*.spec.ts", "llm-tests/**/*.test.ts"],
    testTimeout: 60_000,
    reporters: ["default", ...(process.env.GITHUB_ACTIONS ? ["github-actions"] : []), new ClassifierReporter()],
  },
});
