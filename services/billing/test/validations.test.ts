import assert from 'node:assert/strict';
import test from 'node:test';
import { createManualPaymentRequestSchema, updatePaymentStatusSchema } from '../src/express/billing/validations';

const id = '507f1f77bcf86cd799439011';
const request = (body: Record<string, unknown>) => ({ body, query: {}, params: { id } });

test('manual payment request requires at least one lesson or custom item', () => {
    assert.equal(createManualPaymentRequestSchema.safeParse(request({ studentId: id, channels: ['email'] })).success, false);
    assert.equal(
        createManualPaymentRequestSchema.safeParse(
            request({ studentId: id, channels: ['email'], customItems: [{ description: 'Lesson', amount: 100 }] }),
        ).success,
        true,
    );
});

test('manual payment request rejects duplicate channels and nonpositive amounts', () => {
    assert.equal(
        createManualPaymentRequestSchema.safeParse(
            request({ studentId: id, channels: ['email', 'email'], customItems: [{ description: 'Lesson', amount: 100 }] }),
        ).success,
        false,
    );
    assert.equal(
        createManualPaymentRequestSchema.safeParse(
            request({ studentId: id, channels: ['email'], customItems: [{ description: 'Lesson', amount: 0 }] }),
        ).success,
        false,
    );
});

test('payment status accepts disputes and rejects unknown states or proof ids', () => {
    assert.equal(updatePaymentStatusSchema.safeParse(request({ paymentStatus: 'disputed' })).success, true);
    assert.equal(updatePaymentStatusSchema.safeParse(request({ paymentStatus: 'refunded' })).success, false);
    assert.equal(updatePaymentStatusSchema.safeParse(request({ paymentStatus: 'paid', proofId: 'invalid' })).success, false);
});
