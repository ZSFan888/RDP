import { fromBase64, sealSecret } from './crypto.js';
import template from './runner-template.generated.js';

export const workflow = '.github/workflows/cloud-pc.yml';

export class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function connectionError(error) {
  const code = error?.cause?.code ?? error?.code;
  if (error?.name === 'TimeoutError' || code === 'ETIMEDOUT') return '连接超时';
  if (code === 'ECONNREFUSED') return '连接被拒绝';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'DNS 查询失败';
  if (code === 'ECONNRESET') return '连接被重置';
  if (error?.name === 'AbortError') return '请求已中断';
  return '网络请求失败';
}

export async function github(token, path, method = 'GET', body) {
  let response;
  const readOnly = method === 'GET';
  for (let attempt = 0; attempt < (readOnly ? 3 : 1); attempt++) {
    try {
      response = await fetch(`https://api.github.com${path}`, {
        method, redirect: 'manual', signal: AbortSignal.timeout(12000),
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2026-03-10',
          'User-Agent': 'rdp-console',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (error) {
      const code = error?.cause?.code ?? error?.code ?? null;
      if (readOnly && attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 200 * (attempt + 1)));
        continue;
      }
      const reason = connectionError(error);
      const type = error?.name ?? 'Error';
      const causeType = error?.cause?.name;
      console.error('GitHub API request failed', type, causeType ?? 'no_cause_type', reason, code ?? 'no_error_code');
      throw new GitHubError(502, `GitHub API 请求失败（${reason}；${type}${causeType ? ` → ${causeType}` : ''}${code ? ` · ${code}` : ''}）。请稍后重试。`);
    }

    if (readOnly && attempt < 2 && (response.status === 429 || response.status >= 500)) {
      await response.body?.cancel();
      await new Promise(resolve => setTimeout(resolve, 200 * (attempt + 1)));
      continue;
    }
    break;
  }
  if (response.status >= 300 && response.status < 400) {
    throw new GitHubError(502, 'GitHub API 返回重定向。请确认仓库所有者和名称仍然有效。');
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    if (response.status === 401) {
      throw new GitHubError(401, 'Token 无效、过期、尚未生效，或访问了错误的 GitHub API 地址。请在 GitHub 创建的 Token 设置中启用它后重试。');
    }
    throw new GitHubError(response.status, typeof payload.message === 'string' ? payload.message.slice(0, 240) : '请求失败');
  }
  return response.status === 204 || response.status === 202 ? null : response.json();
}

export function repoPath(name) {
  return `/repos/${name.split('/').map(encodeURIComponent).join('/')}`;
}

export async function publish(token, repository, origin, mode, tailKey) {
  const path = repoPath(repository.full_name);
  const filePath = `${path}/contents/${workflow}`;
  const existing = await github(token, `${filePath}?ref=${encodeURIComponent(repository.branch)}`).catch(error => {
    if (error instanceof GitHubError && error.status === 404) return null;
    throw error;
  });
  if (existing && (existing.type !== 'file' || existing.encoding !== 'base64' ||
      !new TextDecoder().decode(fromBase64(existing.content)).startsWith('name: Windows Console\n'))) {
    throw new GitHubError(409, '此仓库已有同名工作流，请选择另一个仓库');
  }

  const originLine = `CLOUD_PC_ORIGIN: ${JSON.stringify(origin)}`;
  const modeLine = `CLOUD_PC_MODE: ${JSON.stringify(mode)}`;
  const content = template.replace('CLOUD_PC_ORIGIN: ""', () => originLine).replace('CLOUD_PC_MODE: "browser"', () => modeLine);
  let current = '';
  if (existing?.encoding === 'base64') current = new TextDecoder().decode(fromBase64(existing.content));

  if (tailKey) {
    const key = await github(token, `${path}/actions/secrets/public-key`);
    await github(token, `${path}/actions/secrets/CLOUD_PC_TAILSCALE_AUTH_KEY`, 'PUT', {
      encrypted_value: sealSecret(tailKey, key.key), key_id: key.key_id
    });
  }
  if (current !== content) {
    const bytes = new TextEncoder().encode(content);
    await github(token, filePath, 'PUT', {
      message: 'Configure Windows Console workflow', branch: repository.branch,
      content: btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')),
      ...(existing ? { sha: existing.sha } : {})
    });
  }
}

const issuer = 'https://token.actions.githubusercontent.com';
let jwks;
let jwksExpiry = 0;

async function getKey(keyId) {
  if (!jwks || Date.now() > jwksExpiry) {
    const result = await fetch(`${issuer}/.well-known/jwks`, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    if (!result.ok) throw new Error('OIDC signing keys unavailable');
    jwks = (await result.json()).keys;
    jwksExpiry = Date.now() + 5 * 60_000;
  }
  return jwks.find(key => key.kid === keyId && key.kty === 'RSA' && key.use === 'sig');
}

export async function verifyRunner(jwt, machine) {
  if (!jwt || jwt.length > 12000) return null;
  try {
    const [headerPart, claimPart, signature, extra] = jwt.split('.');
    if (!signature || extra !== undefined) return null;
    const decoder = new TextDecoder();
    const header = JSON.parse(decoder.decode(fromBase64(headerPart)));
    const claims = JSON.parse(decoder.decode(fromBase64(claimPart)));
    const now = Date.now() / 1000;
    if (header.alg !== 'RS256' || !header.kid || claims.iss !== issuer ||
        claims.aud !== `${machine.origin}/api/runner/${machine.id}` ||
        !Number.isFinite(claims.exp) || claims.exp <= now || !Number.isFinite(claims.nbf) || claims.nbf > now + 30 ||
        claims.repository_id !== machine.github_id || claims.event_name !== 'workflow_dispatch' ||
        claims.workflow_ref !== machine.workflow_ref || claims.run_attempt !== '1' ||
        typeof claims.run_id !== 'string' || !/^[1-9]\d{0,19}$/.test(claims.run_id) ||
        (machine.run_id && claims.run_id !== machine.run_id)) return null;
    const jwk = await getKey(header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const verified = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromBase64(signature),
      new TextEncoder().encode(`${headerPart}.${claimPart}`));
    return verified ? claims.run_id : null;
  } catch {
    return null;
  }
}
