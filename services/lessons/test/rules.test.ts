import assert from 'node:assert/strict';
import test from 'node:test';
import { DateTime } from 'luxon';
import { isLateCancellation, seriesStartTimes } from '../src/express/lessons/rules';

test('cancellation is free more than 24 hours before the lesson', () => {
    const start = new Date('2030-01-03T12:00:00.000Z');
    const cancelledAt = new Date('2030-01-02T11:59:59.999Z');
    assert.equal(isLateCancellation(start, cancelledAt), false);
});

test('cancellation is late exactly 24 hours before the lesson', () => {
    const start = new Date('2030-01-03T12:00:00.000Z');
    const cancelledAt = new Date('2030-01-02T12:00:00.000Z');
    assert.equal(isLateCancellation(start, cancelledAt), true);
});

test('recurring lessons keep their local hour across daylight saving time', () => {
    const starts = seriesStartTimes(
        {
            teacherId: 'teacher',
            startTime: new Date('2026-03-20T09:00:00.000Z'),
            subject: 'Math',
            recurrence: { intervalWeeks: 1, occurrences: 3 },
        },
        'Asia/Jerusalem',
    );
    assert.equal(starts.length, 3);
    assert.deepEqual(
        starts.map((date) => DateTime.fromJSDate(date).setZone('Asia/Jerusalem').toFormat('HH:mm')),
        ['11:00', '11:00', '11:00'],
    );
    assert.notEqual(starts[0].getUTCHours(), starts[1].getUTCHours());
});

test('recurring lessons require at least two dates before the end date', () => {
    assert.throws(
        () =>
            seriesStartTimes({
                teacherId: 'teacher',
                startTime: new Date('2030-01-01T10:00:00.000Z'),
                subject: 'Math',
                recurrence: { intervalWeeks: 1, untilDate: new Date('2030-01-02T10:00:00.000Z') },
            }),
        { statusCode: 400 },
    );
});
