import assert from 'node:assert/strict';

export const testCaptcha = () => '27481';
export const adminPath = (path: string) => '/api/admin/' + path.slice('/api/'.length);

export async function authPayload(url: string, path: string, fields: Record<string, unknown>) {
  if (path.endsWith('/login')) return fields;
  const challengePath = '/api/auth/challenge?mode=register';
  const response = await fetch(url + (path.startsWith('/api/admin/') ? adminPath(challengePath) : challengePath));
  assert.equal(response.status, 200);
  const challenge = await response.json();
  return { ...fields, challenge_id: challenge.id, captcha: testCaptcha(), password_confirm: fields.password };
}
