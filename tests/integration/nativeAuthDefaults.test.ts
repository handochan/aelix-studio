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
  removed?: string[];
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
                get_provider_display_name=str, is_removed=lambda _, model: model in given.get("removed", []))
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
module("aelix_coding_agent.models_json", strip_json_comments=None, validate_models_config=None, validate_config_semantics=None)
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
    expect(readDefaults({ models, defaults })).toEqual({ provider: null, models: defaults });
  });

  it.each([
    { reason: 'native has no such table', native: { models: { openai: ['first', 'second'] } } },
    { reason: 'the provider is not in it', native: { models: { openai: ['first', 'second'] }, defaults: {} } },
    {
      reason: 'the provider no longer offers it',
      native: { models: { openai: ['withdrawn', 'first'] }, defaults: { openai: 'gone' }, removed: ['withdrawn'] },
    },
  ])('is the first usable model when $reason', ({ native }) => {
    expect(readDefaults(native).models).toEqual({ openai: 'first' });
  });

  it.each([
    { saved: { provider: 'openai', model: 'gpt-old' } },
    // Native also reads a default without a provider, up to the first slash.
    { saved: { model: 'openai/gpt-old' } },
  ])('is the one that the user saved in the terminal ($saved.model)', ({ saved }) => {
    const choice = readDefaults({ models, defaults, saved, signedIn: ['anthropic', 'openai'] });
    expect(choice).toEqual({ provider: 'openai', models: { anthropic: 'opus', openai: 'gpt-old' } });
  });

  it('does not lead to a provider that is signed out, nor to a saved model that is gone', () => {
    const saved = { provider: 'openai', model: 'gpt-old' };
    expect(readDefaults({ models, defaults, saved, signedIn: ['anthropic'] }).provider).toBeNull();
    const withdrawn = readDefaults({ models, defaults, saved, signedIn: ['openai'], removed: ['gpt-old'] });
    expect(withdrawn).toEqual({ provider: null, models: defaults });
  });
});
