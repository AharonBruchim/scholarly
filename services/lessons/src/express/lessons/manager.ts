import { randomUUID } from 'node:crypto';
import { MongoCollections, UsersRoles } from '@scholarly/shared';
import type { AuthenticatedUser } from '@scholarly/utils';
import { ConflictError, ForbiddenError, NotFoundError, ServiceError } from '@scholarly/utils';
import type { FilterQuery } from 'mongoose';
import mongoose from 'mongoose';
import { createGoogleCalendarMeeting, deleteGoogleCalendarEvent, updateGoogleCalendarEvent } from './google-calendar';
import {
    type CreateLessonInput,
    type CreateLessonSeriesInput,
    type ILessonUpdate,
    LessonChargeStatus,
    type LessonDocument,
    LessonStatus,
    type ListLessonsQuery,
} from './interface';
import { LessonModel } from './model';
import { ReminderJobModel, ReminderJobStatus, ReminderKind } from './reminder-model';
import { isLateCancellation, seriesStartTimes } from './rules';
import { LessonUserModel } from './user-model';

const DEFAULT_MEETING_LINK_BASE_URL = 'https://meet.jit.si';

function assertSupportedRole(actor: AuthenticatedUser): void {
    if (actor.role !== UsersRoles.STUDENT && actor.role !== UsersRoles.TEACHER) throw new ForbiddenError();
}

function assertParticipant(lesson: LessonDocument, actor: AuthenticatedUser): void {
    assertSupportedRole(actor);
    const allowed = actor.role === UsersRoles.STUDENT ? lesson.studentId === actor.sub : lesson.teacherId === actor.sub;
    if (!allowed) throw new ForbiddenError();
}

async function getLessonOrThrow(id: string): Promise<LessonDocument> {
    const lesson = await LessonModel.findById(id);
    if (!lesson) throw new NotFoundError('Lesson not found');
    return lesson;
}

function visibleLesson(lesson: LessonDocument, actor: AuthenticatedUser) {
    if (actor.role === UsersRoles.TEACHER) return lesson;
    const output = lesson.toObject();
    Reflect.deleteProperty(output, 'meetingUrl');
    Reflect.deleteProperty(output, 'calendarSyncError');
    return output;
}

function meetingLinkBaseUrl(): string {
    return (process.env.MEETING_LINK_BASE_URL ?? DEFAULT_MEETING_LINK_BASE_URL).replace(/\/+$/, '');
}

function generateMeetingUrl(): string {
    return `${meetingLinkBaseUrl()}/scholarly-${randomUUID()}`;
}

function isGeneratedMeetingUrl(meetingUrl?: string): boolean {
    return Boolean(meetingUrl?.startsWith(`${meetingLinkBaseUrl()}/scholarly-`));
}

async function resolveTerms(input: CreateLessonInput) {
    const [student, teacher] = await Promise.all([
        input.studentId ? LessonUserModel.findById(input.studentId).lean() : null,
        LessonUserModel.findById(input.teacherId).lean(),
    ]);
    if (input.studentId && (!student || student.role !== UsersRoles.STUDENT)) {
        throw new ServiceError('Invalid student', 400, 'INVALID_STUDENT');
    }
    if (!teacher || teacher.role !== UsersRoles.TEACHER) {
        throw new ServiceError('Invalid teacher', 400, 'INVALID_TEACHER');
    }
    if (!teacher.teacherPreferences) {
        if (input.durationMinutes === undefined || input.price === undefined) {
            throw new ConflictError('Teacher must complete lesson settings or provide a lesson duration and price');
        }
        return {
            durationMinutes: input.durationMinutes,
            price: input.price,
            reminderChannels: [],
            timezone: 'Asia/Jerusalem',
        };
    }
    const subjectSetting = teacher.teacherPreferences.subjectSettings.find(
        (item) => item.subject.localeCompare(input.subject, undefined, { sensitivity: 'base' }) === 0,
    );
    return {
        durationMinutes: input.durationMinutes ?? subjectSetting?.durationMinutes ?? teacher.teacherPreferences.defaultLessonDurationMinutes,
        price: input.price ?? subjectSetting?.price ?? teacher.teacherPreferences.defaultLessonPrice,
        reminderChannels: teacher.teacherPreferences.reminderChannels,
        timezone: teacher.teacherPreferences.timezone,
    };
}

async function assertNoCollision(studentId: string | undefined, teacherId: string, startTime: Date, endTime: Date, excludeId?: string) {
    const participantFilters: Array<Record<string, string>> = [{ teacherId }];
    if (studentId) participantFilters.push({ studentId });
    const collision = await LessonModel.exists({
        ...(excludeId ? { _id: { $ne: excludeId } } : {}),
        status: { $in: [LessonStatus.AVAILABLE, LessonStatus.SCHEDULED] },
        startTime: { $lt: endTime },
        endTime: { $gt: startTime },
        $or: participantFilters,
    });
    if (collision) throw new ConflictError('The teacher or student already has a lesson during this time');
}

async function cancelQueuedReminderDeliveries(lesson: LessonDocument): Promise<void> {
    const jobs = await ReminderJobModel.find({ lessonId: lesson._id.toString() }).select('_id').lean();
    if (jobs.length > 0) {
        await mongoose.connection.collection(MongoCollections.BILLING_DELIVERY_OUTBOX).updateMany(
            {
                sourceType: 'lesson_reminder',
                sourceId: { $in: jobs.map((job) => job._id.toString()) },
                status: { $nin: ['sent', 'cancelled'] },
            },
            { $set: { status: 'cancelled' } },
        );
    }
}

async function refreshReminderJobs(lesson: LessonDocument, channels: Array<'email' | 'whatsapp'>): Promise<void> {
    await cancelQueuedReminderDeliveries(lesson);
    await ReminderJobModel.deleteMany({ lessonId: lesson._id.toString() });
    await createReminderJobs(lesson, channels);
}

async function assertStudentFree(studentId: string, startTime: Date, endTime: Date, excludeId?: string) {
    const collision = await LessonModel.exists({
        _id: excludeId ? { $ne: excludeId } : undefined,
        studentId,
        status: LessonStatus.SCHEDULED,
        startTime: { $lt: endTime },
        endTime: { $gt: startTime },
    });
    if (collision) throw new ConflictError('The student already has a lesson during this time');
}

async function createReminderJobs(lesson: LessonDocument, channels: Array<'email' | 'whatsapp'>): Promise<void> {
    if (!lesson.studentId) return;
    const reminderChannels = channels.length > 0 ? channels : ['email'];
    const now = Date.now();
    await ReminderJobModel.insertMany([
        {
            lessonId: lesson._id.toString(),
            teacherId: lesson.teacherId,
            studentId: lesson.studentId,
            kind: ReminderKind.THIRTY_HOURS,
            dueAt: new Date(Math.max(now, lesson.startTime.getTime() - 30 * 60 * 60 * 1000)),
            channels: reminderChannels,
        },
        {
            lessonId: lesson._id.toString(),
            teacherId: lesson.teacherId,
            studentId: lesson.studentId,
            kind: ReminderKind.THIRTY_MINUTES,
            dueAt: new Date(Math.max(now, lesson.startTime.getTime() - 30 * 60 * 1000)),
            channels: reminderChannels,
        },
    ]);
}

async function buildLesson(input: CreateLessonInput) {
    const terms = await resolveTerms(input);
    const endTime = new Date(input.startTime.getTime() + terms.durationMinutes * 60 * 1000);
    return { terms, endTime };
}

async function attachGoogleCalendarMeeting(lesson: LessonDocument, timezone: string): Promise<void> {
    if (!lesson.studentId || lesson.calendarEventId) return;
    if (lesson.meetingUrl && !isGeneratedMeetingUrl(lesson.meetingUrl)) return;
    const [teacher, student] = await Promise.all([
        LessonUserModel.findById(lesson.teacherId).lean(),
        LessonUserModel.findById(lesson.studentId).lean(),
    ]);
    if (!teacher || !student) return;
    const event = await createGoogleCalendarMeeting({ lesson, teacher, student, timezone });
    if (event.ok) {
        lesson.calendarEventId = event.eventId;
        lesson.calendarSyncError = undefined;
        if (event.meetingUrl) lesson.meetingUrl = event.meetingUrl;
    } else {
        lesson.calendarSyncError = event.errorCode;
    }
    await lesson.save();
}

async function createOneForTeacher(input: CreateLessonInput, actor: AuthenticatedUser): Promise<LessonDocument> {
    if (actor.role !== UsersRoles.TEACHER || input.teacherId !== actor.sub) throw new ForbiddenError();
    if (input.startTime.getTime() <= Date.now()) throw new ServiceError('Lesson must start in the future', 400, 'LESSON_START_IN_PAST');
    const { terms, endTime } = await buildLesson(input);
    await assertNoCollision(input.studentId, input.teacherId, input.startTime, endTime);
    const lesson = await LessonModel.create({
        ...input,
        meetingUrl: input.meetingUrl ?? generateMeetingUrl(),
        endTime,
        durationMinutes: terms.durationMinutes,
        price: terms.price,
        status: input.studentId ? LessonStatus.SCHEDULED : LessonStatus.AVAILABLE,
        chargeStatus: LessonChargeStatus.NONE,
    });
    try {
        await attachGoogleCalendarMeeting(lesson, terms.timezone);
        await createReminderJobs(lesson, terms.reminderChannels);
    } catch (error) {
        await deleteGoogleCalendarEvent(lesson.teacherId, lesson.calendarEventId);
        await LessonModel.deleteOne({ _id: lesson._id });
        throw error;
    }
    return lesson;
}

async function bookAvailableSlot(slotId: string, studentId: string, excludeLessonId?: string): Promise<LessonDocument> {
    const now = new Date();
    const slot = await LessonModel.findOne({ _id: slotId, status: LessonStatus.AVAILABLE, studentId: { $exists: false }, startTime: { $gt: now } });
    if (!slot) throw new ConflictError('This lesson slot is no longer available');
    await assertStudentFree(studentId, slot.startTime, slot.endTime, excludeLessonId);
    const booked = await LessonModel.findOneAndUpdate(
        { _id: slotId, status: LessonStatus.AVAILABLE, studentId: { $exists: false }, startTime: { $gt: new Date() } },
        { $set: { studentId, status: LessonStatus.SCHEDULED } },
        { new: true },
    );
    if (!booked) throw new ConflictError('This lesson slot is no longer available');

    const teacher = await LessonUserModel.findById(booked.teacherId).lean();
    try {
        await attachGoogleCalendarMeeting(booked, teacher?.teacherPreferences?.timezone ?? 'Asia/Jerusalem');
        await createReminderJobs(booked, teacher?.teacherPreferences?.reminderChannels ?? []);
    } catch (error) {
        await deleteGoogleCalendarEvent(booked.teacherId, booked.calendarEventId);
        await LessonModel.updateOne({ _id: booked._id }, { $unset: { studentId: 1 }, $set: { status: LessonStatus.AVAILABLE } });
        throw error;
    }
    return booked;
}

function scopedQuery(filters: ListLessonsQuery, actor: AuthenticatedUser): FilterQuery<LessonDocument> {
    assertSupportedRole(actor);
    const query: FilterQuery<LessonDocument> = {};
    const startTime: Record<string, Date> = {};
    if (actor.role === UsersRoles.STUDENT && filters.available === 'true') {
        if (!filters.teacherId) throw new ServiceError('teacherId is required for available lessons', 400);
        query.teacherId = filters.teacherId;
        query.status = LessonStatus.AVAILABLE;
        query.studentId = { $exists: false };
        startTime.$gt = new Date();
    } else if (actor.role === UsersRoles.STUDENT) {
        if (filters.studentId && filters.studentId !== actor.sub) throw new ForbiddenError();
        query.studentId = actor.sub;
        if (filters.teacherId) query.teacherId = filters.teacherId;
    } else {
        if (filters.teacherId && filters.teacherId !== actor.sub) throw new ForbiddenError();
        query.teacherId = actor.sub;
        if (filters.studentId) query.studentId = filters.studentId;
        if (filters.status) query.status = filters.status;
    }
    if (filters.fromDate || filters.toDate) {
        if (filters.fromDate) startTime.$gte = new Date(filters.fromDate);
        if (filters.toDate) startTime.$lte = new Date(filters.toDate);
    }
    if (Object.keys(startTime).length > 0) query.startTime = startTime;
    return query;
}

async function releaseReplacementSlot(lesson: LessonDocument): Promise<void> {
    await LessonModel.create({
        teacherId: lesson.teacherId,
        startTime: lesson.startTime,
        endTime: lesson.endTime,
        subject: lesson.subject,
        meetingUrl: generateMeetingUrl(),
        price: lesson.price,
        durationMinutes: lesson.durationMinutes,
        notes: lesson.notes,
        status: LessonStatus.AVAILABLE,
        chargeStatus: LessonChargeStatus.NONE,
    });
}

async function cancelLesson(lesson: LessonDocument, actor: AuthenticatedUser, reason?: string, reopen = true): Promise<LessonDocument> {
    assertParticipant(lesson, actor);
    if (lesson.status !== LessonStatus.SCHEDULED) throw new ConflictError('Only a scheduled lesson can be cancelled');
    const cancelledAt = new Date();
    const isLate = actor.role === UsersRoles.STUDENT && isLateCancellation(lesson.startTime, cancelledAt);
    lesson.status = LessonStatus.CANCELLED;
    lesson.chargeStatus = isLate ? LessonChargeStatus.FULL : LessonChargeStatus.NONE;
    lesson.cancelledAt = cancelledAt;
    lesson.cancelledBy = actor.sub;
    lesson.cancellationReason = reason;
    await lesson.save();
    await cancelQueuedReminderDeliveries(lesson);
    await deleteGoogleCalendarEvent(lesson.teacherId, lesson.calendarEventId);
    await ReminderJobModel.updateMany(
        { lessonId: lesson._id.toString(), status: { $in: [ReminderJobStatus.PENDING, ReminderJobStatus.PROCESSING] } },
        { $set: { status: ReminderJobStatus.CANCELLED } },
    );
    if (reopen) await releaseReplacementSlot(lesson);
    return lesson;
}

export const LessonManager = {
    createOne: createOneForTeacher,

    createSeries: async (series: CreateLessonSeriesInput, actor: AuthenticatedUser): Promise<LessonDocument[]> => {
        if (actor.role !== UsersRoles.TEACHER || series.teacherId !== actor.sub) throw new ForbiddenError();
        const { recurrence: _recurrence, meetingUrl: _meetingUrl, ...base } = series;
        const { timezone } = await resolveTerms(series);
        const starts = seriesStartTimes(series, timezone);
        const created: LessonDocument[] = [];
        try {
            for (const startTime of starts) created.push(await createOneForTeacher({ ...base, startTime }, actor));
            return created;
        } catch (error) {
            const ids = created.map((lesson) => lesson._id);
            await Promise.all([LessonModel.deleteMany({ _id: { $in: ids } }), ReminderJobModel.deleteMany({ lessonId: { $in: ids.map(String) } })]);
            throw error;
        }
    },

    getById: async (id: string, actor: AuthenticatedUser): Promise<LessonDocument> => {
        const lesson = await getLessonOrThrow(id);
        assertParticipant(lesson, actor);
        return visibleLesson(lesson, actor) as LessonDocument;
    },

    updateOne: async (id: string, update: ILessonUpdate, actor: AuthenticatedUser): Promise<LessonDocument> => {
        const lesson = await getLessonOrThrow(id);
        if (actor.role !== UsersRoles.TEACHER || lesson.teacherId !== actor.sub) throw new ForbiddenError();
        if (lesson.status === LessonStatus.CANCELLED) throw new ConflictError('A cancelled lesson cannot be updated');
        if (update.startTime) {
            if (update.status) throw new ConflictError('Lesson time and status must be updated separately');
            if (lesson.status !== LessonStatus.AVAILABLE && lesson.status !== LessonStatus.SCHEDULED)
                throw new ConflictError('Only an upcoming lesson can be rescheduled');
            if (lesson.startTime.getTime() <= Date.now() || update.startTime.getTime() <= Date.now())
                throw new ServiceError('Lesson must start in the future', 400, 'LESSON_START_IN_PAST');
            const endTime = new Date(update.startTime.getTime() + lesson.durationMinutes * 60 * 1000);
            await assertNoCollision(lesson.studentId, lesson.teacherId, update.startTime, endTime, lesson._id.toString());
            lesson.endTime = endTime;
        }
        lesson.set(update);
        await lesson.save();
        if (update.startTime && lesson.status === LessonStatus.SCHEDULED) {
            const teacher = await LessonUserModel.findById(lesson.teacherId).lean();
            const timezone = teacher?.teacherPreferences?.timezone ?? 'Asia/Jerusalem';
            lesson.calendarSyncError = await updateGoogleCalendarEvent(lesson, timezone);
            if (!lesson.calendarEventId) await attachGoogleCalendarMeeting(lesson, timezone);
            await lesson.save();
            await refreshReminderJobs(lesson, teacher?.teacherPreferences?.reminderChannels ?? []);
        }
        return lesson;
    },

    deleteAvailable: async (id: string, actor: AuthenticatedUser): Promise<void> => {
        if (actor.role !== UsersRoles.TEACHER) throw new ForbiddenError();
        const deleted = await LessonModel.findOneAndDelete({
            _id: id,
            teacherId: actor.sub,
            status: LessonStatus.AVAILABLE,
            studentId: { $exists: false },
        });
        if (!deleted) throw new ConflictError('Only an unbooked lesson slot can be deleted');
    },

    getAll: async (filters: ListLessonsQuery, actor: AuthenticatedUser) => {
        const lessons = await LessonModel.find(scopedQuery(filters, actor)).sort({ startTime: 1 });
        return lessons.map((lesson) => visibleLesson(lesson, actor));
    },

    book: async (id: string, actor: AuthenticatedUser) => {
        if (actor.role !== UsersRoles.STUDENT) throw new ForbiddenError();
        return visibleLesson(await bookAvailableSlot(id, actor.sub), actor);
    },

    cancel: async (id: string, actor: AuthenticatedUser, reason?: string) =>
        visibleLesson(await cancelLesson(await getLessonOrThrow(id), actor, reason, actor.role === UsersRoles.STUDENT), actor),

    reschedule: async (id: string, targetLessonId: string, actor: AuthenticatedUser, reason?: string) => {
        const oldLesson = await getLessonOrThrow(id);
        assertParticipant(oldLesson, actor);
        if (!oldLesson.studentId || oldLesson.status !== LessonStatus.SCHEDULED)
            throw new ConflictError('Only a scheduled lesson can be rescheduled');
        const target = await getLessonOrThrow(targetLessonId);
        if (target.teacherId !== oldLesson.teacherId || target.status !== LessonStatus.AVAILABLE) {
            throw new ConflictError('The new lesson must be an available slot with the same teacher');
        }
        const booked = await bookAvailableSlot(targetLessonId, oldLesson.studentId, oldLesson._id.toString());
        try {
            await cancelLesson(oldLesson, actor, reason ?? 'rescheduled');
        } catch (error) {
            await LessonModel.updateOne({ _id: booked._id }, { $unset: { studentId: 1 }, $set: { status: LessonStatus.AVAILABLE } });
            await ReminderJobModel.deleteMany({ lessonId: booked._id.toString() });
            throw error;
        }
        oldLesson.rescheduledToLessonId = booked._id.toString();
        booked.rescheduledFromLessonId = oldLesson._id.toString();
        await Promise.all([oldLesson.save(), booked.save()]);
        return { cancelledLesson: visibleLesson(oldLesson, actor), newLesson: visibleLesson(booked, actor) };
    },
};
