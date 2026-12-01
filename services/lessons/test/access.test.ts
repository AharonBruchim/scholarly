import assert from 'node:assert/strict';
import test from 'node:test';
import { UsersRoles } from '@scholarly/shared';
import { LessonStatus } from '../src/express/lessons/interface';
import { LessonManager } from '../src/express/lessons/manager';
import { LessonModel } from '../src/express/lessons/model';

const lessonId = '507f1f77bcf86cd799439011';
const teacherId = '507f1f77bcf86cd799439012';
const studentId = '507f1f77bcf86cd799439013';
const otherId = '507f1f77bcf86cd799439014';
const student = { sub: studentId, role: UsersRoles.STUDENT };
const teacher = { sub: teacherId, role: UsersRoles.TEACHER };

function lesson() {
    return {
        _id: lessonId,
        teacherId,
        studentId,
        status: LessonStatus.SCHEDULED,
        startTime: new Date('2027-01-10T10:00:00.000Z'),
        meetingUrl: 'https://meet.jit.si/private-room',
        calendarSyncError: 'temporary-error',
        toObject() {
            return { ...this };
        },
    };
}

test('student sees their lesson without the meeting link or calendar sync error', async (t) => {
    t.mock.method(LessonModel, 'findById', async () => lesson());

    const result = await LessonManager.getById(lessonId, student);

    assert.equal(result.studentId, studentId);
    assert.equal(result.meetingUrl, undefined);
    assert.equal(result.calendarSyncError, undefined);
});

test('teacher sees the meeting link for their lesson', async (t) => {
    t.mock.method(LessonModel, 'findById', async () => lesson());

    const result = await LessonManager.getById(lessonId, teacher);

    assert.equal(result.meetingUrl, 'https://meet.jit.si/private-room');
});

test('another student cannot read a lesson by id', async (t) => {
    t.mock.method(LessonModel, 'findById', async () => lesson());

    await assert.rejects(LessonManager.getById(lessonId, { sub: otherId, role: UsersRoles.STUDENT }), {
        code: 'FORBIDDEN',
    });
});

test('another teacher cannot read a lesson by id', async (t) => {
    t.mock.method(LessonModel, 'findById', async () => lesson());

    await assert.rejects(LessonManager.getById(lessonId, { sub: otherId, role: UsersRoles.TEACHER }), {
        code: 'FORBIDDEN',
    });
});

test('student lesson list is scoped to their account and hides meeting links', async (t) => {
    let query: Record<string, unknown> | undefined;
    t.mock.method(LessonModel, 'find', (filter: Record<string, unknown>) => {
        query = filter;
        return { sort: async () => [lesson()] };
    });

    const result = await LessonManager.getAll({ teacherId }, student);

    assert.deepEqual(query, { studentId, teacherId });
    assert.equal(result.length, 1);
    assert.equal(result[0].meetingUrl, undefined);
});

test("student cannot list another student's lessons", async (t) => {
    let queried = false;
    t.mock.method(LessonModel, 'find', () => {
        queried = true;
        return { sort: async () => [] };
    });

    await assert.rejects(LessonManager.getAll({ studentId: otherId }, student), { code: 'FORBIDDEN' });
    assert.equal(queried, false);
});

test('teacher lesson list is scoped to their account', async (t) => {
    let query: Record<string, unknown> | undefined;
    t.mock.method(LessonModel, 'find', (filter: Record<string, unknown>) => {
        query = filter;
        return { sort: async () => [lesson()] };
    });

    const result = await LessonManager.getAll({ studentId, status: LessonStatus.SCHEDULED }, teacher);

    assert.deepEqual(query, { teacherId, studentId, status: LessonStatus.SCHEDULED });
    assert.equal(result[0].meetingUrl, 'https://meet.jit.si/private-room');
});

test("teacher cannot list another teacher's lessons", async (t) => {
    let queried = false;
    t.mock.method(LessonModel, 'find', () => {
        queried = true;
        return { sort: async () => [] };
    });

    await assert.rejects(LessonManager.getAll({ teacherId: otherId }, teacher), { code: 'FORBIDDEN' });
    assert.equal(queried, false);
});

test('available lessons require a teacher and only query future unbooked slots', async (t) => {
    await assert.rejects(LessonManager.getAll({ available: 'true' }, student), { statusCode: 400 });
    let query: Record<string, unknown> | undefined;
    t.mock.method(LessonModel, 'find', (filter: Record<string, unknown>) => {
        query = filter;
        return { sort: async () => [] };
    });

    await LessonManager.getAll({ available: 'true', teacherId }, student);

    assert.ok(query);
    assert.equal(query.teacherId, teacherId);
    assert.equal(query.status, LessonStatus.AVAILABLE);
    assert.deepEqual(query.studentId, { $exists: false });
    assert.ok((query.startTime as { $gt: Date }).$gt instanceof Date);
});
