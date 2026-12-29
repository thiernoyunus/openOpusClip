// The models of the AI providers, for Settings and for the quick picker.
import { getApiUrl } from '../config';
import {
  getAiProvider, getProviderConfig, isConnected, isCustomProvider, listProviders, providerHeaders,
} from './aiSettings';
import { GEMINI_MODELS } from './geminiModels';

// Longer lists (OpenRouter has hundreds) show only our picks outside Settings.
const LONG_LIST = 40;

// ChatGPT has no key here; the account stands in, so another account reloads the list.
const requestFor = (provider, { key, account, baseUrl, format, name }) =>
  providerHeaders(provider, { key: provider === 'chatgpt' ? account : key, baseUrl, format, name });

const loaded = new Map(); // request -> models, until the app restarts

// The live list from the provider: [{ id, label, recommended, free }].
export async function fetchModels(provider, config) {
  const headers = requestFor(provider, config);
  const res = await fetch(getApiUrl('/api/ai/models'), { headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `Could not load models (${res.status})`);
  const models = data.models || [];
  loaded.set(JSON.stringify(headers), models);
  return models;
}

// What to offer for a provider. Before the live list loads (null), Gemini still
// has its known models. Custom providers add the ones typed in by hand.
export function modelChoices(provider, config, live) {
  const models = live || (provider === 'gemini'
    ? GEMINI_MODELS.map((m) => ({ id: m.value, label: m.label, recommended: false, free: true }))
    : []);
  const manual = isCustomProvider(provider) ? (config.models || []) : [];
  return [...models, ...manual.filter((id) => !models.some((m) => m.id === id))
    .map((id) => ({ id, label: id, recommended: false, free: false }))];
}

// The connected providers and their models, for the quick picker. The model in
// use is always listed, also when the provider's list doesn't have it.
export function quickChoices() {
  const current = getAiProvider();
  return listProviders().filter((p) => isConnected(p.id)).map(({ id, label }) => {
    const config = getProviderConfig(id);
    let models = modelChoices(id, config, loaded.get(JSON.stringify(requestFor(id, config))));
    if (models.length > LONG_LIST && models.some((m) => m.recommended)) {
      models = models.filter((m) => m.recommended || m.id === config.model);
    }
    if (config.model && !models.some((m) => m.id === config.model)) {
      models = [{ id: config.model, label: config.model }, ...models];
    }
    return { id, label, models, selected: id === current ? config.model : '' };
  });
}

// Load the lists quickChoices() doesn't have yet. A provider that can't be
// reached keeps showing the model it is set to.
export function loadQuickChoices(onLoaded) {
  for (const { id } of listProviders().filter((p) => isConnected(p.id))) {
    const config = getProviderConfig(id);
    if (!loaded.has(JSON.stringify(requestFor(id, config)))) {
      fetchModels(id, config).then(onLoaded, () => {});
    }
  }
}
