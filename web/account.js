import { api, errorView, stateView } from './states.js';

export function installAccount(onReady) {
  const $ = (id) => document.getElementById(id);
  const screen = $('auth-screen');
  const title = $('auth-title');
  const loginForm = $('login-form');
  const registerForm = $('register-form');
  const loginButton = loginForm.querySelector('[type=submit]');
  const registerButton = registerForm.querySelector('[type=submit]');
  const registerPassword = $('register-password');
  const confirmation = $('register-confirm');
  const feedback = $('auth-feedback');
  const switcher = $('auth-switch');
  const switchLink = switcher.querySelector('a');
  const profileFeedback = $('profile-feedback');
  const reload = $('auth-reload');
  const code = $('auth-code');
  const image = $('auth-image');
  let policy;
  let challenge;
  let submitting = false;
  let loadingCode = false;
  let checking;

  function showProfile(user) {
    $('profile-username').value = user.username;
    $('profile-name').value = user.display_name;
    const initial = Array.from(user.display_name)[0]?.toUpperCase() ?? 'O';
    $('avatar-initial').textContent = initial;
    $('profile-avatar').textContent = initial;
    $('profile-display').textContent = user.display_name;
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

  async function refreshChallenge() {
    if (loadingCode) return;
    loadingCode = true;
    challenge = undefined;
    code.value = '';
    image.removeAttribute('src');
    syncControls();
    try {
      const issued = await api('/api/auth/challenge?mode=register');
      challenge = issued.id;
      image.src = issued.image;
    } catch (error) { authError(error, refreshChallenge); }
    finally { loadingCode = false; syncControls(); }
  }

  image.addEventListener('load', syncControls);
  image.addEventListener('error', () => {
    if (!challenge) return;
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
      button.setAttribute('aria-pressed', String(show));
    });
  }

  function showForm(register) {
    title.textContent = register ? '注册账号' : '登录';
    loginForm.hidden = register;
    registerForm.hidden = !register;
    switcher.querySelector('span').textContent = register ? '已有账号？' : '没有账号？';
    switchLink.textContent = register ? '返回登录' : '注册账号';
    switchLink.href = (register ? '/login' : '/register') + location.hash;
    switcher.hidden = false;
    if (register) {
      $('password-range').textContent = `${policy.min}–${policy.max} 个字符`;
      registerPassword.maxLength = confirmation.maxLength = policy.max * 2;
      void refreshChallenge();
    }
  }

  function check() {
    if (checking) return checking;
    checking = (async () => {
      loginForm.hidden = registerForm.hidden = switcher.hidden = true;
      stateView(feedback, 'loading', { compact: true, title: '正在连接 Agent' });
      try {
        const status = await api('/api/auth/status');
        feedback.replaceChildren();
        feedback.removeAttribute('aria-busy');
        if (status.user) {
          if (location.pathname !== '/') history.replaceState(history.state, '', '/' + location.hash);
          showProfile(status.user);
          screen.hidden = true;
          document.body.classList.remove('locked');
          onReady(status.user);
        } else {
          policy = status.registration_password;
          showForm(location.pathname === '/register' || (location.pathname === '/' && !status.initialized));
        }
      } catch (error) { authError(error, check); }
      finally { checking = undefined; }
    })();
    return checking;
  }

  function registerFields() {
    const length = Array.from(registerPassword.value).length;
    if (length < policy.min || length > policy.max) {
      registerPassword.setCustomValidity(`请输入 ${policy.min}–${policy.max} 个字符。`);
      registerPassword.reportValidity();
      return;
    }
    if (confirmation.value !== registerPassword.value) {
      confirmation.setCustomValidity('两次密码不一致。');
      confirmation.reportValidity();
      return;
    }
    return { password_confirm: confirmation.value, challenge_id: challenge, captcha: code.value };
  }

  registerPassword.addEventListener('input', () => {
    registerPassword.setCustomValidity('');
    confirmation.setCustomValidity('');
  });
  confirmation.addEventListener('input', () => confirmation.setCustomValidity(''));

  async function submit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const register = form === registerForm;
    const button = register ? registerButton : loginButton;
    if (button.disabled) return;
    const extra = register ? registerFields() : {};
    if (!extra) return;
    const password = form.elements.namedItem('password');
    const username = form.elements.namedItem('username').value;
    submitting = true;
    syncControls();
    button.setAttribute('aria-busy', 'true');
    button.textContent = register ? '正在注册…' : '正在登录…';
    feedback.replaceChildren();
    try {
      await api(register ? '/api/auth/register' : '/api/auth/login', { username, password: password.value, ...extra });
      form.reset();
      await check();
    } catch (error) {
      authError(error);
      if (register) {
        if (error.code === 'captcha_expired' || error.code === 'captcha_incorrect') code.focus();
        await refreshChallenge();
      } else if (error.code === 'invalid_credentials') {
        password.value = '';
        password.focus();
      }
    } finally {
      submitting = false;
      syncControls();
      button.removeAttribute('aria-busy');
      button.textContent = register ? '注册' : '登录';
    }
  }

  loginForm.addEventListener('submit', submit);
  registerForm.addEventListener('submit', submit);
  $('profile-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = $('save-profile');
    button.disabled = true;
    profileFeedback.replaceChildren();
    try {
      const updated = await api('/api/auth/profile', { display_name: $('profile-name').value }, 'PATCH');
      showProfile(updated);
      profileFeedback.textContent = '资料已保存';
    } catch (error) { errorView(profileFeedback, error, { compact: true }); }
    finally { button.disabled = false; }
  });
  $('profile-theme').addEventListener('click', () => $('theme-toggle').click());
  $('sign-out').addEventListener('click', async () => {
    const button = $('sign-out');
    button.disabled = true;
    try { await api('/api/auth/logout', {}); location.reload(); }
    catch (error) { errorView(profileFeedback, error, { compact: true }); }
    finally { button.disabled = false; }
  });
  window.addEventListener('workbench:sign-in-required', () => {
    if (document.body.classList.contains('locked')) return;
    document.body.classList.add('locked');
    location.reload();
  });
  if (location.pathname === '/register') title.textContent = '注册账号';
  void check();
}
