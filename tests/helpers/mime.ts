/** Test helpers for reading raw MIME messages built by buildMimeMessage. */

/** Every leaf part of a (possibly nested) multipart message: its headers and decoded body. */
export function mimeLeafParts(raw: Uint8Array | string): Array<{ headers: string; body: string }> {
  const message = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
  return leaves(message);
}

function leaves(entity: string): Array<{ headers: string; body: string }> {
  const split = entity.indexOf("\r\n\r\n");
  const headers = split === -1 ? entity : entity.slice(0, split);
  const content = split === -1 ? "" : entity.slice(split + 4);
  const boundary = /Content-Type: multipart\/[a-z]+; boundary="([^"]+)"/i.exec(headers)?.[1];
  if (!boundary) {
    const base64 = /Content-Transfer-Encoding: base64/i.test(headers);
    return [{ headers, body: base64 ? Buffer.from(content.trim(), "base64").toString("utf8") : content }];
  }
  return content
    .split(`--${boundary}`)
    .slice(1)
    .filter((p) => !p.startsWith("--"))
    .flatMap((p) => leaves(p.replace(/^\r\n/, "")));
}

/** The top-level header block of a raw message. */
export function mimeTopHeaders(raw: Uint8Array | string): string {
  const message = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
  return message.slice(0, message.indexOf("\r\n\r\n"));
}

/** The decoded text/calendar part (the one calendar clients act on). */
export function mimeCalendarPart(raw: Uint8Array | string): { headers: string; body: string } {
  const part = mimeLeafParts(raw).find((p) => /Content-Type: text\/calendar/i.test(p.headers));
  if (!part) throw new Error("no text/calendar part in message");
  return part;
}
