import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { DualDateTimePicker } from "@/components/calendar/DualDateTimePicker";
import { Button } from "@/components/ui/button";
import {
  useAvailableLessons,
  useCancelLesson,
  useDeleteAvailableLesson,
  useRescheduleLesson,
  useUpdateLessonTime,
} from "@/hooks/useDirectory";
import { formatLessonDateTime } from "@/lib/dashboard";
import type { Lesson } from "@/services/api";

function localDateTime(value: string): string {
  const date = new Date(value);
  const day = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
  return `${day}T${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function LessonActions({ lesson, isTeacher }: { lesson: Lesson; isTeacher: boolean }) {
  const { t, i18n } = useTranslation();
  const cancelMutation = useCancelLesson();
  const deleteMutation = useDeleteAvailableLesson();
  const rescheduleMutation = useRescheduleLesson();
  const updateTimeMutation = useUpdateLessonTime();
  const [showReschedule, setShowReschedule] = useState(false);
  const [targetLessonId, setTargetLessonId] = useState("");
  const [newStartTime, setNewStartTime] = useState(() => localDateTime(lesson.startTime));
  const [timeError, setTimeError] = useState(false);
  useEffect(() => {
    setNewStartTime(localDateTime(lesson.startTime));
  }, [lesson.startTime]);
  const isAvailable = lesson.status === "available";
  const availableQuery = useAvailableLessons(
    showReschedule && !isTeacher ? lesson.teacherId : undefined,
  );

  const isLate = new Date(lesson.startTime).getTime() - Date.now() <= 24 * 60 * 60 * 1000;

  return (
    <div className="mt-3 space-y-2 rounded-lg border border-slate-800 bg-slate-900/60 p-3">
      {!isTeacher && isLate ? (
        <p className="text-xs text-amber-300">{t("lessons.lateChangeWarning")}</p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={cancelMutation.isPending || deleteMutation.isPending}
          onClick={() => {
            if (
              window.confirm(t(isAvailable ? "lessons.deleteSlotConfirm" : "lessons.cancelConfirm"))
            ) {
              if (isAvailable) deleteMutation.mutate(lesson._id);
              else cancelMutation.mutate({ lessonId: lesson._id });
            }
          }}
        >
          {t(isAvailable ? "lessons.deleteSlot" : "lessons.cancel")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => setShowReschedule((value) => !value)}
        >
          {t(isAvailable ? "lessons.moveSlot" : "lessons.reschedule")}
        </Button>
      </div>
      {showReschedule && isTeacher ? (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            const date = new Date(newStartTime);
            if (Number.isNaN(date.getTime()) || date.getTime() <= Date.now()) {
              setTimeError(true);
              return;
            }
            setTimeError(false);
            updateTimeMutation.mutate(
              { lessonId: lesson._id, startTime: date.toISOString() },
              { onSuccess: () => setShowReschedule(false) },
            );
          }}
        >
          <span className="block text-xs text-slate-300">{t("lessons.newDateTime")}</span>
          <DualDateTimePicker
            id={`lesson-move-${lesson._id}`}
            value={newStartTime}
            onChange={setNewStartTime}
          />
          {timeError ? (
            <p role="alert" className="text-xs text-red-400">
              {t("lessons.futureTimeRequired")}
            </p>
          ) : null}
          <Button type="submit" size="sm" disabled={updateTimeMutation.isPending}>
            {t("lessons.confirmReschedule")}
          </Button>
        </form>
      ) : null}
      {showReschedule && !isTeacher ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!targetLessonId) return;
            rescheduleMutation.mutate(
              { lessonId: lesson._id, targetLessonId },
              { onSuccess: () => setShowReschedule(false) },
            );
          }}
        >
          <label className="space-y-1 text-xs">
            <span>{t("lessons.newTime")}</span>
            <select
              className="flex h-10 min-w-64 rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm"
              value={targetLessonId}
              onChange={(event) => setTargetLessonId(event.target.value)}
              required
            >
              <option value="">{t("lessons.chooseSlot")}</option>
              {(availableQuery.data ?? []).map((slot) => (
                <option key={slot._id} value={slot._id}>
                  {slot.subject} · {formatLessonDateTime(slot.startTime, i18n.language)}
                </option>
              ))}
            </select>
          </label>
          <Button
            type="submit"
            size="sm"
            disabled={rescheduleMutation.isPending || availableQuery.isPending}
          >
            {t("lessons.confirmReschedule")}
          </Button>
          {availableQuery.isSuccess && availableQuery.data.length === 0 ? (
            <p className="text-xs text-amber-300">{t("lessons.noAlternativeSlots")}</p>
          ) : null}
        </form>
      ) : null}
      {cancelMutation.isError ||
      deleteMutation.isError ||
      rescheduleMutation.isError ||
      updateTimeMutation.isError ? (
        <p role="alert" className="text-xs text-red-400">
          {t("lessons.changeFailed")}
        </p>
      ) : null}
    </div>
  );
}
