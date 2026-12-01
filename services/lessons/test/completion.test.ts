import assert from 'node:assert/strict';
import test from 'node:test';
import { UsersRoles } from '@scholarly/shared';
import { LessonStatus } from '../src/express/lessons/interface';
import { LessonManager } from '../src/express/lessons/manager';
import { LessonModel } from '../src/express/lessons/model';
import { updateOneRequestSchema } from '../src/express/lessons/validations';

const lessonId = '507f1f77bcf86cd799439011';
const teacherId = '507f1f77bcf86cd799439012';
const studentId = '507f1f77bcf86cd799439013';
const teacher = { sub: teacherId, role: UsersRoles.TEACHER };

function fixture(status: LessonStatus) {
    let saves = 0;
    return {
        _id: lessonId,
        teacherId,
        studentId,
        status,
        startTime: new Date('2026-01-01T10:00:00.000Z'),
        set(values: Record<string, unknown>) {
            Object.assign(this, values);
        },
        async save() {
            saves += 1;
            return this;
        },
        get saves() {
            return saves;
        },
    };
}

test('owning teacher can mark a scheduled lesson as completed', async (t) => {
    const lesson = fixture(LessonStatus.SCHEDULED);
    t.mock.method(LessonModel, 'findById', async () => lesson);

    const result = await LessonManager.updateOne(lessonId, { status: LessonStatus.COMPLETED }, teacher);

    assert.equal(result.status, LessonStatus.COMPLETED);
    assert.equal(lesson.saves, 1);
});

test('student cannot mark their own lesson as completed', async (t) => {
    const lesson = fixture(LessonStatus.SCHEDULED);
    t.mock.method(LessonModel, 'findById', async () => lesson);

    await assert.rejects(LessonManager.updateOne(lessonId, { status: LessonStatus.COMPLETED }, { sub: studentId, role: UsersRoles.STUDENT }), {
        code: 'FORBIDDEN',
    });
    assert.equal(lesson.status, LessonStatus.SCHEDULED);
    assert.equal(lesson.saves, 0);
});

test('another teacher cannot mark a lesson as completed', async (t) => {
    const lesson = fixture(LessonStatus.SCHEDULED);
    t.mock.method(LessonModel, 'findById', async () => lesson);

    await assert.rejects(
        LessonManager.updateOne(lessonId, { status: LessonStatus.COMPLETED }, { sub: '507f1f77bcf86cd799439014', role: UsersRoles.TEACHER }),
        { code: 'FORBIDDEN' },
    );
    assert.equal(lesson.saves, 0);
});

test('cancelled lesson cannot be marked completed', async (t) => {
    const lesson = fixture(LessonStatus.CANCELLED);
    t.mock.method(LessonModel, 'findById', async () => lesson);

    await assert.rejects(LessonManager.updateOne(lessonId, { status: LessonStatus.COMPLETED }, teacher), {
        code: 'CONFLICT',
    });
    assert.equal(lesson.status, LessonStatus.CANCELLED);
    assert.equal(lesson.saves, 0);
});

test('lesson update validation accepts completion but rejects arbitrary statuses', () => {
    const request = (status: string) => ({ body: { status }, query: {}, params: { id: lessonId } });

    assert.equal(updateOneRequestSchema.safeParse(request(LessonStatus.COMPLETED)).success, true);
    assert.equal(updateOneRequestSchema.safeParse(request(LessonStatus.CANCELLED)).success, false);
    assert.equal(updateOneRequestSchema.safeParse(request(LessonStatus.AVAILABLE)).success, false);
});
