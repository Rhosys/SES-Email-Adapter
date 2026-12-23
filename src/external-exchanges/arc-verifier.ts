import { arc, dkimVerify } from "mailauth";
import type { DNSResolver } from "mailauth";
import type { Logger } from "../logger.js";

/**
 * The newest ARC set on a message: the one the last handler, for EMX exchange mail the
 * exchange's own mail server, added. `pass` proves only that whoever controls `sealDomain`'s DNS signed it;
 * whether that domain is the provider is for the caller to decide.
 */
export type NewestArcSeal =
  | { result: "none" }
  | { result: "pass" | "fail"; instance: number; sealDomain: string | null; authenticationResults: string | null };

export async function verifyNewestArcSeal(rawMime: Buffer, resolver?: DNSResolver, logger?: Logger): Promise<NewestArcSeal> {
  try {
    const dkimResult = await dkimVerify(rawMime, resolver ? { resolver } : {});
    const chain = dkimResult.arc?.chain;
    if (!chain || chain.length === 0) return { result: "none" };
    const newest = chain.reduce((a, b) => (b.i > a.i ? b : a));
    const arcResult = await arc(dkimResult.arc!, resolver ? { resolver } : {});
    const sealDomain = newest["arc-seal"]?.parsed?.d?.value;
    // mailauth types `original` as a string, but it holds the raw header line as a Buffer.
    const rawLine: unknown = newest["arc-authentication-results"]?.original;
    const line = Buffer.isBuffer(rawLine) ? rawLine.toString("binary") : typeof rawLine === "string" ? rawLine : null;
    return {
      result: arcResult.status.result === "pass" ? "pass" : "fail",
      instance: newest.i,
      sealDomain: typeof sealDomain === "string" ? sealDomain.toLowerCase() : null,
      authenticationResults: line ? line.slice(line.indexOf(":") + 1).replace(/\r?\n[ \t]+/g, " ").trim() : null,
    };
  } catch (e) {
    logger?.warn(`ARC verification threw — treating the newest ARC set as unverified: ${e instanceof Error ? e.message : e}`, { code: "emx.inbound.arc_verify_failed", error: e });
    return { result: "fail", instance: 0, sealDomain: null, authenticationResults: null };
  }
}
