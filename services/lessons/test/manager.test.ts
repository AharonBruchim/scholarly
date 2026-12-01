import assert from 'node:assert/strict';
import test from 'node:test';
import { UsersRoles } from '@scholarly/shared';
import { LessonChargeStatus, LessonStatus } from '../src/express/lessons/interface';
import { LessonManager } from '../src/express/lessons/manager';
import { LessonModel } from '../src/express/lessons/model';
import { ReminderJobModel } from '../src/express/lessons/reminder-model';
import { LessonUserModel } from '../src/express/lessons/user-model';

const lessonId = '507f1f77bcf86cd799439011';
const teacherId = '507f1f77bcf86cd799439012';
const studentId = '507f1f77bcf86cd799439013';
const otherTeacherId = '507f1f77bcf86cd799439014';
const teacher = { sub: teacherId, role: UsersRoles.TEACHER };
const student = { sub: studentId, role: UsersRoles.STUDENT };

function futureDate(hours: number): Date {
    return new Date(Date.now() + hours * 60 * 60 * 1000);
}

function lessonFixture(status: LessonStatus, startTime = futureDate(48)) {
    return {
        _id: lessonId,
        teacherId,
        studentId: status === LessonStatus.AVAILABLE ? undefined : studentId,
        status,
        startTime,
        endTime: new Date(startTime.getTime() + 60 * 60 * 1000),
        durationMinutes: 60,
        subject: 'Math',
        price: 100,
        chargeStatus: LessonChargeStatus.NONE,
        set(values: Record<string, unknown>) {
            Object.assign(this, values);
        },
        async save() {
            return this;
        },
        toObject() {
            return { ...this };
        },
    };
}

test('teacher can move an open slot and its end time follows the duration', async (t) => {
    const lesson = lessonFixture(LessonStatus.AVAILABLE);
    const nextStart = futureDate(72);
    let collisionQuery: Record<string, unknown> | undefined;
    t.mock.method(LessonModel, 'findById', async () => lesson);
    t.mock.method(LessonModel, 'exists', async (query: Record<string, unknown>) => {
        collisionQuery = query;
        return null;
    });

    const result = await LessonManager.updateOne(lessonId, { startTime: nextStart }, teacher);

    assert.equal(result.startTime.getTime(), nextStart.getTime());
    assert.equal(result.endTime.getTime(), nextStart.getTime() + 60 * 60 * 1000);
    assert.deepEqual(collisionQuery?._id, { $ne: lessonId });
});

test('teacher cannot move a lesson into an occupied time', async (t) => {
    const lesson = lessonFixture(LessonStatus.AVAILABLE);
    const originalStart = lesson.startTime.getTime();
    t.mock.method(LessonModel, 'findById', async () => lesson);
    t.mock.method(LessonModel, 'exists', async () => ({ _id: 'occupied' }));

    await assert.rejects(LessonManager.updateOne(lessonId, { startTime: futureDate(72) }, teacher), {
        code: 'CONFLICT',
    });
    assert.equal(lesson.startTime.getTime(), originalStart);
});

test('student and another teacher cannot change the lesson time', async (t) => {
    const lesson = lessonFixture(LessonStatus.SCHEDULED);
    t.mock.method(LessonModel, 'findById', async () => lesson);

    await assert.rejects(LessonManager.updateOne(lessonId, { startTime: futureDate(72) }, student), {
        code: 'FORBIDDEN',
    });
    await assert.rejects(LessonManager.updateOne(lessonId, { startTime: futureDate(72) }, { sub: otherTeacherId, role: UsersRoles.TEACHER }), {
        code: 'FORBIDDEN',
    });
});

test('teacher time change recreates scheduled lesson reminders', async (t) => {
    const lesson = lessonFixture(LessonStatus.SCHEDULED);
    lesson.meetingUrl = 'https://example.com/meeting';
    const nextStart = futureDate(72);
    let jobs: Array<{ dueAt: Date; kind: string }> = [];
    t.mock.method(LessonModel, 'findById', async () => lesson);
    t.mock.method(LessonModel, 'exists', async () => null);
    t.mock.method(LessonUserModel, 'findById', () => ({
        lean: async () => ({ teacherPreferences: { timezone: 'Asia/Jerusalem', reminderChannels: [] } }),
    }));
    t.mock.method(ReminderJobModel, 'find', () => ({ select: () => ({ lean: async () => [] }) }));
    t.mock.method(ReminderJobModel, 'deleteMany', async () => ({}));
    t.mock.method(ReminderJobModel, 'insertMany', async (input: typeof jobs) => {
        jobs = input;
        return input;
    });

    await LessonManager.updateOne(lessonId, { startTime: nextStart }, teacher);

    assert.equal(jobs.length, 2);
    assert.deepEqual(jobs.map((job) => job.kind).sort(), ['thirty_hours', 'thirty_minutes']);
    assert.ok(jobs.some((job) => job.dueAt.getTime() === nextStart.getTime() - 30 * 60 * 60 * 1000));
    assert.ok(jobs.some((job) => job.dueAt.getTime() === nextStart.getTime() - 30 * 60 * 1000));
});

test('teacher cancellation never charges the student or reopens the slot', async (t) => {
    const lesson = lessonFixture(LessonStatus.SCHEDULED, futureDate(2));
    let reopened = false;
    t.mock.method(LessonModel, 'findById', async () => lesson);
    t.mock.method(LessonModel, 'create', async () => {
        reopened = true;
        return {};
    });
    t.mock.method(ReminderJobModel, 'find', () => ({ select: () => ({ lean: async () => [] }) }));
    t.mock.method(ReminderJobModel, 'updateMany', async () => ({}));

    const result = await LessonManager.cancel(lessonId, teacher);

    assert.equal(result.status, LessonStatus.CANCELLED);
    assert.equal(result.chargeStatus, LessonChargeStatus.NONE);
    assert.equal(reopened, false);
});

test('late student cancellation is charged and releases an open slot', async (t) => {
    const lesson = lessonFixture(LessonStatus.SCHEDULED, futureDate(2));
    let replacement: Record<string, unknown> | undefined;
    t.mock.method(LessonModel, 'findById', async () => lesson);
    t.mock.method(LessonModel, 'create', async (input: Record<string, unknown>) => {
        replacement = input;
        return input;
    });
    t.mock.method(ReminderJobModel, 'find', () => ({ select: () => ({ lean: async () => [] }) }));
    t.mock.method(ReminderJobModel, 'updateMany', async () => ({}));

    const result = await LessonManager.cancel(lessonId, student);

    assert.equal(result.status, LessonStatus.CANCELLED);
    assert.equal(result.chargeStatus, LessonChargeStatus.FULL);
    assert.equal(replacement?.status, LessonStatus.AVAILABLE);
    assert.equal(replacement?.studentId, undefined);
});

test('only the owning teacher can delete an available slot', async (t) => {
    const lesson = lessonFixture(LessonStatus.AVAILABLE);
    let filter: Record<string, unknown> | undefined;
    t.mock.method(LessonModel, 'findOneAndDelete', async (query: Record<string, unknown>) => {
        filter = query;
        return lesson;
    });

    await LessonManager.deleteAvailable(lessonId, teacher);
    assert.equal(filter?._id, lessonId);
    assert.equal(filter?.teacherId, teacherId);
    assert.equal(filter?.status, LessonStatus.AVAILABLE);
    assert.deepEqual(filter?.studentId, { $exists: false });
    await assert.rejects(LessonManager.deleteAvailable(lessonId, student), { code: 'FORBIDDEN' });
});

test('booked lessons cannot be deleted as open slots', async (t) => {
    t.mock.method(LessonModel, 'findOneAndDelete', async () => null);

    await assert.rejects(LessonManager.deleteAvailable(lessonId, teacher), { code: 'CONFLICT' });
});
