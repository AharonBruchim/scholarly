import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PasswordResetModel } from '../src/express/auth/password-reset-model';
import { RefreshSessionModel } from '../src/express/auth/refresh-session-model';

process.env.BCRYPT_ROUNDS ??= '10';

const { UserManager } = await import('../src/express/users/manager');
const { AuthManager } = await import('../src/express/auth/manager');

test('unknown email gets a silent password-reset response', async (t) => {
    const previousBaseUrl = process.env.PASSWORD_RESET_BASE_URL;
    process.env.PASSWORD_RESET_BASE_URL = 'http://localhost/reset-password';
    t.after(() => {
        if (previousBaseUrl === undefined) delete process.env.PASSWORD_RESET_BASE_URL;
        else process.env.PASSWORD_RESET_BASE_URL = previousBaseUrl;
    });
    let created = false;
    t.mock.method(UserManager, 'getByEmail', async () => null);
    t.mock.method(PasswordResetModel, 'create', async () => {
        created = true;
        return {};
    });

    await AuthManager.requestPasswordReset('unknown@example.com');

    assert.equal(created, false);
});

test('expired or used password-reset token cannot change the password', async (t) => {
    let passwordChanged = false;
    t.mock.method(PasswordResetModel, 'findOneAndUpdate', async () => null);
    t.mock.method(UserManager, 'setPassword', async () => {
        passwordChanged = true;
    });

    await assert.rejects(AuthManager.resetPassword('invalid-token', 'new-password'), {
        code: 'UNAUTHORIZED',
    });
    assert.equal(passwordChanged, false);
});

test('successful reset consumes a hashed token and invalidates prior sessions', async (t) => {
    const token = 'reset-token-for-test';
    const userId = '507f1f77bcf86cd799439011';
    let tokenFilter: Record<string, unknown> | undefined;
    let updatedPassword: string | undefined;
    let deletedSessions: Record<string, unknown> | undefined;
    t.mock.method(PasswordResetModel, 'findOneAndUpdate', async (filter: Record<string, unknown>) => {
        tokenFilter = filter;
        return { userId };
    });
    t.mock.method(UserManager, 'setPassword', async (_id: string, password: string) => {
        updatedPassword = password;
    });
    t.mock.method(RefreshSessionModel, 'deleteMany', async (filter: Record<string, unknown>) => {
        deletedSessions = filter;
        return {};
    });

    await AuthManager.resetPassword(token, 'new-password');

    assert.ok(tokenFilter);
    assert.equal(tokenFilter?.tokenHash, createHash('sha256').update(token).digest('hex'));
    assert.ok((tokenFilter.expiresAt as { $gt: Date }).$gt instanceof Date);
    assert.deepEqual(tokenFilter?.usedAt, { $exists: false });
    assert.equal(updatedPassword, 'new-password');
    assert.deepEqual(deletedSessions, { userId });
});

test('refresh token cannot be reused after its session is gone', async (t) => {
    const refreshToken = 'refresh-token-for-test';
    let filter: Record<string, unknown> | undefined;
    t.mock.method(RefreshSessionModel, 'findOneAndDelete', async (query: Record<string, unknown>) => {
        filter = query;
        return null;
    });

    await assert.rejects(AuthManager.refresh(refreshToken), { code: 'UNAUTHORIZED' });

    assert.ok(filter);
    assert.equal(filter?.tokenHash, createHash('sha256').update(refreshToken).digest('hex'));
    assert.ok((filter.expiresAt as { $gt: Date }).$gt instanceof Date);
});
