import { beforeEach, describe, expect, it } from "vitest";
import { createDaybookService } from "@/lib/application/daybook-service";
import { localDateInTimezone, localDateTimeToUtc, shiftLocalDate } from "@/lib/domain/dates";
import { MemoryParentingRepository, resetMemoryRepository } from "@/lib/repository/memory-repository";

async function setup() {
  const repository = new MemoryParentingRepository();
  const context = await repository.resolveContext({ authUserId: "demo_owner", email: "owner@example.local", displayName: "Owner", mfaEnabled: true, demo: true });
  const localDate = localDateInTimezone(new Date(), context.workspace.timezone);
  const settings = await repository.getSettings(context);
  const childId = settings.children[0].id;
  const caregiverIds = [settings.caregivers[0].id];
  await repository.createSpecialArrangement(context, {
    title: "Special day", startDate: localDate, endDate: localDate,
    assignments: settings.children.map((child) => ({ childId: child.id, caregiverIds })),
    days: [{ localDate, tasks: ["Breakfast", "Lunch", "Dinner"].map((label, index) => ({
      taskKey: "custom" as const, childId, label, suggestedTime: ["08:00", "12:00", "18:00"][index],
    })) }],
  });
  return { repository, context, localDate, service: createDaybookService(repository, context) };
}

describe("special-day completion", () => {
  beforeEach(() => resetMemoryRepository());

  it("uses planned values, preserves existing records, and safely repeats", async () => {
    const { repository, context, localDate, service } = await setup();
    const before = await repository.getDashboard(context, localDate);
    const first = before.tasks[0];
    const existing = await service.createCareEntry({
      localDate, source: { kind: "special_arrangement", arrangementTaskId: first.arrangementTaskId },
      childIds: first.childIds, caregiverIds: [], status: "missed",
      occurredAt: localDateTimeToUtc(`${localDate}T09:15`, context.workspace.timezone), notes: "Not provided",
    });
    expect(await service.completeSpecialDay({ localDate })).toMatchObject({ saved: 2, skipped: 1 });
    const after = await repository.getDashboard(context, localDate);
    expect(after.tasks[0].entry).toMatchObject({ id: existing.id, status: "missed", notes: "Not provided", currentRevisionId: existing.currentRevisionId });
    for (const task of after.tasks.slice(1)) {
      expect(task.entry).toMatchObject({ status: "completed", childIds: task.childIds, caregiverIds: task.plannedCaregiverIds, occurredAt: localDateTimeToUtc(`${localDate}T${task.suggestedTime}`, context.workspace.timezone) });
    }
    expect(await service.completeSpecialDay({ localDate })).toMatchObject({ saved: 0, skipped: 3 });
  });

  it("does not duplicate a task when individual and bulk saves overlap", async () => {
    const { repository, context, localDate, service } = await setup();
    const first = (await repository.getDashboard(context, localDate)).tasks[0];
    await Promise.all([
      service.completeSpecialDay({ localDate }),
      service.createCareEntry({ localDate, source: { kind: "special_arrangement", arrangementTaskId: first.arrangementTaskId }, childIds: first.childIds, caregiverIds: first.plannedCaregiverIds, status: "completed", occurredAt: localDateTimeToUtc(`${localDate}T${first.suggestedTime}`, context.workspace.timezone) }),
      service.completeSpecialDay({ localDate }),
    ]);
    const day = await repository.getDashboard(context, localDate);
    for (const task of day.tasks) {
      expect(day.recentEntries.filter((entry) => entry.arrangementTaskId === task.arrangementTaskId)).toHaveLength(1);
    }
  });

  it("validates all caregiver assignments before writing", async () => {
    const { repository, context, localDate, service } = await setup();
    const state = globalThis.__parentingLogState!;
    const arrangement = state.specialArrangements.find((item) => item.localDate === localDate)!;
    arrangement.assignments[0].caregiverIds = [];
    await expect(service.completeSpecialDay({ localDate })).rejects.toThrow("VALIDATION_ERROR");
    expect((await repository.getDashboard(context, localDate)).tasks.every((task) => !task.entry)).toBe(true);
  });

  it("rejects finalized days, future dates, ordinary days, and reviewers", async () => {
    const { repository, context, localDate, service } = await setup();
    await expect(service.completeSpecialDay({ localDate: shiftLocalDate(localDate, 1) })).rejects.toThrow("VALIDATION_ERROR");
    await repository.getDashboard(context, shiftLocalDate(localDate, -1));
    await expect(service.completeSpecialDay({ localDate: shiftLocalDate(localDate, -1) })).rejects.toThrow("VALIDATION_ERROR");
    await expect(createDaybookService(repository, { ...context, member: { ...context.member, role: "reviewer" } }).completeSpecialDay({ localDate })).rejects.toThrow("FORBIDDEN");
    await repository.finalizeDailyLog(context, localDate);
    await expect(service.completeSpecialDay({ localDate })).rejects.toThrow("DAY_FINALIZED");
  });

  it("checks stale versions and replays the bulk receipt", async () => {
    const { repository, context, localDate } = await setup();
    const operation = { source: "mobile_api" as const, clientKey: "mobile_api", operationName: "special_day.complete", operationId: "690c8014-66af-4244-85af-d6ca5f489aae", inputHash: "bulk", expectedDayVersion: await repository.getDayVersion(context, localDate) };
    const service = createDaybookService(repository, { ...context, operation });
    const result = await service.completeSpecialDay({ localDate });
    expect(result.saved).toBe(3);
    expect(await service.completeSpecialDay({ localDate })).toEqual(result);
    await expect(createDaybookService(repository, { ...context, operation: { ...operation, operationId: "different" } }).completeSpecialDay({ localDate })).rejects.toThrow("VERSION_CONFLICT");
  });
});
