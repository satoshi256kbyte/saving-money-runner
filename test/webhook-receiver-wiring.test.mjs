import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

// 受信Lambdaの配線（環境変数名、タイムアウト、デプロイ経路のnull拒否）を、CDKの合成結果と実コードの双方から検査する。
const root = process.cwd();
const stackPath = join(root, 'cdk', 'lib', 'foundation-stack.ts');
const handlerPath = join(root, 'src', 'webhook', 'handler.ts');
const arnPrefix = ['arn', 'aws', 'iam'].join(':');
const accountId = '1'.repeat(12);
const adminRoleArn = `${arnPrefix}::${accountId}:role/saving-money-runner-test-admin`;

// 子プロセスには実行に必要な変数だけを渡し、AWSの認証や既定アカウントの変数は渡さない。
function baseEnv(extra = {}) {
  return {
    ...Object.fromEntries(
      Object.entries({
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
      }).filter(([, value]) => value !== undefined),
    ),
    ...extra,
  };
}

function runTs(script, env = baseEnv(), cwd = root) {
  return execFileSync('node', ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// 合成したLambdaのTimeoutと環境変数を取り出す。環境変数の値がRefなどの場合は、検査用の固定文字列に置き換える。
const synthesized = JSON.parse(
  runTs(`
import { createRequire } from 'node:module';
const require = createRequire(${JSON.stringify(stackPath)});
const { App } = require('aws-cdk-lib');
const { Template } = require('aws-cdk-lib/assertions');
const { FoundationStack } = require(${JSON.stringify(stackPath)});
const stack = new FoundationStack(new App(), 'FoundationStack', {
  githubOrganization: 'example-org',
  githubAppName: 'saving-money-runner',
  adminRoleArn: ${JSON.stringify(adminRoleArn)},
  additionalReaderRoleArns: [],
  webhookReceiver: { rateLimit: 10, burstLimit: 20, reservedConcurrency: 5, maxBodyBytes: 6291456 },
});
const resources = Object.values(Template.fromStack(stack).toJSON().Resources);
const fns = resources.filter((r) => r.Type === 'AWS::Lambda::Function');
if (fns.length !== 1) throw new Error('Lambdaが1件ではありません');
const props = fns[0].Properties;
const env = {};
for (const [key, value] of Object.entries(props.Environment.Variables)) {
  env[key] = typeof value === 'string' ? value : 'https://example.invalid/placeholder';
}
process.stdout.write(JSON.stringify({ timeout: props.Timeout, env }));
`),
);

// handler.ts は読み込み時に環境変数を検査する。合成した環境変数を渡して読み込めること自体が、名前の一致の検査になる。
const handlerExports = JSON.parse(
  runTs(
    `
import { createRequire } from 'node:module';
const require = createRequire(${JSON.stringify(handlerPath)});
const { ENV_KEYS, LAMBDA_TIMEOUT_SECONDS } = require(${JSON.stringify(handlerPath)});
process.stdout.write(JSON.stringify({ envKeys: Object.values(ENV_KEYS), timeoutSeconds: LAMBDA_TIMEOUT_SECONDS }));
`,
    baseEnv(synthesized.env),
  ),
);

test('CDKが設定するLambdaの環境変数名は、handler.ts の ENV_KEYS と過不足なく一致する', () => {
  assert.deepEqual(Object.keys(synthesized.env).sort(), [...handlerExports.envKeys].sort());
});

test('LAMBDA_TIMEOUT_SECONDS は、CDKのLambdaタイムアウトと一致する', () => {
  assert.equal(handlerExports.timeoutSeconds, synthesized.timeout);
});

// デプロイ経路（cdk/bin/app.ts）を作業コピーで実行する。実ファイルの設定例は変えず、コピーの設定だけを差し替える。
const scratchBase = process.env.KIROCREW_SCRATCH ?? tmpdir();
const workDirs = [];
after(() => {
  for (const dir of workDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDeployCopy({ webhookReceiver, patchConfigModule }) {
  const dir = mkdtempSync(join(scratchBase, 'wiring-'));
  workDirs.push(dir);
  mkdirSync(join(dir, 'cdk', 'bin'), { recursive: true });
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'config'), { recursive: true });
  cpSync(join(root, 'cdk', 'lib'), join(dir, 'cdk', 'lib'), { recursive: true });
  cpSync(join(root, 'cdk', 'bin', 'app.ts'), join(dir, 'cdk', 'bin', 'app.ts'));
  cpSync(join(root, 'scripts', 'github-app'), join(dir, 'scripts', 'github-app'), {
    recursive: true,
  });
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  cpSync(join(root, 'package.json'), join(dir, 'package.json'));
  cpSync(join(root, 'pnpm-lock.yaml'), join(dir, 'pnpm-lock.yaml'));
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));

  const config = JSON.parse(readFileSync(join(root, 'config', 'github-app.example.json'), 'utf8'));
  config.organization = 'example-org';
  config.adminRoleArn = adminRoleArn;
  config.webhookReceiver = webhookReceiver;
  writeFileSync(join(dir, 'config', 'github-app.example.json'), JSON.stringify(config));

  if (patchConfigModule) {
    const modulePath = join(dir, 'cdk', 'lib', 'github-app-config.ts');
    const before = readFileSync(modulePath, 'utf8');
    const after = patchConfigModule(before);
    assert.notEqual(after, before, '検査の呼び出しを外す置換が当たっていません');
    writeFileSync(modulePath, after);
  }
  return dir;
}

function runApp(dir) {
  return spawnSync('node', ['--import', 'tsx', 'cdk/bin/app.ts'], {
    cwd: dir,
    encoding: 'utf8',
    env: baseEnv({ CDK_DEFAULT_ACCOUNT: accountId }),
  });
}

const allSet = { rateLimit: 10, burstLimit: 20, reservedConcurrency: 5 };

for (const key of Object.keys(allSet)) {
  test(`デプロイ経路は、${key} が null のとき、設定読込みの検査で拒否する`, () => {
    const result = runApp(makeDeployCopy({ webhookReceiver: { ...allSet, [key]: null } }));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /実デプロイの前に正の整数で設定してください/u);
    assert.match(result.stderr, new RegExp(key, 'u'));
  });
}

test('loadGitHubAppConfig が検証関数を呼ばなくなると、デプロイ経路は app.ts の検査で拒否する', () => {
  // app.ts の検査だけが残っても拒否されること（二重の防御のうち、app.ts側）を固定する。
  const dir = makeDeployCopy({
    webhookReceiver: { ...allSet, rateLimit: null },
    patchConfigModule: (source) =>
      source.replace('assertWebhookReceiverDeployable(config.webhookReceiver);', ''),
  });
  const result = runApp(dir);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /webhookReceiverの必須項目が未指定です/u);
});
