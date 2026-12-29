import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Divider, Input, Link, Select, Space, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import type { NativeAuthCatalog, NativeAuthCommand, NativeAuthOperation } from '@aionui/web-host';
import { ipcBridge } from '@/common';
import { canStartAssistantConversation, isBuiltinAelixAssistant } from '@/common/types/agent/assistantTypes';
import {
  aelixModelId,
  NATIVE_AUTH_CATALOG_KEY,
  nativeStartProvider,
  requestNativeAuth,
} from '@/renderer/services/runtime/nativeAuth';
import { confirmAelixInitialModel, removeUnstartedConversation } from '@/renderer/services/runtime/aelixInitialModel';
import { keepPickedModel } from '@/renderer/services/runtime/aelixPickedModel';
import { recheckAelixAfterSessionFailure } from '@/renderer/services/runtime/aelixAvailability';
import { emitter } from '@/renderer/utils/emitter';
import classNames from 'classnames';
import { mutate } from 'swr';
import { ensureConversationRuntime } from '@/renderer/pages/conversation/utils/ensureConversationRuntime';
import { getAelixStartErrorMessage } from './aelixStartError';
import { matchesOption } from './optionSearch';

/** Reuses Provider settings while keeping native credentials outside Aion's Provider DB. */
export default function NativeProviders({
  onOpenConversation,
  onReady,
}: {
  onOpenConversation?: () => void;
  /** The form has its full height, or shows why it cannot be filled. */
  onReady?: () => void;
}): React.JSX.Element {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [catalog, setCatalog] = useState<NativeAuthCatalog>();
  /** What is shown. The model is empty until the user picks one; it stays while the provider still lists it. */
  const [{ provider, picked }, setChoice] = useState({ provider: '', picked: '' });
  const [key, setKey] = useState('');
  const [exclusive, setExclusive] = useState(false);
  /** The user pressed a button that needs the confirmation above it, without giving it. */
  const [confirmationMissing, setConfirmationMissing] = useState(false);
  const confirmation = useRef<HTMLDivElement>(null);
  /** The provider whose key was just saved. */
  const [savedFor, setSavedFor] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | { startFailure: unknown; startingRuntime: boolean }>('');
  const [operation, setOperation] = useState<NativeAuthOperation>();
  const [value, setValue] = useState('');
  const [custom, setCustom] = useState(false);
  const [customProvider, setCustomProvider] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [api, setApi] = useState('openai-completions');
  const mounted = useRef(false);
  const currentOperation = useRef<NativeAuthOperation | undefined>(undefined);
  const selected = catalog?.providers.find((item) => item.id === provider);
  const model = selected?.models.some(({ id }) => id === picked) ? picked : (selected?.defaultModel ?? '');
  const pending = operation?.phase === 'pending';
  const disabled = busy || pending;
  const ready = Boolean(catalog || error);

  useEffect(() => {
    if (ready) onReady?.();
  }, [ready, onReady]);

  // Only a pick by hand goes with the user to the start page, not the model that the form starts with.
  useEffect(() => {
    keepPickedModel(picked && model === picked ? aelixModelId(provider, picked) : undefined);
  }, [provider, picked, model]);

  const show = useCallback((next: NativeAuthCatalog) => {
    setCatalog(next);
    void mutate(NATIVE_AUTH_CATALOG_KEY, next, { revalidate: false });
    // Without a sign-in nothing is chosen: a key must not land at a provider that the user never picked.
    const start = nativeStartProvider(next);
    // Signing out can take a provider off the list.
    setChoice((shown) =>
      next.providers.some(({ id }) => id === shown.provider) ? shown : { provider: start?.id ?? '', picked: '' }
    );
  }, []);

  const refresh = useCallback(async () => {
    const reply = await requestNativeAuth({ action: 'catalog' });
    if (!mounted.current) return;
    if (reply.ok && 'providers' in reply.data) show(reply.data);
    else if (reply.ok === false) setError(reply.code);
  }, [show]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
      const active = currentOperation.current;
      if (active?.phase === 'pending') void requestNativeAuth({ action: 'cancel', operationId: active.operationId });
    };
  }, [refresh]);

  useEffect(() => {
    setKey('');
    setValue('');
    setSavedFor('');
  }, [provider]);

  // A corrected credential must not stay behind the host's earlier session failure.
  const recheckAvailability = (): void => {
    void recheckAelixAfterSessionFailure().catch(() => false);
  };

  /**
   * Native does not protect its store from two writers, so the user confirms that there is no other. Without
   * that nothing is done and nothing that was typed is lost: the line is marked and says what to do.
   */
  const confirmed = (): boolean => {
    if (exclusive) return true;
    setConfirmationMissing(true);
    confirmation.current?.querySelector('input')?.focus();
    return false;
  };

  const perform = async (command: NativeAuthCommand): Promise<void> => {
    setBusy(true);
    setError('');
    setSavedFor('');
    const reply = await requestNativeAuth(command);
    if (!mounted.current) {
      if (reply.ok && 'operationId' in reply.data && reply.data.phase === 'pending') {
        void requestNativeAuth({ action: 'cancel', operationId: reply.data.operationId });
      }
      return;
    }
    if (reply.ok === false) {
      setError(reply.code);
      await refresh();
    } else if ('providers' in reply.data) {
      show(reply.data);
      if (command.action === 'setKey') setSavedFor(command.provider);
      if (command.action === 'setKey' || command.action === 'endpoint') recheckAvailability();
      if (command.action === 'endpoint') setChoice({ provider: command.provider, picked: command.model });
    } else if ('operationId' in reply.data) {
      currentOperation.current = reply.data;
      setOperation(reply.data);
      if (reply.data.phase === 'complete') recheckAvailability();
      if (reply.data.phase !== 'pending') await refresh();
    }
    setBusy(false);
  };

  useEffect(() => {
    if (!operation || operation.phase !== 'pending') return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async (): Promise<void> => {
      const reply = await requestNativeAuth({ action: 'poll', operationId: operation.operationId });
      if (stopped) return;
      if (
        currentOperation.current?.operationId === operation.operationId &&
        currentOperation.current.phase !== 'pending'
      )
        return;
      if (reply.ok && 'operationId' in reply.data) {
        currentOperation.current = reply.data;
        setOperation(reply.data);
        if (reply.data.phase !== 'pending') {
          setValue('');
          if (reply.data.phase === 'failed') setError(reply.data.code ?? 'NATIVE_FAILED');
          if (reply.data.phase === 'complete') recheckAvailability();
          await refresh();
          return;
        }
      } else if (reply.ok === false) {
        setError(reply.code);
        // An ambiguous disconnect never resubmits the login or credential mutation.
        void requestNativeAuth({ action: 'cancel', operationId: operation.operationId });
        currentOperation.current = undefined;
        setOperation(undefined);
        await refresh();
        return;
      }
      timer = setTimeout(() => {
        void poll();
      }, 500);
    };
    timer = setTimeout(() => {
      void poll();
    }, 250);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [operation?.operationId, operation?.phase, refresh]);

  /** For the button and for Enter in the key field. */
  const saveKey = (revision: string): void => {
    if (disabled || !selected || !key.trim() || !confirmed()) return;
    setKey('');
    void perform({ action: 'setKey', provider, key, revision, exclusive: true });
  };

  const startConversation = async (): Promise<void> => {
    setBusy(true);
    setError('');
    let startingRuntime = false;
    let unstartedId: string | undefined;
    try {
      let assistant = (await ipcBridge.assistants.list.invoke()).find(isBuiltinAelixAssistant);
      // The rejection may be recorded after the key was corrected, or the key fixed outside Studio.
      if (
        assistant &&
        !canStartAssistantConversation(assistant) &&
        (await recheckAelixAfterSessionFailure().catch(() => false))
      ) {
        assistant = (await ipcBridge.assistants.list.invoke()).find(isBuiltinAelixAssistant);
      }
      if (!assistant || !canStartAssistantConversation(assistant)) {
        setError('RUNTIME_UNAVAILABLE');
        return;
      }
      const modelId = aelixModelId(provider, model);
      const conversation = await ipcBridge.conversation.create.invoke({
        name: assistant.name,
        assistant: { id: assistant.id, conversation_overrides: { model: modelId } },
        extra: { studio_initial_model: modelId },
      });
      unstartedId = conversation.id;
      emitter.emit('chat.history.refresh');
      startingRuntime = true;
      const runtime = await ensureConversationRuntime(conversation.id, { fresh: true });
      startingRuntime = false;
      await confirmAelixInitialModel(conversation.id, modelId, async () => runtime.config_options);
      unstartedId = undefined;
      keepPickedModel();
      onOpenConversation?.();
      void navigate(`/conversation/${conversation.id}`);
    } catch (error) {
      setError({ startFailure: error, startingRuntime });
      if (unstartedId) await removeUnstartedConversation(unstartedId);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const errorText =
    typeof error === 'object'
      ? getAelixStartErrorMessage(error.startFailure, t, error.startingRuntime)
      : error === 'CONFLICT'
        ? t('settings.nativeAuth.conflict')
        : error === 'RUNTIME_UNAVAILABLE'
          ? t('settings.nativeAuth.unavailable')
          : error === 'UNAUTHENTICATED'
            ? t('settings.nativeAuth.unauthenticated')
            : t('settings.nativeAuth.failed', { code: error });

  return (
    <section className='flex flex-col gap-12px mb-24px' data-testid='native-provider-settings'>
      <Typography.Title heading={6}>{t('settings.nativeAuth.title')}</Typography.Title>
      <Typography.Text type='secondary'>{t('settings.nativeAuth.description')}</Typography.Text>
      {error && <Alert type='error' content={errorText} />}
      {!catalog && (
        <Button
          disabled={disabled}
          onClick={() => {
            setError('');
            void refresh();
          }}
        >
          {t('settings.nativeAuth.refresh')}
        </Button>
      )}
      {catalog && (
        <>
          <Typography.Text copyable>{catalog.authPath}</Typography.Text>
          <Typography.Text type='secondary'>
            {t('settings.nativeAuth.modelsPath', { path: catalog.modelsPath })}
          </Typography.Text>
          <Select
            aria-label={t('settings.nativeAuth.provider')}
            placeholder={t('settings.pleaseSelectProvider')}
            value={provider || undefined}
            disabled={disabled}
            onChange={(id: string) => setChoice({ provider: id, picked: '' })}
            options={catalog.providers.map((item) => ({ value: item.id, label: item.name }))}
            showSearch
            filterOption={matchesOption}
          />
          <Typography.Text>
            {t('settings.nativeAuth.status', {
              configured: selected?.configured ? t('settings.nativeAuth.stored') : t('settings.nativeAuth.notStored'),
              source: selected?.source ?? t('settings.nativeAuth.noSource'),
            })}
          </Typography.Text>
          <Alert type='info' content={t('settings.nativeAuth.newSession')} />
          <div
            ref={confirmation}
            className={classNames(
              'flex flex-col gap-4px rd-6px border border-solid',
              confirmationMissing ? 'border-danger-6 px-8px py-6px' : 'border-transparent'
            )}
          >
            <Checkbox
              checked={exclusive}
              error={confirmationMissing}
              onChange={(checked) => {
                setExclusive(checked);
                setConfirmationMissing(false);
              }}
              disabled={disabled}
            >
              {t('settings.nativeAuth.exclusive')}
            </Checkbox>
            {confirmationMissing && (
              <Typography.Text type='error' role='alert'>
                {t('settings.nativeAuth.exclusiveFirst')}
              </Typography.Text>
            )}
          </div>
          <Space wrap>
            <Input.Password
              aria-label={t('settings.nativeAuth.key')}
              placeholder={t('settings.nativeAuth.key')}
              value={key}
              onChange={setKey}
              onPressEnter={() => saveKey(catalog.revision)}
              disabled={disabled || !selected}
              autoComplete='off'
            />
            <Button disabled={disabled || !selected || !key.trim()} onClick={() => saveKey(catalog.revision)}>
              {t('settings.nativeAuth.saveKey')}
            </Button>
            <Button
              disabled={disabled || !selected?.oauth}
              onClick={() => {
                if (!confirmed()) return;
                void perform({ action: 'login', provider, revision: catalog.revision, exclusive: true });
              }}
            >
              {t('settings.nativeAuth.oauth')}
            </Button>
            <Button
              disabled={disabled || !selected?.configured}
              onClick={() => {
                if (!confirmed()) return;
                void perform({ action: 'logout', provider, revision: catalog.revision, exclusive: true });
              }}
            >
              {t('settings.nativeAuth.logout')}
            </Button>
            <Button
              disabled={disabled}
              onClick={() => {
                setError('');
                void refresh();
              }}
            >
              {t('settings.nativeAuth.refresh')}
            </Button>
          </Space>
          {savedFor && (
            <Alert
              type='success'
              content={t('settings.nativeAuth.keySaved', {
                provider: catalog.providers.find(({ id }) => id === savedFor)?.name ?? savedFor,
              })}
            />
          )}
          {pending && (
            <div className='flex flex-col gap-8px'>
              <Typography.Text>{t('settings.nativeAuth.pending')}</Typography.Text>
              {operation.authorization && (
                <>
                  <Link
                    href={operation.authorization.url}
                    target='_blank'
                    rel='noopener noreferrer'
                    referrerPolicy='no-referrer'
                  >
                    {t('settings.nativeAuth.openAuthorization')}
                  </Link>
                  <Typography.Text className='whitespace-pre-wrap'>
                    {operation.authorization.instructions}
                  </Typography.Text>
                </>
              )}
              {operation.prompt && (
                <>
                  <Typography.Text>
                    {operation.prompt.kind === 'manual'
                      ? t('settings.nativeAuth.manualCallback')
                      : operation.prompt.message}
                  </Typography.Text>
                  {operation.prompt.options ? (
                    <Select
                      aria-label={t('settings.nativeAuth.callback')}
                      value={value}
                      onChange={setValue}
                      options={operation.prompt.options.map((item) => ({ label: item.label, value: item.id }))}
                    />
                  ) : (
                    <Input.Password
                      aria-label={t('settings.nativeAuth.callback')}
                      value={value}
                      onChange={setValue}
                      autoComplete='off'
                    />
                  )}
                  <Button
                    disabled={busy || (!value && !operation.prompt.allowEmpty)}
                    onClick={() => {
                      if (!operation.prompt) return;
                      const answer = value;
                      setValue('');
                      void perform({
                        action: 'reply',
                        operationId: operation.operationId,
                        challengeId: operation.prompt.challengeId,
                        value: answer,
                      });
                    }}
                  >
                    {t('settings.nativeAuth.continue')}
                  </Button>
                </>
              )}
              <Button
                onClick={() => {
                  setValue('');
                  void perform({ action: 'cancel', operationId: operation.operationId });
                }}
              >
                {t('common.cancel')}
              </Button>
            </div>
          )}
          <Select
            aria-label={t('settings.nativeAuth.model')}
            placeholder={t('settings.nativeAuth.model')}
            value={model || undefined}
            disabled={disabled || !selected}
            onChange={(id: string) => setChoice({ provider, picked: id })}
            options={(selected?.models ?? []).map((item) => ({ value: item.id, label: item.name }))}
            showSearch
            filterOption={matchesOption}
          />
          <Typography.Text type='secondary'>
            {selected?.models.find((item) => item.id === model)?.endpoint}
          </Typography.Text>
          <Button
            type='primary'
            disabled={disabled || !model || !selected?.source}
            onClick={() => {
              void startConversation();
            }}
          >
            {t('settings.nativeAuth.startConversation')}
          </Button>
          <Typography.Text type='secondary'>{t('settings.nativeAuth.firstResponse')}</Typography.Text>
          <Checkbox checked={custom} onChange={setCustom} disabled={disabled}>
            {t('settings.nativeAuth.customEndpoint')}
          </Checkbox>
          {custom && (
            <div className='flex flex-col gap-8px'>
              <Input
                aria-label={t('settings.nativeAuth.providerId')}
                placeholder={t('settings.nativeAuth.providerId')}
                value={customProvider}
                onChange={setCustomProvider}
                disabled={disabled}
              />
              <Input
                aria-label={t('settings.nativeAuth.model')}
                placeholder={t('settings.nativeAuth.model')}
                value={customModel}
                onChange={setCustomModel}
                disabled={disabled}
              />
              <Input
                aria-label={t('settings.nativeAuth.endpoint')}
                placeholder={t('settings.nativeAuth.endpoint')}
                value={endpoint}
                onChange={setEndpoint}
                disabled={disabled}
              />
              <Select
                aria-label={t('settings.nativeAuth.protocol')}
                value={api}
                onChange={setApi}
                disabled={disabled}
                options={[
                  { label: 'OpenAI', value: 'openai-completions' },
                  { label: 'Anthropic', value: 'anthropic-messages' },
                ]}
              />
              <Button
                disabled={disabled || !customProvider || !customModel || !endpoint}
                onClick={() => {
                  if (!confirmed()) return;
                  void perform({
                    action: 'endpoint',
                    provider: customProvider,
                    model: customModel,
                    endpoint,
                    api,
                    revision: catalog.revision,
                    exclusive: true,
                  });
                }}
              >
                {t('settings.nativeAuth.saveEndpoint')}
              </Button>
            </div>
          )}
        </>
      )}
      <Divider />
      <Typography.Text type='secondary'>{t('settings.nativeAuth.aionProviders')}</Typography.Text>
    </section>
  );
}
