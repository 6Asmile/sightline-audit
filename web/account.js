import { adminPortal, isAdminPath, api, apiPath, errorView, refreshSession, stateView } from './states.js';
import { animateDamped, settleBlockSize } from './motion.js';
import { icon } from './icons.js';

export function installAccount(loadWorkbench, onPortalChange) {
  const $ = (id) => document.getElementById(id);
  const screen = $('auth-screen');
  const title = $('auth-title');
  const intro = $('auth-intro');
  const loginForm = $('login-form');
  const registerForm = $('register-form');
  const resetRequest = $('reset-request');
  const resetConfirm = $('reset-confirm');
  const mailRequest = $('profile-mail-request');
  const mailConfirm = $('profile-mail-confirm');
  const loginButton = loginForm.querySelector('[type=submit]');
  const registerButton = registerForm.querySelector('[type=submit]');
  const registerPassword = $('register-password');
  const confirmation = $('register-confirm');
  const feedback = $('auth-feedback');
  const authPanel = screen.querySelector('.auth-panel');
  const feedbackSlot = feedback.parentElement;
  const forms = [loginForm, registerForm, resetRequest, resetConfirm];
  const switcher = $('auth-switch');
  const switchLink = switcher.querySelector('a');
  const otherPortal = $('auth-portal');
  const invite = $('admin-invite');
  let entry = adminPortal ? '/admin' : '';
  const admin = () => entry === '/admin';
  const recoveryUsername = () => admin() ? 'o2-admin-recovery-username' : 'o2-employee-recovery-username';
  const profileFeedback = $('profile-feedback');
  const reload = $('auth-reload');
  const code = $('auth-code');
  const image = $('auth-image');
  let policy = { min: 8, max: 64 };
  let recoveryConfigured = screen.dataset.recovery === 'true';
  let resetTicket;
  let mailTicket;
  let resendTimer;
  let challenge;
  let submitting = false;
  let loadingCode = false;
  const challengeRequests = new Map();
  let checkVersion = 0;
  let authRouteVersion = 0;
  let feedbackSize = 0;
  title.textContent = adminPortal ? '管理员登录' : '员工登录';
  new ResizeObserver(() => {
    const visibleSize = feedback.getBoundingClientRect().height;
    if (visibleSize === feedbackSize) return;
    settleBlockSize(feedbackSlot, feedbackSize);
    feedbackSize = visibleSize;
  }).observe(feedback);
  function syncPortal() {
    entry = isAdminPath() ? '/admin' : '';
    const selected = admin();
    document.title = selected ? 'sightline-audit 管理' : 'sightline-audit';
    $('auth-brand-name').textContent = document.title;
    document.documentElement.toggleAttribute('data-admin-portal',selected);
    for (const link of document.querySelectorAll('[data-product-link]')) link.href = entry + '/product';
    loginForm.action = apiPath('/api/auth/login');
    registerForm.action = apiPath('/api/auth/register');
    $('forgot-link').href = entry + '/forgot-password';
    resetRequest.action = apiPath('/api/auth/password/reset/request');
    resetConfirm.action = apiPath('/api/auth/password/reset/confirm');
    mailRequest.action = apiPath('/api/auth/recovery-email/request');
    mailConfirm.action = apiPath('/api/auth/recovery-email/confirm');
    $('profile-password-form').action = apiPath('/api/auth/password/change');
    invite.required = selected;
    invite.closest('.auth-field').hidden = !selected;
    otherPortal.href = selected ? '/login' : '/admin/login';
    otherPortal.textContent = selected ? '员工登录' : '管理员登录';
    recoveryConfigured = screen.dataset.recovery === 'true';
    onPortalChange?.();
  }
  syncPortal();
  $('forgot-link').addEventListener('click', () => sessionStorage.setItem(recoveryUsername(), $('login-user').value));

  function showProfile(user) {
    $('profile-username').value = user.username;
    $('profile-name').value = user.display_name;
    const name = user.display_name.trim();
    const first = Array.from(name)[0] ?? '';
    const initial = /^[\p{Script=Han}\p{Script=Latin}]$/u.test(first) ? first.toUpperCase() : '';
    for (const id of ['avatar-initial','employee-menu-avatar','profile-avatar']) {
      $(id).replaceChildren(initial || icon('user'));
    }
    $('employee-menu-name').textContent = user.display_name;
    const menuUsername = $('employee-menu-username');
    menuUsername.hidden = user.username === name;
    menuUsername.textContent = menuUsername.hidden ? '' : user.username;
    $('employee-menu-role').textContent = user.role === 'operator' ? '运营管理' : '审核专员';
    $('profile-display').textContent = user.display_name;
    $('profile-short-name').textContent = user.display_name;
    $('profile-role').textContent = user.role === 'operator' ? '运营账号' : '员工账号';
    $('profile-mail-state').textContent = user.recovery_email || '未绑定';
    $('profile-recovery-state').textContent = user.recovery_email ? '已绑定，可用于找回密码。' : '未绑定。';
    $('profile-side-mail').textContent = user.recovery_email ? '已绑定' : '未绑定';
    $('profile-side-mail').closest('a').dataset.bound = String(Boolean(user.recovery_email));
    $('profile-mail').value ||= user.recovery_email ?? '';
    mailRequest.hidden = !recoveryConfigured;
    $('profile-mail-feedback').replaceChildren();
  }

  function syncControls() {
    loginButton.disabled = submitting;
    registerButton.disabled = submitting || loadingCode || !challenge || !image.complete || !image.naturalWidth;
    reload.disabled = submitting || loadingCode;
    reload.toggleAttribute('data-loading', loadingCode);
  }

  function authError(error, retry) {
    const actions = retry ? [{ label: '重试', run: () => {
      feedback.replaceChildren();
      void retry();
    } }] : [];
    stateView(feedback, 'error', { title: error.message, compact: true, actions });
  }

  function notice(target, text) {
    target.setAttribute('aria-busy', 'false');
    const status = document.createElement('p');
    status.className = 'account-notice';
    status.setAttribute('role', 'status');
    status.textContent = text;
    target.replaceChildren(status);
  }

  async function refreshChallenge() {
    if (loadingCode) return;
    const version = authRouteVersion;
    loadingCode = true;
    challenge = undefined;
    code.value = '';
    image.removeAttribute('src');
    syncControls();
    try {
      const portal = entry;
      if (!challengeRequests.has(portal)) {
        const request = api('/api/auth/challenge?mode=register').finally(() => challengeRequests.delete(portal));
        challengeRequests.set(portal, request);
      }
      const issued = await challengeRequests.get(portal);
      if (version !== authRouteVersion) return;
      challenge = issued.id;
      image.src = issued.image;
    } catch (error) { if (version === authRouteVersion && !registerForm.hidden) authError(error, refreshChallenge); }
    finally {
      if (version === authRouteVersion) { loadingCode = false; syncControls(); }
    }
  }

  image.addEventListener('load', syncControls);
  image.addEventListener('error', () => {
    if (!challenge || registerForm.hidden) return;
    challenge = undefined;
    image.removeAttribute('src');
    syncControls();
    authError(new Error('验证码图片未加载。'), refreshChallenge);
  });
  reload.addEventListener('click', () => {
    feedback.replaceChildren();
    void refreshChallenge();
    code.focus();
  });

  for (const button of screen.querySelectorAll('[data-password]')) {
    const password = $(button.dataset.password);
    button.addEventListener('click', () => {
      const show = password.type === 'password';
      password.type = show ? 'text' : 'password';
      button.textContent = show ? '隐藏' : '显示';
      button.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
      button.setAttribute('aria-pressed', String(show));
    });
  }

  function activateForm(form) {
    for (const candidate of forms) candidate.hidden = candidate !== form;
    if (form) animateDamped(form, [{ opacity: .6, translate: '0 4px' }, { opacity: 1, translate: '0 0' }], 170);
  }

  function showForm(register) {
    title.textContent = `${admin() ? '管理员' : '员工'}${register ? '注册' : '登录'}`;
    intro.hidden = true;
    intro.textContent = '';
    activateForm(register ? registerForm : loginForm);
    switcher.querySelector('span').textContent = register ? '已有账号？' : '没有账号？';
    switchLink.textContent = register ? '返回登录' : admin() ? '邀请码注册' : '注册账号';
    switchLink.href = entry + (register ? '/login' : '/register') + location.hash;
    switcher.hidden = false;
    if (register) {
      $('password-range').textContent = `${policy.min}–${policy.max} 个字符`;
      registerPassword.maxLength = confirmation.maxLength = policy.max * 2;
      void refreshChallenge();
    }
  }

  function showForgot() {
    title.textContent = '找回密码';
    intro.hidden = recoveryConfigured;
    intro.textContent = '';
    activateForm(recoveryConfigured ? resetRequest : null);
    $('reset-user').value ||= sessionStorage.getItem(recoveryUsername()) || '';
    $('reset-send').disabled = !recoveryConfigured;
    switcher.querySelector('span').textContent = '';
    switchLink.textContent = '返回登录';
    switchLink.href = entry + '/login';
    switcher.hidden = false;
    if (!recoveryConfigured) {
      intro.textContent = '请联系维护人员协助重置密码。';
    }
  }

  function renderAuthRoute(animate = false) {
    const before = authPanel.getBoundingClientRect().height;
    authRouteVersion++;
    checkVersion++;
    submitting = false;
    loginButton.textContent = '登录';
    registerButton.textContent = '注册';
    loginButton.removeAttribute('aria-busy');
    registerButton.removeAttribute('aria-busy');
    loadingCode = false;
    challenge = undefined;
    clearInterval(resendTimer);
    resetTicket = undefined;
    resetConfirm.reset();
    confirmation.setCustomValidity('');
    $('reset-repeat').setCustomValidity('');
    for (const button of screen.querySelectorAll('[data-password]')) {
      if (button.getAttribute('aria-pressed') === 'true') button.click();
      $(button.dataset.password).value = '';
    }
    for (const field of screen.querySelectorAll('[aria-invalid=true]')) {
      field.removeAttribute('aria-invalid');
      field.removeAttribute('data-shake');
    }
    feedback.replaceChildren();
    feedbackSize = feedback.getBoundingClientRect().height;
    settleBlockSize(feedbackSlot, feedbackSize);
    feedback.removeAttribute('aria-busy');
    if (location.pathname.endsWith('/forgot-password')) showForgot();
    else {
      showForm(location.pathname.endsWith('/register'));
      if (new URLSearchParams(location.search).get('password') === 'changed') notice(feedback, '密码已更新，请重新登录。');
    }
    syncControls();
    if (animate) settleBlockSize(authPanel, before);
  }

  screen.addEventListener('click', event => {
    const link = event.target.closest('a[href]');
    if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || screen.hidden) return;
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin || !/^\/(admin\/)?(login|register|forgot-password)$/.test(url.pathname)) return;
    event.preventDefault();
    if (url.pathname.endsWith('/forgot-password')) sessionStorage.setItem(recoveryUsername(), $('login-user').value);
    const changeRole = admin() !== isAdminPath(url.pathname);
    history.pushState(null, '', url.pathname + url.search + (url.hash || (changeRole ? '' : location.hash)));
    if (changeRole) swapPortal();
    else { renderAuthRoute(true); void check(); }
    title.tabIndex = -1;
    title.focus({ preventScroll:true });
  });

  function swapPortal() {
    const size = authPanel.getBoundingClientRect().height;
    challenge = resetTicket = undefined;
    loginForm.reset();
    registerForm.reset();
    resetRequest.reset();
    resetConfirm.reset();
    syncPortal();
    renderAuthRoute();
    settleBlockSize(authPanel,size,215);
    void check();
  }

  window.addEventListener('popstate', () => {
    if (screen.hidden) return;
    if (admin() !== isAdminPath()) swapPortal();
    else { renderAuthRoute(true); void check(); }
  });

  async function check() {
    const requestedPortal = entry;
    const version = ++checkVersion;
    const current = () => version === checkVersion && entry === requestedPortal && !screen.hidden;
    try {
      const status = await api('/api/auth/status');
      if (!current()) return;
      policy = status.registration_password;
      const mailChanged = recoveryConfigured !== status.recovery_mail;
      recoveryConfigured = status.recovery_mail;
      $('forgot-link').hidden = false;
      for (const field of ['reset-password', 'reset-repeat', 'profile-new-password', 'profile-password-repeat']) {
        $(field).maxLength = policy.max * 2;
      }
      if (!registerForm.hidden) {
        $('password-range').textContent = policy.min + '–' + policy.max + ' 个字符';
        registerPassword.maxLength = confirmation.maxLength = policy.max * 2;
      }
      if (mailChanged && location.pathname.endsWith('/forgot-password') && !resetTicket) showForgot();
      const user = status.user ?? await refreshSession();
      if (!current() || !user) return;
      const scope = status.session_scope ?? (await api('/api/auth/status')).session_scope;
      if (!current()) return;
      const home = entry || '/';
      if (admin() !== adminPortal) {
        location.replace((home === '/' ? '/login' : home) + (location.hash || (admin() ? '#overview' : '#chat')));
        return;
      }
      let startWorkbench;
      try { startWorkbench = await loadWorkbench(); }
      catch {
        if (current()) authError(new Error('暂时无法打开 sightline-audit。'), () => location.reload());
        return;
      }
      if (!current()) return;
      if (location.pathname !== home || (adminPortal && !location.hash)) {
        history.replaceState(history.state, '', home + (location.hash || (adminPortal ? '#overview' : '')));
      }
      showProfile(user);
      screen.hidden = true;
      document.body.classList.remove('locked');
      try { await startWorkbench(user, scope); }
      catch {
        screen.hidden = false;
        document.body.classList.add('locked');
        authError(new Error('暂时无法打开 sightline-audit。'), () => location.reload());
      }
    } catch (error) {
      if (current() && !submitting && !feedback.childElementCount) authError(error, check);
    }
  }

  function validPasswordPair(field, repeat) {
    const length = Array.from(field.value).length;
    if (length < policy.min || length > policy.max) {
      field.setCustomValidity(`请输入 ${policy.min}–${policy.max} 个字符。`);
      field.reportValidity();
      return false;
    }
    if (repeat.value !== field.value) {
      repeat.setCustomValidity('两次密码不一致。');
      repeat.reportValidity();
      return false;
    }
    return true;
  }

  function registerFields() {
    if (!validPasswordPair(registerPassword, confirmation)) return;
    return { password_confirm: confirmation.value, challenge_id: challenge, captcha: code.value,
      ...(admin() ? { invite: invite.value.trim() } : {}) };
  }

  for (const [field, repeat] of [[registerPassword, confirmation], [$('reset-password'), $('reset-repeat')],
    [$('profile-new-password'), $('profile-password-repeat')]]) {
    field.addEventListener('input', () => {
      field.setCustomValidity('');
      repeat.setCustomValidity('');
    });
    repeat.addEventListener('input', () => repeat.setCustomValidity(''));
  }

  function markInvalid(fields) {
    for (const field of fields) {
      field.setAttribute('aria-invalid', 'true');
      field.removeAttribute('data-shake');
      if (field.authShake) cancelAnimationFrame(field.authShake);
      field.authShake = requestAnimationFrame(() => {
        field.authShake = requestAnimationFrame(() => field.setAttribute('data-shake', ''));
      });
    }
  }
  for (const form of [loginForm, registerForm, resetRequest, resetConfirm]) {
    form.addEventListener('invalid', event => markInvalid([event.target]), true);
    form.addEventListener('input', event => {
      event.target.removeAttribute('aria-invalid');
      event.target.removeAttribute('data-shake');
    });
  }

  async function submit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const register = form === registerForm;
    const button = register ? registerButton : loginButton;
    if (button.disabled) return;
    const extra = register ? registerFields() : {};
    if (!extra) return;
    const password = form.elements.namedItem('password');
    const usernameField = form.elements.namedItem('username');
    const username = usernameField.value;
    const route = authRouteVersion;
    submitting = true;
    syncControls();
    button.setAttribute('aria-busy', 'true');
    button.textContent = register ? '正在注册…' : '正在登录…';
    feedback.replaceChildren();
    try {
      await api(register ? '/api/auth/register' : '/api/auth/login', { username, password: password.value, ...extra });
      if (route !== authRouteVersion) return;
      form.reset();
      await check();
    } catch (error) {
      if (route !== authRouteVersion) return;
      if (!register && error.code === 'invalid_credentials') {
        password.value = '';
        markInvalid([usernameField, password]);
        stateView(feedback, 'error', { title: '账号或密码有误，请检查后重试。', compact: true,
          actions: recoveryConfigured ? [{ label: '找回密码', href: entry + '/forgot-password' }] : [] });
        password.focus();
      } else {
        if (register && error.code === 'account_exists') {
          markInvalid([usernameField]);
          stateView(feedback, 'error', { title: '该账号已注册，可直接登录或找回密码。', compact: true,
            actions: [{ label: '去登录', href: entry + '/login' },
              ...(recoveryConfigured ? [{ label: '找回密码', href: entry + '/forgot-password' }] : [])] });
        } else {
          authError(error);
        }
        if (register) {
          if (error.code === 'captcha_expired' || error.code === 'captcha_incorrect') { markInvalid([code]); code.focus(); }
          await refreshChallenge();
        }
      }
    } finally {
      if (route === authRouteVersion) {
        submitting = false;
        syncControls();
        button.removeAttribute('aria-busy');
        button.textContent = register ? '注册' : '登录';
      }
    }
  }

  loginForm.addEventListener('submit', submit);
  registerForm.addEventListener('submit', submit);

  async function securityAction(form, target, task) {
    const control = form.querySelector('[type=submit]');
    if (control.disabled) return;
    control.disabled = true;
    control.setAttribute('aria-busy', 'true');
    const ticket = authRouteVersion;
    target.replaceChildren();
    try { await task(); }
    catch (error) { if (target !== feedback || ticket === authRouteVersion) errorView(target, error, { compact: true }); }
    finally { control.disabled = false; control.removeAttribute('aria-busy'); }
  }

  async function sendReset() {
    const ticket = authRouteVersion;
    const received = await api('/api/auth/password/reset/request', { username: $('reset-user').value, email: $('reset-email').value });
    if (ticket !== authRouteVersion) return;
    resetTicket = received;
    const before = authPanel.getBoundingClientRect().height;
    activateForm(resetConfirm);
    $('reset-code').value = '';
    $('reset-code').focus();
    notice(feedback, '请查收绑定邮箱中的验证码。');
    settleBlockSize(authPanel, before);
    clearInterval(resendTimer);
    const until = Date.now() + resetTicket.retry_after * 1000;
    const resend = $('reset-resend');
    function countdown() {
      const remaining = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      resend.disabled = remaining > 0;
      resend.textContent = remaining ? `重发验证码 · ${remaining}s` : '重发验证码';
      if (!remaining) clearInterval(resendTimer);
    }
    countdown();
    resendTimer = setInterval(countdown, 1000);
  }

  resetRequest.addEventListener('submit', (event) => {
    event.preventDefault();
    void securityAction(resetRequest, feedback, sendReset);
  });
  $('reset-resend').addEventListener('click', (event) => {
    const control = event.currentTarget;
    control.disabled = true;
    const ticket = authRouteVersion;
    void sendReset().catch((error) => { control.disabled = false; if (ticket === authRouteVersion) authError(error); });
  });
  $('reset-edit').addEventListener('click', () => {
    clearInterval(resendTimer);
    resetTicket = undefined;
    resetConfirm.reset();
    renderAuthRoute(true);
    $('reset-user').focus();
  });
  const signInAgain = () => location.replace(entry + '/login?password=changed');
  resetConfirm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!resetTicket || !validPasswordPair($('reset-password'), $('reset-repeat'))) return;
    const route = authRouteVersion;
    void securityAction(resetConfirm, feedback, async () => {
      await api('/api/auth/password/reset/confirm', { id: resetTicket.id, code: $('reset-code').value,
        password: $('reset-password').value, password_confirm: $('reset-repeat').value });
      if (route === authRouteVersion) signInAgain();
    });
  });
  mailRequest.addEventListener('submit', (event) => {
    event.preventDefault();
    void securityAction(mailRequest, $('profile-mail-feedback'), async () => {
      mailTicket = await api('/api/auth/recovery-email/request', { email: $('profile-mail').value, password: $('profile-mail-password').value });
      $('profile-mail-password').value = '';
      mailRequest.hidden = true;
      mailConfirm.hidden = false;
      $('profile-mail-code').focus();
      notice($('profile-mail-feedback'), '验证码已发送。');
    });
  });
  $('profile-mail-edit').addEventListener('click', () => {
    mailTicket = undefined;
    mailConfirm.reset();
    mailConfirm.hidden = true;
    mailRequest.hidden = false;
    $('profile-mail-feedback').replaceChildren();
    $('profile-mail').focus();
  });
  mailConfirm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!mailTicket) return;
    void securityAction(mailConfirm, $('profile-mail-feedback'), async () => {
      showProfile(await api('/api/auth/recovery-email/confirm', { id: mailTicket.id, code: $('profile-mail-code').value }));
      mailTicket = undefined;
      mailConfirm.reset();
      mailConfirm.hidden = true;
      mailRequest.hidden = false;
      notice($('profile-mail-feedback'), '恢复邮箱已绑定。');
    });
  });
  $('profile-password-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!validPasswordPair($('profile-new-password'), $('profile-password-repeat'))) return;
    void securityAction(event.currentTarget, $('profile-password-feedback'), async () => {
      await api('/api/auth/password/change', { current_password: $('profile-current-password').value,
        password: $('profile-new-password').value, password_confirm: $('profile-password-repeat').value });
      signInAgain();
    });
  });
  $('profile-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = $('save-profile');
    if (button.disabled) return;
    const restoreFocus = document.activeElement === button;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    button.textContent = '正在保存…';
    profileFeedback.replaceChildren();
    delete profileFeedback.dataset.saved;
    try {
      const updated = await api('/api/auth/profile', { display_name: $('profile-name').value }, 'PATCH');
      showProfile(updated);
      profileFeedback.dataset.saved = 'true';
      profileFeedback.replaceChildren(icon('check'),'已保存');
    } catch (error) { errorView(profileFeedback, error, { compact: true }); }
    finally {
      button.textContent = '保存资料';
      button.removeAttribute('aria-busy');
      button.disabled = false;
      if (restoreFocus && document.activeElement === document.body && button.getClientRects().length) button.focus({ preventScroll: true });
    }
  });
  for (const control of [$('sign-out'), $('employee-sign-out')]) control.addEventListener('click', async () => {
    control.disabled = true;
    try { await api('/api/auth/logout', {}); location.replace(entry + '/login'); }
    catch (error) {
      if (control.id === 'employee-sign-out') {
        const menu = $('employee-account');
        const feedback = menu.querySelector('.account-notice') || menu.appendChild(document.createElement('div'));
        feedback.className = 'account-notice';
        feedback.setAttribute('role', 'alert');
        feedback.textContent = error.message;
      } else errorView(profileFeedback, error, { compact: true });
    }
    finally { control.disabled = false; }
  });
  window.addEventListener('workbench:sign-in-required', () => {
    if (document.body.classList.contains('locked')) return;
    document.body.classList.add('locked');
    location.reload();
  });
  renderAuthRoute();
  void check();
}
