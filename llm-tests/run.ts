import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { join } from "node:path";
import { homedir } from "node:os";

const execFileAsync = promisify(execFile);

// CI (build.yml) already injects ambient AWS credentials via its OIDC setup action,
// so interactive device-code SSO must be skipped there — it would hang the runner.
async function resolveEnv(): Promise<NodeJS.ProcessEnv> {
  if (process.env.CI) {
    return { ...process.env, AWS_REGION: "eu-central-1" };
  }

  const { getCredentials } = await import(join(homedir(), ".kiro/skills/lib/aws-sso-auth.js"));
  const { stdout: gitOrigin } = await execFileAsync("git", ["remote", "get-url", "origin"]);
  const creds = await getCredentials(undefined, gitOrigin.trim());
  return {
    ...process.env,
    AWS_ACCESS_KEY_ID: creds.accessKeyId,
    AWS_SECRET_ACCESS_KEY: creds.secretAccessKey,
    AWS_SESSION_TOKEN: creds.sessionToken,
    AWS_REGION: "eu-central-1",
  };
}

// Inherit stdio so vitest's report (and its ::error annotations) reach the log untouched, and pass
// its exit code through — a failed test is not a crash of this script.
const child = spawn("npx", ["vitest", "run", "--config", "llm-tests/vitest.config.ts"], {
  env: await resolveEnv(),
  stdio: "inherit",
});
const [exitCode] = await once(child, "exit");
process.exitCode = exitCode ?? 1;
