import { DateTime } from "luxon";
import type { Resource } from "../types/index.js";

// Collapses resources that represent the same real-world thing but were saved as separate
// DynamoDB items (distinct resourceKey) — most commonly "events", whose resourceKey falls back
// to free-text eventName and so can drift slightly between emails about the same event. This is
// the server-side counterpart of what the UI used to do ad hoc in its thread signal workflow
// (src/lib/resource-match.ts::workflowMatchesResource), moved here so every consumer of the
// resources API gets it for free.
//
// Match rule, scoped to same threadId + same workflow:
//   - title case-invariantly contains (or is contained by) the other's title, and
//   - if BOTH resources carry a displayDate, they must fall on the same UTC calendar day;
//     if either lacks one, the title match alone decides.

function isSubstringMatch(a: string, b: string): boolean {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  return la.includes(lb) || lb.includes(la);
}

function utcDayKey(input: string): string {
  return DateTime.fromISO(input, { zone: "utc" }).toFormat("yyyy-MM-dd");
}

function sameDay(a?: string, b?: string): boolean {
  if (!a || !b) return true;
  return utcDayKey(a) === utcDayKey(b);
}

function titlesMatch(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  return isSubstringMatch(a, b);
}

/** Whether two resources of the same thread and workflow describe the same real-world thing. */
export function isSameResource(a: Pick<Resource, "title" | "displayDate">, b: Pick<Resource, "title" | "displayDate">): boolean {
  return titlesMatch(a.title, b.title) && sameDay(a.displayDate, b.displayDate);
}

// Merges `other` into `target` in place: assets are unioned (dedup by type+rawValue), and
// whichever side was updated most recently wins on the display/status fields — except that a
// suggestion never overrides the status of a resource the user already tracks.
function mergeInto(target: Resource, other: Resource): void {
  for (const asset of other.assets ?? []) {
    if (!target.assets.some(a => a.type === asset.type && a.rawValue === asset.rawValue)) {
      target.assets.push(asset);
    }
  }
  const otherIsNewer = other.updatedAt > target.updatedAt;
  const takeOtherStatus = (target.status === "suggested") === (other.status === "suggested")
    ? otherIsNewer
    : target.status === "suggested";
  if (takeOtherStatus) {
    target.status = other.status;
    const resolvedAt = other.resolvedAt ?? target.resolvedAt;
    if (resolvedAt !== undefined) target.resolvedAt = resolvedAt;
  }
  if (otherIsNewer) {
    target.resourceKey = other.resourceKey;
    target.expectedResolutionDate = other.expectedResolutionDate;
    const displayDate = other.displayDate ?? target.displayDate;
    if (displayDate !== undefined) target.displayDate = displayDate;
    const title = other.title ?? target.title;
    if (title !== undefined) target.title = title;
    const description = other.description ?? target.description;
    if (description !== undefined) target.description = description;
    target.updatedAt = other.updatedAt;
  }
  if (other.createdAt < target.createdAt) target.createdAt = other.createdAt;
}

export interface CollapsedResource {
  resource: Resource;
  // Every resourceKey that collapsed into this one, the surviving resource's own key included.
  // length > 1 means the public resourceId is a compound id and a status change must cascade
  // to all members. Consumed only by the API layer — never serialized.
  memberResourceKeys: string[];
}

export function collapseResources(resources: readonly Resource[]): CollapsedResource[] {
  const groups = new Map<string, Resource[]>();
  for (const resource of resources) {
    const key = `${resource.threadId}#${resource.workflow}`;
    const group = groups.get(key);
    if (group) group.push(resource);
    else groups.set(key, [resource]);
  }

  const collapsed: CollapsedResource[] = [];
  for (const group of groups.values()) {
    const merged: CollapsedResource[] = [];
    for (const resource of group) {
      const match = merged.find(m => isSameResource(m.resource, resource));
      if (match) {
        mergeInto(match.resource, resource);
        match.memberResourceKeys.push(resource.resourceKey);
      } else {
        merged.push({ resource: { ...resource, assets: [...(resource.assets ?? [])] }, memberResourceKeys: [resource.resourceKey] });
      }
    }
    collapsed.push(...merged);
  }
  return collapsed;
}
