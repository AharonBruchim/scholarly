import assert from 'node:assert/strict';
import test from 'node:test';
import { UsersRoles } from '@scholarly/shared';
import { LessonChargeStatus, LessonStatus } from '../src/express/lessons/interface';
import { LessonManager } from '../src/express/lessons/manager';
import { LessonModel } from '../src/express/lessons/model';
import { ReminderJobModel } from '../src/express/lessons/reminder-model';
import { LessonUserModel } from '../src/express/lessons/user-model';

const oldLessonId = '507f1f77bcf86cd799439011';
const slotId = '507f1f77bcf86cd799439012';
const teacherId = '507f1f77bcf86cd799439013';
const studentId = '507f1f77bcf86cd799439014';
const otherTeacherId = '507f1f77bcf86cd799439015';
const student = { sub: studentId, role: UsersRoles.STUDENT };
const teacher = { sub: teacherId, role: UsersRoles.TEACHER };

function fixture(id: string, status: LessonStatus, hoursFromNow: number) {
    const startTime = new Date(Date.now() + hoursFromNow * 60 * 60 * 1000);
    return {
        _id: id,
        teacherId,
        studentId: status === LessonStatus.AVAILABLE ? undefined : studentId,
        status,
        startTime,
        endTime: new Date(startTime.getTime() + 60 * 60 * 1000),
        subject: 'Math',
        durationMinutes: 60,
        price: 100,
        meetingUrl: 'https://example.com/lesson',
        chargeStatus: LessonChargeStatus.NONE,
        async save() {
            return this;
        },
        toObject() {
            return { ...this };
        },
    };
}

test('only a student can book an open slot', async () => {
    await assert.rejects(LessonManager.book(slotId, teacher), { code: 'FORBIDDEN' });
});

test('an unavailable or past slot cannot be booked', async (t) => {
    let filter: Record<string, unknown> | undefined;
    t.mock.method(LessonModel, 'findOne', async (query: Record<string, unknown>) => {
        filter = query;
        return null;
    });

    await assert.rejects(LessonManager.book(slotId, student), { code: 'CONFLICT' });
    assert.ok(filter);
    assert.ok((filter.startTime as { $gt: Date }).$gt instanceof Date);
});

test('student cannot book a time that overlaps another scheduled lesson', async (t) => {
    const slot = fixture(slotId, LessonStatus.AVAILABLE, 48);
    let claimed = false;
    t.mock.method(LessonModel, 'findOne', async () => slot);
    t.mock.method(LessonModel, 'exists', async () => ({ _id: oldLessonId }));
    t.mock.method(LessonModel, 'findOneAndUpdate', async () => {
        claimed = true;
        return null;
    });

    await assert.rejects(LessonManager.book(slotId, student), { code: 'CONFLICT' });
    assert.equal(claimed, false);
});

test('atomic claim rejects a slot taken between lookup and booking', async (t) => {
    const slot = fixture(slotId, LessonStatus.AVAILABLE, 48);
    let claimFilter: Record<string, unknown> | undefined;
    t.mock.method(LessonModel, 'findOne', async () => slot);
    t.mock.method(LessonModel, 'exists', async () => null);
    t.mock.method(LessonModel, 'findOneAndUpdate', async (filter: Record<string, unknown>) => {
        claimFilter = filter;
        return null;
    });

    await assert.rejects(LessonManager.book(slotId, student), { code: 'CONFLICT' });
    assert.ok(claimFilter);
    assert.equal(claimFilter?.status, LessonStatus.AVAILABLE);
    assert.deepEqual(claimFilter?.studentId, { $exists: false });
    assert.ok((claimFilter.startTime as { $gt: Date }).$gt instanceof Date);
});

test('booking schedules two reminders and does not expose the meeting link to the student', async (t) => {
    const slot = fixture(slotId, LessonStatus.AVAILABLE, 48);
    const booked = fixture(slotId, LessonStatus.SCHEDULED, 48);
    let jobs: Array<{ kind: string; studentId: string }> = [];
    t.mock.method(LessonModel, 'findOne', async () => slot);
    t.mock.method(LessonModel, 'exists', async () => null);
    t.mock.method(LessonModel, 'findOneAndUpdate', async () => booked);
    t.mock.method(LessonUserModel, 'findById', () => ({ lean: async () => ({ teacherPreferences: { reminderChannels: [] } }) }));
    t.mock.method(ReminderJobModel, 'insertMany', async (input: typeof jobs) => {
        jobs = input;
        return input;
    });

    const result = await LessonManager.book(slotId, student);

    assert.equal(result.status, LessonStatus.SCHEDULED);
    assert.equal(result.meetingUrl, undefined);
    assert.deepEqual(jobs.map((job) => job.kind).sort(), ['thirty_hours', 'thirty_minutes']);
    assert.ok(jobs.every((job) => job.studentId === studentId));
});

test('booking rolls back the slot if reminder creation fails', async (t) => {
    const slot = fixture(slotId, LessonStatus.AVAILABLE, 48);
    const booked = fixture(slotId, LessonStatus.SCHEDULED, 48);
    let rollback: Record<string, unknown> | undefined;
    t.mock.method(LessonModel, 'findOne', async () => slot);
    t.mock.method(LessonModel, 'exists', async () => null);
    t.mock.method(LessonModel, 'findOneAndUpdate', async () => booked);
    t.mock.method(LessonUserModel, 'findById', () => ({ lean: async () => ({ teacherPreferences: { reminderChannels: [] } }) }));
    t.mock.method(ReminderJobModel, 'insertMany', async () => {
        throw new Error('reminder storage failed');
    });
    t.mock.method(LessonModel, 'updateOne', async (_filter: unknown, update: Record<string, unknown>) => {
        rollback = update;
        return {};
    });

    await assert.rejects(LessonManager.book(slotId, student), /reminder storage failed/);
    assert.deepEqual(rollback?.$unset, { studentId: 1 });
    assert.deepEqual(rollback?.$set, { status: LessonStatus.AVAILABLE });
});

test('student cannot reschedule another student’s lesson', async (t) => {
    const oldLesson = fixture(oldLessonId, LessonStatus.SCHEDULED, 48);
    t.mock.method(LessonModel, 'findById', async () => oldLesson);

    await assert.rejects(LessonManager.reschedule(oldLessonId, slotId, { sub: '507f1f77bcf86cd799439016', role: UsersRoles.STUDENT }), {
        code: 'FORBIDDEN',
    });
});

test('replacement slot must belong to the same teacher', async (t) => {
    const oldLesson = fixture(oldLessonId, LessonStatus.SCHEDULED, 48);
    const target = fixture(slotId, LessonStatus.AVAILABLE, 72);
    target.teacherId = otherTeacherId;
    t.mock.method(LessonModel, 'findById', async (id: string) => (id === oldLessonId ? oldLesson : target));

    await assert.rejects(LessonManager.reschedule(oldLessonId, slotId, student), { code: 'CONFLICT' });
});

test('student rescheduling links both lessons and releases the old time', async (t) => {
    const oldLesson = fixture(oldLessonId, LessonStatus.SCHEDULED, 48);
    const target = fixture(slotId, LessonStatus.AVAILABLE, 72);
    const booked = fixture(slotId, LessonStatus.SCHEDULED, 72);
    let replacement: Record<string, unknown> | undefined;
    t.mock.method(LessonModel, 'findById', async (id: string) => (id === oldLessonId ? oldLesson : target));
    t.mock.method(LessonModel, 'findOne', async () => target);
    t.mock.method(LessonModel, 'exists', async () => null);
    t.mock.method(LessonModel, 'findOneAndUpdate', async () => booked);
    t.mock.method(LessonModel, 'create', async (input: Record<string, unknown>) => {
        replacement = input;
        return input;
    });
    t.mock.method(LessonUserModel, 'findById', () => ({ lean: async () => ({ teacherPreferences: { reminderChannels: [] } }) }));
    t.mock.method(ReminderJobModel, 'insertMany', async () => []);
    t.mock.method(ReminderJobModel, 'find', () => ({ select: () => ({ lean: async () => [] }) }));
    t.mock.method(ReminderJobModel, 'updateMany', async () => ({}));

    const result = await LessonManager.reschedule(oldLessonId, slotId, student);

    assert.equal(result.cancelledLesson.status, LessonStatus.CANCELLED);
    assert.equal(result.newLesson.status, LessonStatus.SCHEDULED);
    assert.equal(result.cancelledLesson.rescheduledToLessonId, slotId);
    assert.equal(result.newLesson.rescheduledFromLessonId, oldLessonId);
    assert.equal(result.newLesson.meetingUrl, undefined);
    assert.ok(replacement);
    assert.equal(replacement?.status, LessonStatus.AVAILABLE);
    assert.equal((replacement.startTime as Date).getTime(), oldLesson.startTime.getTime());
});
