import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';
import { dbInit } from '../src/init/init';

it('upgrades the old custom settings layout without losing tokens, counters or provider configuration', async () => {
	const context = { env };
	await dbInit.init(context);
	await env.db.prepare('ALTER TABLE setting RENAME COLUMN auto_refresh TO auto_refresh_time').run();
	await env.db.prepare(`UPDATE setting SET auto_refresh_time = 30, smtp2go_tokens = ?`)
		.bind('{"example.com":"synthetic-preserved-key"}').run();
	await env.db.prepare(`INSERT INTO user
		(user_id, email, password, salt, type, status, is_del, api_token, api_add_count, api_add_reset_time)
		VALUES (9001, 'legacy@example.com', 'preserved-hash', 'preserved-salt', 1, 0, 0, 'legacy-token-to-preserve', 7, '2026-12-01')`).run();
	await env.db.prepare(`INSERT INTO account (email, name, user_id, is_del) VALUES ('legacy@example.com', 'legacy', 9001, 0)`).run();
	await env.db.prepare(`UPDATE role SET enable_api = 0, api_add_account_type = 'day', api_add_account_count = 9 WHERE role_id = 1`).run();
	await env.db.prepare('ALTER TABLE setting DROP COLUMN login_verify_count').run();
	await env.db.prepare('ALTER TABLE setting DROP COLUMN webhook_retry').run();
	await dbInit.init(context);
	await dbInit.init(context);
	const user = await env.db.prepare('SELECT * FROM user WHERE user_id = 9001').first();
	expect(user.api_token).toBe('legacy-token-to-preserve');
	expect(user.password).toBe('preserved-hash');
	expect(user.api_add_count).toBe(7);
	const role = await env.db.prepare('SELECT * FROM role WHERE role_id = 1').first();
	expect(role.enable_api).toBe(0);
	expect(role.api_add_account_count).toBe(9);
	const setting = await env.db.prepare('SELECT * FROM setting').first();
	expect(setting.auto_refresh).toBe(2);
	expect(JSON.parse(setting.smtp2go_tokens)['example.com']).toBe('synthetic-preserved-key');
	expect(setting.login_verify_count).toBe(1);
	expect(setting.webhook_retry).toBe(0);
});
