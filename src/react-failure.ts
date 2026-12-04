const finalFailures = new Set(['agent_turn_limit', 'session_timeout', 'model_failed', 'model_access_denied', 'model_not_found', 'model_rate_limited', 'model_connection_failed']);
export function fallbackAllowed(code: string) { return finalFailures.has(code); }
