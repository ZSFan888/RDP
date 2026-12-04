import { all, initialize } from './db.js';
import { decrypt, digest, encrypt, hashPassword, randomToken, verifyPassword } from './crypto.js';
import { github, GitHubError, publish, repoPath, verifyRunner, workflow } from './github.js';

const sessionName = 'windows_console';
const sessionTime = 7 * 24 * 60 * 60;
const active = "('starting','authorizing','ready','stopping')";
const selectMachine = `SELECT m.*, r.full_name, r.github_id, r.account_id FROM machines m
  JOIN repositories r ON m.repo_id = r.id`;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(value, status = 200, headers = {}) {
  return Response.json(value, { status, headers: {
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers
  } });
}

async function readJson(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) {
    throw new ApiError(415, '请发送 JSON 数据');
  }
  let body;
  try {
    body = await request.json();
  } catch {
    throw new ApiError(400, 'JSON 格式有误');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, '请求格式有误');
  return body;
}

function string(value, name, maximum = 512) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maximum) {
    throw new ApiError(400, `请填写有效的${name}`);
  }
  return value.trim();
}

function sessionCookie(url, token, age) {
  return `${sessionName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${url.protocol === 'https:' ? '; Secure' : ''}`;
}

async function sessionHash(request) {
  const cookies = request.headers.get('Cookie') ?? '';
  const token = cookies.match(/(?:^|;\s*)windows_console=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
  return token ? digest(token) : null;
}

async function hasAccess(db, request, settings) {
  if (!settings.initialized) return false;
  if (!settings.password_hash) return true;
  const hash = await sessionHash(request);
  if (!hash) return false;
  return Boolean(await db.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND expires > ? AND generation = ?')
    .bind(hash, Date.now(), settings.generation).first());
}

async function createSession(db, url, generation, protectedMode) {
  if (!protectedMode) return sessionCookie(url, '', 0);
  const token = randomToken();
  await db.batch([
    db.prepare('DELETE FROM sessions WHERE expires <= ? OR generation <> ?').bind(Date.now(), generation),
    db.prepare('INSERT INTO sessions (token_hash, expires, generation) VALUES (?, ?, ?)')
      .bind(await digest(token), Date.now() + sessionTime * 1000, generation)
  ]);
  return sessionCookie(url, token, sessionTime);
}

async function checkAttempt(db, request) {
  const now = Math.floor(Date.now() / 600000);
  const client = await digest(request.headers.get('CF-Connecting-IP') ?? 'local');
  const [, attempt] = await db.batch([
    db.prepare('DELETE FROM login_attempts WHERE window < ?').bind(now - 1),
    db.prepare(`INSERT INTO login_attempts (client, window, hits) VALUES (?, ?, 1)
      ON CONFLICT(client, window) DO UPDATE SET hits = MIN(hits + 1, 9) RETURNING hits`).bind(client, now)
  ]);
  if (attempt.results[0].hits > 8) throw new ApiError(429, '尝试次数过多，请稍后再试');
  return { client, now };
}

async function accountToken(db, settings, id) {
  const account = await db.prepare('SELECT * FROM accounts WHERE id = ?').bind(id).first();
  if (!account) throw new ApiError(404, '找不到 GitHub 账号');
  return decrypt(settings.data_key, account.token, `account:${account.id}`);
}

async function addAccount(db, settings, body) {
  let stage = 'validate';
  try {
    const token = string(body.token, 'GitHub Token', 1024);
    stage = 'github_profile';
    const profile = await github(token, '/user');
    if (!Number.isSafeInteger(profile.id) || typeof profile.login !== 'string' || !/^[A-Za-z0-9-]{1,39}$/.test(profile.login)) {
      throw new ApiError(502, 'GitHub 返回的账号信息无效');
    }
    const githubId = String(profile.id);
    const id = `gh-${githubId}`;
    stage = 'encrypt_token';
    const locked = await encrypt(settings.data_key, token, `account:${id}`);
    stage = 'save_account';
    await db.prepare(`INSERT INTO accounts (id, github_id, login, token) VALUES (?, ?, ?, ?)
      ON CONFLICT(github_id) DO UPDATE SET login = excluded.login, token = excluded.token`).bind(id, githubId, profile.login, locked).run();
    return json({ id, login: profile.login }, 201);
  } catch (error) {
    if (error instanceof ApiError || error instanceof GitHubError) throw error;
    console.error('GitHub account save failed', stage, error?.name ?? 'Error', error?.message ?? 'unknown error');
    if (stage === 'save_account') return json({ error: 'GitHub 账号已验证，但无法写入 D1。请确认当前 Pages 生产部署已绑定可写入的 DB 数据库。' }, 503);
    if (stage === 'encrypt_token') return json({ error: 'GitHub 账号已验证，但加密保存失败。请在 Cloudflare 中重新部署 Pages Functions。' }, 500);
    return json({ error: '保存 GitHub 账号失败，请查看 Cloudflare Workers & Pages 的实时日志中的阶段信息。' }, 502);
  }
}

async function saveRepository(db, settings, url, body, existingId) {
  const mode = body.mode;
  if (!['browser', 'key'].includes(mode)) throw new ApiError(400, '请选择 Tailscale 授权方式');
  const tailKey = body.tailKey ? string(body.tailKey, 'Tailscale 设备授权密钥', 1024) : null;
  if (tailKey && !tailKey.startsWith('tskey-auth-')) throw new ApiError(400, '请填写以 tskey-auth- 开头的设备授权密钥');

  let repository;
  let token;
  if (existingId) {
    repository = await db.prepare('SELECT * FROM repositories WHERE id = ?').bind(existingId).first();
    if (!repository) throw new ApiError(404, '找不到仓库');
    token = await accountToken(db, settings, repository.account_id);
    const current = await github(token, repoPath(repository.full_name));
    if (String(current.id) !== repository.github_id || !current.private) throw new ApiError(409, '仓库已变更或不再是私有仓库');
    repository.branch = current.default_branch;
  } else {
    const account = string(body.accountId, 'GitHub 账号');
    const name = string(body.name, '仓库名');
    const create = body.operation === 'create';
    if (!create && body.operation !== 'existing') throw new ApiError(400, '请选择仓库来源');
    if (!(create ? /^[\w.-]{1,100}$/ : /^[\w.-]{1,100}\/[\w.-]{1,100}$/).test(name) || name.split('/').some(part => part === '.' || part === '..')) {
      throw new ApiError(400, create ? '仓库名只能包含字母、数字、短横线、下划线和点' : '请使用 owner/repo 格式填写仓库');
    }
    if (mode === 'key' && !tailKey) throw new ApiError(400, '请填写 Tailscale 设备授权密钥');
    token = await accountToken(db, settings, account);
    const remote = create ? await github(token, '/user/repos', 'POST', { name, private: true, auto_init: true }) :
      await github(token, repoPath(name));
    if (!remote.private) throw new ApiError(400, '请选择私有 GitHub 仓库');
    const id = `repo-${remote.id}`;
    const inserted = await db.prepare(`INSERT OR IGNORE INTO repositories (id, github_id, account_id, full_name, branch, origin, mode)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, String(remote.id), account, remote.full_name, remote.default_branch, url.origin, mode).run();
    if (!inserted.meta.changes) throw new ApiError(409, '此仓库已添加，请从列表更新');
    repository = await db.prepare('SELECT * FROM repositories WHERE id = ?').bind(id).first();
  }

  if (mode === 'key' && !tailKey) {
    try {
      await github(token, `${repoPath(repository.full_name)}/actions/secrets/CLOUD_PC_TAILSCALE_AUTH_KEY`);
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) throw new ApiError(400, '请填写 Tailscale 设备授权密钥');
      throw error;
    }
  }
  await publish(token, repository, url.origin, mode, mode === 'key' ? tailKey : null);
  await db.prepare('UPDATE repositories SET branch = ?, origin = ?, mode = ?, configured = 1 WHERE id = ?')
    .bind(repository.branch, url.origin, mode, repository.id).run();
  return json({ id: repository.id, name: repository.full_name }, existingId ? 200 : 201);
}

async function loadMachine(db, id) {
  return db.prepare(`${selectMachine} WHERE m.id = ?`).bind(id).first();
}

async function startMachine(db, settings, url, body) {
  const repoId = string(body.repoId, '仓库');
  const repository = await db.prepare('SELECT * FROM repositories WHERE id = ? AND configured = 1').bind(repoId).first();
  if (!repository) throw new ApiError(400, '请先在管理后台配置仓库');
  if (repository.origin !== url.origin) throw new ApiError(409, '当前网址与工作流配置不同，请在此网址打开后台并重新保存仓库');
  const token = await accountToken(db, settings, repository.account_id);
  const id = crypto.randomUUID();
  const now = Date.now();
  const workflowRef = `${repository.full_name}/${workflow}@refs/heads/${repository.branch}`;
  await db.prepare(`INSERT INTO machines (id, repo_id, workflow_ref, origin, state, created_at, updated_at, last_check)
    VALUES (?, ?, ?, ?, 'starting', ?, ?, ?)`).bind(id, repository.id, workflowRef, repository.origin, now, now, now).run();
  try {
    const run = await github(token, `${repoPath(repository.full_name)}/actions/workflows/cloud-pc.yml/dispatches`, 'POST', {
      ref: repository.branch, inputs: { machine_id: id }
    });
    if (run?.workflow_run_id) {
      await db.prepare('UPDATE machines SET run_id = ? WHERE id = ? AND (run_id IS NULL OR run_id = ?)')
        .bind(String(run.workflow_run_id), id, String(run.workflow_run_id)).run();
    }
  } catch (error) {
    if (error instanceof GitHubError && error.status < 500) {
      await db.prepare("UPDATE machines SET state = 'failed', detail = ?, updated_at = ? WHERE id = ? AND run_id IS NULL")
        .bind(`GitHub ${error.status} · ${error.message}`, Date.now(), id).run();
      throw error;
    }
    await db.prepare("UPDATE machines SET detail = '正在确认 GitHub 是否已接收请求' WHERE id = ? AND run_id IS NULL").bind(id).run();
  }
  return json({ id }, 201);
}

async function clearConnection(db, machine, state, detail) {
  await db.prepare('UPDATE machines SET state = ?, detail = ?, auth = NULL, connection = NULL, updated_at = ? WHERE id = ?')
    .bind(state, detail, Date.now(), machine.id).run();
}

async function reconcile(db, settings, machine) {
  const now = Date.now();
  const locked = await db.prepare(`UPDATE machines SET last_check = ? WHERE id = ? AND last_check <= ? AND state IN ${active}`)
    .bind(now, machine.id, now - 16000).run();
  if (!locked.meta.changes) return;
  const token = await accountToken(db, settings, machine.account_id);
  const path = repoPath(machine.full_name);
  let result;
  if (machine.run_id) {
    result = await github(token, `${path}/actions/runs/${machine.run_id}`);
  } else {
    const since = new Date(machine.created_at - 30000).toISOString();
    const results = await github(token, `${path}/actions/workflows/cloud-pc.yml/runs?event=workflow_dispatch&per_page=50&created=${encodeURIComponent(`>=${since}`)}`);
    result = results.workflow_runs.find(run => run.display_title === `Cloud PC ${machine.id}`);
    if (!result) {
      if (now - machine.created_at > 15 * 60_000) await clearConnection(db, machine, 'failed', 'GitHub 没有返回对应的工作流运行');
      return;
    }
    await db.prepare('UPDATE machines SET run_id = ? WHERE id = ? AND run_id IS NULL').bind(String(result.id), machine.id).run();
  }
  if (result.status === 'completed') {
    const current = await loadMachine(db, machine.id);
    const closed = current.state === 'stopping' || ['success', 'cancelled', 'timed_out'].includes(result.conclusion);
    await clearConnection(db, machine, closed ? 'closed' : 'failed', result.conclusion === 'timed_out' ? 'GitHub 运行时间已到' :
      (closed ? null : current.detail ?? '工作流提前结束，请查看 GitHub 运行记录'));
  } else if ((await loadMachine(db, machine.id)).state === 'stopping') {
    try {
      await github(token, `${path}/actions/runs/${result.id}/cancel`, 'POST');
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 409)) throw error;
    }
  }
}

async function listMachines(db, settings) {
  const due = await all(db, `${selectMachine} WHERE m.state IN ${active} AND m.last_check <= ? ORDER BY m.last_check LIMIT 8`, Date.now() - 16000);
  const checks = await Promise.allSettled(due.map(machine => reconcile(db, settings, machine)));
  const records = await all(db, `${selectMachine} ORDER BY created_at DESC LIMIT 100`);
  const machines = await Promise.all(records.map(async machine => ({
    id: machine.id, repository: machine.full_name, state: machine.state, detail: machine.detail,
    createdAt: machine.created_at, updatedAt: machine.updated_at,
    runUrl: machine.run_id ? `https://github.com/${machine.full_name}/actions/runs/${machine.run_id}` : null,
    auth: machine.state === 'authorizing' && machine.auth ? await decrypt(settings.data_key, machine.auth, `auth:${machine.id}`) : null,
    connection: machine.state === 'ready' && machine.connection ? JSON.parse(await decrypt(settings.data_key, machine.connection, `connection:${machine.id}`)) : null
  })));
  return json({ machines, checkError: checks.some(check => check.status === 'rejected') ? '部分运行状态暂时无法更新。请检查 GitHub Token 权限和运行记录。' : null });
}

async function stopMachine(db, settings, id) {
  const machine = await loadMachine(db, id);
  if (!machine) throw new ApiError(404, '找不到这台电脑');
  if (['closed', 'failed', 'stopping'].includes(machine.state)) return json({ id, state: machine.state });
  const marked = await db.prepare(`UPDATE machines SET state = 'stopping', updated_at = ? WHERE id = ? AND state IN ${active} AND state <> 'stopping'`)
    .bind(Date.now(), id).run();
  if (!marked.meta.changes) return json({ id, state: (await loadMachine(db, id)).state });
  try {
    const current = await loadMachine(db, id);
    if (current.run_id) {
      const token = await accountToken(db, settings, current.account_id);
      await github(token, `${repoPath(current.full_name)}/actions/runs/${current.run_id}/cancel`, 'POST');
    }
  } catch (error) {
    if (!(error instanceof GitHubError && error.status === 409)) {
      await db.prepare("UPDATE machines SET state = ?, updated_at = ? WHERE id = ? AND state = 'stopping'")
        .bind(machine.state, Date.now(), id).run();
      throw error;
    }
  }
  await db.prepare('UPDATE machines SET last_check = 0 WHERE id = ?').bind(id).run();
  return json({ id, state: 'stopping' });
}

function tailAddress(value) {
  if (typeof value !== 'string' || !/^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)) return false;
  const [, second, third, fourth] = value.split('.').map(Number);
  return second >= 64 && second <= 127 && third <= 255 && fourth <= 255;
}

function tailUrl(input) {
  if (typeof input !== 'string' || input.length > 2000) return null;
  try {
    const url = new URL(input);
    if (url.protocol === 'https:' && ['login.tailscale.com', 'controlplane.tailscale.com'].includes(url.hostname) &&
        !url.port && !url.username && !url.password && /^\/a\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) return url.href;
  } catch {
    return null;
  }
  return null;
}

async function runnerCallback(db, settings, request, id) {
  const machine = await loadMachine(db, id);
  if (!machine) throw new ApiError(404, '找不到运行记录');
  const jwt = (request.headers.get('Authorization') ?? '').match(/^Bearer (\S+)$/)?.[1];
  const runId = await verifyRunner(jwt, machine);
  if (!runId) throw new ApiError(401, '无法验证工作流身份');
  const body = await readJson(request);
  let auth = null;
  let connection = null;
  const detailMessages = {
    installing: '正在安装 Tailscale', connecting: '正在连接 Tailscale',
    approval: '请在 Tailscale 管理后台批准这台设备',
    install_failed: 'Tailscale 安装失败，请查看 GitHub 运行记录',
    connection_failed: 'Tailscale 未能连接，请检查授权方式、密钥或设备审批',
    rdp_failed: '无法启动远程桌面，请查看 GitHub 运行记录'
  };
  const detail = Object.hasOwn(detailMessages, body.detail) ? detailMessages[body.detail] : null;
  if (body.state === 'authorizing') {
    if (body.url && !tailUrl(body.url)) throw new ApiError(400, '授权链接无效');
    if (body.url) auth = await encrypt(settings.data_key, tailUrl(body.url), `auth:${id}`);
    if (!auth && body.detail !== 'approval') throw new ApiError(400, '缺少授权信息');
  } else if (body.state === 'ready') {
    if (!tailAddress(body.ip) || body.username !== 'RDP' || typeof body.password !== 'string' ||
        body.password.length < 16 || body.password.length > 128) throw new ApiError(400, '连接信息无效');
    connection = await encrypt(settings.data_key, JSON.stringify({ ip: body.ip, username: body.username, password: body.password }), `connection:${id}`);
  } else if (!['starting', 'failed'].includes(body.state)) {
    throw new ApiError(400, '工作流状态无效');
  }
  await db.prepare(`UPDATE machines SET run_id = COALESCE(run_id, ?),
      state = CASE WHEN state = 'stopping' THEN state ELSE ? END, detail = ?, auth = ?, connection = ?, updated_at = ?
    WHERE id = ? AND (run_id IS NULL OR run_id = ?) AND
    (state IN ('starting','stopping') OR (state = 'authorizing' AND ? <> 'starting'))`)
    .bind(runId, body.state, detail, auth, connection, Date.now(), id, runId, body.state).run();
  if ((await loadMachine(db, id)).state === 'stopping') return json({ stopping: true });
  return json({ ok: true });
}

export async function onRequest({ request, env, next }) {
  const url = new URL(request.url);
  let stage = 'initialize';
  const isApi = url.pathname.startsWith('/api/');
  if (!isApi && url.pathname !== '/' && !/^\/admin\/?$/.test(url.pathname)) return next();
  try {
    if (!env.DB) throw new ApiError(503, '请在 Cloudflare Pages 绑定名为 DB 的 D1 数据库');
    const db = env.DB;
    const settings = await initialize(db);
    stage = 'route';
    if (!isApi) return next();
    const path = url.pathname;
    const method = request.method;
    const runnerId = path.match(/^\/api\/runner\/([0-9a-f-]{36})$/)?.[1];
    if (runnerId && method === 'POST') return await runnerCallback(db, settings, request, runnerId);
    if (!['GET', 'POST'].includes(method)) throw new ApiError(405, '不支持此请求方法');
    if (method === 'POST' && request.headers.get('Origin') !== url.origin) throw new ApiError(403, '请从控制台操作');
    const protectedMode = Boolean(settings.password_hash);
    const authenticated = await hasAccess(db, request, settings);
    if (path === '/api/status' && method === 'GET') return json({ initialized: Boolean(settings.initialized), protected: protectedMode, authenticated });
    if (path === '/api/setup' && method === 'POST') {
      if (settings.initialized) throw new ApiError(409, '后台已经初始化');
      const { password } = await readJson(request);
      if (typeof password !== 'string') throw new ApiError(400, '密码必须是文本');
      const updated = await db.prepare('UPDATE settings SET initialized = 1, password_hash = ? WHERE id = 1 AND initialized = 0')
        .bind(password === '' ? null : await hashPassword(password)).run();
      if (!updated.meta.changes) throw new ApiError(409, '后台已经初始化');
      return json({ ok: true }, 201, { 'Set-Cookie': await createSession(db, url, settings.generation, password !== '') });
    }
    if (path === '/api/login' && method === 'POST') {
      if (!settings.initialized) throw new ApiError(409, '请先初始化后台');
      if (!protectedMode) return json({ ok: true });
      const { password } = await readJson(request);
      const attempt = await checkAttempt(db, request);
      if (typeof password !== 'string' || !await verifyPassword(password, settings.password_hash)) throw new ApiError(401, '密码有误');
      await db.prepare('DELETE FROM login_attempts WHERE client = ? AND window = ?').bind(attempt.client, attempt.now).run();
      return json({ ok: true }, 200, { 'Set-Cookie': await createSession(db, url, settings.generation, true) });
    }
    if (!authenticated) throw new ApiError(401, settings.initialized ? '请先登录管理后台' : '请先初始化管理后台');
    if (path === '/api/logout' && method === 'POST') {
      const hash = await sessionHash(request);
      if (hash) await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(hash).run();
      return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(url, '', 0) });
    }
    if (path === '/api/admin/password' && method === 'POST') {
      const { password } = await readJson(request);
      if (typeof password !== 'string') throw new ApiError(400, '密码必须是文本');
      const updated = await db.prepare('UPDATE settings SET password_hash = ?, generation = generation + 1 WHERE id = 1 AND generation = ?')
        .bind(password === '' ? null : await hashPassword(password), settings.generation).run();
      if (!updated.meta.changes) throw new ApiError(409, '密码已更新，请刷新页面');
      return json({ ok: true }, 200, { 'Set-Cookie': await createSession(db, url, settings.generation + 1, password !== '') });
    }
    if (path === '/api/admin/config' && method === 'GET') {
      const accounts = await all(db, 'SELECT id, login FROM accounts ORDER BY created_at');
      const repositories = await all(db, 'SELECT id, full_name AS name, account_id AS accountId, mode, configured, origin FROM repositories ORDER BY created_at');
      return json({ accounts, repositories });
    }
    if (path === '/api/admin/accounts' && method === 'POST') {
      stage = 'github_account';
      return await addAccount(db, settings, await readJson(request));
    }
    if (path === '/api/admin/repositories' && method === 'POST') return await saveRepository(db, settings, url, await readJson(request));
    const repoId = path.match(/^\/api\/admin\/repositories\/(repo-\d+)$/)?.[1];
    if (repoId && method === 'POST') return await saveRepository(db, settings, url, await readJson(request), repoId);
    if (path === '/api/repositories' && method === 'GET') {
      return json({ repositories: await all(db, 'SELECT id, full_name AS name FROM repositories WHERE configured = 1 AND origin = ? ORDER BY created_at', url.origin) });
    }
    if (path === '/api/machines' && method === 'GET') return await listMachines(db, settings);
    if (path === '/api/machines' && method === 'POST') return await startMachine(db, settings, url, await readJson(request));
    const stopId = path.match(/^\/api\/machines\/([0-9a-f-]{36})\/stop$/)?.[1];
    if (stopId && method === 'POST') return await stopMachine(db, settings, stopId);
    throw new ApiError(404, '找不到此接口');
  } catch (error) {
    if (error instanceof ApiError) return json({ error: error.message }, error.status);
    if (error instanceof GitHubError) return json({ error: `GitHub ${error.status} · ${error.message}` }, 502);
    const diagnosticId = crypto.randomUUID();
    const code = error?.code ?? error?.cause?.code ?? null;
    console.error('Windows Console request failed', diagnosticId, stage, error?.name ?? 'Error', code);
    return json({
      error: '请求失败',
      diagnosticId,
      diagnostic: { stage, type: error?.name ?? 'Error', code }
    }, 500);
  }
}
