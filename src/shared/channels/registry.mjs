/**
 * Extensible Registry for Control Human Communication Channel Providers.
 *
 * Adding a new platform (e.g. Feishu, WeCom, Discord, Telegram) requires only
 * implementing the ChannelProvider contract and calling `registerChannelProvider`.
 */
export class ChannelProviderRegistry {
  constructor() {
    this.providers = new Map();
  }

  register(provider) {
    if (!provider || typeof provider.id !== 'string' || !provider.id.trim()) {
      throw new Error('ChannelProvider must declare a non-empty string id');
    }
    const id = provider.id.trim().toLowerCase();
    for (const fnName of ['verifyCredentials', 'listConversations', 'fetchMessages', 'sendMessage']) {
      if (typeof provider[fnName] !== 'function') {
        throw new Error(`ChannelProvider "${id}" must implement ${fnName}()`);
      }
    }
    this.providers.set(id, {
      ...provider,
      id,
      status: provider.status || 'available',
      capabilities: {
        inbound: true,
        outbound: true,
        threads: false,
        mentions: true,
        channelDiscovery: true,
        attachments: false,
        reactions: false,
        ...(provider.capabilities || {}),
      },
      credentialFields: Array.isArray(provider.credentialFields) ? provider.credentialFields : [],
      onboarding: provider.onboarding || null,
    });
    return this.providers.get(id);
  }

  get(providerId) {
    const id = String(providerId || '').trim().toLowerCase();
    return this.providers.get(id) || null;
  }

  listMeta() {
    return Array.from(this.providers.values()).map((p) => ({
      id: p.id,
      name: p.name || p.id,
      status: p.status || 'available',
      description: p.description || '',
      capabilities: { ...p.capabilities },
      credentialFields: p.credentialFields.map((f) => ({ ...f })),
      onboarding: p.onboarding ? structuredClone(p.onboarding) : null,
    }));
  }
}

const defaultRegistry = new ChannelProviderRegistry();

export function getDefaultRegistry() {
  return defaultRegistry;
}

export function registerChannelProvider(provider, registry = defaultRegistry) {
  return registry.register(provider);
}

export function getChannelProvider(providerId, registry = defaultRegistry) {
  return registry.get(providerId);
}

export function listChannelProviders(registry = defaultRegistry) {
  return registry.listMeta();
}
