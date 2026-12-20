import { dkimVerify } from "mailauth";
import type { DNSResolver } from "mailauth";
import type { Logger } from "../logger.js";

/**
 * The domains that actually signed this message: the lowercased d= of every DKIM-Signature that
 * verifies cryptographically against its key in DNS and has not expired. A bounce is only sent to
 * an envelope sender whose domain is proven here, so a domain is never taken from a header the
 * sender wrote (d= tags, Authentication-Results, ARC). Any verification error yields none.
 */
export async function verifyDkimDomains(rawMime: Buffer, resolver?: DNSResolver, logger?: Logger): Promise<string[]> {
  try {
    const { results } = await dkimVerify(rawMime, resolver ? { resolver } : {});
    return results
      .filter(r => r.status.result === "pass" && r.signatureTimeValid !== false && r.signingDomain)
      .map(r => r.signingDomain!.toLowerCase());
  } catch (e) {
    logger?.warn(`DKIM verification threw — treating the message as having no verified signatures: ${e instanceof Error ? e.message : e}`, { code: "content_sanitizer.dkim_verify_failed", error: e });
    return [];
  }
}
