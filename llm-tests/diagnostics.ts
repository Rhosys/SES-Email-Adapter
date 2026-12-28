import { inspect } from "node:util";
import type { Result } from "neverthrow";
import { getCurrentTest } from "vitest/suite";

import { errorMessage } from "../src/errors.js";
import type { Logger } from "../src/logger.js";

declare module "vitest" {
  interface TaskMeta {
    /** Everything the code under test logged, rendered as text. The reporter prints it only when the test fails. */
    logs?: string[];
  }
}

/**
 * Logger that attaches entries to the running test instead of printing them, so passing tests
 * stay quiet and a failing one is reported together with the model's raw output.
 */
export function createDiagnosticLogger(): Logger {
  const record = (level: string) => (message: string, context: Record<string, unknown> = {}) => {
    const test = getCurrentTest();
    if (!test) return;
    // The input is already in the spec source; repeating it buries the model output.
    const { input: _input, ...rest } = context;
    const details = inspect(rest, { depth: 6, maxStringLength: null, breakLength: 120 });
    (test.meta.logs ??= []).push(`[${level}] ${message} ${details}`);
  };
  return {
    startInvocation() {},
    getInvocationId() { return "llm-test"; },
    trackPoint() {},
    info: record("info"),
    reportToDevTeam: record("track"),
    warn: record("warn"),
    error: record("error"),
    critical: record("critical"),
  };
}

/** Unwraps a Result, failing the test with the actual reason instead of "expected false to be true". */
export function expectOk<T>(result: Result<T, unknown>): T {
  if (result.isOk()) return result.value;
  // errorMessage() ignores plain-string causes, which the classifier uses for an unknown workflow.
  const cause = (result.error as { cause?: unknown } | null)?.cause;
  const error = new Error(`Expected ok, got error: ${typeof cause === "string" ? cause : errorMessage(result.error)}`);
  // Point the failure at the calling spec line, not at this helper.
  Error.captureStackTrace(error, expectOk);
  throw error;
}
