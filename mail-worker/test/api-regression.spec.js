import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { dbInit } from '../src/init/init';
import cryptoUtils from '../src/utils/crypto-utils';
import apiTokenService from '../src/service/api-token-service';
import kvConst from '../src/const/kv-const';
import emailService from '../src/service/email-service';
import smtp2goService from '../src/service/smtp2go-service';
import adminUtils from '../src/utils/admin-utils';
import settingService from '../src/service/setting-service';
import accountService from '../src/service/account-service';

const testPassword = 'Regression-pass-2026';
const context = { env };
const executionContext = { waitUntil() {}, passThroughOnException() {} };

async function requestApi(path, { method = 'GET', token, body, headers = {} } = {}) {
	const response = await worker.fetch(new Request(`https://test.example/api${path}`, {
		method,
		headers: {
			...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
			...(token ? { Authorization: token } : {}),
			...headers,
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	}), env, executionContext);
	return response.json();
}

async function createUser(email, roleId = 1) {
	const { salt, hash } = await cryptoUtils.hashPassword(testPassword);
	const row = await env.db.prepare(`
		INSERT INTO user (email, password, salt, type, status, is_del, send_count)
		VALUES (?, ?, ?, ?, 0, 0, 0) RETURNING user_id
	`).bind(email, hash, salt, roleId).first();
	await env.db.prepare('INSERT INTO account (email, user_id, name, is_del) VALUES (?, ?, ?, 0)')
		.bind(email, row.user_id, email.split('@')[0]).run();
	return row.user_id;
}

async function generateToken(email) {
	const result = await requestApi('/user/token/generate', {
		method: 'POST', body: { email, password: testPassword },
	});
	expect(result.code, JSON.stringify(result)).toBe(200);
	expect(result.data.token).toMatch(/^[0-9a-f-]{36}$/i);
	return result.data.token;
}

beforeAll(async () => {
	await dbInit.init(context);
	await env.db.prepare('UPDATE role SET enable_api = 1, account_count = 100 WHERE role_id = 1').run();
	await env.db.prepare('UPDATE setting SET add_email = 0, many_email = 0').run();
});

describe('custom API compatibility after upstream synchronization', () => {
	it('keeps custom and upstream columns together on repeated initialization', async () => {
		await dbInit.init(context);
		for (const [tableName, requiredColumns] of Object.entries({
			user: ['api_token', 'api_add_count', 'api_add_reset_time'],
			role: ['enable_api', 'api_add_account_type', 'api_add_account_count'],
			setting: ['smtp2go_tokens', 'auto_refresh', 'webhook_url', 'login_verify', 'sync_delete'],
			email: ['smtp2go_email_id', 'sender_email', 'code'],
		})) {
			const { results } = await env.db.prepare(`PRAGMA table_info(${tableName})`).all();
			expect(results.map(column => column.name)).toEqual(expect.arrayContaining(requiredColumns));
		}
	});

	it('rejects empty credentials, absent tokens and random tokens', async () => {
		expect((await requestApi('/user/token/generate', { method: 'POST', body: {} })).code).not.toBe(200);
		expect((await requestApi('/user/account/list')).code).toBe(401);
		expect((await requestApi('/user/api/status', { token: crypto.randomUUID() })).code).toBe(401);
	});

	it('preserves an existing token and role values across initialization', async () => {
		const userId = await createUser('preserved@example.com');
		const token = await generateToken('preserved@example.com');
		await dbInit.init(context);
		const row = await env.db.prepare('SELECT api_token FROM user WHERE user_id = ?').bind(userId).first();
		expect(row.api_token).toBe(token);
		const status = await requestApi('/user/api/status', { token });
		expect(status.code, JSON.stringify(status)).toBe(200);
		expect(status.data.hasToken).toBe(true);
	});

	it('isolates mailboxes and denies deleting another user mailbox', async () => {
		const ownerId = await createUser('owner@example.com');
		const otherId = await createUser('other@example.com');
		const token = await generateToken('owner@example.com');
		const otherAccount = await env.db.prepare('SELECT account_id FROM account WHERE user_id = ?').bind(otherId).first();
		const list = await requestApi('/user/account/list', { token });
		expect(list.code, JSON.stringify(list)).toBe(200);
		expect(list.data.length).toBeGreaterThan(0);
		expect(list.data.every(account => account.userId === ownerId)).toBe(true);
		expect((await requestApi(`/user/account/delete?accountId=${otherAccount.account_id}`, {
			method: 'DELETE', token,
		})).code).toBe(403);
	});

	it('revokes tokens and does not trust an obsolete cached token after rotation', async () => {
		await createUser('rotate@example.com');
		const oldToken = await generateToken('rotate@example.com');
		const newToken = await generateToken('rotate@example.com');
		expect(newToken).not.toBe(oldToken);
		expect((await requestApi('/user/api/status', { token: oldToken })).code).toBe(401);
		expect((await requestApi('/user/api/status', { token: newToken })).code).toBe(200);
		const revoked = await requestApi('/user/token/revoke', {
			method: 'POST', body: { email: 'rotate@example.com', password: testPassword },
		});
		expect(revoked.code).toBe(200);
		expect((await requestApi('/user/api/status', { token: newToken })).code).toBe(401);
	});

	it('applies live role API permission changes without deleting the token', async () => {
		await env.db.prepare(`INSERT INTO role (role_id, name, key, enable_api, account_count)
			VALUES (80, 'API role', 'api-role', 1, 10)`).run();
		await createUser('rolecheck@example.com', 80);
		const token = await generateToken('rolecheck@example.com');
		await env.db.prepare('UPDATE role SET enable_api = 0 WHERE role_id = 80').run();
		expect((await requestApi('/user/api/status', { token })).code).toBe(401);
		await env.db.prepare('UPDATE role SET enable_api = 1 WHERE role_id = 80').run();
		expect((await requestApi('/user/api/status', { token })).code).toBe(200);
	});

	it('enforces the exact quota boundary and resets an expired daily counter', async () => {
		await env.db.prepare(`INSERT INTO role
			(role_id, name, key, enable_api, api_add_account_type, api_add_account_count)
			VALUES (81, 'Daily role', 'daily-role', 1, 'day', 2)`).run();
		const userId = await createUser('quota@example.com', 81);
		await env.db.prepare('UPDATE user SET api_add_count = 99, api_add_reset_time = ? WHERE user_id = ?')
			.bind('2000-01-01', userId).run();
		await apiTokenService.checkAndUpdateApiAddAccountLimit(context, userId);
		await apiTokenService.checkAndUpdateApiAddAccountLimit(context, userId);
		await expect(apiTokenService.checkAndUpdateApiAddAccountLimit(context, userId)).rejects.toThrow();
		const row = await env.db.prepare('SELECT api_add_count FROM user WHERE user_id = ?').bind(userId).first();
		expect(row.api_add_count).toBe(2);
	});

	it('keeps administrator public token authorization separate from user tokens', async () => {
		await env.kv.put(kvConst.PUBLIC_KEY, 'local-public-regression-token');
		const owner = await env.db.prepare('SELECT user_id FROM user WHERE email = ?').bind('owner@example.com').first();
		expect((await requestApi(`/public/listUserAccount?userId=${owner.user_id}&size=20&accountId=0`, {
			token: 'local-public-regression-token',
		})).code).toBe(200);
		expect((await requestApi('/public/listUserAccount?email=owner@example.com', {
			token: crypto.randomUUID(),
		})).code).toBe(401);
		expect((await requestApi('/user/account/list', { token: 'local-public-regression-token' })).code).toBe(401);
	});

	it('retains SMTP inbound authentication with case-insensitive HTTP headers', async () => {
		const unauthorized = await requestApi('/inbound', { method: 'POST', body: {} });
		expect(unauthorized.code).toBe(401);
		const health = await requestApi('/inbound/health', { headers: { 'x-inbound-key': 'invalid' } });
		expect(health.code).not.toBe(404);
	});

	it('creates a mailbox with the legacy user API contract and rejects foreign domains', async () => {
		await createUser('createbox@example.com');
		const token = await generateToken('createbox@example.com');
		const result = await requestApi('/user/account/add', {
			method: 'POST', token, body: { email: 'extra-box@mail.example.com' },
		});
		expect(result.code, JSON.stringify(result)).toBe(200);
		expect(result.data.email).toBe('extra-box@mail.example.com');
		expect((await requestApi('/user/account/add', {
			method: 'POST', token, body: { email: 'box@foreign.invalid' },
		})).code).not.toBe(200);
	});

	it('filters administrator mail lists and bulk deletion by exact userId', async () => {
		const firstId = await createUser('similar@example.com');
		const secondId = await createUser('similar-other@example.com');
		for (const userId of [firstId, secondId]) {
			const account = await env.db.prepare('SELECT account_id FROM account WHERE user_id = ?').bind(userId).first();
			await env.db.prepare(`INSERT INTO email (user_id, account_id, subject, content, text, type, status, is_del)
				VALUES (?, ?, 'exact-user-test', '', '', 0, 0, 0)`).bind(userId, account.account_id).run();
		}
		const result = await emailService.allList(context, { userId: String(firstId), type: 'all', full: 0, size: 50 });
		expect(result.total).toBe(1);
		expect(result.list).toHaveLength(1);
		const returnedMail = await env.db.prepare('SELECT user_id FROM email WHERE email_id = ?').bind(result.list[0].emailId).first();
		expect(returnedMail.user_id).toBe(firstId);
		await expect(emailService.allList(context, { userId: '0', type: 'all' })).rejects.toThrow();
		await emailService.batchDelete(context, { userId: String(firstId), subject: 'exact-user-test', type: 'eq' });
		expect(await env.db.prepare('SELECT COUNT(*) AS count FROM email WHERE user_id = ?').bind(firstId).first('count')).toBe(0);
		expect(await env.db.prepare('SELECT COUNT(*) AS count FROM email WHERE user_id = ?').bind(secondId).first('count')).toBe(1);
	});

	it('supports comma-separated administrators and rejects disabled users', async () => {
		const adminContext = { env: { ...env, admin: 'first@example.com, second@example.com' } };
		expect(adminUtils.isAdmin(adminContext, 'second@example.com')).toBe(true);
		expect(adminUtils.isAdmin(adminContext, 'outsider@example.com')).toBe(false);
		const userId = await createUser('disabled@example.com');
		const token = await generateToken('disabled@example.com');
		await env.db.prepare('UPDATE user SET status = 1 WHERE user_id = ?').bind(userId).run();
		expect((await requestApi('/user/api/status', { token })).code).toBe(401);
		expect((await requestApi('/user/token/generate', {
			method: 'POST', body: { email: 'disabled@example.com', password: testPassword },
		})).code).not.toBe(200);
	});

	it('sends SMTP2GO CC and BCC without contacting a real provider', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
			data: { email_id: 'synthetic-message-id', succeeded: 1, failed: 0 },
		}));
		try {
			await smtp2goService.send(context, {
				apiKey: 'synthetic-provider-key', sender: 'Sender <sender@example.com>',
				to: ['to@external.invalid'], cc: ['cc@external.invalid'], bcc: ['bcc@external.invalid'],
				subject: 'Regression message', textBody: 'Plain body', htmlBody: '<p>Body</p>',
			});
			const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
			expect(payload.cc).toEqual(['cc@external.invalid']);
			expect(payload.bcc).toEqual(['bcc@external.invalid']);
			expect(payload.sender).toBe('Sender <sender@example.com>');
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('preserves legacy public deletion by email and mixed batch identifiers', async () => {
		const singleId = await createUser('delete-single@example.com');
		const batchId = await createUser('delete-batch-id@example.com');
		const batchEmailId = await createUser('delete-batch-email@example.com');
		const token = 'local-public-regression-token';
		const single = await requestApi('/user/delete?email=delete-single%40example.com', { method: 'DELETE', token });
		expect(single.code, JSON.stringify(single)).toBe(200);
		const batch = await requestApi('/user/admin/batchDelete', {
			method: 'DELETE', token, body: { userIds: [batchId], emails: ['delete-batch-email@example.com'] },
		});
		expect(batch.code, JSON.stringify(batch)).toBe(200);
		for (const userId of [singleId, batchId, batchEmailId]) {
			expect(await env.db.prepare('SELECT user_id FROM user WHERE user_id = ?').bind(userId).first()).toBeNull();
		}
	});

	it('keeps SMTP2GO secrets intact after reading the settings management view', async () => {
		await env.db.prepare('UPDATE setting SET smtp2go_tokens = ?').bind('{"example.com":"synthetic-private-provider-key"}').run();
		await settingService.refresh(context);
		const settings = await settingService.query(context);
		const values = new Map([['setting', settings], ['user', { userId: 1 }]]);
		const requestContext = {
			env, get: key => values.get(key), set: (key, value) => values.set(key, value),
			req: { header: () => null },
		};
		const masked = await settingService.get(requestContext);
		expect(masked.smtp2goTokens['example.com']).not.toBe('synthetic-private-provider-key');
		expect((await settingService.query(requestContext)).smtp2goTokens['example.com']).toBe('synthetic-private-provider-key');
	});

	it('keeps password login and session authorization working beside API tokens', async () => {
		await createUser('session@example.com');
		const login = await requestApi('/login', {
			method: 'POST', body: { email: 'session@example.com', password: testPassword },
		});
		expect(login.code, JSON.stringify(login)).toBe(200);
		const info = await requestApi('/my/loginUserInfo', { token: login.data.token });
		expect(info.code, JSON.stringify(info)).toBe(200);
		expect(info.data.email).toBe('session@example.com');
		const status = await requestApi('/my/apiStatus', { token: login.data.token });
		expect(status.code).toBe(200);
	});

	it('prevents the user API from claiming another users plus alias', async () => {
		const ownerId = await createUser('alias-owner@example.com');
		await createUser('alias-attacker@example.com');
		const ownerToken = await generateToken('alias-owner@example.com');
		const attackerToken = await generateToken('alias-attacker@example.com');
		const denied = await requestApi('/user/account/add', {
			method: 'POST', token: attackerToken, body: { email: 'alias-owner+otp@example.com' },
		});
		expect(denied.code).not.toBe(200);
		expect(await accountService.selectByEmailIncludeDel(context, 'alias-owner+otp@example.com')).toBeUndefined();
		const allowed = await requestApi('/user/account/add', {
			method: 'POST', token: ownerToken, body: { email: 'alias-owner+otp@example.com' },
		});
		expect(allowed.code, JSON.stringify(allowed)).toBe(200);
		expect(allowed.data.userId).toBe(ownerId);
	});

	it('maps frontend attachments and inline images to SMTP2GO payloads', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
			data: { email_id: 'synthetic-attachment-message', succeeded: 1, failed: 0 },
		}));
		const saveMock = vi.spyOn(emailService, 'saveSentEmail').mockResolvedValue({ emailId: 9999 });
		try {
			const deliveries = emailService.sendSmtp2go(context, {
				separate: false, smtp2goToken: 'synthetic-key', saveParams: {},
				sendParams: {
					name: 'Sender', accountEmail: 'sender@example.com', receiveEmail: ['recipient@external.invalid'],
					ccEmail: [], bccEmail: [], subject: 'Attachment format variant', text: 'Body', html: '<img src="cid:image-id">',
					attachments: [
						{ filename: 'a.txt', content: 'data:text/plain;base64,aGVs\nbG8=', contentType: 'text/plain' },
						{ filename: 'image.png', content: new Uint8Array([1, 2, 3]), mimeType: 'image/png', contentId: 'image-id' },
					],
				},
			});
			for await (const delivery of deliveries) expect(delivery.emails[0].emailId).toBe(9999);
			const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
			expect(payload.attachments).toEqual([{ filename: 'a.txt', fileblob: 'aGVsbG8=', mimetype: 'text/plain' }]);
			expect(payload.inlines).toEqual([expect.objectContaining({ cid: 'image-id', fileblob: 'AQID', mimetype: 'image/png' })]);
		} finally {
			saveMock.mockRestore();
			fetchMock.mockRestore();
		}
	});
});
