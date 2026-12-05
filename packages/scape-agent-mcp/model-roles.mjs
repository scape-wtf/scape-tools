/** Roles change model selection only; transport, credentials and request budgets remain shared. */
export function providerForRole(config, role = 'conversation') {
  const model = role === 'conversation' ? undefined : config.models?.[role];
  return model ? { ...config.provider, model } : config.provider;
}

export function modelRoleForPurpose(purpose) {
  if (['task_planning', 'performance_planning', 'social_routing'].includes(purpose))
    return 'planning';
  if (['task_review', 'reply_review'].includes(purpose)) return 'review';
  return 'conversation';
}

/** Per-request default with an explicit optional review-role override. */
export function outputTokensForRole(config, role = 'conversation') {
  return role === 'review'
    ? (config.limits.maxReviewOutputTokens ?? config.limits.maxOutputTokens)
    : config.limits.maxOutputTokens;
}
