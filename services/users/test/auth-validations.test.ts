import assert from 'node:assert/strict';
import test from 'node:test';
import { forgotPasswordRequestSchema, loginRequestSchema, resetPasswordRequestSchema } from '../src/express/auth/validations';

const request = (body: Record<string, unknown>) => ({ body, query: {}, params: {} });

test('forgot password accepts a valid email but no extra fields', () => {
    assert.equal(forgotPasswordRequestSchema.safeParse(request({ email: 'student@example.com' })).success, true);
    assert.equal(forgotPasswordRequestSchema.safeParse(request({ email: 'invalid' })).success, false);
    assert.equal(forgotPasswordRequestSchema.safeParse(request({ email: 'student@example.com', role: 'teacher' })).success, false);
});

test('password reset requires a valid token and at least eight characters', () => {
    assert.equal(resetPasswordRequestSchema.safeParse(request({ token: 'a'.repeat(32), newPassword: '12345678' })).success, true);
    assert.equal(resetPasswordRequestSchema.safeParse(request({ token: 'short', newPassword: '12345678' })).success, false);
    assert.equal(resetPasswordRequestSchema.safeParse(request({ token: 'a'.repeat(32), newPassword: '1234567' })).success, false);
});

test('password length limit uses UTF-8 bytes, not character count', () => {
    assert.equal(resetPasswordRequestSchema.safeParse(request({ token: 'a'.repeat(32), newPassword: 'א'.repeat(36) })).success, true);
    assert.equal(resetPasswordRequestSchema.safeParse(request({ token: 'a'.repeat(32), newPassword: 'א'.repeat(37) })).success, false);
    assert.equal(loginRequestSchema.safeParse(request({ email: 'student@example.com', password: 'א'.repeat(37) })).success, false);
});
