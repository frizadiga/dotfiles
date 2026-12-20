// Sets the default model to the most recently updated Ollama model available
// on this machine when no explicit model is configured. Keeps shared config
// portable across machines with different local Ollama models.

const PROVIDER_ID = "ollama";
const REFRESH_MS = 60_000;

function nativeTagsUrl(baseURL) {
  if (!baseURL) return undefined;
  try {
    const url = new URL(baseURL);
    let path = url.pathname.replace(/\/+$/, "");
    if (path.endsWith("/v1")) path = path.slice(0, -3);
    url.pathname = `${path}/api/tags`;
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

async function fetchModifiedTimes(baseURL, apiKey) {
  const url = nativeTagsUrl(baseURL);
  if (!url) return new Map();

  const headers = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    throw new Error(`Ollama /api/tags returned ${response.status}`);
  }

  const body = await response.json();
  const models = Array.isArray(body?.models) ? body.models : [];
  const modified = new Map();
  for (const model of models) {
    const id = model?.name ?? model?.model;
    if (typeof id !== "string" || !id) continue;
    const parsed = Date.parse(model?.modified_at ?? "");
    modified.set(id, Number.isFinite(parsed) ? parsed : -1);
  }
  return modified;
}

function signatureOf(modified) {
  return [...modified.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, time]) => `${id}:${time}`)
    .join("|");
}

function pickLatest(models, modified) {
  const enabled = models
    .map((model, index) => ({ model, index }))
    .filter(({ model }) => model?.enabled !== false);
  if (!enabled.length) return undefined;

  const known = enabled
    .map((entry) => ({
      ...entry,
      time: modified.get(entry.model.id) ?? -1,
    }))
    .filter((entry) => entry.time >= 0)
    .sort((a, b) => b.time - a.time || a.index - b.index);
  if (known.length) return known[0].model;

  return (
    enabled.find(({ model }) => model.id.endsWith(":latest"))?.model ??
    enabled[0]?.model
  );
}

export default {
  id: "ollama.latest-model",
  async setup(ctx) {
    let modified = new Map();
    let signature = "";
    let baseURL;
    let apiKey;

    const resolveProvider = async () => {
      try {
        const provider = await ctx.provider.get({ providerID: PROVIDER_ID });
        const settings = provider?.settings ?? provider?.data?.settings ?? {};
        baseURL = settings.baseURL || process.env.OLLAMA_TOKEN_FACTORY_URL || "";
        apiKey = settings.apiKey || "";
      } catch {
        baseURL = process.env.OLLAMA_TOKEN_FACTORY_URL || "";
        apiKey = "";
      }
    };

    const refresh = async () => {
      if (baseURL === undefined) await resolveProvider();
      if (!baseURL) return false;

      const next = await fetchModifiedTimes(baseURL, apiKey);
      const nextSignature = signatureOf(next);
      modified = next;
      if (nextSignature === signature) return false;
      signature = nextSignature;
      return true;
    };

    try {
      await refresh();
    } catch (error) {
      console.warn(`[ollama-latest-model] ${error?.message ?? error}`);
    }

    const registration = await ctx.model.transform((editor) => {
      if (editor.default.get()) return;
      const selected = pickLatest(editor.list(PROVIDER_ID), modified);
      if (selected) editor.default.set(PROVIDER_ID, selected.id);
    });

    const timer = setInterval(() => {
      void refresh()
        .then((changed) => {
          if (changed) return ctx.model.reload();
        })
        .catch((error) => {
          console.warn(`[ollama-latest-model] refresh failed: ${error?.message ?? error}`);
        });
    }, REFRESH_MS);

    return () => {
      clearInterval(timer);
      void registration?.dispose?.();
    };
  },
};
