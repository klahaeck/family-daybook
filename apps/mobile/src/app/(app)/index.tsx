import { LogDatePicker } from "@/components/log-date-picker";
import type { CustomCareRecordInput, Day } from "@family-daybook/contracts";
import { useRecordMutation, useRecordPreview, isRecordSaving } from "@family-daybook/api-client/record-saving";
import { carePreview, pendingIdentity } from "@/record-previews";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Redirect, useRouter } from "expo-router";
import { useMemo, useState } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { FormSheet } from "@/components/form-sheet";

import { CustomCareForm } from "@/components/record-form";
import { ActionButton, Badge, Body, Card, ChoiceRow, Field, Heading, IconButton, InlineNotice, ProgressBar, Screen, ScreenState } from "@/components/ui";
import { useAppTheme, useThemedStyles } from "@/mobile-theme";
import { useApi, useDaybookSession } from "@/providers";
import { spacing, type ThemeColors } from "@/theme";
import { recordingRequestForTask } from "@/today-recording";
import { formatLocalDate, friendlyError, localDateTimeIso, shiftDate, todayLocalDate } from "@/utils";

type CareStatus = "completed" | "partial" | "missed" | "not_applicable";

export default function TodayScreen() {
  const { colors } = useAppTheme();
  const styles = useThemedStyles(createStyles);
  const api = useApi();
  const router = useRouter();
  const queryClient = useQueryClient();
  const session = useDaybookSession();
  const today = session.data?.currentLocalDate ?? todayLocalDate();
  const timeZone = session.data?.workspace.timezone ?? "America/Chicago";
  const [date, setDate] = useState(today);
  const [datePickerOpen, setDatePickerOpen] = useState(false);
  const [activeTaskId, setActiveTaskId] = useState<string>();
  const [customOpen, setCustomOpen] = useState(false);
  const [status, setStatus] = useState<CareStatus>("completed");
  const [localTime, setLocalTime] = useState("12:00");
  const [caregiverIds, setCaregiverIds] = useState<string[]>([]);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const isReviewer = session.data?.member.role === "reviewer";
  const dayQuery = useQuery({ queryKey: ["day", date], queryFn: () => api.getDay(date), enabled: session.data?.billing.status === "active" && !isReviewer });
  const day = { ...dayQuery, data: useRecordPreview(["day", date], dayQuery.data) };
  const settings = useQuery({ queryKey: ["settings"], queryFn: api.getSettings, enabled: Boolean(session.data?.capabilities.mutateRecords) });
  const activeTask = useMemo(() => day.data?.tasks.find((item) => item.id === activeTaskId), [activeTaskId, day.data?.tasks]);

  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["day", date] }),
      queryClient.invalidateQueries({ queryKey: ["timeline"] }),
    ]);
  };
  type RoutineSubmission = { date: string; timeZone: string; task: Day["tasks"][number]; status: CareStatus; localTime: string; caregiverIds: string[]; version: string };
  const routine = useRecordMutation({
    preview: (submission: RoutineSubmission) => {
      const request = recordingRequestForTask(submission);
      const occurredAt = request.kind === "special_arrangement" ? request.input.occurredAt : localDateTimeIso(submission.date, (submission.status === "completed" || submission.status === "partial") ? submission.localTime : submission.task.suggestedTime, submission.timeZone);
      return carePreview({ ...pendingIdentity(), dailyLogId: "", lateEntry: false, ...request.input,
        taskKey: submission.task.taskKey, taskLabel: submission.task.label, occurredAt,
        templateItemId: submission.task.templateItemId, arrangementTaskId: submission.task.arrangementTaskId,
      }, submission.date, submission.task.id);
    },
    savedId: (result) => result.record.id,
    confirm: (result, submission) => carePreview(result.record, submission.date, submission.task.id),
    mutationFn: async (submission: RoutineSubmission) => {
      const request = recordingRequestForTask(submission);
      if (request.kind === "special_arrangement") return api.createCareRecord(request.input, submission.version);
      return api.recordRoutine(submission.date, request.input, submission.version);
    },
    onSuccess: async (_result, submission) => {
      await Promise.all([queryClient.invalidateQueries({ queryKey: ["day", submission.date] }), queryClient.invalidateQueries({ queryKey: ["timeline"] })]);
      setActiveTaskId(undefined);
    },
  });
  const custom = useRecordMutation({
    preview: ({ input }: { input: CustomCareRecordInput; version: string }) => carePreview({
      ...pendingIdentity(), dailyLogId: "", lateEntry: false, templateItemId: undefined, arrangementTaskId: undefined, ...input,
      taskKey: "custom", taskLabel: input.source.kind === "custom" ? input.source.label : "Care record",
    }, input.localDate),
    savedId: (result) => result.record.id,
    confirm: (result, { input }) => carePreview(result.record, input.localDate),
    mutationFn: ({ input, version }: { input: CustomCareRecordInput; version: string }) => api.createCareRecord(input, version),
    onSuccess: async (_result, { input }) => {
      await Promise.all([queryClient.invalidateQueries({ queryKey: ["day", input.localDate] }), queryClient.invalidateQueries({ queryKey: ["timeline"] })]);
      setCustomOpen(false);
    },
  });
  const completeSpecialDay = useMutation({
    mutationFn: () => api.completeSpecialDay(date, day.data!.dayVersion),
    onSettled: refresh,
  });
  const remainingSpecialTasks = day.data?.tasks.filter((task) => task.source === "special_arrangement" && !task.recorded).length ?? 0;
  const savingCare = routine.isPending || custom.isPending || completeSpecialDay.isPending;
  const saveNotes = useMutation({ mutationFn: () => api.updateDayNotes(date, noteDrafts[date] ?? day.data?.notes ?? "", day.data!.dayVersion), onSuccess: refresh });
  const finalize = useMutation({ mutationFn: () => api.finalizeDay(date, day.data!.dayVersion), onSuccess: refresh });
  const canEdit = Boolean(session.data?.capabilities.mutateRecords && day.data?.status === "open");
  const historical = date < today;

  const navigateToDate = (nextDate: string) => {
    if (nextDate > today || savingCare) return;
    setActiveTaskId(undefined);
    setCustomOpen(false);
    setDate(nextDate);
  };
  const openTask = (taskId: string) => {
    if (savingCare) return;
    const task = day.data?.tasks.find((item) => item.id === taskId);
    if (!task) return;
    routine.reset();
    setStatus("completed");
    setLocalTime(task.suggestedTime);
    setCaregiverIds(task.offDayChildIds?.length ? settings.data?.caregivers.filter((item) => item.isOwner).map((item) => item.id) ?? [] : task.plannedCaregiverIds);
    setActiveTaskId(taskId);
  };
  const childNames = (ids: string[]) => ids
    .map((id) => settings.data?.children.find((child) => child.id === id)?.displayName)
    .filter(Boolean)
    .join(" & ");

  if (isReviewer) return <Redirect href="/(app)/timeline" />;

  const title = formatLocalDate(date).replace(/, \d{4}$/, "");
  return (
    <Screen eyebrow="Daily care log" title={title} subtitle={`A clear, factual view of ${historical ? "care on this day" : "today’s care"} for your children.`}>
      <View style={styles.headingActions}>
        <ActionButton compact icon="calendar-number-outline" label="Special days" secondary onPress={() => router.push("/(app)/special-days")} />
        {canEdit ? <ActionButton compact icon="add" label="Add custom record" disabled={savingCare} onPress={() => { custom.reset(); setCustomOpen(true); }} /> : null}
      </View>

      <Card>
        <View accessibilityLabel="Choose log date" style={styles.dateControls}>
          <IconButton icon="chevron-back" label="Previous day" onPress={() => navigateToDate(shiftDate(date, -1))} />
          <Pressable accessibilityLabel="Choose log date" accessibilityRole="button" disabled={savingCare} onPress={() => setDatePickerOpen(true)} style={({ pressed }) => [styles.dateValue, pressed && styles.pressed]}>
            <Ionicons color={colors.primary} name="calendar-outline" size={18} />
            <Text numberOfLines={1} style={styles.dateText}>{date}</Text>
          </Pressable>
          <IconButton disabled={date >= today} icon="chevron-forward" label="Next day" onPress={() => navigateToDate(shiftDate(date, 1))} />
        </View>
        {historical ? <View style={{ alignItems: "center" }}><ActionButton compact label="Return to today" secondary onPress={() => navigateToDate(today)} /></View> : <Body muted>Select an earlier date to add a contemporaneously labeled past entry.</Body>}
      </Card>

      {historical ? <InlineNotice>Records added more than two calendar days later retain a visible late-entry label.</InlineNotice> : null}
      <ScreenState loading={day.isPending} error={day.error} onRetry={() => void day.refetch()} />

      {day.data ? <>
        {day.data.status === "finalized" ? <InlineNotice tone="info">This day is finalized and read-only. Existing records retain their correction history.</InlineNotice> : null}

        {day.data.specialArrangement ? (
          <Card accent>
            <View style={styles.cardTitleRow}>
              <Ionicons color={colors.primary} name="calendar-number-outline" size={20} />
              <Text style={styles.accentLabel}>Special arrangement</Text>
            </View>
            <Heading>{day.data.specialArrangement.title}</Heading>
            {day.data.specialArrangement.note ? <Body muted>{day.data.specialArrangement.note}</Body> : null}
            <Body muted>This is planned context. Saved care records describe what actually occurred.</Body>
          </Card>
        ) : null}

        <View style={styles.summaryGrid}>
          <View style={styles.progressCard}>
            <View style={styles.progressHeader}>
              <View>
                <Text style={styles.progressLabel}>{day.data.specialArrangement ? "Special-day progress" : "Routine progress"}</Text>
                <Text style={styles.progressPercent}>{day.data.completion.percent}%</Text>
              </View>
              <View style={styles.progressIcon}><Ionicons color={colors.primaryForeground} name="checkmark-circle-outline" size={27} /></View>
            </View>
            <ProgressBar value={day.data.completion.percent} />
            <Text style={styles.progressCopy}>{day.data.completion.recorded} of {day.data.completion.total} planned item{day.data.completion.total === 1 ? "" : "s"} recorded</Text>
          </View>
          <Card>
            <View style={styles.familyRow}>
              <View style={styles.familyIcon}><Ionicons color={colors.primary} name="people-outline" size={22} /></View>
              <View style={styles.familyCopy}>
                <Text numberOfLines={1} style={styles.familyNames}>{settings.data?.children.map((child) => child.displayName).join(" & ") || "Your family"}</Text>
                <Body muted>{settings.data?.caregivers.length ?? 0} caregiver{settings.data?.caregivers.length === 1 ? "" : "s"} configured</Body>
              </View>
            </View>
            <View style={styles.statusRow}><Body muted>Day status</Body><Badge>{day.data.status}</Badge></View>
          </Card>
        </View>

        <View style={styles.sectionHeading}>
          <Heading>{day.data.specialArrangement ? "Today’s special-day plan" : "Today’s routine"}</Heading>
          <Body muted>Tap an item to record it or view its details.</Body>
        </View>

        {day.data.specialArrangement && canEdit && date <= today ? <>
          <ActionButton label={completeSpecialDay.isPending ? "Saving..." : `Save remaining as scheduled (${remainingSpecialTasks})`} disabled={savingCare || finalize.isPending || !remainingSpecialTasks || day.data.careEntries.some(isRecordSaving)} onPress={() => completeSpecialDay.mutate()} />
          <Body muted>Records remaining tasks as completed using planned times and caregivers. Existing records stay unchanged.</Body>
          {completeSpecialDay.isError ? <InlineNotice>{friendlyError(completeSpecialDay.error)} Refresh and retry; any records already saved stay unchanged.</InlineNotice> : null}
          {completeSpecialDay.isSuccess ? <Body>{completeSpecialDay.data.saved} records saved. {completeSpecialDay.data.skipped} existing records left unchanged.</Body> : null}
        </> : null}
        {day.data.tasks.some((task) => task.optional) ? <Body muted>Off-day contributions are optional and track only your care. They do not affect completion.</Body> : null}
          <View style={styles.taskList}>
          {[...day.data.tasks.filter((task) => !task.optional), ...day.data.tasks.filter((task) => task.optional)].map((task) => {
            const entry = day.data!.careEntries.find((item) => item.id === task.entryId);
            const recorded = Boolean(task.recorded && entry);
            const completed = entry?.status === "completed";
            const taskSubtitle = recorded && entry
              ? `${childNames(entry.childIds) || "Care record"} · ${entry.status.replace("_", " ")}`
              : `${childNames(task.childIds) || "Planned care"} · around ${task.suggestedTime}`;
            return (
              <Pressable
                accessibilityLabel={`${recorded ? "View" : "Record"} ${task.label}`}
                accessibilityRole="button"
                disabled={savingCare || (!recorded && !canEdit)}
                key={task.id}
                onPress={() => recorded && entry
                  ? router.push({ pathname: "/records/[recordType]/[id]", params: { recordType: "care_entry", id: entry.id, localDate: date } })
                  : openTask(task.id)}
                style={({ pressed }) => [styles.taskCard, pressed && styles.taskCardPressed, !recorded && !canEdit && styles.taskCardDisabled]}
              >
                <View style={[styles.taskIcon, completed && styles.taskIconComplete]}>
                  <Ionicons color={completed ? colors.primaryForeground : colors.primary} name={recorded ? "checkmark" : "time-outline"} size={22} />
                </View>
                <View style={styles.taskCopy}>
                  <View style={styles.taskTitleRow}>
                    <Text numberOfLines={1} style={styles.taskTitle}>{task.label}</Text>
                      {task.optional ? <Badge>Off-day</Badge> : null}
                    {entry ? <Badge danger={entry.status === "missed"}>{isRecordSaving(entry) ? "Saving…" : entry.status.replace("_", " ")}</Badge> : null}
                  </View>
                  <Text numberOfLines={1} style={styles.taskSubtitle}>{taskSubtitle}</Text>
                </View>
                <Ionicons color={colors.muted} name="chevron-forward" size={18} />
              </Pressable>
            );
          })}
        </View>

        {day.data.careEntries.filter((entry) => isRecordSaving(entry) && !day.data!.tasks.some((task) => task.entryId === entry.id)).map((entry) => <InlineNotice key={entry.id}>{entry.taskLabel} · Saving…</InlineNotice>)}
        <Card>
          <Heading>Day notes</Heading>
          <Body muted>{day.data.status === "finalized" ? "These notes were locked when the day was finalized." : "Add factual context that applies to the day as a whole."}</Body>
          <Field label="Notes (optional)" value={noteDrafts[date] ?? day.data.notes ?? ""} onChangeText={(value) => setNoteDrafts((drafts) => ({ ...drafts, [date]: value }))} multiline />
          {saveNotes.error ? <Text accessibilityLiveRegion="polite" style={styles.errorText}>{friendlyError(saveNotes.error)}</Text> : null}
          {canEdit ? <ActionButton compact label={saveNotes.isPending ? "Saving…" : "Save notes"} disabled={savingCare || saveNotes.isPending || (noteDrafts[date] ?? day.data.notes ?? "") === (day.data.notes ?? "")} onPress={() => saveNotes.mutate()} /> : null}
        </Card>

        {session.data?.capabilities.finalizeDays && day.data.status === "open" ? (
          <Card dashed>
            <View style={styles.finalizeRow}>
              <View style={styles.finalizeIcon}><Ionicons color={colors.primary} name="lock-closed-outline" size={21} /></View>
              <View style={styles.finalizeCopy}><Heading>Ready to close the day?</Heading><Body muted>Finalizing locks this routine snapshot. Corrections remain available.</Body></View>
            </View>
            {finalize.error ? <Text accessibilityLiveRegion="polite" style={styles.errorText}>{friendlyError(finalize.error)}</Text> : null}
            <ActionButton icon="lock-closed-outline" label={finalize.isPending ? "Finalizing…" : "Finalize day"} secondary disabled={finalize.isPending || savingCare || saveNotes.isPending} onPress={() => Alert.alert("Finalize this day?", "Records become read-only. Corrections remain available.", [{ text: "Cancel", style: "cancel" }, { text: "Finalize", style: "destructive", onPress: () => finalize.mutate() }])} />
          </Card>
        ) : null}
      </> : null}

      {datePickerOpen ? <LogDatePicker date={date} today={today} onClose={() => setDatePickerOpen(false)} onSelect={(selected) => { navigateToDate(selected); setDatePickerOpen(false); }} /> : null}

      <FormSheet title={activeTask?.label ?? "Record care"} visible={Boolean(activeTask) && !routine.isPending} onClose={() => setActiveTaskId(undefined)}>
        {activeTask ? <>
          <Body muted>{formatLocalDate(date)} · planned around {activeTask.suggestedTime}</Body>
          <Heading>Status</Heading>
          {(["completed", "partial", "missed", "not_applicable"] as const).map((value) => <ChoiceRow key={value} label={value.replace("_", " ")} selected={status === value} onPress={() => setStatus(value)} />)}
          {(status === "completed" || status === "partial") ? <Field label="Actual local time (HH:mm)" value={localTime} onChangeText={setLocalTime} /> : null}
          {(status === "completed" || status === "partial") ? <><Heading>Caregivers</Heading>{settings.data?.caregivers.filter((item) => item.active && (!activeTask?.offDayChildIds?.length || item.isOwner)).map((caregiver) => <ChoiceRow key={caregiver.id} label={caregiver.displayName} selected={caregiverIds.includes(caregiver.id)} onPress={() => setCaregiverIds((selected) => selected.includes(caregiver.id) ? selected.filter((id) => id !== caregiver.id) : [...selected, caregiver.id])} />)}</> : null}
          {routine.error ? <Text accessibilityLiveRegion="polite" style={styles.errorText}>{friendlyError(routine.error)}</Text> : null}
          <ActionButton label={routine.isPending ? "Saving…" : "Save care record"} disabled={routine.isPending || ((status === "completed" || status === "partial") && caregiverIds.length === 0)} onPress={() => { if (activeTask && dayQuery.data) routine.mutate({ date, timeZone, task: activeTask, status, localTime, caregiverIds, version: dayQuery.data.dayVersion }); }} />
          <ActionButton label="Cancel" secondary onPress={() => setActiveTaskId(undefined)} />
        </> : null}
      </FormSheet>

      <FormSheet title="Add care record" visible={customOpen && !custom.isPending} onClose={() => setCustomOpen(false)}>
        {day.data && settings.data ? <CustomCareForm offDayChildIds={day.data.parentingAssignments?.filter((item) => !item.mine).map((item) => item.childId)} initialInput={custom.isError ? custom.variables?.input : undefined} key={date} date={date} timeZone={timeZone} childOptions={settings.data.children.filter((child) => child.active)} caregivers={settings.data.caregivers.filter((caregiver) => caregiver.active)} pending={custom.isPending} onSubmit={(input) => { if (dayQuery.data) custom.mutate({ input, version: dayQuery.data.dayVersion }); }} /> : <ScreenState loading={settings.isPending} error={settings.error} onRetry={() => void settings.refetch()} />}
        {custom.error ? <Text accessibilityLiveRegion="polite" style={styles.errorText}>{friendlyError(custom.error)}</Text> : null}
      </FormSheet>
    </Screen>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  pressed: { opacity: 0.62 },
  headingActions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: spacing.sm },
  dateControls: { alignItems: "center", flexDirection: "row", gap: spacing.sm },
  dateValue: { alignItems: "center", flex: 1, flexDirection: "row", gap: spacing.sm, justifyContent: "center", minHeight: 46, minWidth: 0 },
  dateText: { color: colors.ink, fontSize: 16, fontWeight: "700" },
  cardTitleRow: { alignItems: "center", flexDirection: "row", gap: spacing.sm },
  accentLabel: { color: colors.primary, fontSize: 14, fontWeight: "700" },
  summaryGrid: { gap: 12 },
  progressCard: { backgroundColor: colors.primary, borderRadius: 20, gap: spacing.md, padding: 22, shadowColor: colors.shadow, shadowOffset: { width: 0, height: 8 }, shadowOpacity: 0.14, shadowRadius: 16 },
  progressHeader: { alignItems: "flex-start", flexDirection: "row", justifyContent: "space-between" },
  progressLabel: { color: colors.primaryMutedForeground, fontSize: 14 },
  progressPercent: { color: colors.primaryForeground, fontFamily: "Georgia", fontSize: 40, fontWeight: "700", marginTop: 3 },
  progressIcon: { alignItems: "center", backgroundColor: colors.primaryIconSurface, borderRadius: 16, height: 50, justifyContent: "center", width: 50 },
  progressCopy: { color: colors.primaryMutedForeground, fontSize: 14 },
  familyRow: { alignItems: "center", flexDirection: "row", gap: 12 },
  familyIcon: { alignItems: "center", backgroundColor: colors.secondary, borderRadius: 13, height: 44, justifyContent: "center", width: 44 },
  familyCopy: { flex: 1, minWidth: 0 },
  familyNames: { color: colors.ink, fontSize: 16, fontWeight: "700", marginBottom: 2 },
  statusRow: { alignItems: "center", borderTopColor: colors.border, borderTopWidth: 1, flexDirection: "row", justifyContent: "space-between", paddingTop: 12 },
  sectionHeading: { gap: 3, marginTop: spacing.xs },
  taskList: { gap: 10 },
  taskCard: { alignItems: "center", backgroundColor: colors.surface, borderColor: colors.border, borderRadius: 18, borderWidth: 1, flexDirection: "row", gap: 12, minHeight: 76, padding: 13, shadowColor: colors.shadow, shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.05, shadowRadius: 7 },
  taskCardPressed: { borderColor: colors.brandSoft, opacity: 0.7, transform: [{ scale: 0.995 }] },
  taskCardDisabled: { opacity: 0.58 },
  taskIcon: { alignItems: "center", backgroundColor: colors.secondary, borderRadius: 15, height: 46, justifyContent: "center", width: 46 },
  taskIconComplete: { backgroundColor: colors.primary },
  taskCopy: { flex: 1, minWidth: 0 },
  taskTitleRow: { alignItems: "center", flexDirection: "row", gap: 7 },
  taskTitle: { color: colors.ink, flex: 1, fontSize: 16, fontWeight: "700" },
  taskSubtitle: { color: colors.muted, fontSize: 12.5, marginTop: 5 },
  finalizeRow: { alignItems: "flex-start", flexDirection: "row", gap: 12 },
  finalizeIcon: { alignItems: "center", backgroundColor: colors.mutedSurface, borderRadius: 13, height: 44, justifyContent: "center", width: 44 },
  finalizeCopy: { flex: 1, gap: 3 },
  errorText: { color: colors.danger, fontSize: 14, lineHeight: 20 },
});
