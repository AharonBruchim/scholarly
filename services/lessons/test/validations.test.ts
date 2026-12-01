import assert from 'node:assert/strict';
import test from 'node:test';
import { deleteAvailableLessonRequestSchema, updateOneRequestSchema } from '../src/express/lessons/validations';

const id = '507f1f77bcf86cd799439011';

test('lesson time update accepts an ISO timestamp and parses it as a Date', () => {
    const parsed = updateOneRequestSchema.parse({
        body: { startTime: '2030-01-03T12:00:00.000Z' },
        query: {},
        params: { id },
    });
    assert.ok(parsed.body.startTime instanceof Date);
    assert.equal(parsed.body.startTime?.toISOString(), '2030-01-03T12:00:00.000Z');
});

test('lesson time update rejects invalid dates and unknown fields', () => {
    assert.equal(updateOneRequestSchema.safeParse({ body: { startTime: 'tomorrow' }, query: {}, params: { id } }).success, false);
    assert.equal(updateOneRequestSchema.safeParse({ body: { teacherId: id }, query: {}, params: { id } }).success, false);
});

test('open-slot deletion requires a valid lesson id', () => {
    assert.equal(deleteAvailableLessonRequestSchema.safeParse({ body: {}, query: {}, params: { id } }).success, true);
    assert.equal(deleteAvailableLessonRequestSchema.safeParse({ body: {}, query: {}, params: { id: 'invalid' } }).success, false);
});
