import { api, errorView, stateView } from './states.js';

export function installAccount(onReady) {
  const $ = (id) => document.getElementById(id);
  const screen = $('auth-screen');
  const form = $('auth-form');
  const password = $('auth-password');
  const submit = $('auth-submit');
  const feedback = $('auth-feedback');
  const profileFeedback = $('profile-feedback');
  let initialized;
  let checking;

  function showProfile(user) {
    $('profile-username').value = user.username;
    $('profile-name').value = user.display_name;
    const initial = Array.from(user.display_name)[0]?.toUpperCase() ?? 'O';
    $('avatar-initial').textContent = initial;
    $('profile-avatar').textContent = initial;
    $('profile-display').textContent = user.display_name;
  }

  function check() {
    if (checking) return checking;
    checking = (async () => {
      form.hidden = true;
      stateView(feedback, 'loading', { compact: true, title: '正在检查登录状态' });
      try {
        const status = await api('/api/auth/status');
        initialized = status.initialized;
        feedback.replaceChildren();
        feedback.removeAttribute('aria-busy');
        if (status.user) {
          showProfile(status.user);
          screen.hidden = true;
          document.body.classList.remove('locked');
          onReady();
        } else {
          $('auth-title').textContent = initialized ? '登录 O2 审核 Agent' : '创建 O2 审核 Agent 账号';
          submit.textContent = initialized ? '登录' : '创建并登录';
          password.minLength = initialized ? 0 : 12;
          password.autocomplete = initialized ? 'current-password' : 'new-password';
          form.hidden = false;
        }
      } catch (error) { errorView(feedback, error, { retry: check, compact: true }); }
      finally { checking = undefined; }
    })();
    return checking;
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    submit.setAttribute('aria-busy', 'true');
    feedback.replaceChildren();
    try {
      await api(initialized ? '/api/auth/login' : '/api/auth/setup', { username: $('auth-user').value, password: password.value });
      password.value = '';
      await check();
    } catch (error) {
      password.value = '';
      if (['account_exists', 'account_missing'].includes(error.code)) await check();
      else errorView(feedback, error, { compact: true });
      password.focus();
    } finally { submit.disabled = false; submit.removeAttribute('aria-busy'); }
  });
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
  void check();
}
