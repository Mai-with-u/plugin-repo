const LABEL = 'release-validation-failed';
const WEEK = 7 * 24 * 60 * 60 * 1000;

async function loadNotices(request, base, botLogin) {
  try {
    await request(`${base}/labels/${LABEL}`);
  } catch (error) {
    if (error.status !== 404) throw error;
    await request(`${base}/labels`, {
      method: 'POST', body: JSON.stringify({ name: LABEL, color: 'd93f0b', description: 'Release 校验失败通知' }),
    });
  }
  const seen = new Set();
  for (let page = 1; ; page++) {
    const batch = await request(`${base}/issues?state=all&labels=${LABEL}&per_page=100&page=${page}`);
    for (const issue of batch) {
      if (issue.pull_request || issue.user?.login !== botLogin) continue;
      const marker = issue.body?.match(/^<!-- release-validation-failed: (.+) -->/);
      if (marker) seen.add(marker[1]);
    }
    if (batch.length < 100) return seen;
  }
}

function createFailureNotifier({ request, repository = process.env.GITHUB_REPOSITORY,
  botLogin = process.env.MAI_REVIEW_BOT_LOGIN, now = Date.now(), warn = console.warn }) {
  const base = `/repos/${repository}`;
  let history;
  return async (plugin, previous, failures) => {
    const slug = plugin.repositoryUrl.slice('https://github.com/'.length).replace(/\/$/, '').replace(/\.git$/, '');
    const url = `https://github.com/${slug}`;
    let owner;
    for (const { tag, version, error, commit, author, publishedAt } of failures) {
      // 上线时只补发近期的存量失败，避免对多年历史版本集中开单。
      if (previous?.rejected_releases?.some(item => item.tag === tag) &&
          !(Date.parse(publishedAt) >= now - WEEK)) continue;
      try {
        history ??= loadNotices(request, base, botLogin);
        const seen = await history;
        const key = JSON.stringify([plugin.id, slug.toLowerCase(), version]);
        if (seen.has(key)) continue;
        owner ??= (await request(`/repos/${slug}`)).owner;
        const developer = owner.type === 'User' ? owner : author;
        const mention = developer?.type === 'User' && /^[a-z\d-]+$/i.test(developer.login || '')
          ? `@${developer.login}，` : '';
        // JSON 解析错误可能包含插件原文，避免插入 Markdown 或额外提及。
        const reasons = error.slice(0, 5000).replaceAll('@', '＠').replaceAll('`', '｀');
        const hint = error.includes('host_application.max_version')
          ? '如果不限制宿主最高版本，可以省略 `host_application.max_version`。\n\n' : '';
        const body = `<!-- release-validation-failed: ${key} -->\n\n` +
          `${mention}插件 \`${plugin.id}\` 的 [${tag}](${url}/releases/tag/${tag}) 未通过校验，无法进入审核。\n\n` +
          `检查的提交为 [${commit.slice(0, 7)}](${url}/tree/${commit})。请检查以下问题。\n\n` +
          `\`\`\`text\n${reasons}\n\`\`\`\n\n${hint}` +
          '请修复后更新 `_manifest.json` 中的 `version`，使用对应的新 Tag 发布 Release。' +
          '下一轮同步会自动校验，无需重新提交插件。请勿改写已收录的 Tag。';
        await request(`${base}/issues`, {
          method: 'POST', body: JSON.stringify({
            title: `[Release 校验失败] ${plugin.id} ${tag}`, body, labels: [LABEL],
          }),
        });
        seen.add(key);
      } catch (err) {
        // 通知故障不影响版本索引，也不能在无法读取历史时盲目开单。
        warn(`插件 ${plugin.id} ${tag} 校验失败通知未发送：${err.message}`);
      }
    }
  };
}

module.exports = { createFailureNotifier };
