const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFailureNotifier } = require('./notify_release_failure.cjs');
const { syncPlugin } = require('./sync_plugin_versions.cjs');

const plugin = { id: 'example.test', repositoryUrl: 'https://github.com/example/test' };
const botLogin = 'mai[bot]';
const now = Date.parse('2026-12-30T00:00:00Z');
const failure = { tag: 'v1.5.0', version: '1.5.0', commit: 'a'.repeat(40),
  author: { type: 'User', login: 'publisher' }, publishedAt: '2026-12-29T00:00:00Z', error: '缺少 sdk 声明' };

function fixture({ owner = { type: 'User', login: 'example' }, history = [], fail = '' } = {}) {
  const posts = [], warnings = [];
  const request = async (url, init) => {
    if (fail && (fail === 'POST' ? url.endsWith('/issues') && init.method === 'POST' : url.includes(fail))) throw new Error('不可用');
    if (url === '/repos/example/test') return { owner };
    if (url.endsWith('/labels/release-validation-failed')) throw Object.assign(new Error(), { status: 404 });
    if (url.endsWith('/labels') && init.method === 'POST') return {};
    if (url.includes('/issues?state=all&labels=release-validation-failed')) return history;
    if (url === '/repos/market/index/issues' && init.method === 'POST') return posts.push(JSON.parse(init.body));
    throw new Error(url);
  };
  const notify = createFailureNotifier({ request, repository: 'market/index', botLogin, now, warn: s => warnings.push(s) });
  return { notify, posts, warnings };
}

test('同一版本合并配置和清单错误，只通知一次，不触发审核或改变索引格式', async () => {
  const failures = [];
  const request = async url => {
    if (url.includes('/releases?')) return [{ tag_name: failure.tag, author: failure.author, published_at: failure.publishedAt }];
    if (url.includes('/git/ref/')) return { object: { type: 'commit', sha: failure.commit } };
    if (url.includes('/contents/?')) return [{ name: 'config.toml' }];
    const manifest = { version: failure.version, host_application: { min_version: '1.0.0', max_version: '1.99.99' } };
    return { type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify(manifest)).toString('base64') };
  };
  const result = await syncPlugin(plugin, undefined, request, plugin.id, () => assert.fail(), f => failures.push(f));
  assert.deepEqual(Object.keys(result.rejected_releases[0]), ['tag', 'version', 'error']);
  const { notify, posts, warnings } = fixture();
  await notify(plugin, result, failures);
  await notify(plugin, result, failures);
  assert.deepEqual(warnings, []);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].labels, ['release-validation-failed']);
  assert.match(posts[0].body, /@example，/);
  assert.match(posts[0].body, /config.toml/);
  assert.match(posts[0].body, /host_application.max_version 第一位和第二位不能填写 99/);
  assert.match(posts[0].body, /可以省略/);
  assert.ok(posts[0].body.includes(failure.commit));
  assert.ok(posts[0].body.includes('/releases/tag/v1.5.0'));
});

test('只信任机器人历史通知，关闭后不重开，新版本单独通知', async () => {
  const first = fixture();
  await first.notify(plugin, null, [failure]);
  const issue = { body: first.posts[0].body, state: 'closed', user: { login: botLogin } };
  const next = fixture({ history: [issue] });
  await next.notify(plugin, null, [failure, { ...failure, tag: 'v1.5.1', version: '1.5.1' }]);
  assert.equal(next.posts.length, 1);
  assert.match(next.posts[0].title, /1\.5\.1/);
  const fake = fixture({ history: [{ ...issue, user: { login: 'other' } }] });
  await fake.notify(plugin, null, [failure]);
  assert.equal(fake.posts.length, 1);
});

test('组织仓库仅提及真人发布者，错误原文不能额外提及用户', async () => {
  const { notify, posts } = fixture({ owner: { type: 'Organization' } });
  await notify(plugin, null, [{ ...failure, error: '```\n@someone' },
    { ...failure, version: '1.6.0', tag: 'v1.6.0', author: { type: 'Bot', login: 'bot' } }]);
  assert.match(posts[0].body, /@publisher，/);
  assert.doesNotMatch(posts[0].body, /@someone/);
  assert.doesNotMatch(posts[1].body, /@/);
});

test('跳过存量旧错误，首次发现的错误仍通知', async () => {
  const { notify, posts } = fixture();
  const old = { ...failure, publishedAt: '2026-01-01T00:00:00Z' };
  await notify(plugin, { rejected_releases: [old] }, [old]);
  assert.equal(posts.length, 0);
  await notify(plugin, { rejected_releases: [] }, [old]);
  assert.equal(posts.length, 1);
});

test('读取历史或创建通知失败只告警，历史不可用时不开单', async () => {
  for (const fail of ['/issues?', 'POST', '/example/test']) {
    const { notify, warnings, posts } = fixture({ fail });
    await notify(plugin, null, [failure]);
    assert.equal(warnings.length, 1);
    assert.equal(posts.length, 0);
  }
});
