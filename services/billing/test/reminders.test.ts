import assert from 'node:assert/strict';
import test from 'node:test';
import { DeliveryChannel } from '@scholarly/shared';
import {
    BillingLessonModel,
    BillingReminderJobModel,
    BillingUserModel,
    DeliveryOutboxModel,
    SenderConnectionModel,
} from '../src/express/billing/model';

process.env.CORS_ORIGIN ??= 'http://localhost';
process.env.WEB_APP_URL ??= 'http://localhost';

const { AutomationManager } = await import('../src/express/billing/manager');

const now = new Date('2030-01-03T12:00:00.000Z');
const jobId = '507f1f77bcf86cd799439011';
const teacherId = '507f1f77bcf86cd799439012';
const studentId = '507f1f77bcf86cd799439013';
const lessonId = '507f1f77bcf86cd799439014';

function reminderJob(channels: DeliveryChannel[]) {
    return {
        _id: jobId,
        teacherId,
        studentId,
        lessonId,
        dueAt: new Date('2030-01-03T11:00:00.000Z'),
        channels,
    };
}

test('due reminder queues email and ignores disabled WhatsApp channel', async (t) => {
    const job = reminderJob([DeliveryChannel.EMAIL, DeliveryChannel.WHATSAPP]);
    const deliveries: Array<{ channel: string; status: string; sourceId: string }> = [];
    const statuses: string[] = [];
    let claims = 0;
    t.mock.method(BillingReminderJobModel, 'findOneAndUpdate', async () => {
        claims += 1;
        return claims === 1 ? job : null;
    });
    t.mock.method(BillingReminderJobModel, 'updateOne', async (_filter: unknown, update: { $set: { status: string } }) => {
        statuses.push(update.$set.status);
        return {};
    });
    t.mock.method(BillingUserModel, 'findById', () => ({
        lean: async () => ({ phone: { allowWhatsApp: false } }),
    }));
    t.mock.method(BillingLessonModel, 'findById', () => ({
        lean: async () => ({ status: 'scheduled', startTime: new Date('2030-01-03T13:00:00.000Z') }),
    }));
    t.mock.method(SenderConnectionModel, 'exists', async () => ({ _id: teacherId }));
    t.mock.method(
        DeliveryOutboxModel,
        'updateOne',
        async (_filter: unknown, update: { $setOnInsert: { channel: string; status: string; sourceId: string } }) => {
            deliveries.push(update.$setOnInsert);
            return {};
        },
    );

    const result = await AutomationManager.queueDueReminders(now);

    assert.deepEqual(result.queued, [jobId]);
    assert.deepEqual(statuses, ['sent']);
    assert.deepEqual(
        deliveries.map((delivery) => [delivery.channel, delivery.status]),
        [[DeliveryChannel.EMAIL, 'queued']],
    );
    assert.ok(deliveries.every((delivery) => delivery.sourceId === jobId));
});

test('reminder email waits for a teacher Gmail connection', async (t) => {
    const job = reminderJob([DeliveryChannel.EMAIL]);
    let claims = 0;
    let deliveryStatus: string | undefined;
    t.mock.method(BillingReminderJobModel, 'findOneAndUpdate', async () => {
        claims += 1;
        return claims === 1 ? job : null;
    });
    t.mock.method(BillingReminderJobModel, 'updateOne', async () => ({}));
    t.mock.method(BillingUserModel, 'findById', () => ({ lean: async () => ({ phone: {} }) }));
    t.mock.method(BillingLessonModel, 'findById', () => ({
        lean: async () => ({ status: 'scheduled', startTime: new Date('2030-01-03T13:00:00.000Z') }),
    }));
    t.mock.method(SenderConnectionModel, 'exists', async () => null);
    t.mock.method(DeliveryOutboxModel, 'updateOne', async (_filter: unknown, update: { $setOnInsert: { status: string } }) => {
        deliveryStatus = update.$setOnInsert.status;
        return {};
    });

    await AutomationManager.queueDueReminders(now);

    assert.equal(deliveryStatus, 'waiting_for_connection');
});

test('cancelled lesson does not queue a reminder', async (t) => {
    const job = reminderJob([DeliveryChannel.EMAIL]);
    let claims = 0;
    let outboxWritten = false;
    let jobStatus: string | undefined;
    t.mock.method(BillingReminderJobModel, 'findOneAndUpdate', async () => {
        claims += 1;
        return claims === 1 ? job : null;
    });
    t.mock.method(BillingReminderJobModel, 'updateOne', async (_filter: unknown, update: { $set: { status: string } }) => {
        jobStatus = update.$set.status;
        return {};
    });
    t.mock.method(BillingUserModel, 'findById', () => ({ lean: async () => ({ phone: {} }) }));
    t.mock.method(BillingLessonModel, 'findById', () => ({
        lean: async () => ({ status: 'cancelled', startTime: new Date('2030-01-03T13:00:00.000Z') }),
    }));
    t.mock.method(DeliveryOutboxModel, 'updateOne', async () => {
        outboxWritten = true;
        return {};
    });

    const result = await AutomationManager.queueDueReminders(now);

    assert.deepEqual(result.queued, []);
    assert.equal(jobStatus, 'failed');
    assert.equal(outboxWritten, false);
});
