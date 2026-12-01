import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { UsersRoles } from '@scholarly/shared';
import jwt from 'jsonwebtoken';
import { RefreshSessionModel } from '../src/express/auth/refresh-session-model';

process.env.BCRYPT_ROUNDS ??= '10';

const { AuthManager } = await import('../src/express/auth/manager');
const { UserManager } = await import('../src/express/users/manager');
const userId = '507f1f77bcf86cd799439011';
const secret = 'test-secret-that-is-at-least-thirty-two-characters';
const user = {
    _id: userId,
    role: UsersRoles.TEACHER,
    firstName: 'Dana',
    lastName: 'Levi',
    email: 'dana@example.com',
    bankAccount: { bankName: 'Bank', branchNumber: '123', accountNumber: '456' },
};

function withJwtSecret(t: TestContext) {
    const previousSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = secret;
    t.after(() => {
        if (previousSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = previousSecret;
    });
}

test('login stores only a hashed refresh token and returns a scoped access token', async (t) => {
    withJwtSecret(t);
    let stored: { userId: string; tokenHash: string; expiresAt: Date } | undefined;
    t.mock.method(UserManager, 'authenticate', async () => user);
    t.mock.method(RefreshSessionModel, 'create', async (record: typeof stored) => {
        stored = record;
        return record;
    });

    const result = await AuthManager.login(user.email, 'correct-password');
    const claims = jwt.verify(result.session.accessToken, secret, {
        issuer: 'scholarly-users',
        audience: 'scholarly-web',
    });

    assert.ok(stored);
    assert.equal(stored.userId, userId);
    assert.equal(stored.tokenHash, createHash('sha256').update(result.refreshToken).digest('hex'));
    assert.notEqual(stored.tokenHash, result.refreshToken);
    assert.ok(stored.expiresAt.getTime() > Date.now());
    assert.equal(typeof claims === 'string' ? undefined : claims.sub, userId);
    assert.equal(typeof claims === 'string' ? undefined : claims.tokenType, 'access');
    assert.equal(result.session.user.hasBankAccount, true);
    assert.equal('bankAccount' in result.session.user, false);
});

test('invalid credentials do not create a session', async (t) => {
    let created = false;
    t.mock.method(UserManager, 'authenticate', async () => null);
    t.mock.method(RefreshSessionModel, 'create', async () => {
        created = true;
        return {};
    });

    await assert.rejects(AuthManager.login(user.email, 'incorrect-password'), { code: 'UNAUTHORIZED' });
    assert.equal(created, false);
});

test('refresh consumes the prior token and creates a different session', async (t) => {
    withJwtSecret(t);
    const oldToken = 'old-refresh-token';
    let filter: Record<string, unknown> | undefined;
    let newHash: string | undefined;
    t.mock.method(RefreshSessionModel, 'findOneAndDelete', async (query: Record<string, unknown>) => {
        filter = query;
        return { userId };
    });
    t.mock.method(UserManager, 'getById', async () => user);
    t.mock.method(RefreshSessionModel, 'create', async (record: { tokenHash: string }) => {
        newHash = record.tokenHash;
        return record;
    });

    const result = await AuthManager.refresh(oldToken);

    assert.ok(filter);
    assert.equal(filter.tokenHash, createHash('sha256').update(oldToken).digest('hex'));
    assert.ok((filter.expiresAt as { $gt: Date }).$gt instanceof Date);
    assert.notEqual(result.refreshToken, oldToken);
    assert.equal(newHash, createHash('sha256').update(result.refreshToken).digest('hex'));
});

test('refresh fails when the account was removed after the token was issued', async (t) => {
    let created = false;
    t.mock.method(RefreshSessionModel, 'findOneAndDelete', async () => ({ userId }));
    t.mock.method(UserManager, 'getById', async () => null);
    t.mock.method(RefreshSessionModel, 'create', async () => {
        created = true;
        return {};
    });

    await assert.rejects(AuthManager.refresh('old-refresh-token'), { code: 'UNAUTHORIZED' });
    assert.equal(created, false);
});

test('logout removes a session by token hash without storing the raw token', async (t) => {
    const token = 'refresh-token-to-revoke';
    let filter: Record<string, unknown> | undefined;
    t.mock.method(RefreshSessionModel, 'deleteOne', async (query: Record<string, unknown>) => {
        filter = query;
        return {};
    });

    await AuthManager.logout(token);

    assert.deepEqual(filter, { tokenHash: createHash('sha256').update(token).digest('hex') });
});
