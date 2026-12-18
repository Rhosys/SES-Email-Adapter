import { ok, err, type Result } from "neverthrow";
import type {
  Workflow, WorkflowData, ResourceAsset,
  PackageData, TravelData, PaymentsData, HealthcareData, JobData, EventsData, NoticeData,
} from "../types/index.js";

export interface ResourceInfo {
  expectedResolutionDate: string; // UTC_Instant — "2027-03-15T13:00:00.000Z"
  displayDate: string;            // Display_Date — passthrough from workflowData (the start)
  displayDateEnd?: string;        // Display end date for a span (e.g. a multi-day event), when stated
  resourceKey: string;
  assets: ResourceAsset[];
  title?: string;
  description?: string;
}

/** Why no resource was derived. A field named "a or b" is satisfied by either one. */
export type NoResourceReason =
  | { kind: "workflow_never_produces_resource"; workflow: Workflow }
  | { kind: "missing_fields"; workflow: Workflow; fields: string[] }
  | { kind: "no_action_required"; workflow: "notice" };

function missingFields(workflow: Workflow, fields: Record<string, string | undefined>): Result<never, NoResourceReason> {
  return err({ kind: "missing_fields", workflow, fields: Object.entries(fields).filter(([, value]) => !value).map(([name]) => name) });
}

/**
 * Selects a resolution instant + natural resource key from workflowData, for the
 * workflows whose data carries a forward-looking date. Returns the reason no resource
 * is derived for every other workflow, or when this specific workflowData instance is
 * missing its date field, its natural key, or its precomputed instant (e.g. the classifier
 * emitted an unparseable date, so no "<field>Instant" sibling was produced) — a
 * resource is simply not created/updated from that signal rather than being
 * written with a poisoned TTL.
 *
 * The instant is NOT computed here. It is computed once, upstream, at the
 * classifier coercion boundary (see coerceWorkflowData -> displayToInstant) and
 * stored on the "<field>Instant" sibling. This function only selects which
 * field's precomputed instant becomes the resolution date and which fields form
 * the natural key — it performs no date parsing.
 *
 * Completion is not inferred here — a resource only closes via explicit user
 * action (ResourceDatabase.setResourceStatus). This function only ever tells
 * the processor whether/where to upsert a resource, never whether it's done.
 */
export function deriveResourceInfo(
  workflow: Workflow,
  workflowData: WorkflowData,
): Result<ResourceInfo, NoResourceReason> {
  switch (workflow) {
    case "package": {
      const d = workflowData as PackageData;
      if (!d.estimatedDelivery || !d.estimatedDeliveryInstant || !d.orderNumber) {
        return missingFields(workflow, { estimatedDelivery: d.estimatedDelivery, estimatedDeliveryInstant: d.estimatedDeliveryInstant, orderNumber: d.orderNumber });
      }
      return ok({ expectedResolutionDate: d.estimatedDeliveryInstant, displayDate: d.estimatedDelivery, resourceKey: d.orderNumber, assets: [] });
    }

    case "travel": {
      const d = workflowData as TravelData;
      const date = d.returnDate ?? d.departureDate;
      const instant = d.returnDate ? d.returnDateInstant : d.departureDateInstant;
      const key = d.flightNumber ?? d.confirmationNumber;
      if (!date || !instant || !key) {
        return missingFields(workflow, { "returnDate or departureDate": date, [d.returnDate ? "returnDateInstant" : "departureDateInstant"]: instant, "flightNumber or confirmationNumber": key });
      }
      return ok({ expectedResolutionDate: instant, displayDate: date, resourceKey: key, assets: [] });
    }

    case "payments": {
      const d = workflowData as PaymentsData;
      if (!d.dueDate || !d.dueDateInstant || !d.invoiceNumber) {
        return missingFields(workflow, { dueDate: d.dueDate, dueDateInstant: d.dueDateInstant, invoiceNumber: d.invoiceNumber });
      }
      return ok({ expectedResolutionDate: d.dueDateInstant, displayDate: d.dueDate, resourceKey: d.invoiceNumber, assets: [] });
    }

    case "healthcare": {
      const d = workflowData as HealthcareData;
      if (!d.appointmentDate || !d.appointmentDateInstant || !d.provider) {
        return missingFields(workflow, { appointmentDate: d.appointmentDate, appointmentDateInstant: d.appointmentDateInstant, provider: d.provider });
      }
      return ok({ expectedResolutionDate: d.appointmentDateInstant, displayDate: d.appointmentDate, resourceKey: d.provider, assets: [] });
    }

    case "job": {
      const d = workflowData as JobData;
      if (!d.interviewDate || !d.interviewDateInstant || !d.company || !d.role) {
        return missingFields(workflow, { interviewDate: d.interviewDate, interviewDateInstant: d.interviewDateInstant, company: d.company, role: d.role });
      }
      return ok({ expectedResolutionDate: d.interviewDateInstant, displayDate: d.interviewDate, resourceKey: `${d.company}:${d.role}`, assets: [] });
    }

    case "events": {
      const d = workflowData as EventsData;
      const key = d.ticketReference ?? d.eventName;
      // Start display: the precise start datetime, else the date-only eventDate. A save-the-date
      // with no time still yields a resource via eventDate.
      const display = d.eventStartDatetime ?? d.eventDate;
      // Resolution instant resolves on the END when the event spans time, so a multi-day event
      // stays open until it is actually over — not when it begins. Prefer the most precise end
      // available (datetime over date-only), falling back to the start for a single-moment event.
      const endDisplay = d.eventEndDatetime ?? d.eventEndDate;
      const [instantField, instant] = d.eventEndDatetime ? ["eventEndDatetimeInstant", d.eventEndDatetimeInstant] as const
        : d.eventEndDate ? ["eventEndDateInstant", d.eventEndDateInstant] as const
        : d.eventStartDatetime ? ["eventStartDatetimeInstant", d.eventStartDatetimeInstant] as const
        : ["eventDateInstant", d.eventDateInstant] as const;
      if (!display || !instant || !key) {
        return missingFields(workflow, { "eventStartDatetime or eventDate": display, [instantField]: instant, "ticketReference or eventName": key });
      }
      return ok({
        expectedResolutionDate: instant, displayDate: display, resourceKey: key, assets: [],
        ...(endDisplay ? { displayDateEnd: endDisplay } : {}),
        title: d.eventName,
        ...(d.description ? { description: d.description } : {}),
      });
    }

    case "notice": {
      // A required action with a deadline. Notice threads group by sender domain, so the
      // deadline itself is the key — each new demand is its own resource, while a
      // redelivery of the same one updates in place.
      const d = workflowData as NoticeData;
      if (d.requiresAction !== true) return err({ kind: "no_action_required", workflow: "notice" });
      if (!d.actionDeadline || !d.actionDeadlineInstant) {
        return missingFields(workflow, { actionDeadline: d.actionDeadline, actionDeadlineInstant: d.actionDeadlineInstant });
      }
      return ok({ expectedResolutionDate: d.actionDeadlineInstant, displayDate: d.actionDeadline, resourceKey: d.actionDeadlineInstant, assets: [] });
    }

    default:
      return err({ kind: "workflow_never_produces_resource", workflow });
  }
}
