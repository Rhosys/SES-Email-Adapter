import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  SchedulerClient as AwsSchedulerClient,
  CreateScheduleCommand,
  UpdateScheduleCommand,
  DeleteScheduleCommand,
  GetScheduleCommand,
  ConflictException,
  ResourceNotFoundException,
} from "@aws-sdk/client-scheduler";
import { EventBridgeSchedulerClient } from "../../src/scheduler/scheduler-client.js";
import { buildCalendarScheduleName } from "../../src/scheduler/schedule-name.js";
import { createMockLogger } from "../helpers/mock-logger.js";

const schedulerMock = mockClient(AwsSchedulerClient);

const GROUP_NAME = "signal-followups";
const ROLE_ARN = "arn:aws:iam::123456789012:role/scheduler-sqs";
const QUEUE_ARN = "arn:aws:sqs:eu-central-1:123456789012:signals";

describe("EventBridgeSchedulerClient", () => {
  let client: EventBridgeSchedulerClient;
  let logger: ReturnType<typeof createMockLogger>;

  beforeEach(() => {
    schedulerMock.reset();
    logger = createMockLogger();
    client = new EventBridgeSchedulerClient({
      client: new AwsSchedulerClient({}),
      groupName: GROUP_NAME,
      roleArn: ROLE_ARN,
      queueArn: QUEUE_ARN,
      logger,
    });
  });

  afterEach(() => {
    schedulerMock.restore();
  });

  describe("createFollowupSchedule", () => {
    it("sends CreateScheduleCommand with correct params", async () => {
      schedulerMock.on(CreateScheduleCommand).resolves({});

      const result = await client.createFollowupSchedule({
        accountId: "acc-123",
        threadId: "arc-789",
        scheduleKeyId: "arc-789",
        fireAt: "2025-08-01T10:00:00Z",
        suffix: "followup",
      });

      expect(result.isOk()).toBe(true);

      const calls = schedulerMock.commandCalls(CreateScheduleCommand);
      expect(calls).toHaveLength(1);
      const input = calls[0]!.args[0].input;
      expect(input).toMatchObject({
        GroupName: GROUP_NAME,
        ActionAfterCompletion: "DELETE",
        FlexibleTimeWindow: { Mode: "OFF" },
        Target: {
          Arn: QUEUE_ARN,
          RoleArn: ROLE_ARN,
        },
      });
    });

    it("target input is a self-describing signal_followup payload", async () => {
      schedulerMock.on(CreateScheduleCommand).resolves({});

      await client.createFollowupSchedule({
        accountId: "acc-123",
        threadId: "arc-789",
        scheduleKeyId: "arc-789",
        fireAt: "2025-08-01T10:00:00Z",
        suffix: "followup",
      });

      const calls = schedulerMock.commandCalls(CreateScheduleCommand);
      const targetInput = JSON.parse(calls[0]!.args[0].input.Target!.Input!);
      expect(targetInput).toEqual({
        sqsMessageAttributeMessageType: "signal_followup",
        accountId: "acc-123",
        threadId: "arc-789",
        followupAt: "2025-08-01T10:00:00Z",
      });
    });

    it("schedule expression uses at() format without trailing Z or fractional seconds", async () => {
      schedulerMock.on(CreateScheduleCommand).resolves({});

      await client.createFollowupSchedule({
        accountId: "acc-1",
        threadId: "arc-3",
        scheduleKeyId: "arc-3",
        fireAt: "2025-12-25T08:00:00.000Z",
        suffix: "cal",
      });

      const calls = schedulerMock.commandCalls(CreateScheduleCommand);
      expect(calls[0]!.args[0].input.ScheduleExpression).toBe("at(2025-12-25T08:00:00)");
    });

    it("logs WARN on every createFollowupSchedule call", async () => {
      schedulerMock.on(CreateScheduleCommand).resolves({});

      await client.createFollowupSchedule({
        accountId: "acc-a",
        threadId: "arc-c",
        scheduleKeyId: "arc-c",
        fireAt: "2025-09-01T12:00:00Z",
        suffix: "test",
      });

      const warnCalls = logger.calls.filter((c) => c.method === "warn");
      expect(warnCalls).toHaveLength(1);
      expect(warnCalls[0]!.context).toMatchObject({ code: "scheduler.create" });
    });

    it("returns err on SDK failure", async () => {
      schedulerMock.on(CreateScheduleCommand).rejects(new Error("Throttled"));

      const result = await client.createFollowupSchedule({
        accountId: "acc-x",
        threadId: "arc-z",
        scheduleKeyId: "arc-z",
        fireAt: "2025-09-01T12:00:00Z",
        suffix: "fail",
      });

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().kind).toBe("db_error");
    });
  });

  describe("createCalendarReminderSchedule", () => {
    it.each(["rsvp_reminder", "calendar_day_of_reminder"] as const)("%s: named for the calendar event signal and purpose, and its message names the calendar event signal by its DynamoDB keys", async (purpose) => {
      schedulerMock.on(CreateScheduleCommand).resolves({});

      const result = await client.createCalendarReminderSchedule({
        purpose,
        accountId: "acc-123",
        threadId: "arc-789",
        signalLookupId: "sgn-meeting",
        sortKey: "000001#REQUEST#~",
        fireAt: "2025-08-01T10:00:00Z",
      });

      expect(result.isOk()).toBe(true);
      const input = schedulerMock.commandCalls(CreateScheduleCommand)[0]!.args[0].input;
      expect(input.Name).toBe(buildCalendarScheduleName("acc-123", "sgn-meeting", "000001#REQUEST#~", purpose));
      expect(input.ScheduleExpression).toBe("at(2025-08-01T10:00:00)");
      expect(JSON.parse(input.Target!.Input!)).toEqual({
        sqsMessageAttributeMessageType: purpose,
        accountId: "acc-123",
        threadId: "arc-789",
        signalLookupId: "sgn-meeting",
        sortKey: "000001#REQUEST#~",
      });
    });

    it("on a redelivery (the schedule already exists), updates it in place", async () => {
      schedulerMock.on(CreateScheduleCommand).rejects(new ConflictException({ message: "exists", Message: "exists", $metadata: {} }));
      schedulerMock.on(UpdateScheduleCommand).resolves({});

      const result = await client.createCalendarReminderSchedule({ purpose: "rsvp_reminder", accountId: "acc-123", threadId: "arc-789", signalLookupId: "sgn-meeting", sortKey: "000001#REQUEST#~", fireAt: "2025-08-01T10:00:00Z" });

      expect(result.isOk()).toBe(true);
      expect(schedulerMock.commandCalls(UpdateScheduleCommand)[0]!.args[0].input.Name).toBe(buildCalendarScheduleName("acc-123", "sgn-meeting", "000001#REQUEST#~", "rsvp_reminder"));
    });
  });

  describe("deleteFollowup", () => {
    it("sends DeleteScheduleCommand with name and group", async () => {
      schedulerMock.on(DeleteScheduleCommand).resolves({});

      const result = await client.deleteFollowup("acc-123.sgn-456.followup");

      expect(result.isOk()).toBe(true);
      const calls = schedulerMock.commandCalls(DeleteScheduleCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.args[0].input).toMatchObject({
        Name: "acc-123.sgn-456.followup",
        GroupName: GROUP_NAME,
      });
    });

    it("returns ok() on ResourceNotFoundException", async () => {
      const error = new ResourceNotFoundException({ message: "Schedule not found", Message: "Schedule not found", $metadata: {} });
      schedulerMock.on(DeleteScheduleCommand).rejects(error);

      const result = await client.deleteFollowup("acc-123.sgn-456.gone");

      expect(result.isOk()).toBe(true);
    });

    it("logs WARN on ResourceNotFoundException", async () => {
      const error = new ResourceNotFoundException({ message: "Schedule not found", Message: "Schedule not found", $metadata: {} });
      schedulerMock.on(DeleteScheduleCommand).rejects(error);

      await client.deleteFollowup("acc-123.sgn-456.gone");

      const warnCalls = logger.calls.filter((c) => c.method === "warn" && c.context?.code === "scheduler.delete.not_found");
      expect(warnCalls).toHaveLength(1);
    });

    it("logs WARN on every deleteFollowup call", async () => {
      schedulerMock.on(DeleteScheduleCommand).resolves({});

      await client.deleteFollowup("acc-123.sgn-456.followup");

      const warnCalls = logger.calls.filter((c) => c.method === "warn");
      expect(warnCalls).toHaveLength(1);
      expect(warnCalls[0]!.context).toMatchObject({ code: "scheduler.delete" });
    });

    it("returns err on non-ResourceNotFoundException failures", async () => {
      schedulerMock.on(DeleteScheduleCommand).rejects(new Error("Access denied"));

      const result = await client.deleteFollowup("acc-123.sgn-456.denied");

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().kind).toBe("db_error");
    });

    it("logs TRACK on non-ResourceNotFoundException failures", async () => {
      schedulerMock.on(DeleteScheduleCommand).rejects(new Error("Access denied"));

      await client.deleteFollowup("acc-123.sgn-456.denied");

      const trackCalls = logger.calls.filter((c) => c.method === "track" && c.context?.code === "scheduler.delete.failed");
      expect(trackCalls).toHaveLength(1);
    });
  });

  describe("getSchedule", () => {
    it("returns schedule data on success", async () => {
      schedulerMock.on(GetScheduleCommand).resolves({
        Name: "acc-123.sgn-456.followup",
        ScheduleExpression: "at(2025-08-01T10:00:00)",
      });

      const result = await client.getSchedule("acc-123.sgn-456.followup");

      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toEqual({
        name: "acc-123.sgn-456.followup",
        scheduleExpression: "at(2025-08-01T10:00:00)",
      });
    });

    it("returns null on ResourceNotFoundException", async () => {
      const error = new ResourceNotFoundException({ message: "Not found", Message: "Not found", $metadata: {} });
      schedulerMock.on(GetScheduleCommand).rejects(error);

      const result = await client.getSchedule("acc-123.sgn-456.gone");

      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toBeNull();
    });
  });
});
