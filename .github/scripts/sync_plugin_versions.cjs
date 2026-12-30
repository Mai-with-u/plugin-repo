const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { VERSION, compareVersions, collectManifestErrors } = require('./validate_manifest.cjs');
const SHA = /^[0-9a-f]{40}$/;

function validateManifest(manifest, version, expectedId, newRelease = true) {
  const errors = collectManifestErrors(manifest, { historical: !newRelease });
  if (manifest?.version !== version) errors.push('Tag 与 manifest.version 不一致');
  if (manifest?.manifest_version === 2 && expectedId && manifest.id !== expectedId) errors.push('发布版本改变了插件 ID');
  assert.ok(!errors.length, errors.join('\n'));
}

function createGithubClient(token = process.env.GITHUB_TOKEN) {
  return async function request(resource, init = {}) {
    const response = await fetch(`https://api.github.com${resource}`, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      const error = new Error(`GitHub ${response.status}：${resource}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  };
}

async function syncPlugin(plugin, previous, request, expectedId, admit = async () => false, onRejected = () => {}) {
  const match = plugin.repositoryUrl.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)\/?$/);
  assert.ok(match, `不支持的仓库地址：${plugin.repositoryUrl}`);
  const base = `/repos/${match[1]}/${match[2].replace(/\.git$/, '')}`;
  if (previous?.versions.length) {
    assert.equal(previous.repositoryUrl, plugin.repositoryUrl, '已有发布记录的仓库变更需要人工迁移');
  }
  const releases = [];
  for (let page = 1; ; page++) {
    const batch = await request(`${base}/releases?per_page=100&page=${page}`);
    assert.ok(Array.isArray(batch), 'Release 列表无效');
    releases.push(...batch.filter(release => !release.draft));
    if (batch.length < 100) break;
  }
  // 保留已发布的历史快照；远端删除的 Release 标记为撤回，不能继续推荐安装。
  // 修复已批准改名的旧索引；只移出明确登记为历史别名的身份，不改写源码快照。
  const migratedIds = new Set(plugin.aliases || []);
  const retainedVersions = (previous?.versions || []).filter(item =>
    item.manifest?.manifest_version !== 2 || item.manifest.id === previous.manifest_id || !migratedIds.has(item.manifest.id));
  const versions = new Map(retainedVersions.map(item => [item.version, { ...item, yanked: true }]));
  const seenVersions = new Set();
  const ignoredTags = [];
  const rejectedReleases = [];
  function reject(release, version, commit, error) {
    const failure = { tag: release.tag_name, version, error };
    rejectedReleases.push(failure);
    onRejected({ ...failure, commit, author: release.author, publishedAt: release.published_at });
  }
  let manifestId = previous?.manifest_id || expectedId;
  for (const release of releases) {
    const version = release.tag_name.replace(/^v/, '');
    if (!VERSION.test(version)) {
      ignoredTags.push(release.tag_name);
      continue;
    }
    assert.ok(!seenVersions.has(version), `多个 Release 使用同一版本：${version}`);
    seenVersions.add(version);
    const tag = await request(`${base}/git/ref/tags/${encodeURIComponent(release.tag_name)}`);
    let object = tag.object;
    for (let depth = 0; object.type === 'tag'; depth++) {
      assert.ok(depth < 10, 'Tag 嵌套层级过多');
      assert.match(object.sha, SHA);
      object = (await request(`${base}/git/tags/${object.sha}`)).object;
    }
    assert.equal(object.type, 'commit', 'Tag 必须指向 commit');
    assert.match(object.sha, SHA);
    const old = versions.get(version);
    if (old && (old.commit !== object.sha || old.tag !== release.tag_name)) {
      reject(release, version, object.sha, old.commit !== object.sha
          ? `已发布版本 ${version} 的 commit 被修改（actual ${object.sha} / expected ${old.commit}）`
          : `已发布版本 ${version} 的 Tag 被修改（actual ${release.tag_name} / expected ${old.tag}）`);
      // 保留原始快照并维持 yanked，不接受替换源码，也不阻断其他版本的审核。
      continue;
    }
    let manifest = old?.manifest;
    const releaseErrors = [];
    if (!old) {
      // 检查待收录的固定 commit；接口失败不能当作文件不存在。
      const entries = await request(`${base}/contents/?ref=${object.sha}`);
      assert.ok(Array.isArray(entries), '仓库根目录响应无效');
      if (entries.some(entry => entry.name === 'config.toml')) {
        releaseErrors.push('仓库根目录不能包含 config.toml');
      }
    }
    try {
      if (!manifest) {
        const file = await request(`${base}/contents/_manifest.json?ref=${object.sha}`);
        assert.equal(file.type, 'file', '_manifest.json 必须是普通文件');
        assert.equal(file.encoding, 'base64');
        manifest = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
      }
      validateManifest(manifest, version, old ? old.manifest?.id : manifestId, !old);
    } catch (error) {
      // 历史 Release 格式错误单独隔离并公开原因，不影响同插件已经验证的其他版本。
      // 已收录版本和网络故障不能按格式错误跳过，否则可能把暂时不可访问误判为撤回。
      if (old || !(error instanceof assert.AssertionError || error instanceof SyntaxError || error.status === 404)) throw error;
      releaseErrors.push(error.status === 404 ? '仓库根目录缺少 _manifest.json' :
        error instanceof SyntaxError ? `_manifest.json 不是有效的 JSON：${error.message}` : error.message);
    }
    if (releaseErrors.length) {
      reject(release, version, object.sha, releaseErrors.join('\n'));
      continue;
    }
    if (!old && manifest.manifest_version === 2) manifestId = manifest.id;
    const candidate = {
      version, tag: release.tag_name, commit: object.sha,
      prerelease: Boolean(release.prerelease), yanked: false,
      published_at: release.published_at, release_url: release.html_url,
      release_notes: release.body || '', manifest,
    };
    if (old || await admit(plugin, candidate)) versions.set(version, old ? { ...old, yanked: false } : candidate);
  }
  return {
    id: plugin.id, manifest_id: manifestId || plugin.id, repositoryUrl: plugin.repositoryUrl,
    mode: versions.size || rejectedReleases.length || seenVersions.size ? 'releases' : 'branch',
    versions: [...versions.values()].sort((a, b) => compareVersions(b.version, a.version)),
    ignored_tags: ignoredTags,
    rejected_releases: rejectedReleases,
  };
}

function skipConflictingPlugins(plugins, warn = console.warn) {
  const identities = new Map();
  const unique = [];
  for (const plugin of plugins) {
    const aliases = [...new Set([plugin.id, plugin.manifest_id].filter(Boolean))];
    const conflict = aliases.find(alias => identities.has(alias.toLowerCase()));
    if (conflict) {
      warn(`跳过插件 ${plugin.id}：ID ${conflict} 与 ${identities.get(conflict.toLowerCase())} 冲突`);
      continue;
    }
    unique.push(plugin);
    for (const alias of aliases) identities.set(alias.toLowerCase(), plugin.id);
  }
  return unique;
}

async function main() {
  const root = path.resolve(__dirname, '../..');
  const output = path.join(root, 'plugin_versions.json');
  const plugins = JSON.parse(fs.readFileSync(path.join(root, 'plugins.json'), 'utf8'));
  const details = JSON.parse(fs.readFileSync(path.join(root, 'plugin_details.json'), 'utf8'));
  const previous = fs.existsSync(output) ? JSON.parse(fs.readFileSync(output, 'utf8')) : { schema_version: 1, plugins: [] };
  assert.equal(previous.schema_version, 1, '不支持的版本索引协议');
  const request = createGithubClient();
  const { createReleaseGate } = require('./release_review.cjs');
  const admit = await createReleaseGate({ root, request });
  const { createFailureNotifier } = require('./notify_release_failure.cjs');
  const notify = createFailureNotifier({ request });
  const result = [];
  let warnings = 0;
  const ids = new Set();
  const retryErrorsOnly = process.argv.includes('--retry-errors');
  for (const plugin of plugins) {
    // 与现有详情索引一致，不把登记文件中的示例占位项当成真实插件。
    if (plugin.id === 'MaiM-with-u.example-plugin1') continue;
    if (ids.has(plugin.id.toLowerCase())) {
      console.warn(`跳过重复的插件索引 ID：${plugin.id}`);
      continue;
    }
    ids.add(plugin.id.toLowerCase());
    const old = previous.plugins.find(item => item.id === plugin.id);
    if (retryErrorsOnly && old && !old.sync_error && !old.rejected_releases?.length) {
      result.push(old);
      continue;
    }
    try {
      const expectedId = details.find(item => item.id === plugin.id)?.manifest?.id;
      const failures = [];
      const synced = await syncPlugin(plugin, old, request, expectedId, admit, failure => failures.push(failure));
      await admit.flush(plugin, old);
      if (synced.rejected_releases.length) {
        warnings++;
        console.warn(`插件 ${plugin.id} 有 ${synced.rejected_releases.length} 个 Release 校验失败，详见索引 rejected_releases`);
        await notify(plugin, old, failures);
      }
      result.push(synced);
      console.log(`已同步：${plugin.id}`);
    } catch (error) {
      warnings++;
      console.warn(`跳过插件 ${plugin.id} 的本次同步：${error.message}`);
      // 错误显式进入索引，客户端必须停止安装该项；不能把失败误认为没有 Release。
      result.push({
        ...(old || { id: plugin.id, repositoryUrl: plugin.repositoryUrl, mode: 'branch', versions: [] }),
        sync_error: error.message,
      });
    }
  }
  const uniqueResult = skipConflictingPlugins(result);
  const temporary = `${output}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ schema_version: 1, plugins: uniqueResult }, null, 2)}\n`);
  fs.renameSync(temporary, output);
  if (warnings) console.warn(`同步完成：${warnings} 个插件的异常已跳过，详情已写入版本索引`);
}

module.exports = { compareVersions, createGithubClient, skipConflictingPlugins, syncPlugin, validateManifest };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
