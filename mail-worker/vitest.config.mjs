import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [cloudflareTest({
		main: './src/index.js',
		miniflare: {
			compatibilityDate: '2025-06-04',
			d1Databases: ['db'],
			kvNamespaces: ['kv'],
			r2Buckets: ['r2'],
			durableObjects: { ws: { className: 'MailHub', useSQLite: true } },
			bindings: {
				domain: ['example.com', 'mail.example.com'],
				admin: 'admin@example.com',
				jwt_secret: 'local-regression-test-secret-only',
				password: '',
				orm_log: false,
			},
		},
	})],
	test: { fileParallelism: false, testTimeout: 30000, hookTimeout: 30000 },
});
