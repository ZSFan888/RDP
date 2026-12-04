const content = document.querySelector('#content');
const alertBox = document.querySelector('#alert');
const notice = document.querySelector('#notice');
const isAdmin = location.pathname.replace(/\/$/, '') === '/admin';

const labels = {
  starting: '启动中', authorizing: '待授权', ready: '可连接',
  stopping: '正在关闭', closed: '已关闭', failed: '启动失败'
};

function element(tag, options = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(options)) {
    if (name === 'text') node.textContent = value;
    else if (name === 'className') node.className = value;
    else if (value === true) node.setAttribute(name, '');
    else if (value !== false) node.setAttribute(name, value);
  }
  node.append(...children);
  return node;
}

function showError(error) {
  alertBox.textContent = error.message;
}

function announce(text) {
  notice.textContent = text;
}

async function api(path, body) {
  const response = await fetch(`/api${path}`, {
    cache: 'no-store',
    ...(body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    })
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    const diagnostic = result?.diagnostic;
    const reference = result?.diagnosticId ? `；诊断编号 ${result.diagnosticId}` : '';
    const details = diagnostic ? `（${diagnostic.stage} · ${diagnostic.type}${diagnostic.code ? ` · ${diagnostic.code}` : ''}）` : '';
    const message = typeof result?.error === 'string' ? result.error : `请求失败（${response.status}）`;
    throw new Error(`${message}${details}${reference}`);
  }
  return result;
}

function button(text, className = '', type = 'button') {
  return element('button', { text, className, type });
}

function link(text, href, className = '', external = false) {
  return element('a', { text, href, className, ...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {}) });
}

function panel(title, ...children) {
  return element('section', { className: 'panel' }, element('h2', { text: title }), ...children);
}

function field(title, input) {
  return element('label', {}, title, input);
}

function select(name, choices) {
  return element('select', { name, required: true }, ...choices.map(([value, text]) => element('option', { value, text })));
}

function submit(form, action) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const submitter = event.submitter ?? form.querySelector('[type="submit"]');
    if (submitter?.disabled) return;
    if (submitter) submitter.disabled = true;
    form.setAttribute('aria-busy', 'true');
    alertBox.textContent = '';
    try {
      await action(Object.fromEntries(new FormData(form)));
    } catch (error) {
      showError(error);
    } finally {
      if (submitter) submitter.disabled = false;
      form.removeAttribute('aria-busy');
    }
  });
}

function passwordInput(autocomplete) {
  return element('input', { name: 'password', type: 'password', autocomplete });
}

function passwordForm(setup) {
  const password = passwordInput(setup ? 'new-password' : 'current-password');
  const confirmation = element('p', { className: 'caution', role: 'status', hidden: true });
  const form = element('form', {}, field(setup ? '后台密码（可留空）' : '后台密码', password), confirmation,
    element('div', { className: 'actions' }, button(setup ? '保存并进入后台' : '登录', 'primary', 'submit')));
  let confirmedBlank = false;
  password.addEventListener('input', () => { confirmedBlank = false; confirmation.hidden = true; });
  submit(form, async ({ password: value }) => {
    if (setup && value === '' && !confirmedBlank) {
      confirmedBlank = true;
      confirmation.textContent = '留空后，任何能访问网址的人都能使用此控制台和后台。再次点击保存确认。';
      confirmation.hidden = false;
      return;
    }
    await api(setup ? '/setup' : '/login', { password: value });
    await loadPage(true);
  });
  const section = panel(setup ? '初始化后台' : '登录后台', form);
  section.classList.add('narrow');
  return section;
}

function modeForm(current) {
  const mode = select('mode', [['browser', '在浏览器中授权'], ['key', '使用设备授权密钥']]);
  mode.value = current?.mode ?? 'browser';
  const key = element('input', { type: 'password', name: 'tailKey', autocomplete: 'off', placeholder: 'tskey-auth-…' });
  const secret = element('div', {}, field('Tailscale 设备授权密钥', key),
    element('p', { className: 'help', text: current?.configured && current.mode === 'key' ? '留空保留已设置的密钥。' : '需要多次启动时，请在 Tailscale 生成可重复使用的密钥。' }));
  const sync = () => {
    secret.hidden = mode.value !== 'key';
    key.disabled = secret.hidden;
    key.required = !secret.hidden && !(current?.configured && current.mode === 'key');
  };
  mode.addEventListener('change', sync);
  sync();
  return [field('Tailscale 授权方式', mode), secret];
}

function passwordSettings(protectedMode) {
  const input = passwordInput('new-password');
  const warning = element('p', { className: 'caution', role: 'status', hidden: true });
  const form = element('form', {}, field('新密码（可留空）', input), warning,
    element('div', { className: 'actions' }, button('保存密码', 'primary', 'submit')));
  let confirmedBlank = false;
  input.addEventListener('input', () => { confirmedBlank = false; warning.hidden = true; });
  submit(form, async ({ password }) => {
    if (password === '' && !confirmedBlank) {
      confirmedBlank = true;
      warning.textContent = '留空会公开控制台和后台。再次点击保存密码确认。';
      warning.hidden = false;
      return;
    }
    await api('/admin/password', { password });
    await loadPage(true);
    announce('后台密码设置已保存');
  });
  const security = panel('后台访问', element('p', { className: protectedMode ? 'muted' : 'caution',
    text: protectedMode ? '控制台和后台已启用密码。' : '当前没有密码，所有来访者都可以启动或关闭电脑、管理仓库。' }), form);
  if (protectedMode) {
    const logout = button('退出登录');
    form.lastElementChild.append(logout);
    logout.addEventListener('click', async () => {
      try {
        await api('/logout', {});
        await loadPage(true);
      } catch (error) {
        showError(error);
      }
    });
  }
  return security;
}

async function renderAdmin(status, focus) {
  const { repositories } = await api('/admin/config');
  const introduction = element('div', { className: 'setup-instructions' },
    element('h3', { text: '先复制主仓库' }),
    element('ol', { className: 'setup-steps' },
      element('li', {}, '打开 GitHub 的 ', link('Import a repository', 'https://github.com/new/import', '', true), ' 页面。'),
      element('li', {}, '填入以下公开仓库地址并导入： ', link('https://github.com/ZSFan888/RDP', 'https://github.com/ZSFan888/RDP', '', true)),
      element('li', { text: '将复制出的仓库设为私有，并确保 GitHub Actions 已启用。' }),
      element('li', { text: '填写复制仓库的所有者、名称及拥有该私有仓库权限的 Token。' })));
  const repoLink = element('input', { name: 'repositoryLink', type: 'text', inputmode: 'url', autocomplete: 'url',
    placeholder: 'https://github.com/owner/repository', spellcheck: 'false' });
  const owner = element('input', { name: 'owner', autocomplete: 'username', required: true, spellcheck: 'false' });
  const repoName = element('input', { name: 'name', autocomplete: 'off', required: true, spellcheck: 'false' });
  const gitToken = element('input', { name: 'token', type: 'password', autocomplete: 'new-password', required: true });
  repoLink.addEventListener('input', () => {
    if (!repoLink.value) return;
    try {
      const input = repoLink.value.trim();
      const address = input.includes('://') ? new URL(input) : new URL(`https://${input}`);
      const parts = address.pathname.replace(/\.git$/i, '').split('/').filter(Boolean);
      if (address.protocol !== 'https:' || address.hostname.toLowerCase() !== 'github.com' || address.search || address.hash ||
          parts.length !== 2 || !/^[A-Za-z0-9-]{1,39}$/.test(parts[0]) || !/^[A-Za-z0-9_.-]{1,100}$/.test(parts[1])) return;
      [owner.value, repoName.value] = parts;
    } catch {}
  });
  const tokenHelp = element('p', { className: 'help', text: 'Token 必须能访问此私有仓库、写入 Actions Secret 和工作流文件。经典 Personal Access Token 需 repo 和 workflow 权限。Token 加密后保存在 D1，不会回显。' });
  const repositoryForm = element('form', {},
    field('粘贴 GitHub 仓库链接（可选）', repoLink),
    field('仓库所有者／GitHub 用户名', owner),
    field('仓库名称', repoName),
    element('div', {}, field('GitHub Token', gitToken), tokenHelp),
    ...modeForm(null),
    element('div', { className: 'actions' }, button('验证并配置仓库', 'primary', 'submit')));
  submit(repositoryForm, async values => {
    const repository = await api('/admin/repositories', values);
    await renderAdmin(status, true);
    announce(`已配置 ${repository.name}`);
  });
  const repositoryPanel = panel('添加私有运行仓库', introduction, repositoryForm);

  const repositoryCards = repositories.map(repository => {
    const section = panel(repository.name,
      element('p', { className: 'muted', text: !repository.configured ? '配置未完成，请检查 Token 权限后重新保存。' :
        repository.origin !== location.origin ? '回传地址不同，请在当前网址重新保存。' : '工作流已配置。' }));
    const [ownerField, nameField, tokenField] = repository.full_name.split('/');
    const savedOwner = element('input', { name: 'owner', autocomplete: 'username', required: true, readonly: true, value: ownerField });
    const savedName = element('input', { name: 'name', autocomplete: 'off', required: true, readonly: true, value: nameField });
    const savedToken = element('input', { name: 'token', type: 'password', autocomplete: 'new-password',
      placeholder: '留空保留已加密的 Token' });
    const form = element('form', {},
      field('仓库所有者', savedOwner), field('仓库名称', savedName), field('更新 GitHub Token（可选）', savedToken),
      element('p', { className: 'help', text: '留空保留当前 Token；输入新 Token 可更换访问凭据。' }),
      ...modeForm(repository),
      element('div', { className: 'actions' }, button('保存仓库设置', '', 'submit'),
        link('打开 GitHub 仓库', `https://github.com/${repository.name}`, 'button', true)));
    submit(form, async values => {
      await api(`/admin/repositories/${repository.id}`, values);
      await renderAdmin(status, true);
      announce(`已更新 ${repository.name}`);
    });
    section.append(form);
    return section;
  });
  content.replaceChildren(repositoryPanel, ...(repositoryCards.length ? [element('div', { className: 'section admin-grid' }, ...repositoryCards)] : []),
    element('div', { className: 'section narrow' }, passwordSettings(status.protected)));
  if (focus) focusContent();
}

function focusContent() {
  const title = content.querySelector('h2');
  if (title) {
    title.tabIndex = -1;
    title.focus({ preventScroll: true });
  }
}

function credentials(connection) {
  const groups = [['IP', connection.ip], ['用户名', connection.username], ['密码', connection.password]];
  return element('dl', { className: 'connection' }, ...groups.map(([key, value]) => {
    const copy = button(`复制${key}`);
    copy.addEventListener('click', async () => {
      alertBox.textContent = '';
      try {
        await navigator.clipboard.writeText(value);
        announce(`已复制${key}`);
      } catch {
        showError(new Error('无法访问剪贴板，请选中内容手动复制。'));
      }
    });
    return element('div', { className: 'credential' }, element('dt', { text: key }),
      element('dd', {}, element('code', { text: value }), copy));
  }));
}

function machineCard(machine, confirmStop) {
  const status = element('span', { className: 'status', 'data-state': machine.state, text: labels[machine.state] ?? machine.state });
  const heading = element('h3', { className: 'machine-title', text: machine.repository });
  const created = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(machine.createdAt);
  const card = element('article', { className: 'panel' }, element('div', { className: 'heading-row' }, heading, status),
    element('p', { className: 'machine-meta', text: `创建于 ${created}` }));
  const details = element('div', { className: 'machine-body stack' });
  if (machine.detail) details.append(element('p', { className: 'muted', text: machine.detail }));
  if (machine.connection) details.append(credentials(machine.connection));
  if (machine.auth) details.append(element('p', { className: 'muted', text: '在新标签页完成授权后，返回这里查看连接信息。' }));
  const actions = element('div', { className: 'actions' });
  if (machine.auth) actions.append(link('去 Tailscale 授权', machine.auth, 'button primary', true));
  if (machine.state === 'authorizing' && !machine.auth) {
    actions.append(link('打开 Tailscale 设备管理', 'https://login.tailscale.com/admin/machines', 'button primary', true));
  }
  if (machine.runUrl) actions.append(link('GitHub 运行记录', machine.runUrl, 'button', true));
  if (['starting', 'authorizing', 'ready'].includes(machine.state)) {
    const stop = button('关闭此电脑', 'danger');
    stop.addEventListener('click', () => confirmStop(machine));
    actions.append(stop);
  }
  if (actions.childElementCount) details.append(actions);
  if (details.childElementCount) card.append(details);
  return card;
}

async function renderConsole(focus) {
  const { repositories } = await api('/repositories');
  const setup = panel('创建云电脑');
  const warning = element('p', { className: 'notice error', role: 'status' });
  const machines = element('div', { className: 'stack' });
  const refreshButton = button('刷新状态');
  const autoButton = button('暂停自动刷新');
  const stopDescription = element('p', { id: 'stop-description' });
  const dialogForm = element('form', { method: 'dialog' },
    element('div', { className: 'actions' }, element('button', { type: 'submit', value: 'cancel', autofocus: true, text: '返回' }),
      element('button', { type: 'submit', value: 'stop', className: 'danger', text: '确认关闭' })));
  const dialog = element('dialog', { className: 'panel', 'aria-labelledby': 'stop-title', 'aria-describedby': 'stop-description' },
    element('h2', { id: 'stop-title', text: '关闭此电脑？' }), stopDescription, dialogForm);
  let selection;
  let auto = true;
  let lastSnapshot = '';
  let lastStates = new Map();
  let request;
  let timer;

  const confirmStop = machine => {
    selection = machine;
    dialog.returnValue = '';
    stopDescription.textContent = `${machine.repository} 中的这次运行将结束，远程桌面也会断开。`;
    dialog.showModal();
  };

  function stopAuto() {
    auto = false;
    clearTimeout(timer);
    autoButton.textContent = '启用自动刷新';
  }

  function schedule() {
    clearTimeout(timer);
    if (auto && !document.hidden) timer = setTimeout(() => refresh(), 5000);
  }

  function refresh(manual = false) {
    if (request) return request;
    refreshButton.disabled = true;
    request = (async () => {
      try {
        const result = await api('/machines');
        warning.textContent = result.checkError ?? '';
        const snapshot = JSON.stringify(result.machines);
        if (snapshot !== lastSnapshot && (manual || !machines.contains(document.activeElement))) {
          lastSnapshot = snapshot;
          machines.replaceChildren(...(result.machines.length ? result.machines.map(machine => machineCard(machine, confirmStop)) : [
            element('div', { className: 'panel empty' }, element('h3', { text: '还没有云电脑' }),
              element('p', { className: 'muted', text: repositories.length ? '在上方选择仓库，创建第一台电脑。' : '配置运行仓库后，即可创建电脑。' }))
          ]));
          const latest = result.machines.find(machine => lastStates.has(machine.id) && lastStates.get(machine.id) !== machine.state);
          if (latest && !manual) announce(`${latest.repository} · ${labels[latest.state]}`);
          lastStates = new Map(result.machines.map(machine => [machine.id, machine.state]));
        }
        if (manual) announce('状态已刷新');
      } catch (error) {
        showError(error);
        stopAuto();
      } finally {
        request = null;
        refreshButton.disabled = false;
        schedule();
      }
    })();
    return request;
  }

  if (repositories.length) {
    const create = element('form', { className: 'launch-form' },
      field('运行仓库', select('repoId', repositories.map(repository => [repository.id, repository.name]))),
      button('创建云电脑', 'primary', 'submit'));
    submit(create, async values => {
      await api('/machines', values);
      if (request) await request;
      await refresh();
      announce('已提交创建请求');
    });
    setup.append(create);
  } else {
    setup.append(element('p', { className: 'muted' }, '还没有可用仓库。', link('到管理后台添加', '/admin/')));
  }
  dialog.addEventListener('close', async () => {
    if (dialog.returnValue !== 'stop' || !selection) return;
    alertBox.textContent = '';
    try {
      await api(`/machines/${selection.id}/stop`, {});
      if (request) await request;
      await refresh(true);
      refreshButton.focus();
      announce('已提交关闭请求');
    } catch (error) {
      showError(error);
    }
  });
  refreshButton.addEventListener('click', () => {
    alertBox.textContent = '';
    refresh(true);
  });
  autoButton.addEventListener('click', () => {
    if (auto) stopAuto();
    else {
      auto = true;
      autoButton.textContent = '暂停自动刷新';
      refresh();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (auto && !document.hidden) refresh();
    else clearTimeout(timer);
  });
  content.replaceChildren(setup,
    element('section', { className: 'section', 'aria-labelledby': 'machines-title' },
      element('div', { className: 'heading-row' }, element('h2', { id: 'machines-title', text: '电脑列表' }),
        element('div', { className: 'actions' }, refreshButton, autoButton)), warning, machines), dialog);
  if (focus) focusContent();
  await refresh();
}

async function loadPage(focus = false) {
  alertBox.textContent = '';
  notice.textContent = '';
  const status = await api('/status');
  if (status.authenticated) {
    if (isAdmin) await renderAdmin(status, focus);
    else await renderConsole(focus);
    return;
  }
  if (isAdmin) content.replaceChildren(passwordForm(!status.initialized));
  else content.replaceChildren(panel(status.initialized ? '请先登录' : '请先初始化后台',
    element('p', { className: 'muted' }, status.initialized ? '登录后可以启动电脑并查看连接信息。' : '首次使用时设置后台访问方式，然后添加 GitHub 仓库。'),
    element('div', { className: 'machine-body' }, link('打开管理后台', '/admin/', 'button primary'))));
  if (focus) focusContent();
}

loadPage().catch(error => {
  showError(error);
  content.replaceChildren();
});
