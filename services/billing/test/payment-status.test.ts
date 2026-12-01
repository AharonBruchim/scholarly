import assert from 'node:assert/strict';
import test from 'node:test';
import { UsersRoles } from '@scholarly/shared';
import { BillingUserModel, DeliveryOutboxModel, PaymentRequestModel } from '../src/express/billing/model';

process.env.CORS_ORIGIN ??= 'http://localhost';
process.env.WEB_APP_URL ??= 'http://localhost';

const { AutomationManager } = await import('../src/express/billing/manager');

const id = '507f1f77bcf86cd799439011';
const teacherId = '507f1f77bcf86cd799439012';
const studentId = '507f1f77bcf86cd799439013';
const teacher = { sub: teacherId, role: UsersRoles.TEACHER };
const student = { sub: studentId, role: UsersRoles.STUDENT };

function paymentRequest(status = 'delivered') {
    return {
        _id: id,
        teacherId,
        studentId,
        requestNumber: 'DR-20300101-TEST',
        total: 100,
        status,
        paymentStatus: 'unpaid',
        paymentNote: 'Teacher note',
        paymentEvents: [] as Array<Record<string, unknown>>,
        async save() {
            return this;
        },
    };
}

test('teacher can confirm payment and the decision is audited', async (t) => {
    const request = paymentRequest();
    let filter: Record<string, unknown> | undefined;
    t.mock.method(PaymentRequestModel, 'findOne', async (query: Record<string, unknown>) => {
        filter = query;
        return request;
    });

    const result = await AutomationManager.updatePaymentStatus(
        id,
        { paymentStatus: 'paid', paymentNote: 'Bank transfer received', paymentMethod: 'bank_transfer' },
        teacher,
    );

    assert.deepEqual(filter, { _id: id, teacherId });
    assert.equal(result.paymentStatus, 'paid');
    assert.equal(result.paymentNote, 'Bank transfer received');
    assert.equal(result.paymentUpdatedBy, teacherId);
    assert.equal(result.paymentEvents.length, 1);
    assert.equal(result.paymentEvents[0]?.actorRole, 'teacher');
    assert.equal(result.paymentEvents[0]?.paymentMethod, 'bank_transfer');
});

test('student cannot approve or waive their own payment', async (t) => {
    const request = paymentRequest();
    t.mock.method(PaymentRequestModel, 'findOne', async () => request);

    await assert.rejects(AutomationManager.updatePaymentStatus(id, { paymentStatus: 'paid' }, student), {
        code: 'FORBIDDEN',
    });
    await assert.rejects(AutomationManager.updatePaymentStatus(id, { paymentStatus: 'waived' }, student), {
        code: 'FORBIDDEN',
    });
    assert.equal(request.paymentEvents.length, 0);
});

test('student dispute is recorded without changing the teacher note', async (t) => {
    const request = paymentRequest();
    let filter: Record<string, unknown> | undefined;
    t.mock.method(PaymentRequestModel, 'findOne', async (query: Record<string, unknown>) => {
        filter = query;
        return request;
    });
    t.mock.method(BillingUserModel, 'findById', () => ({ lean: async () => null }));

    const result = await AutomationManager.updatePaymentStatus(id, { paymentStatus: 'disputed', paymentNote: 'I paid yesterday' }, student);

    assert.deepEqual(filter, { _id: id, studentId });
    assert.equal(result.paymentStatus, 'disputed');
    assert.equal(result.paymentNote, 'Teacher note');
    assert.equal(result.paymentEvents[0]?.actorRole, 'student');
    assert.equal(result.paymentEvents[0]?.note, 'I paid yesterday');
});

test('payment request outside the actor scope is not disclosed', async (t) => {
    t.mock.method(PaymentRequestModel, 'findOne', async () => null);

    await assert.rejects(AutomationManager.updatePaymentStatus(id, { paymentStatus: 'claimed_paid' }, student), {
        code: 'NOT_FOUND',
    });
});

test('delivered payment request cannot be cancelled', async (t) => {
    t.mock.method(PaymentRequestModel, 'findOne', async () => paymentRequest());

    await assert.rejects(AutomationManager.cancelPaymentRequest(id, teacher), { code: 'CONFLICT' });
});

test('cancelling a pending request cancels unsent deliveries', async (t) => {
    const request = paymentRequest('pending_delivery');
    let deliveryFilter: Record<string, unknown> | undefined;
    t.mock.method(PaymentRequestModel, 'findOne', async () => request);
    t.mock.method(DeliveryOutboxModel, 'updateMany', async (filter: Record<string, unknown>) => {
        deliveryFilter = filter;
        return {};
    });

    const result = await AutomationManager.cancelPaymentRequest(id, teacher);

    assert.equal(result.status, 'cancelled');
    assert.equal(deliveryFilter?.sourceId, id);
    assert.deepEqual(deliveryFilter?.status, { $nin: ['sent', 'cancelled'] });
});
