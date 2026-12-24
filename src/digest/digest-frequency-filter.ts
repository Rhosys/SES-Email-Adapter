import { DateTime } from "luxon"
import { PRODUCT_NAME } from "../constants.js"

export type DigestFrequency = "daily" | "weekly" | "monthly"

export function shouldDispatchDigest(frequency: DigestFrequency, date: DateTime): boolean {
  switch (frequency) {
    case "daily":
      return true
    case "weekly":
      return date.weekday === 7 // Sunday
    case "monthly":
      return date.day === 1
  }
}

export function buildDigestSubject(frequency: DigestFrequency, date: DateTime): string {
  switch (frequency) {
    case "daily":
      return `Daily ${PRODUCT_NAME} Digest for ${date.weekdayLong}`
    case "weekly":
      return `Weekly ${PRODUCT_NAME} Digest for Week ${date.weekNumber}`
    case "monthly":
      return `Monthly ${PRODUCT_NAME} Digest for ${date.monthLong}`
  }
}
