const { execSync } = require('node:child_process');
const path = require('node:path');

if (process.env.WORKERS_CI && process.env.ALLOW_CLOUDFLARE_AUTO_DEPLOY !== 'true') {
  console.error('Automatic Cloudflare deployment is blocked. Back up production data and deploy with an explicit account configuration using Wrangler.');
  process.exit(1);
}

execSync('pnpm --prefix ../mail-vue install --frozen-lockfile && pnpm --prefix ../mail-vue run build', {
  cwd: path.resolve(__dirname, '..'),
  stdio: 'inherit',
});
