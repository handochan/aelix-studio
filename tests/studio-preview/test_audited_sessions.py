"""Installer sessions keep Provider/version traffic under the same strict audit."""
import asyncio
import base64
import contextlib
import errno
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / 'scripts/studio-preview/packaging/auditedSessions.py'
spec = importlib.util.spec_from_file_location('session_audit', SOURCE)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def invalid_control_fixture(case):
    """Exercise real control validation under an optimized Python interpreter."""
    with tempfile.TemporaryDirectory() as directory:
        root=Path(directory)
        audit=module.AuditedSessions(Path('/owned/host'),Path('/owned/python'),root)
        def run(name,*_args,**_options):
            data={'external':[{'syscall':'connect','pid':20},{'syscall':'sendto','pid':20}],
                  'rootPids':[10],'processes':[{'pid':20,'parentPid':10}]}
            proof={'privateNetworkNamespace':True,'onlyLoopbackInterface':True,'defaultRoutes':0,
                   'hostPid':10,'childPid':20}
            if name==case and case in ('positive-control','child-positive-control'):
                data['external'][1]['syscall']='connect'
            if name=='host-control':
                if case=='namespace':proof['onlyLoopbackInterface']=False
                elif case=='roots':data['rootPids'].append(20)
                elif case=='child':data['external'][0]['pid']=30
                elif case=='syscalls':data['external'][1]['syscall']='connect'
                elif case=='missing-lineage':data['processes']=[]
                elif case=='cycle':data['processes'][0]['parentPid']=20
                (root/'outbound-host-control-fixture.json').write_text(json.dumps(proof))
            (root/('outbound-'+name+'.json')).write_text(json.dumps(data))
            audit.controls.append({'name':name})
        audit.run=run
        with patch.object(module.os,'readlink',return_value='net:[1]'), \
             patch.object(module.tempfile,'TemporaryDirectory',side_effect=RuntimeError('reached_opcode_controls')):
            audit.positive_controls({})


class SessionReceiptTests(unittest.TestCase):
    def run_report(self, root, *, attempts=0, unparsed=0, classification=0, exit_code=0, recaptures=0):
        audit = module.AuditedSessions(Path('/owned/host'), Path('/owned/python'), root)
        audit.enabled = True
        def result(argv, **_options):
            report = Path(argv[argv.index('--report') + 1])
            whole = Path(argv[argv.index('--whole-report') + 1])
            data = dict(scope='selected-process-trees', enforcement='blocking', externalAttempts=attempts,
                        unparsedRecords=unparsed, classificationErrors=classification, processCount=1, rootPids=[1], commandExitCode=0, ioUring=dict(recorded=True,opcodeCounts={},capture=dict(complete=True,drained=True,lostEvents=0)))
            data.update(recaptures=recaptures, captureAttempts=([{'attempt':1,'outcome':'evidence_incomplete'}, {'attempt':2,'outcome':'passed'}] if recaptures else [{'attempt':1,'outcome':'passed'}]))
            report.write_text(json.dumps(data)); whole.write_text(json.dumps(dict(data, scope='all', enforcement='report-only')))
            return subprocess.CompletedProcess(argv, exit_code)
        return audit, result

    def test_recapture_survives_in_ledger_acceptance_summary_and_warning(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            audit,run=self.run_report(root,recaptures=1)
            with patch.object(module,'run_supervised',run), patch('builtins.print') as annotation:
                audit.run('provider',['/owned/command'],env={},timeout=480)
            ledger=json.loads((root/'outbound-sessions.json').read_text())
            self.assertEqual(ledger['auditedSessions'][0]['captureAttempts'][0]['outcome'],'evidence_incomplete')
            self.assertEqual(audit.recapture_summary(),{'outboundRecaptures':1,'recapturedAudits':['provider']})
            self.assertTrue(any('::warning' in str(call) for call in annotation.call_args_list))

    def test_log_names_each_session_and_marks_controls_that_must_be_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            audit, run = self.run_report(Path(directory))
            with patch.object(module, 'run_supervised', run), contextlib.redirect_stdout(io.StringIO()) as output:
                audit.run('provider', ['/owned/command'], env={}, timeout=480)
            audit, run = self.run_report(Path(directory), attempts=2, exit_code=86)
            with patch.object(module, 'run_supervised', run), contextlib.redirect_stdout(output):
                audit.run('positive-control', ['/owned/command'], env={}, timeout=60, expected_external=2)
        self.assertEqual(output.getvalue().splitlines(), [
            'Outbound session provider: expected audit exit 0',
            'Outbound session positive-control: expected audit exit 86 (control)'])

    def test_outer_budget_covers_two_captures_without_extending_each_capture(self):
        with tempfile.TemporaryDirectory() as directory:
            audit,run=self.run_report(Path(directory))
            def bounded(command,**options):
                self.assertEqual(command[command.index('--capture-timeout')+1],'480')
                self.assertGreaterEqual(options['timeout'],2*480)
                return run(command,**options)
            with patch.object(module,'run_supervised',bounded):
                audit.run('provider',['/owned/command'],env={},timeout=480)
            self.assertEqual(audit.sessions[0]['captureTimeoutSeconds'],480)

    def test_private_namespace_passes_the_optional_cutoff_in_auditor_arguments(self):
        with tempfile.TemporaryDirectory() as directory:
            audit,run=self.run_report(Path(directory))
            def check_command(command,**options):
                position=command.index('--task-evidence-deadline')
                self.assertGreater(position,command.index(str(audit.auditor)))
                self.assertEqual(command[position+2:],['--','/owned/command'])
                self.assertEqual(float(command[position+1]),100+options['timeout'])
                return run(command,**options)
            with patch.object(module.shutil,'which',side_effect=lambda tool:f'/usr/bin/{tool}'), \
                 patch.object(module.time,'monotonic',return_value=100), \
                 patch.object(module,'run_supervised',check_command):
                audit.run('provider',['/owned/command'],env={},timeout=480,namespace=True)

    def test_provider_attempts_are_rejected_even_if_command_succeeds(self):
        with tempfile.TemporaryDirectory() as directory:
            audit, run = self.run_report(Path(directory), attempts=1)
            with patch.object(module, 'run_supervised', run), self.assertRaisesRegex(RuntimeError, 'provider'):
                audit.run('provider', ['/owned/provider-smoke'], required=(audit.core,audit.native), env={}, timeout=1)
            ledger = json.loads((Path(directory)/'outbound-sessions.json').read_text())
            self.assertEqual(ledger['auditedSessions'][0]['status'], 'failed')
            self.assertEqual(ledger['auditedSessions'][0]['externalAttempts'], 1)

    def test_unknown_timeout_counts_cannot_defer_failure_even_after_command_success(self):
        with tempfile.TemporaryDirectory() as directory:
            audit,run=self.run_report(Path(directory),attempts=None,unparsed=1,classification=1,exit_code=87)
            with patch.object(module,'run_supervised',run), self.assertRaisesRegex(RuntimeError,'provider'):
                audit.run('provider',['/owned/command'],env={},timeout=480,defer_failure=True)
            self.assertIsNone(audit.sessions[0]['externalAttempts'])
            self.assertEqual(audit.sessions[0]['status'],'failed')

    def test_unparsed_or_classification_failure_is_never_a_zero_receipt(self):
        for fields in [dict(unparsed=1),dict(classification=1),dict(exit_code=87)]:
            with self.subTest(fields=fields), tempfile.TemporaryDirectory() as directory:
                audit, run = self.run_report(Path(directory), **fields)
                with patch.object(module, 'run_supervised', run), self.assertRaises(RuntimeError):
                    audit.run('acp-version', ['/owned/python','--version'],env={},timeout=1)
                self.assertEqual(audit.sessions[0]['status'],'failed')

    def test_each_session_has_separate_reports_and_a_durable_ledger(self):
        with tempfile.TemporaryDirectory() as directory:
            audit, run = self.run_report(Path(directory))
            with patch.object(module, 'run_supervised', run):
                for name in ('acp-version','core-version','provider','permission'):
                    audit.run(name, ['/owned/command'],env={},timeout=1)
            self.assertEqual(len({r['report'] for r in audit.sessions}),4)
            self.assertTrue(all(r['status']=='passed' and r['reportSha256'] for r in audit.sessions))
            self.assertEqual(json.loads((Path(directory)/'outbound-sessions.json').read_text())['auditedSessions'],audit.sessions)

    def test_collecting_remaining_functional_evidence_keeps_failure_in_final_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            audit, run = self.run_report(Path(directory), attempts=1, exit_code=86)
            with patch.object(module,'run_supervised',run):
                audit.run('provider',['/owned/provider-smoke'],env={},timeout=1,defer_failure=True)
            self.assertEqual(audit.failed,['provider'])
            self.assertEqual(audit.sessions[0]['status'],'failed')

    def test_non_linux_runs_functional_check_without_claiming_an_audit(self):
        with tempfile.TemporaryDirectory() as directory:
            audit, _ = self.run_report(Path(directory));audit.enabled=False
            with patch.object(module.subprocess,'run',return_value=subprocess.CompletedProcess([],0)) as run:
                audit.run('provider',['/owned/provider-smoke'],env={},timeout=1)
            self.assertTrue(run.call_args.kwargs['check'])
            self.assertEqual(audit.sessions,[])

    def test_invalid_positive_controls_still_fail_with_python_optimization(self):
        expected={'positive-control':'Positive control syscall mismatch',
                  'child-positive-control':'Positive control syscall mismatch',
                  'namespace':'Host control network namespace mismatch',
                  'roots':'Host control root mismatch','child':'Host control child mismatch',
                  'syscalls':'Host control syscall mismatch',
                  'missing-lineage':'Missing host-child lineage','cycle':'Missing host-child lineage'}
        code="import runpy,sys;runpy.run_path(sys.argv[1])['invalid_control_fixture'](sys.argv[2])"
        for case,message in expected.items():
            with self.subTest(case=case):
                result=subprocess.run([sys.executable,'-I','-B','-O','-c',code,str(Path(__file__).resolve()),case],
                                      capture_output=True,text=True,timeout=10)
                self.assertNotEqual(result.returncode,0)
                self.assertIn(message,result.stderr)


class ProviderStageTests(unittest.TestCase):
    def setUp(self):
        source = ROOT / 'scripts/studio-preview/providerSmoke.py'
        spec = importlib.util.spec_from_file_location('provider_stage', source)
        self.provider = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.provider)

    def test_online_and_offline_provider_profiles_have_separate_state_and_saved_modes(self):
        from urllib.parse import unquote
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            paths = [root / 'lan-online', root / 'desktop-offline']
            for offline, profile in zip((False, True), paths):
                profile.mkdir()
                env = self.provider.provider_environment(
                    profile, root, 'http://127.0.0.1/v1', root / 'runtime', root / 'host', offline_mode=offline)
                self.assertEqual(env['HOME'], str(profile.resolve() / 'home'))
                self.assertEqual(env['CFFIXED_USER_HOME'], str(profile.resolve() / 'home'))
                self.assertEqual(env['AIONUI_E2E_USER_DATA_DIR'], str(profile.resolve() / 'studio'))
                config = profile / 'studio/config/aionui-config.txt'
                preferences = json.loads(unquote(base64.b64decode(config.read_text()).decode()))
                self.assertIs(preferences['network.offlineMode'], offline)
                self.assertIs(preferences['update.autoCheck'], False)
            self.assertNotEqual(paths[0], paths[1])

    def test_offline_receipt_requires_a_provider_reply_independent_of_the_ui_receipt(self):
        for accepted in (0, 1):
            with self.subTest(accepted=accepted), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                fixture = self.provider.ProviderFixture()
                fixture.accepted = accepted

                async def driver(script, env, timeout, phase):
                    self.assertEqual(env['STUDIO_PROVIDER_SCENARIO'], 'offline-provider')
                    self.assertEqual(phase, 'offline-provider-ui')
                    (root / 'offline-host.json').write_text('{"offlineMode": true}')

                arguments = (root, root / 'runtime', root / 'host', self.provider.time.monotonic() + 30)
                with patch.object(self.provider, 'ProviderFixture', return_value=fixture), patch.object(
                        self.provider, 'run_provider_driver', new_callable=AsyncMock, side_effect=driver):
                    if accepted:
                        result = asyncio.run(self.provider.qualify_offline_provider(*arguments))
                        self.assertEqual(result['status'], 'passed')
                    else:
                        with self.assertRaisesRegex(AssertionError, 'one accepted provider reply'):
                            asyncio.run(self.provider.qualify_offline_provider(*arguments))
                        result = json.loads((root / 'offline-host.json').read_text())
                        self.assertEqual(result['status'], 'failed')
                    self.assertEqual(result['acceptedRequests'], accepted)

    def test_the_model_must_be_offered_the_agent_and_team_tools(self):
        def request(marker, *names):
            return {'messages': [{'role': 'user', 'content': 'Earlier'}, {'role': 'user', 'content': f'{marker} please'}],
                    'tools': [{'type': 'function', 'function': {'name': name}} for name in names]}

        smoke, team_tool = self.provider, 'acp_aionui-team__team_send_message'
        for delegation, team, problem in ((('read', 'agent'), ('read', team_tool), None),
                                          (('read',), ('read', team_tool), 'agent in the delegation turn'),
                                          (('read', 'agent'), ('read', 'agent'), f'{team_tool} in the team turn'),
                                          (('read', 'agent'), None, f'{team_tool} in the team turn, but None')):
            with self.subTest(problem=problem):
                fixture = smoke.ProviderFixture()
                fixture.observe_tools(request(smoke.DELEGATION, *delegation))
                fixture.observe_tools(request('Another prompt'))
                if team is not None:
                    fixture.observe_tools(request(smoke.TEAM, *team))
                if problem is None:
                    fixture.verify_tools()
                else:
                    with self.assertRaisesRegex(AssertionError, problem):
                        fixture.verify_tools()

    def test_provider_budget_is_capped_by_the_remaining_shared_time(self):
        for target, elapsed, budget in (('linux-x64', 50, 360), ('linux-x64', 300, 150), ('linux-x64', 451, 0),
                                        ('darwin-x64', 300, 600), ('darwin-x64', 400, 500), ('darwin-x64', 901, 0)):
            with self.subTest(target=target, elapsed=elapsed), \
                    patch.object(self.provider.time, 'monotonic', return_value=elapsed):
                deadline = self.provider.qualification_budget(target)
                self.assertEqual(self.provider.provider_host_timeout(deadline, target), budget)

    def test_the_offline_check_runs_with_its_own_limit(self):
        for target, limit in (('darwin-x64', 300), ('darwin-arm64', 120)):
            with self.subTest(target=target), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                driver = AsyncMock(side_effect=RuntimeError('stopped here'))
                with patch.object(self.provider, 'run_provider_driver', driver), \
                        patch.object(self.provider, 'host_target', return_value=target), \
                        self.assertRaisesRegex(RuntimeError, 'stopped here'):
                    asyncio.run(self.provider.qualify_offline_provider(
                        root, root / 'runtime', root / 'host', self.provider.time.monotonic() + 1000))
                self.assertEqual(driver.call_args.args[2], limit)

    def test_the_offline_turn_gets_longer_only_on_intel_macs(self):
        for target, elapsed, limit in (('linux-x64', 0, 120), ('win32-x64', 0, 120), ('darwin-arm64', 0, 120),
                                       ('linux-x64', 400, 50), ('darwin-x64', 0, 300), ('darwin-x64', 700, 200)):
            with self.subTest(target=target, elapsed=elapsed), \
                    patch.object(self.provider.time, 'monotonic', return_value=elapsed):
                deadline = self.provider.qualification_budget(target)
                self.assertEqual(self.provider.offline_provider_timeout(deadline, target), limit)

    def test_a_stopped_ui_flow_names_its_last_step(self):
        with tempfile.TemporaryDirectory() as directory:
            env = {'PROVIDER_OUTPUT': directory, 'STUDIO_PROVIDER_SCENARIO': 'online-ui'}
            self.assertIsNone(self.provider.ui_stage(env))
            Path(directory, 'ui-stage.json').write_text('{"stage": "builtin_team_tools"}\n', encoding='utf-8')
            self.assertEqual(self.provider.ui_stage(env), 'builtin_team_tools')
            self.assertIsNone(self.provider.ui_stage(dict(env, STUDIO_PROVIDER_SCENARIO='offline-provider')))

    def test_sandbox_cleanup_keeps_timeout_primary(self):
        with patch.object(self.provider.tempfile, 'TemporaryDirectory') as temporary:
            temporary.return_value.name = '/owned/provider-sandbox'
            temporary.return_value.cleanup.side_effect = OSError(errno.ENOTEMPTY, 'Directory not empty')
            timeout = TimeoutError('Provider host stage ran out of time')
            with self.assertRaises(TimeoutError) as observed, self.provider.provider_sandbox():
                raise timeout
        self.assertIs(observed.exception, timeout)
        self.assertIn('Directory not empty', timeout.__notes__[0])
        temporary.return_value.cleanup.assert_called_once_with()

    def test_sandbox_cleanup_failure_still_fails_a_successful_stage(self):
        with patch.object(self.provider.tempfile, 'TemporaryDirectory') as temporary:
            temporary.return_value.name = '/owned/provider-sandbox'
            temporary.return_value.cleanup.side_effect = OSError(errno.ENOTEMPTY, 'Directory not empty')
            with self.assertRaises(OSError) as observed, self.provider.provider_sandbox():
                pass
        self.assertEqual(observed.exception.errno, errno.ENOTEMPTY)


@unittest.skipUnless(sys.platform=='linux','Linux tracing required')
class RealSessionTests(unittest.TestCase):
    def test_provider_native_attempt_fails_the_real_auditor(self):
        with tempfile.TemporaryDirectory() as directory:
            audit=module.AuditedSessions(Path('/bin/true'),Path(sys.executable),Path(directory))
            # This attempt is deliberate. Its findings must not look like those of a real provider session.
            with self.assertRaisesRegex(RuntimeError,'provider'),contextlib.redirect_stdout(io.StringIO()):
                audit.run('provider',[sys.executable,'-I','-B',str(audit.auditor),'--positive-control'],
                          required=(audit.native,),env=os.environ,timeout=60,stdout=subprocess.DEVNULL)
            self.assertEqual(audit.sessions[0]['auditExitCode'],86)
            self.assertEqual(audit.sessions[0]['externalAttempts'],2)
