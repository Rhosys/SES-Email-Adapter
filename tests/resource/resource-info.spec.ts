import { describe, it, expect } from "vitest";
import { ok, err } from "neverthrow";
import { deriveResourceInfo } from "../../src/resource/resource-info.js";
import type { WorkflowData } from "../../src/types/index.js";

/**
 * deriveResourceInfo is now pure selection: it reads the precomputed "<field>Instant"
 * sibling (produced upstream by the coercer) and picks which field's instant becomes
 * the resolution date + which fields form the natural key. It performs no date parsing.
 *
 * These tests therefore supply both the display string and its Instant sibling, exactly
 * as the coercer would have stored them. The display -> instant conversion itself is
 * frozen separately in display-to-instant.spec.ts.
 *
 * When no resource is derived, the error names the exact reason, so an email whose sanitizer
 * extracted assets (a QR code, a ticket) that were then dropped can be traced to the field the
 * classifier did not produce.
 */

describe("deriveResourceInfo", () => {
  describe("package", () => {
    it("returns date + resourceKey", () => {
      const info = deriveResourceInfo("package", {
        workflow: "package", packageType: "shipping", retailer: "Amazon",
        orderNumber: "123-456", estimatedDelivery: "2024-01-20T00:00:00Z", estimatedDeliveryInstant: "2024-01-20T00:00:00.000Z",
      });
      expect(info).toEqual(ok({ expectedResolutionDate: "2024-01-20T00:00:00.000Z", displayDate: "2024-01-20T00:00:00Z", resourceKey: "123-456", assets: [] }));
    });

    it("returns the same shape regardless of packageType — completion is never inferred here", () => {
      for (const packageType of ["confirmation", "shipping", "out_for_delivery", "delivered", "return", "refund", "cancellation"] as const) {
        const info = deriveResourceInfo("package", {
          workflow: "package", packageType, retailer: "Amazon",
          orderNumber: "123-456", estimatedDelivery: "2024-01-20T00:00:00Z", estimatedDeliveryInstant: "2024-01-20T00:00:00.000Z",
        });
        expect(info).toEqual(ok({ expectedResolutionDate: "2024-01-20T00:00:00.000Z", displayDate: "2024-01-20T00:00:00Z", resourceKey: "123-456", assets: [] }));
      }
    });

    it("names estimatedDelivery and its instant as missing when estimatedDelivery is missing", () => {
      expect(deriveResourceInfo("package", {
        workflow: "package", packageType: "shipping", retailer: "Amazon", orderNumber: "123-456",
      })).toEqual(err({ kind: "missing_fields", workflow: "package", fields: ["estimatedDelivery", "estimatedDeliveryInstant"] }));
    });

    it("names orderNumber as missing when orderNumber is missing", () => {
      expect(deriveResourceInfo("package", {
        workflow: "package", packageType: "shipping", retailer: "Amazon", estimatedDelivery: "2024-01-20T00:00:00Z", estimatedDeliveryInstant: "2024-01-20T00:00:00.000Z",
      })).toEqual(err({ kind: "missing_fields", workflow: "package", fields: ["orderNumber"] }));
    });

    it("names the instant sibling as missing when it is absent (unparseable date upstream)", () => {
      expect(deriveResourceInfo("package", {
        workflow: "package", packageType: "shipping", retailer: "Amazon", orderNumber: "123-456", estimatedDelivery: "not-a-date",
      })).toEqual(err({ kind: "missing_fields", workflow: "package", fields: ["estimatedDeliveryInstant"] }));
    });
  });

  describe("travel", () => {
    it("prefers returnDate over departureDate, uses flightNumber", () => {
      const info = deriveResourceInfo("travel", {
        workflow: "travel", travelType: "flight", provider: "United",
        departureDate: "2024-02-01T00:00:00Z", departureDateInstant: "2024-02-01T00:00:00.000Z",
        returnDate: "2024-02-10T00:00:00Z", returnDateInstant: "2024-02-10T00:00:00.000Z", flightNumber: "UA123",
      });
      expect(info).toEqual(ok({ expectedResolutionDate: "2024-02-10T00:00:00.000Z", displayDate: "2024-02-10T00:00:00Z", resourceKey: "UA123", assets: [] }));
    });

    it("falls back to departureDate and confirmationNumber when returnDate/flightNumber absent", () => {
      const info = deriveResourceInfo("travel", {
        workflow: "travel", travelType: "hotel", provider: "Marriott",
        departureDate: "2024-02-01T00:00:00Z", departureDateInstant: "2024-02-01T00:00:00.000Z", confirmationNumber: "CONF-1",
      });
      expect(info).toEqual(ok({ expectedResolutionDate: "2024-02-01T00:00:00.000Z", displayDate: "2024-02-01T00:00:00Z", resourceKey: "CONF-1", assets: [] }));
    });

    it("names the date, its instant and the key as missing when neither date nor key is present", () => {
      expect(deriveResourceInfo("travel", { workflow: "travel", travelType: "flight", provider: "United" }))
        .toEqual(err({ kind: "missing_fields", workflow: "travel", fields: ["returnDate or departureDate", "departureDateInstant", "flightNumber or confirmationNumber"] }));
    });

    it("names the resolved date's instant as missing when it has no instant sibling", () => {
      expect(deriveResourceInfo("travel", {
        workflow: "travel", travelType: "flight", provider: "United", returnDate: "not-a-date", flightNumber: "UA123",
      })).toEqual(err({ kind: "missing_fields", workflow: "travel", fields: ["returnDateInstant"] }));
    });
  });

  describe("payments", () => {
    it("returns the same shape regardless of paymentType", () => {
      for (const paymentType of ["invoice", "receipt", "subscription_renewal", "payment_failed", "plan_changed", "tax", "wire_transfer", "refund", "statement", "other"] as const) {
        const info = deriveResourceInfo("payments", {
          workflow: "payments", paymentType, vendor: "AWS", date: "2024-01-15", dueDate: "2024-03-01T00:00:00Z", dueDateInstant: "2024-03-01T00:00:00.000Z", invoiceNumber: "INV-1",
        });
        expect(info).toEqual(ok({ expectedResolutionDate: "2024-03-01T00:00:00.000Z", displayDate: "2024-03-01T00:00:00Z", resourceKey: "INV-1", assets: [] }));
      }
    });

    it("names dueDate or invoiceNumber as missing when either is missing", () => {
      expect(deriveResourceInfo("payments", { workflow: "payments", paymentType: "invoice", vendor: "AWS", date: "2024-01-15", invoiceNumber: "INV-1" }))
        .toEqual(err({ kind: "missing_fields", workflow: "payments", fields: ["dueDate", "dueDateInstant"] }));
      expect(deriveResourceInfo("payments", { workflow: "payments", paymentType: "invoice", vendor: "AWS", date: "2024-01-15", dueDate: "2024-03-01T00:00:00Z", dueDateInstant: "2024-03-01T00:00:00.000Z" }))
        .toEqual(err({ kind: "missing_fields", workflow: "payments", fields: ["invoiceNumber"] }));
    });

    it("names dueDateInstant as missing when dueDate has no instant sibling", () => {
      expect(deriveResourceInfo("payments", {
        workflow: "payments", paymentType: "invoice", vendor: "AWS", date: "2024-01-15", dueDate: "not-a-date", invoiceNumber: "INV-1",
      })).toEqual(err({ kind: "missing_fields", workflow: "payments", fields: ["dueDateInstant"] }));
    });
  });

  describe("healthcare", () => {
    it("returns date + resourceKey, keyed by provider", () => {
      const info = deriveResourceInfo("healthcare", {
        workflow: "healthcare", eventType: "appointment_reminder", provider: "Dr. Smith",
        appointmentDate: "2024-04-01T00:00:00Z", appointmentDateInstant: "2024-04-01T00:00:00.000Z", requiresAction: false,
      });
      expect(info).toEqual(ok({ expectedResolutionDate: "2024-04-01T00:00:00.000Z", displayDate: "2024-04-01T00:00:00Z", resourceKey: "Dr. Smith", assets: [] }));
    });

    it("names appointmentDate or provider as missing when either is missing", () => {
      expect(deriveResourceInfo("healthcare", { workflow: "healthcare", eventType: "appointment_reminder", requiresAction: false, appointmentDate: "2024-04-01T00:00:00Z", appointmentDateInstant: "2024-04-01T00:00:00.000Z" }))
        .toEqual(err({ kind: "missing_fields", workflow: "healthcare", fields: ["provider"] }));
      expect(deriveResourceInfo("healthcare", { workflow: "healthcare", eventType: "appointment_reminder", requiresAction: false, provider: "Dr. Smith" }))
        .toEqual(err({ kind: "missing_fields", workflow: "healthcare", fields: ["appointmentDate", "appointmentDateInstant"] }));
    });

    it("names appointmentDateInstant as missing when appointmentDate has no instant sibling", () => {
      expect(deriveResourceInfo("healthcare", {
        workflow: "healthcare", eventType: "appointment_reminder", provider: "Dr. Smith", appointmentDate: "not-a-date", requiresAction: false,
      })).toEqual(err({ kind: "missing_fields", workflow: "healthcare", fields: ["appointmentDateInstant"] }));
    });
  });

  describe("job", () => {
    it("returns date + resourceKey, keyed by company:role", () => {
      const info = deriveResourceInfo("job", {
        workflow: "job", jobType: "interview_request", company: "Acme", role: "Engineer",
        interviewDate: "2024-05-01T00:00:00Z", interviewDateInstant: "2024-05-01T00:00:00.000Z", applicationStatus: "interview",
      });
      expect(info).toEqual(ok({ expectedResolutionDate: "2024-05-01T00:00:00.000Z", displayDate: "2024-05-01T00:00:00Z", resourceKey: "Acme:Engineer", assets: [] }));
    });

    it("names company as missing when company is missing", () => {
      expect(deriveResourceInfo("job", {
        workflow: "job", jobType: "interview_request", role: "Engineer", interviewDate: "2024-05-01T00:00:00Z", interviewDateInstant: "2024-05-01T00:00:00.000Z",
      })).toEqual(err({ kind: "missing_fields", workflow: "job", fields: ["company"] }));
    });

    it("names interviewDateInstant as missing when interviewDate has no instant sibling", () => {
      expect(deriveResourceInfo("job", {
        workflow: "job", jobType: "interview_request", company: "Acme", role: "Engineer", interviewDate: "not-a-date",
      })).toEqual(err({ kind: "missing_fields", workflow: "job", fields: ["interviewDateInstant"] }));
    });
  });

  describe("events", () => {
    it("keys by ticketReference when present, title passed through from eventName", () => {
      const info = deriveResourceInfo("events", {
        workflow: "events", eventType: "reminder", eventName: "Concert",
        eventStartDatetime: "2024-06-01T20:00:00Z", eventStartDatetimeInstant: "2024-06-01T20:00:00.000Z", ticketReference: "TIX-1",
      });
      expect(info).toEqual(ok({ expectedResolutionDate: "2024-06-01T20:00:00.000Z", displayDate: "2024-06-01T20:00:00Z", resourceKey: "TIX-1", assets: [], title: "Concert" }));
    });

    it("falls back to eventName when ticketReference is absent", () => {
      const info = deriveResourceInfo("events", {
        workflow: "events", eventType: "reminder", eventName: "Concert",
        eventStartDatetime: "2024-06-01T20:00:00Z", eventStartDatetimeInstant: "2024-06-01T20:00:00.000Z",
      });
      expect(info).toEqual(ok({ expectedResolutionDate: "2024-06-01T20:00:00.000Z", displayDate: "2024-06-01T20:00:00Z", resourceKey: "Concert", assets: [], title: "Concert" }));
    });

    it("passes description through when present", () => {
      const info = deriveResourceInfo("events", {
        workflow: "events", eventType: "reminder", eventName: "Concert", description: "An evening of live jazz.",
        eventStartDatetime: "2024-06-01T20:00:00Z", eventStartDatetimeInstant: "2024-06-01T20:00:00.000Z", ticketReference: "TIX-1",
      });
      expect(info).toEqual(ok({ expectedResolutionDate: "2024-06-01T20:00:00.000Z", displayDate: "2024-06-01T20:00:00Z", resourceKey: "TIX-1", assets: [], title: "Concert", description: "An evening of live jazz." }));
    });

    it("names the start and its instant as missing when eventStartDatetime is missing", () => {
      expect(deriveResourceInfo("events", { workflow: "events", eventType: "reminder", eventName: "Concert" }))
        .toEqual(err({ kind: "missing_fields", workflow: "events", fields: ["eventStartDatetime or eventDate", "eventDateInstant"] }));
    });

    it("names eventStartDatetimeInstant as missing when eventStartDatetime has no instant sibling", () => {
      expect(deriveResourceInfo("events", {
        workflow: "events", eventType: "reminder", eventName: "Concert", eventStartDatetime: "not-a-date",
      })).toEqual(err({ kind: "missing_fields", workflow: "events", fields: ["eventStartDatetimeInstant"] }));
    });

    it("falls back to eventDate (date-only) when eventStartDatetime is absent — save-the-date", () => {
      const info = deriveResourceInfo("events", {
        workflow: "events", eventType: "save_the_date", eventName: "Red Hat Summit Zurich",
        eventDate: "2027-02-03", eventDateInstant: "2027-02-02T23:00:00.000Z",
      });
      expect(info).toEqual(ok({ expectedResolutionDate: "2027-02-02T23:00:00.000Z", displayDate: "2027-02-03", resourceKey: "Red Hat Summit Zurich", assets: [], title: "Red Hat Summit Zurich" }));
    });

    it("prefers eventStartDatetime over eventDate when both are present", () => {
      const info = deriveResourceInfo("events", {
        workflow: "events", eventType: "ticket_confirmation", eventName: "Concert", ticketReference: "TIX-9",
        eventDate: "2027-02-03", eventDateInstant: "2027-02-02T23:00:00.000Z",
        eventStartDatetime: "2027-02-03T20:00", eventStartDatetimeInstant: "2027-02-03T19:00:00.000Z",
      });
      expect(info).toEqual(ok({ expectedResolutionDate: "2027-02-03T19:00:00.000Z", displayDate: "2027-02-03T20:00", resourceKey: "TIX-9", assets: [], title: "Concert" }));
    });

    it("names eventDateInstant as missing when only eventDate is present but its instant sibling is missing", () => {
      expect(deriveResourceInfo("events", {
        workflow: "events", eventType: "save_the_date", eventName: "Concert", eventDate: "not-a-date",
      })).toEqual(err({ kind: "missing_fields", workflow: "events", fields: ["eventDateInstant"] }));
    });

    it("resolves on the date-only end of a multi-day event and exposes displayDateEnd", () => {
      const info = deriveResourceInfo("events", {
        workflow: "events", eventType: "save_the_date", eventName: "DevConf",
        eventDate: "2027-09-28", eventDateInstant: "2027-09-27T22:00:00.000Z",
        eventEndDate: "2027-10-03", eventEndDateInstant: "2027-10-02T22:00:00.000Z",
      });
      expect(info).toEqual(ok({
        expectedResolutionDate: "2027-10-02T22:00:00.000Z",
        displayDate: "2027-09-28",
        displayDateEnd: "2027-10-03",
        resourceKey: "DevConf", assets: [], title: "DevConf",
      }));
    });

    it("prefers eventEndDatetime over eventEndDate for the resolution instant and display end", () => {
      const info = deriveResourceInfo("events", {
        workflow: "events", eventType: "ticket_confirmation", eventName: "Summit", ticketReference: "TIX-2",
        eventStartDatetime: "2027-09-28T09:00", eventStartDatetimeInstant: "2027-09-28T07:00:00.000Z",
        eventEndDate: "2027-10-03", eventEndDateInstant: "2027-10-02T22:00:00.000Z",
        eventEndDatetime: "2027-10-03T17:00", eventEndDatetimeInstant: "2027-10-03T15:00:00.000Z",
      });
      expect(info).toEqual(ok({
        expectedResolutionDate: "2027-10-03T15:00:00.000Z",
        displayDate: "2027-09-28T09:00",
        displayDateEnd: "2027-10-03T17:00",
        resourceKey: "TIX-2", assets: [], title: "Summit",
      }));
    });

    it("omits displayDateEnd and resolves on the start when the event has no end", () => {
      const info = deriveResourceInfo("events", {
        workflow: "events", eventType: "reminder", eventName: "Concert", ticketReference: "TIX-3",
        eventStartDatetime: "2027-06-01T20:00", eventStartDatetimeInstant: "2027-06-01T18:00:00.000Z",
      });
      expect(info).toEqual(ok({
        expectedResolutionDate: "2027-06-01T18:00:00.000Z",
        displayDate: "2027-06-01T20:00",
        resourceKey: "TIX-3", assets: [], title: "Concert",
      }));
    });
  });

  describe("resolution date is the precomputed instant sibling (passthrough, no reparse)", () => {
    it("uses the stored instant verbatim regardless of the display string's form", () => {
      const info = deriveResourceInfo("package", {
        workflow: "package", packageType: "shipping", retailer: "Amazon",
        orderNumber: "ORD-1", estimatedDelivery: "2027-03-15T14:00+02:00", estimatedDeliveryInstant: "2027-03-15T12:00:00.000Z",
      })._unsafeUnwrap();
      expect(info.expectedResolutionDate).toBe("2027-03-15T12:00:00.000Z");
      expect(info.displayDate).toBe("2027-03-15T14:00+02:00");
    });

    it("date-only display with its stored midnight-in-tz instant", () => {
      const info = deriveResourceInfo("package", {
        workflow: "package", packageType: "shipping", retailer: "Amazon",
        orderNumber: "ORD-3", estimatedDelivery: "2027-03-15", estimatedDeliveryInstant: "2027-03-14T23:00:00.000Z",
      })._unsafeUnwrap();
      expect(info.expectedResolutionDate).toBe("2027-03-14T23:00:00.000Z");
      expect(info.displayDate).toBe("2027-03-15");
    });
  });

  describe("notice", () => {
    const base = { workflow: "notice", noticeType: "enforcement_action", provider: "Whatbox" } as const;

    it("creates a resource keyed on the action deadline when action is required", () => {
      const info = deriveResourceInfo("notice", {
        ...base, requiresAction: true, actionDeadline: "2026-11-06T05:30", actionDeadlineInstant: "2026-11-06T05:30:00.000Z",
      });
      expect(info).toEqual(ok({
        expectedResolutionDate: "2026-11-06T05:30:00.000Z", displayDate: "2026-11-06T05:30",
        resourceKey: "2026-11-06T05:30:00.000Z", assets: [],
      }));
    });

    it.each([
      ["no action required", { requiresAction: false, actionDeadline: "2026-11-06", actionDeadlineInstant: "2026-11-06T00:00:00.000Z" }],
      ["requiresAction missing", { actionDeadline: "2026-11-06", actionDeadlineInstant: "2026-11-06T00:00:00.000Z" }],
    ])("reports that no action is required when %s, because only a required action becomes a resource", (_label, extra) => {
      expect(deriveResourceInfo("notice", { ...base, ...extra } as WorkflowData)).toEqual(err({ kind: "no_action_required", workflow: "notice" }));
    });

    it.each([
      ["no deadline", { requiresAction: true }, ["actionDeadline", "actionDeadlineInstant"]],
      ["unparseable deadline (no instant)", { requiresAction: true, actionDeadline: "soon" }, ["actionDeadlineInstant"]],
    ])("names the missing deadline fields when %s", (_label, extra, fields) => {
      expect(deriveResourceInfo("notice", { ...base, ...extra } as WorkflowData)).toEqual(err({ kind: "missing_fields", workflow: "notice", fields }));
    });
  });

  describe("non-resource workflows", () => {
    it.each(["auth", "conversation", "crm", "content", "onboarding", "support", "healthcheck", "test", "unspecified"] as const)(
      "reports that workflow %s never produces a resource",
      (workflow) => {
        expect(deriveResourceInfo(workflow, { workflow } as unknown as WorkflowData)).toEqual(err({ kind: "workflow_never_produces_resource", workflow }));
      },
    );
  });
});
