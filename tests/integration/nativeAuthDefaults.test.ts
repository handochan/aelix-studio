import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NATIVE_AUTH_HELPER } from '../../packages/web-host/src/studio-auth/helperSource';
import type { NativeAuthCatalog } from '../../packages/web-host/src/studio-auth/types';

/** What native knows in one test. The installed smoke asks the real one. */
type Native = {
  models: Record<string, string[]>;
  /** Its own default per provider. Left out: a native that has no such table. */
  defaults?: Record<string, string>;
  /** Why a provider cannot run. Left out: a native that cannot tell. */
  blocked?: Record<string, 'no-adapter' | 'config-missing'>;
  signedIn?: string[];
  saved?: { provider?: string; model?: string };
};

const FAKE_NATIVE = String.raw`
import json, os, sys
from types import ModuleType, SimpleNamespace as Fake
given = json.loads(os.environ["FAKE_NATIVE"])
def module(name, **members):
    made = sys.modules[name] = ModuleType(name)
    made.__path__ = []
    vars(made).update(members)
async def load():
    pass
async def status(provider):
    return Fake(configured=provider in given.get("signedIn", []), source=None)
rows = [Fake(provider=provider, id=model, name=model, base_url="https://fixture.invalid/v1", api="openai-completions")
        for provider, models in given["models"].items() for model in models]
registry = Fake(get_error=lambda: None, get_all=lambda: rows, get_available=list, get_provider_auth_status=status,
                get_provider_display_name=str)
saved = given.get("saved", {})
settings = Fake(get_default_provider=lambda: saved.get("provider"), get_default_model=lambda: saved.get("model"))
for name in ("aelix_ai", "aelix_ai.oauth", "aelix_coding_agent", "aelix_coding_agent.cli", "aelix_coding_agent.core"):
    module(name)
module("aelix_ai.oauth.auth_storage", AuthStorage=lambda _: Fake(load=load, drain_errors=list, list=list))
module("aelix_ai.oauth._registry", get_oauth_providers=list, get_oauth_provider=None)
module("aelix_ai.oauth.types", OAuthLoginCallbacks=None)
module("aelix_ai.settings", SettingsManager=Fake(create=lambda *_, **__: settings))
module("aelix_coding_agent.cli.config", get_agent_dir=lambda: given["root"])
module("aelix_coding_agent.model_registry", ModelRegistry=Fake(create=lambda *_: registry))
module("aelix_coding_agent.cli.runtime_bootstrap", register_providers=lambda: None,
       resolve_model=lambda model, provider, _: Fake(provider=provider or "", id=model or ""))
module("aelix_coding_agent.models_json", strip_json_comments=None, validate_models_config=None, validate_config_semantics=None)
if "blocked" in given:
    reason = lambda model, apis: given["blocked"].get(model.provider, "")
    module("aelix_coding_agent.core.runnable_models", BLOCKED_NO_ADAPTER="no-adapter", supported_apis=set,
           blocked_reason=reason, is_runnable=lambda model, apis: not reason(model, apis))
module("aelix_coding_agent.core.model_resolver",
       **({"DEFAULT_MODEL_PER_PROVIDER": given["defaults"]} if "defaults" in given else {}))
`;

describe('default model of the sign-in helper', () => {
  let root: string;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-default-model-'));
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  function readDefaults(native: Native): { provider: string | null; models: Record<string, string | null> } {
    const { stdout } = spawnSync(
      process.platform === 'win32' ? 'python' : 'python3',
      ['-I', '-B', '-c', FAKE_NATIVE + NATIVE_AUTH_HELPER],
      {
        input: '{"action":"catalog"}\n',
        encoding: 'utf8',
        env: { ...process.env, FAKE_NATIVE: JSON.stringify({ ...native, root }) },
      }
    );
    const catalog: NativeAuthCatalog = JSON.parse(stdout).result;
    return {
      provider: catalog.defaultProvider,
      models: Object.fromEntries(catalog.providers.map(({ id, defaultModel }) => [id, defaultModel])),
    };
  }

  const models = { anthropic: ['haiku-3', 'opus'], openai: ['gpt-old', 'gpt-new'] };
  const defaults = { anthropic: 'opus', openai: 'gpt-new' };

  it('is what native takes for each provider, not the first model of the list', () => {
    expect(readDefaults({ models, defaults })).toEqual({ provider: 'anthropic', models: defaults });
  });

  it.each([
    { reason: 'native has no such table', native: { models: { openai: ['first', 'second'] } } },
    { reason: 'the provider is not in it', native: { models: { openai: ['first', 'second'] }, defaults: {} } },
    {
      reason: 'it is no longer listed',
      native: { models: { openai: ['first', 'second'] }, defaults: { openai: 'gone' } },
    },
  ])('is the first model when $reason', ({ native }) => {
    expect(readDefaults(native).models).toEqual({ openai: 'first' });
  });

  it('is the one that the user saved in the terminal, as long as it is listed', () => {
    const signedIn = ['anthropic', 'openai'];
    const choice = readDefaults({ models, defaults, saved: { provider: 'openai', model: 'gpt-old' }, signedIn });
    expect(choice).toEqual({ provider: 'openai', models: { anthropic: 'opus', openai: 'gpt-old' } });
    const gone = readDefaults({ models, defaults, saved: { provider: 'openai', model: 'gone' }, signedIn });
    expect(gone).toEqual({ provider: 'openai', models: defaults });
  });

  it('leads to a provider that is signed in rather than to the saved one', () => {
    const saved = { provider: 'openai', model: 'gpt-old' };
    expect(readDefaults({ models, defaults, saved, signedIn: ['anthropic'] }).provider).toBe('anthropic');
  });

  describe('beside providers that native cannot run', () => {
    const native: Native = {
      models: { bedrock: ['nova'], cloudflare: ['kimi'], ...models },
      defaults: { bedrock: 'nova', cloudflare: 'kimi', ...defaults },
      blocked: { bedrock: 'no-adapter', cloudflare: 'config-missing' },
    };

    it('leaves out those without an adapter and starts with one that runs', () => {
      expect(readDefaults(native)).toEqual({ provider: 'anthropic', models: { cloudflare: 'kimi', ...defaults } });
    });

    it.each([{ signedIn: ['bedrock'] }, { saved: { provider: 'bedrock', model: 'nova' } }])(
      'still lists one that the user has set up, without a model (%j)',
      (setUp) => {
        const choice = readDefaults({ ...native, ...setUp });
        expect(choice).toEqual({ provider: 'anthropic', models: { bedrock: null, cloudflare: 'kimi', ...defaults } });
      }
    );

    it('starts with a sign-in that runs before one that lacks its settings', () => {
      expect(readDefaults({ ...native, signedIn: ['cloudflare', 'openai'] }).provider).toBe('openai');
      expect(readDefaults({ ...native, signedIn: ['cloudflare'] }).provider).toBe('cloudflare');
    });
  });
});
