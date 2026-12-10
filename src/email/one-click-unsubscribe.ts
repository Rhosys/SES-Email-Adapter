import { ok, err } from "neverthrow";
import type { Result } from "neverthrow";

export type OneClickUnsubscribeError =
  | { kind: "http_error"; statusCode: number }
  | { kind: "network_error"; cause: unknown };

// RFC 8058 one-click unsubscribe: POST List-Unsubscribe=One-Click to the List-Unsubscribe https URL.
export async function sendOneClickUnsubscribe(url: string): Promise<Result<void, OneClickUnsubscribeError>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
      signal: controller.signal,
    });
    return response.ok ? ok(undefined) : err({ kind: "http_error", statusCode: response.status });
  } catch (e) {
    return err({ kind: "network_error", cause: e });
  } finally {
    clearTimeout(timeout);
  }
}
