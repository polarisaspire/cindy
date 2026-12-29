import type { BaseAgent } from '@cindy/maker-core';
import { captureOpenAiGroupApiResponse, settleOpenAiGroupAccountHealth } from '../provider-group/localOpenAiAccounts.js';
import { createSubscriptionAccountAgents, type SubscriptionAccountRouting } from './agentCore.js';
import { codexAccountRpc } from './nativeCli.js';
import {
  acquireSubscriptionAccount,
  codexSubscriptionAccountForHistoryHome,
  isOrphanedCodexAccount,
  isStandaloneApiKeyPoolConnection,
  observeSubscriptionAccountUsage,
  readLegacySubscriptionBelowReserve,
  rediscoverSubscriptionPoolCodexModels,
  refreshSubscriptionPoolClaudeModels,
  withDefaultCodexAccount,
} from './runtime.js';

const {
  withSubscriptionAccounts: withBaseSubscriptionAccounts,
  resolveSubscriptionPoolProvider,
} = createSubscriptionAccountAgents({
  acquireSubscriptionAccount,
  captureOpenAiGroupApiResponse,
  codexSubscriptionAccountForHistoryHome,
  isOrphanedCodexAccount,
  isStandaloneApiKeyPoolConnection,
  observeSubscriptionAccountUsage,
  readLegacySubscriptionBelowReserve,
  rediscoverSubscriptionPoolCodexModels,
  refreshSubscriptionPoolClaudeModels,
  settleOpenAiGroupAccountHealth,
});

export { resolveSubscriptionPoolProvider };

export function withSubscriptionAccounts<T extends BaseAgent>(agent: T, auth?: SubscriptionAccountRouting): T {
  const wrapped = withBaseSubscriptionAccounts(agent, auth);
  if (agent.kind !== 'codex') return wrapped;
  return new Proxy(wrapped, {
    get(target, property) {
      if (property === 'readAccountRateLimits')
        return async (providerId?: string) => {
          const result = await withDefaultCodexAccount(
            account => codexAccountRpc(account.configDir, 'account/rateLimits/read', {}), providerId,
          );
          return result === undefined ? target.readAccountRateLimits(providerId) : result;
        };
      if (property === 'consumeAccountRateLimitResetCredit')
        return async (...[params, providerId]: Parameters<BaseAgent['consumeAccountRateLimitResetCredit']>) => {
          const result = await withDefaultCodexAccount(
            account => codexAccountRpc(account.configDir, 'account/rateLimitResetCredit/consume', params), providerId,
          );
          return result === undefined ? target.consumeAccountRateLimitResetCredit(params, providerId) : result;
        };
      return Reflect.get(target, property, target);
    },
  });
}
