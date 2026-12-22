import { getDb } from '../db/client.js';
import { GATEWAY_CAPABILITY_PROFILES } from './capabilityPolicy.js';
import { mergeLiveProfiles } from './liveProfiles.js';
import { catalogEntry, getGeminiCatalog, validModelId } from '../services/geminiCatalog.js';
import { resolveAdminTextModel } from './adminTextModel.js';

const profiles = mergeLiveProfiles(GATEWAY_CAPABILITY_PROFILES);
const routes = Object.entries(profiles).flatMap(([product, operations]) =>
  Object.entries(operations).map(([operation, profile]) => {
    const [alias] = profile.models;
    const kind = profile.kind === 'live' ? (alias === 'live_stt' ? 'transcribe' : 'live_voice') : profile.kind;
    return { product, operation, alias, kind, default_model: profile.providerModels[alias] };
  }));
const field = id => Buffer.from(id).toString('base64url');
const routeKey = (product, operation) => product + '/' + operation;
const configId = 'gateway_model_routing';
const bad = () => Object.assign(new Error('Invalid routing change'), { code: 'INVALID_ROUTING_CHANGE' });
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);

export function createRoutingStore({ collection = async () => (await getDb()).collection('config'), catalog = getGeminiCatalog,
  textDefault = resolveAdminTextModel } = {}) {
  const read = async () => (await (await collection()).findOne({ _id: configId }, { readPreference: 'primary', maxTimeMS: 1500 })) ?? {};
  async function view(doc) {
    const defaults = new Map();
    for (const route of routes) if (['generate', 'stream'].includes(route.kind) && !defaults.has(route.default_model)) {
      defaults.set(route.default_model, await textDefault(route.default_model));
    }
    return { imported: Object.values(doc.imported ?? {}), routes: routes.map(route => ({ ...route,
      default_model: defaults.has(route.default_model) ? defaults.get(route.default_model) : route.default_model,
      selected_model: doc.assignments?.[routeKey(route.product, route.operation)] ?? null })) };
  }
  const cacheMs = 3000;
  let hot = null;
  let expires = 0;
  let refreshing = null;
  let apiRefreshAfter = 0;

  function refresh() {
    if (refreshing) return refreshing;
    const pending = read().then(doc => {
      if (refreshing === pending) {
        hot = doc;
        expires = Date.now() + cacheMs;
      }
      return doc;
    }).finally(() => {
      if (refreshing === pending) refreshing = null;
    });
    refreshing = pending;
    return pending;
  }
  // Owner imports are capability records, not names guessed by the caller.
  // Revalidate recognized text families and the stored provider capability kind.
  function textSelection(doc, product, operation, kind) {
    const assigned = doc?.assignments?.[routeKey(product, operation)] ?? null;
    const route = routes.find(row => row.product === product && row.operation === operation && row.kind === kind);
    if (!route || !['generate', 'stream'].includes(kind)) return { assigned, imported: [] };
    const imported = Object.values(doc?.imported ?? {}).filter(item => validModelId(item?.id) &&
      Array.isArray(item.kinds) && item.kinds.includes(kind) &&
      catalogEntry({ name:'models/' + item.id, supportedGenerationMethods:['generateContent'] })?.kinds.includes(kind));
    const validLimit = value => Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;
    const importedLimits = Object.fromEntries(imported.filter(item => validLimit(item.input_token_limit) || validLimit(item.output_token_limit))
      .map(item => [item.id, { ...(validLimit(item.input_token_limit) && { input:item.input_token_limit }),
        ...(validLimit(item.output_token_limit) && { output:item.output_token_limit }) }]));
    return { assigned, imported: [...new Set(imported.map(item => item.id))].sort(),
      ...(Object.keys(importedLimits).length > 0 && { importedLimits }) };
  }
  async function ordinaryDoc() {
    return !hot || Date.now() >= expires ? await refresh().catch(() => null) : hot;
  }
  function apiDoc() {
    const now = Date.now();
    if (now >= expires && now >= apiRefreshAfter) {
      apiRefreshAfter = now + cacheMs;
      void refresh().catch(() => {});
    }
    return hot;
  }

  return {
    async getTextRouting(product, operation, kind) {
      return textSelection(await ordinaryDoc(), product, operation, kind);
    },
    getApiTextRouting(product, operation, kind) {
      return textSelection(apiDoc(), product, operation, kind);
    },
    async getRouting() { return view(await read()); },
    async getAssignedModel(product, operation) {
      // A routing config read is advisory. The credential path still enforces admission.
      return (await ordinaryDoc())?.assignments?.[routeKey(product, operation)] ?? null;
    },
    getApiAssignedModel(product, operation) {
      return apiDoc()?.assignments?.[routeKey(product, operation)] ?? null;
    },
    async patch(change) {
      if (!object(change) || Object.keys(change).some(k => !['import_models','assignments'].includes(k))) throw bad();
      const imports = change.import_models === undefined ? [] : change.import_models;
      const assignments = change.assignments === undefined ? [] : change.assignments;
      if (!Array.isArray(imports) || imports.length > 500 || !imports.every(validModelId) ||
          !Array.isArray(assignments) || assignments.length > routes.length || !imports.length && !assignments.length) throw bad();
      const doc = await read();
      const imported = { ...doc.imported };
      const set = { updated_at: new Date() }, unset = {};
      if (imports.length) {
        const available = new Map((await catalog()).map(item => [item.id, item]));
        for (const id of new Set(imports)) {
          const item = available.get(id);
          if (!item) throw bad();
          const key = field(id);
          if (!imported[key]) { imported[key] = item; set['imported.' + key] = item; }
        }
      }
      const seen = new Set();
      for (const entry of assignments) {
        if (!object(entry) || Object.keys(entry).some(k => !['product','operation','model'].includes(k))) throw bad();
        const route = routes.find(r => r.product === entry.product && r.operation === entry.operation);
        if (!route) throw bad();
        const key = 'assignments.' + routeKey(route.product, route.operation);
        if (seen.has(key)) throw bad();
        seen.add(key);
        if (entry.model === null) unset[key] = '';
        else if (validModelId(entry.model) && imported[field(entry.model)]?.kinds.includes(route.kind)) set[key] = entry.model;
        else throw bad();
      }
      // Imports are additive. Updating only the affected paths preserves unrelated concurrent selections.
      const update = { $set: set, ...(Object.keys(unset).length && { $unset: unset }) };
      const col = await collection();
      const options = { returnDocument: 'after', writeConcern: { w: 'majority' } };
      let saved;
      try { saved = await col.findOneAndUpdate({ _id: configId }, update, { ...options, upsert: true }); }
      catch (err) {
        if (err.code !== 11000) throw err;
        saved = await col.findOneAndUpdate({ _id: configId }, update, options);
      }
      // Fence off a read started before this administrative update.
      refreshing = null;
      hot = saved;
      expires = Date.now() + cacheMs;
      apiRefreshAfter = expires;
      return view(saved);
    },
  };
}

export const modelRouting = createRoutingStore();
export const { getAssignedModel, getApiAssignedModel, getTextRouting, getApiTextRouting } = modelRouting;
