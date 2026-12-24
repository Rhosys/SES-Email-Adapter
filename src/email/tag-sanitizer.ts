import { TAG_PREFIX } from "./ses-tags.js"

export function sanitizeTagValue(value: string): string {
  return value.replace(/[^a-z0-9_-]/gi, "").slice(0, 255)
}

export function sanitizeTagName(name: string): string {
  return name.replace(/[^a-z0-9_-]/gi, "").slice(0, 255)
}

export interface EmailTagSet {
  accountId: string
  fullDate: string
  invocationId: string
  triggerId: string
}

export function buildEmailTags(tags: EmailTagSet): Array<{ Name: string; Value: string }> {
  return [
    { Name: sanitizeTagName(`${TAG_PREFIX}AccountId`), Value: sanitizeTagValue(tags.accountId) },
    { Name: sanitizeTagName(`${TAG_PREFIX}FullDate`), Value: sanitizeTagValue(tags.fullDate) },
    { Name: sanitizeTagName(`${TAG_PREFIX}InvocationId`), Value: sanitizeTagValue(tags.invocationId) },
    { Name: sanitizeTagName(`${TAG_PREFIX}TriggerId`), Value: sanitizeTagValue(tags.triggerId) },
  ]
}
