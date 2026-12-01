import assert from 'node:assert/strict';
import test from 'node:test';
import { UsersRoles } from '@scholarly/shared';
import { UserModel } from '../src/express/users/model';
import { changePasswordRequestSchema } from '../src/express/users/validations';

process.env.BCRYPT_ROUNDS ??= '10';

const { UserManager, toSafeUserProfile } = await import('../src/express/users/manager');
const { hashPassword, verifyPassword } = await import('../src/express/users/password');
const userId = '507f1f77bcf86cd799439011';

test('wrong current password cannot update the stored hash', async (t) => {
    const originalHash = await hashPassword('old-password');
    let saves = 0;
    const user = {
        passwordHash: originalHash,
        async save() {
            saves += 1;
        },
    };
    t.mock.method(UserModel, 'findById', () => ({ select: async () => user }));

    await assert.rejects(UserManager.changePassword(userId, 'wrong-password', 'new-password'), { code: 'UNAUTHORIZED' });

    assert.equal(user.passwordHash, originalHash);
    assert.equal(saves, 0);
});

test('changing password replaces the hash and saves once', async (t) => {
    let saves = 0;
    const user = {
        passwordHash: await hashPassword('old-password'),
        async save() {
            saves += 1;
        },
    };
    t.mock.method(UserModel, 'findById', () => ({ select: async () => user }));

    await UserManager.changePassword(userId, 'old-password', 'new-password');

    assert.equal(saves, 1);
    assert.equal(await verifyPassword('new-password', user.passwordHash), true);
    assert.equal(await verifyPassword('old-password', user.passwordHash), false);
});

test('student cannot add bank details to their account', async (t) => {
    let saves = 0;
    t.mock.method(UserModel, 'findById', async () => ({
        role: UsersRoles.STUDENT,
        async save() {
            saves += 1;
        },
    }));

    await assert.rejects(UserManager.updateOne(userId, { bankAccount: { bankName: 'Bank' } }), { statusCode: 400 });
    assert.equal(saves, 0);
});

test('student cannot configure teacher preferences', async (t) => {
    let saves = 0;
    t.mock.method(UserModel, 'findById', async () => ({
        role: UsersRoles.STUDENT,
        async save() {
            saves += 1;
        },
    }));

    await assert.rejects(UserManager.updateOne(userId, { teacherPreferences: {} }), { statusCode: 400 });
    assert.equal(saves, 0);
});

test('profile exposes only the presence of bank details', () => {
    const profile = toSafeUserProfile({
        _id: userId,
        role: UsersRoles.TEACHER,
        firstName: 'Dana',
        lastName: 'Levi',
        email: 'dana@example.com',
        bankAccount: { bankName: 'Private Bank', accountNumber: '123456' },
    });

    assert.equal(profile.hasBankAccount, true);
    assert.equal('bankAccount' in profile, false);
    assert.equal('passwordHash' in profile, false);
});

test('password change validation rejects short and overlong passwords', () => {
    const request = (newPassword: string) => ({
        body: { currentPassword: 'old-password', newPassword },
        query: {},
        params: { id: userId },
    });

    assert.equal(changePasswordRequestSchema.safeParse(request('short')).success, false);
    assert.equal(changePasswordRequestSchema.safeParse(request('a'.repeat(73))).success, false);
    assert.equal(changePasswordRequestSchema.safeParse(request('new-password')).success, true);
});
