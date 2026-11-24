import assert from 'node:assert/strict';

export const testCaptcha = () => '27481';

export async function authPayload(url: string, path: string, fields: Record<string, unknown>) {
  if (path.endsWith('/login')) return fields;
  const response = await fetch(`${url}/api/auth/challenge?mode=register`);
  assert.equal(response.status, 200);
  const challenge = await response.json();
  return { ...fields, challenge_id: challenge.id, captcha: testCaptcha(), password_confirm: fields.password };
}
