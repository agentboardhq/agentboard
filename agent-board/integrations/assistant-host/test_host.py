import importlib.util
import contextlib
import io
import pathlib
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("assistant_host", pathlib.Path(__file__).with_name("host.py"))
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)


class RpcDouble:
    def __init__(self): self.sent = []
    def send(self, message): self.sent.append(message)


class ShutdownDouble:
    def __init__(self, cancel_on_wait=False):
        self.stopped, self.waits, self.cancel_on_wait = False, [], cancel_on_wait
    def is_set(self): return self.stopped
    def set(self): self.stopped = True
    def wait(self, seconds):
        self.waits.append(seconds)
        if self.cancel_on_wait: self.set()
        return self.stopped


class RecoveryRpc(RpcDouble):
    def __init__(self):
        super().__init__()
        self.events, self.calls, self.closed = host.queue.Queue(), [], False
    def call(self, method, params, **kwargs):
        self.calls.append(method)
        return {'turn':{'id':'model-turn'}}
    def close(self): self.closed = True


def recovery_worker():
    worker = object.__new__(host.Worker)
    worker.agent, worker.instance, worker.token = 'worker', 'same-instance', 'secret-token'
    worker.workspace, worker.runner = pathlib.Path('.'), {'configured_model':'test-model'}
    worker.allowed, worker.connected, worker.auto_start_tasks = ['operator'], True, True
    worker.current = worker.turn_id = worker.task_id = worker.transcript = None
    worker.thread_id, worker.quota_at, worker.handled = 'existing-thread', float('inf'), set()
    worker.rpc = RecoveryRpc()
    worker.connect = lambda shutdown: None
    return worker


class Guarantees(unittest.TestCase):
    def rule_request(self, proposal=None, **changes):
        proposal = ['git', 'status'] if proposal is None else proposal
        params = {'threadId':'thread', 'turnId':'turn', 'itemId':'cmd', 'command':'git status',
                  'proposedExecpolicyAmendment':proposal,
                  'availableDecisions':[{'acceptWithExecpolicyAmendment':{'execpolicy_amendment':proposal}}]}
        params.update(changes)
        return {'id':42, 'method':'item/commandExecution/requestApproval', 'params':params}

    def test_remembered_rule_uses_exact_native_proposal_and_explicit_echo_once(self):
        transcript, rpc = host.Transcript(), RpcDouble()
        transcript.event(self.rule_request(), 'thread', 'turn')
        self.assertEqual(transcript.items['request:42']['execpolicyAmendment'], ['git','status'])
        control = {'promptId':'42','action':'approveRule','execpolicyAmendment':['git','status']}
        transcript.answer(control, rpc)
        transcript.answer(control, rpc)
        self.assertEqual(rpc.sent, [{'id':42,'result':{'decision':{'acceptWithExecpolicyAmendment':{'execpolicy_amendment':['git','status']}}}}])
        self.assertEqual(transcript.items['request:42']['kind'], 'activity')
        self.assertNotIn('execpolicyAmendment', transcript.items['request:42'])
        self.assertIn('["git", "status"]', transcript.items['request:42']['text'])
        print('Verified: remembering a command rule requires an exact explicit choice and submits only the native amendment once.')

    def test_rule_capability_is_hidden_when_unsupported_malformed_sensitive_or_not_command(self):
        cases = [self.rule_request(availableDecisions=None), self.rule_request(availableDecisions=[]),
                 self.rule_request(kind='humanCommand'), self.rule_request(kind='writeStdin'),
                 self.rule_request(networkApprovalContext={'host':'example.test','protocol':'https'}),
                 self.rule_request([]), self.rule_request([' ']), self.rule_request(['a']*33),
                 self.rule_request(['a'*1025]), self.rule_request(['a'*1024]*9),
                 self.rule_request(['private-token']), self.rule_request([True]),
                 self.rule_request(availableDecisions=[{'acceptWithExecpolicyAmendment':{'execpolicy_amendment':['git']}}])]
        file_request = self.rule_request(); file_request['method']='item/fileChange/requestApproval'; cases.append(file_request)
        for request in cases:
            with self.subTest(request=request):
                transcript, rpc = host.Transcript(('private-token',)), RpcDouble()
                transcript.event(request, 'thread', 'turn')
                self.assertNotIn('execpolicyAmendment', transcript.items['request:42'])
                transcript.answer({'promptId':'42','action':'approveRule','execpolicyAmendment':['git','status']}, rpc)
                self.assertEqual(rpc.sent, [])
                self.assertIn('42', transcript.requests)
        print('Verified: absent native capability, other approval kinds, invalid bounds and scrubbed prefixes cannot grant persistent rules.')

    def test_stale_rule_echo_native_changes_and_display_changes_fail_closed(self):
        for change in ('echo', 'native', 'display', 'decisions', 'missing'):
            transcript, rpc = host.Transcript(), RpcDouble()
            request = self.rule_request(); transcript.event(request, 'thread', 'turn')
            control = {'promptId':'42','action':'approveRule','execpolicyAmendment':['git','status']}
            if change == 'echo': control['execpolicyAmendment'] = ['git']
            if change == 'missing': control.pop('execpolicyAmendment')
            if change == 'native': request['params']['proposedExecpolicyAmendment'] = ['git','log']
            if change == 'display': transcript.items['request:42']['execpolicyAmendment'] = ['git','log']
            if change == 'decisions': request['params']['availableDecisions'] = []
            transcript.answer(control, rpc)
            self.assertEqual(rpc.sent, [], change)
            self.assertIn('42', transcript.requests)
        print('Verified: stale confirmations and changed native or displayed rules leave approval pending without granting access.')

    def test_failed_rule_submission_retains_prompt_and_other_actions_reject_rule_echo(self):
        transcript, rpc = host.Transcript(), RpcDouble()
        transcript.event(self.rule_request(), 'thread', 'turn')
        for action in ('approve', 'decline', 'answer'):
            transcript.answer({'promptId':'42','action':action,'execpolicyAmendment':['git','status']}, rpc)
        self.assertEqual(rpc.sent, [])
        with patch.object(rpc, 'send', side_effect=OSError('failed')):
            with self.assertRaises(OSError):
                transcript.answer({'promptId':'42','action':'approveRule','execpolicyAmendment':['git','status']}, rpc)
        self.assertIn('42', transcript.requests)
        self.assertEqual(transcript.items['request:42']['kind'], 'approval')
        print('Verified: failed rule delivery keeps the prompt pending and ordinary actions cannot carry persistent rule grants.')

    def test_rule_metadata_and_resolution_obey_transcript_budgets_before_grant(self):
        rule = ['x'*1024]*8
        transcript, rpc = host.Transcript(), RpcDouble()
        transcript.event(self.rule_request(rule), 'thread', 'turn')
        self.assertEqual(transcript.items['request:42']['execpolicyAmendment'], rule)
        transcript.item('large', 'text', 'a'*64000)
        transcript.item('large2', 'text', 'b'*35000)
        with self.assertRaises(RuntimeError):
            transcript.answer({'promptId':'42','action':'approveRule','execpolicyAmendment':rule}, rpc)
        self.assertEqual(rpc.sent, [])
        self.assertIn('42', transcript.requests)
        self.assertEqual(transcript.items['request:42']['kind'], 'approval')
        print('Verified: a maximal valid prefix is represented exactly, while unrecordable rule grants fail before submission.')

    def test_rule_limits_match_utf16_units_at_supplementary_unicode_boundaries(self):
        transcript = host.Transcript()
        token = '\U0001f680'*512
        for proposal in ([token], [token]*8, [token[:-1]+'ab']):
            self.assertEqual(transcript.command_rule(self.rule_request(proposal)), proposal)
        for proposal in ([token+'a'], ['\U0001f680'*513], [token]*8+['a'], [token]*8+['\U0001f680']):
            self.assertIsNone(transcript.command_rule(self.rule_request(proposal)))
        print('Verified: supplementary Unicode counts as two UTF-16 units at both the 1024-token and 8192-total limits.')

    def test_quiet_running_notice_has_one_stable_item_and_does_not_change_execution(self):
        now = [0.0]
        transcript = host.Transcript(clock=lambda:now[0])
        now[0] = 89.99
        self.assertEqual(transcript.snapshot()['items'], [])
        now[0] = 90
        expected = transcript.snapshot()
        self.assertEqual(len(expected['items']), 1)
        self.assertEqual(expected['items'][0]['id'], transcript.QUIET_ITEM)
        self.assertIn('may still be processing', expected['items'][0]['text'])
        self.assertIn('choose Stop explicitly', expected['items'][0]['text'])
        for now[0] in (91, 180, 900): self.assertEqual(transcript.snapshot(), expected)
        self.assertEqual(transcript.status, 'running')
        self.assertIsNone(transcript.error)
        self.assertEqual(transcript.requests, {})
        print('Verified: silence adds one stable advisory after 90 seconds without claiming failure or changing execution.')

    def test_public_text_tool_and_plan_progress_reset_quiet_notice_but_repeats_do_not(self):
        events = [
            ('item/agentMessage/delta', {'itemId':'reply','delta':'Hello'}),
            ('item/started', {'item':{'id':'tool','type':'mcpToolCall','tool':'read_task','status':'inProgress'}}),
            ('turn/plan/updated', {'plan':[{'step':'Review','status':'inProgress'}]}),
        ]
        for method, params in events:
            with self.subTest(method=method):
                now = [0.0]; transcript = host.Transcript(clock=lambda:now[0])
                now[0] = 90; transcript.snapshot()
                transcript.event({'method':method,'params':{'threadId':'thread','turnId':'turn',**params}}, 'thread', 'turn')
                self.assertNotIn(transcript.QUIET_ITEM, transcript.items)
                now[0] = 179; self.assertNotIn(transcript.QUIET_ITEM, {item['id']:item for item in transcript.snapshot()['items']})
                if method != 'item/agentMessage/delta':
                    transcript.event({'method':method,'params':{'threadId':'thread','turnId':'turn',**params}}, 'thread', 'turn')
                now[0] = 180; self.assertIn(transcript.QUIET_ITEM, {item['id']:item for item in transcript.snapshot()['items']})
                updated = ({'itemId':'reply','delta':' again'} if method == 'item/agentMessage/delta' else
                           {'item':{'id':'tool','type':'mcpToolCall','tool':'read_task','status':'completed'}} if method == 'item/started' else
                           {'plan':[{'step':'Review','status':'completed'}]})
                transcript.event({'method':method,'params':{'threadId':'thread','turnId':'turn',**updated}}, 'thread', 'turn')
                now[0] = 269; self.assertNotIn(transcript.QUIET_ITEM, {item['id']:item for item in transcript.snapshot()['items']})
        # Repeated plans and empty text deltas convey no new public progress.
        now = [0.0]; transcript = host.Transcript(clock=lambda:now[0])
        transcript.item('reply','text','Hello')
        now[0] = 89
        transcript.event({'method':'item/agentMessage/delta','params':{'threadId':'thread','turnId':'turn','itemId':'reply','delta':''}},'thread','turn')
        now[0] = 90; self.assertIn(transcript.QUIET_ITEM, {item['id']:item for item in transcript.snapshot()['items']})
        print('Verified: changed public text, tools and plans reset the timer; identical display updates do not conceal silence.')

    def test_internal_or_unrelated_notifications_never_reset_quiet_timer_or_enter_the_notice(self):
        now = [0.0]; transcript = host.Transcript(clock=lambda:now[0])
        now[0] = 89
        for method in ('item/reasoning/textDelta','item/reasoning/summaryTextDelta','thread/tokenUsage/updated'):
            transcript.event({'method':method,'params':{'threadId':'thread','turnId':'turn','delta':'private reasoning'}},'thread','turn')
        transcript.event({'method':'item/agentMessage/delta','params':{'threadId':'other','turnId':'turn','delta':'other thread'}},'thread','turn')
        now[0] = 90; value=transcript.snapshot()
        self.assertEqual(len(value['items']), 1)
        self.assertNotIn('private reasoning',str(value)); self.assertNotIn('other thread',str(value))
        print('Verified: hidden/internal and unrelated notifications neither postpone nor populate the public advisory.')

    def test_waiting_for_approval_is_excluded_and_answer_restarts_the_running_timer(self):
        now = [0.0]; transcript = host.Transcript(clock=lambda:now[0]); rpc=RpcDouble()
        now[0] = 90; transcript.snapshot()
        transcript.event({'id':42,'method':'item/commandExecution/requestApproval','params':{'threadId':'thread','turnId':'turn','command':'read file'}},'thread','turn')
        now[0] = 900; self.assertNotIn(transcript.QUIET_ITEM, {item['id']:item for item in transcript.snapshot()['items']})
        self.assertEqual(transcript.status,'waiting'); self.assertEqual(rpc.sent,[])
        transcript.answer({'promptId':'42','action':'approve'},rpc)
        self.assertEqual(len(rpc.sent),1)
        now[0] = 989; self.assertNotIn(transcript.QUIET_ITEM, {item['id']:item for item in transcript.snapshot()['items']})
        now[0] = 990; self.assertIn(transcript.QUIET_ITEM, {item['id']:item for item in transcript.snapshot()['items']})
        self.assertEqual(len(rpc.sent),1)
        for state in ('completed','interrupted','failed'):
            transcript.status=state
            self.assertNotIn(transcript.QUIET_ITEM, {item['id']:item for item in transcript.snapshot()['items']})
        print('Verified: approval waiting is excluded, only an explicit answer sends control, and terminal snapshots clear the notice.')

    def test_quiet_notice_never_evicts_content_or_exhausts_transcript_budgets(self):
        for contents in ([('first', 'x'*50000), ('second','x'*50000)], [('first', '<'*37480), ('second','<'*37480)], [('text'+str(i),'x') for i in range(90)]):
            now=[0.0]; transcript=host.Transcript(clock=lambda:now[0])
            for key,text in contents: transcript.item(key,'text',text)
            expected=dict(transcript.items)
            now[0]=90; transcript.snapshot()
            self.assertEqual(transcript.items,expected)
        now=[0.0]; transcript=host.Transcript(clock=lambda:now[0])
        transcript.item('first','text','x'*50000)
        transcript.item('reply','text','x'*49700);now[0]=90;transcript.snapshot()
        self.assertIn(transcript.QUIET_ITEM,transcript.items)
        transcript.item('reply','text','x'*50000)
        self.assertNotIn(transcript.QUIET_ITEM,transcript.items)
        self.assertEqual(sum(len(item['text']) for item in transcript.snapshot()['items']),100000)
        print('Verified: the optional advisory cannot evict useful history or consume space needed by actual progress.')

    def test_full_transcript_keeps_new_public_content_when_evicting_only_old_activity(self):
        for kind, text in [('text','New assistant reply'), ('activity','Tool: read_task · completed')]:
            with self.subTest(kind=kind):
                now=[0.0]; transcript=host.Transcript(clock=lambda:now[0])
                transcript.item('old-activity','activity','Old tool update')
                for index in range(89): transcript.item('saved-'+str(index),'text','Saved '+str(index))
                saved=dict(transcript.items)
                now[0]=90; transcript.snapshot()
                self.assertEqual(transcript.items,saved)
                transcript.item('new-public-item',kind,text)
                self.assertEqual(transcript.items['new-public-item'],{'id':'new-public-item','kind':kind,'text':text,'promptId':None})
                self.assertNotIn('old-activity',transcript.items)
                self.assertNotIn(transcript.QUIET_ITEM,transcript.items)
                self.assertEqual(len(transcript.items),90)
                self.assertEqual({key:value for key,value in transcript.items.items() if key!='new-public-item'},
                                 {key:value for key,value in saved.items() if key!='old-activity'})
        print('Verified: a full transcript evicts only old activity while preserving the new public item identity, kind and text.')

    def test_public_plan_updates_replace_one_activity_without_completing_the_turn(self):
        transcript = host.Transcript()
        def emit(plan, **extra):
            transcript.event({'method':'turn/plan/updated','params':{'threadId':'thread','turnId':'turn','plan':plan,**extra}}, 'thread', 'turn')
        emit([{'step':'Read code','status':'completed'},{'step':'Run tests','status':'inProgress'},{'step':'Report results','status':'pending'}], explanation='Checking the change')
        self.assertEqual(transcript.items['turn-plan']['text'], 'Plan\nChecking the change\n1. Completed: Read code\n2. In progress: Run tests\n3. Pending: Report results')
        self.assertEqual(transcript.items['turn-plan']['kind'], 'activity')
        self.assertIsNone(transcript.items['turn-plan']['promptId'])
        emit([{'step':'Run tests','status':'completed'}])
        self.assertEqual(len(transcript.items), 1)
        self.assertEqual(transcript.items['turn-plan']['text'], 'Plan\n1. Completed: Run tests')
        self.assertEqual(transcript.status, 'running')
        emit([])
        self.assertEqual(transcript.items['turn-plan']['text'], 'Plan\nNo steps reported.')
        for state in ('completed','interrupted','failed'):
            transcript.status = state
            expected = transcript.snapshot()
            emit([{'step':'Late pending step','status':'pending'}])
            self.assertEqual(transcript.snapshot(), expected)
        print('Verified: public plans update one readable activity with exact statuses, never complete or reopen the turn.')

    def test_plan_rejects_wrong_identity_and_malformed_updates_without_erasing_progress(self):
        transcript = host.Transcript()
        params = {'threadId':'thread','turnId':'turn','plan':[{'step':'Review code','status':'inProgress'}]}
        transcript.event({'method':'turn/plan/updated','params':params}, 'thread', 'turn')
        expected = transcript.snapshot()
        updates = [None, [], 'private envelope', {**params,'threadId':'other'}, {**params,'turnId':'other'},
                   {**params,'turnId':None}, {**params,'turnId':''}, {**params,'plan':None}, {**params,'plan':{}},
                   {**params,'plan':['step']}, {**params,'plan':[{'step':'step','status':'done'}]},
                   {**params,'plan':[{'step':'step','status':[]}]}, {**params,'plan':[{'step':123,'status':'completed'}]},
                   {**params,'plan':[{'status':'completed'}]}, {**params,'plan':[{'step':'step'}]},
                   {**params,'explanation':{'reasoning':'private reasoning'}}]
        for update in updates:
            transcript.event({'method':'turn/plan/updated','params':update}, 'thread', 'turn')
            self.assertEqual(transcript.snapshot(), expected)
        transcript.event({'method':'turn/plan/updated','params':params}, 'thread', None)
        transcript.event({'method':'item/reasoning/textDelta','params':{**params,'delta':'private reasoning'}}, 'thread', 'turn')
        self.assertEqual(transcript.snapshot(), expected)
        print('Verified: malformed, unknown-status, wrong-identity and reasoning events cannot invent plan completion or erase known progress.')

    def test_plan_display_is_bounded_scrubbed_and_excludes_unrelated_fields(self):
        transcript = host.Transcript(('secret-known',))
        secret = 'secret-known Bearer abcdefghijklmnopqrstuvwxyz123456'
        params = {'threadId':'thread','turnId':'turn','explanation':secret + ' x'*600,
                  'reasoning':'private reasoning', 'rawRpc':'private envelope',
                  'plan':[{'step':secret + '\n' + 'work '*300,'status':'pending','answer':'private answer'} for _ in range(25)]}
        transcript.event({'method':'turn/plan/updated','params':params}, 'thread', 'turn')
        text = transcript.items['turn-plan']['text']
        self.assertLess(len(text), 9000)
        self.assertEqual(len(text.splitlines()), 23)
        self.assertIn('20. Pending:', text)
        self.assertNotIn('21. Pending:', text)
        self.assertIn('Additional steps omitted', text)
        self.assertIn('[credential removed]', text)
        self.assertIn('Bearer [removed]', text)
        for value in ('secret-known','abcdefghijklmnopqrstuvwxyz123456','private reasoning','private envelope','private answer'):
            self.assertNotIn(value, str(transcript.snapshot()))
        print('Verified: only public plan fields are shown, with scrub-before-truncation, twenty bounded steps and explicit omission.')

    def test_plan_progress_keeps_multiple_user_prompts_waiting_and_unanswered(self):
        transcript, rpc = host.Transcript(), RpcDouble()
        for key in (1,2):
            transcript.event({'id':key,'method':'item/commandExecution/requestApproval','params':{'threadId':'thread','turnId':'turn','command':'run tests'}}, 'thread', 'turn')
        pending = dict(transcript.requests)
        for status in ('pending','inProgress','completed'):
            transcript.event({'method':'turn/plan/updated','params':{'threadId':'thread','turnId':'turn','plan':[{'step':'Run tests','status':status}]}}, 'thread', 'turn')
            self.assertEqual(transcript.requests, pending)
            self.assertEqual(transcript.status, 'waiting')
            self.assertEqual(transcript.items['request:1']['kind'], 'approval')
            self.assertEqual(transcript.items['request:2']['kind'], 'approval')
        transcript.answer({'promptId':'1','action':'approve'}, rpc)
        self.assertEqual(transcript.status, 'waiting')
        transcript.answer({'promptId':'2','action':'decline'}, rpc)
        self.assertEqual(transcript.status, 'running')
        self.assertEqual([row['result']['decision'] for row in rpc.sent], ['accept','decline'])
        print('Verified: plan progress leaves every approval pending until its own one-request decision is submitted.')

    def test_plan_updates_obey_character_byte_and_item_budgets(self):
        for filler, message in [('x','saved transcript limit'), ('<','saved transcript byte limit')]:
            transcript = host.Transcript()
            transcript.item('turn-plan','activity','Plan')
            transcript.item('filler1','text','')
            transcript.item('filler2','text','')
            overhead = len(host.json.dumps(transcript.snapshot()['items'], ensure_ascii=True))
            size = 99996 if filler == 'x' else (450000-overhead)//6
            transcript.item('filler1','text',filler*(size//2))
            transcript.item('filler2','text',filler*(size-size//2))
            expected = transcript.snapshot()
            with self.assertRaisesRegex(RuntimeError, message):
                transcript.event({'method':'turn/plan/updated','params':{'threadId':'thread','turnId':'turn','plan':[{'step':'Work','status':'pending'}]}}, 'thread', 'turn')
            self.assertEqual(transcript.snapshot(), expected)
        transcript = host.Transcript()
        for index in range(100): transcript.item(str(index),'text','retained')
        expected = transcript.snapshot()
        with self.assertRaisesRegex(RuntimeError, 'display limit'):
            transcript.event({'method':'turn/plan/updated','params':{'threadId':'thread','turnId':'turn','plan':[]}}, 'thread', 'turn')
        self.assertEqual(transcript.snapshot(), expected)
        print('Verified: plan snapshots obey display, character and escaped-byte limits without bypassing existing transcript safety.')

    def test_failure_diagnostics_allow_only_status_stage_and_fixed_guidance(self):
        secret = 'secret-token https://private.example/path?token=secret private-command Authorization: Bearer private'
        cases = [(host.urllib.error.HTTPError(secret, code, secret, {'Authorization':secret}, io.BytesIO(secret.encode())), label)
                 for code, label in [(401,'Authorization rejected'),(403,'Authorization rejected'),(409,'Board conflict'),
                                     (429,'Temporary board HTTP failure'),(503,'Temporary board HTTP failure'),(400,'Board request rejected')]]
        cases += [(host.urllib.error.URLError(host.ssl.SSLCertVerificationError(secret)), 'TLS failure'),
                  (host.ssl.SSLError(secret), 'TLS failure'), (TimeoutError(secret), 'Network failure'),
                  (host.urllib.error.URLError(host.socket.gaierror(host.socket.EAI_NONAME, secret)), 'DNS failure'),
                  (ValueError(secret), 'Protocol/configuration failure'), (RuntimeError(secret), 'Host failure'),
                  (type('private_custom_error', (Exception,), {})(secret), 'Host failure'),
                  (host.ExecutionLimitReached(secret), 'Execution time limit reached (30 minutes)'),
                  (host.StopConfirmationTimedOut(secret), 'Stop confirmation timed out'),
                  (type('private_timeout_type', (host.StopConfirmationTimedOut,), {})(secret), 'Stop confirmation timed out'),
                  (RuntimeError('Turn reached the 30-minute execution limit ' + secret), 'Host failure')]
        for error, label in cases:
            for stage in ('startup','idle','active'):
                with self.subTest(label=label, stage=stage):
                    text = host.failure_diagnostic(error, stage)
                    self.assertIn('during ' + stage, text)
                    self.assertIn(label, text)
                    self.assertLess(len(text), 600)
                    self.assertNotIn('private', text)
                    self.assertNotIn('secret-token', text)
                    self.assertIn('No automatic dispatch retry', text)
                    if isinstance(error, host.urllib.error.HTTPError): self.assertIn('HTTP ' + str(error.code), text)
                    if stage == 'active': self.assertIn('Inspect workspace changes', text)
        conflict = host.failure_diagnostic(cases[2][0], 'idle')
        self.assertIn('ownership is not confirmed by HTTP 409 alone', conflict)
        malformed = host.urllib.error.HTTPError(secret, secret, secret, {}, None)
        self.assertNotIn('private', host.failure_diagnostic(malformed, secret))
        self.assertIn('unknown stage', host.failure_diagnostic(malformed, secret))
        print('Verified: diagnostics expose only validated status, stage and fixed guidance, never exception text, URLs, commands, headers, bodies or type names.')

    def assert_guard_failure(self, worker, calls, logs, error_type):
        diagnostic = host.failure_diagnostic(error_type('secret-token private-command'), 'active')
        self.assertEqual(calls[-1]['state']['status'], 'failed')
        self.assertEqual(calls[-1]['state']['error'], diagnostic)
        self.assertEqual(logs.getvalue(), 'worker: ' + diagnostic + '\n')
        self.assertIn('Inspect partial work in the workspace before explicitly resuming.', diagnostic)
        self.assertIn('Inspect workspace changes', diagnostic)
        self.assertNotIn('secret-token', diagnostic)
        self.assertNotIn('private', diagnostic)
        self.assertFalse(host.transient_board_error(error_type()))
        self.assertNotIn('turn/start', worker.rpc.calls)
        self.assertIn('turn/interrupt', worker.rpc.calls)
        self.assertEqual(worker.rpc.sent, [])
        self.assertTrue(worker.rpc.closed)

    def test_execution_guard_keeps_1800_second_bound_including_pending_approval(self):
        for approval in (False, True):
            with self.subTest(approval=approval):
                worker, shutdown, calls, clock = recovery_worker(), ShutdownDouble(), [], [1900.0]
                worker.current, worker.turn_id, worker.started = 'receipt', 'model-turn', 100.0
                worker.transcript = host.Transcript()
                if approval:
                    worker.rpc.events.put({'id':42, 'method':'item/commandExecution/requestApproval',
                        'params':{'threadId':worker.thread_id, 'turnId':worker.turn_id, 'command':'synthetic command'}})
                def api(path, payload=None):
                    calls.append(payload)
                    self.assertLessEqual(len(calls), 3)
                    return {'work':{'id':'receipt'}, 'controls':[]}
                worker.api = api
                def wait(seconds):
                    shutdown.waits.append(seconds)
                    clock[0] += 0.01
                shutdown.wait = wait
                with patch.object(host.time, 'monotonic', side_effect=lambda:clock[0]), contextlib.redirect_stdout(io.StringIO()) as logs:
                    worker.run(shutdown)
                self.assertEqual(len(calls), 3)  # At boundary, beyond boundary, best-effort failure upload.
                self.assertEqual(calls[0]['state']['status'], 'waiting' if approval else 'running')
                self.assertEqual(shutdown.waits, [1])
                self.assert_guard_failure(worker, calls, logs, host.ExecutionLimitReached)
        print('Verified: real run loop keeps the >1800s execution guard, includes approval waits, emits safe execution-limit guidance and never replays work or grants approval.')

    def test_stop_control_guard_keeps_15_second_bound_and_emits_safe_failure(self):
        worker, shutdown, calls, clock = recovery_worker(), ShutdownDouble(), [], [100.0]
        worker.current, worker.turn_id, worker.started = 'receipt', 'model-turn', 100.0
        worker.transcript = host.Transcript()
        def api(path, payload=None):
            calls.append(payload)
            self.assertLessEqual(len(calls), 4)
            return {'work':{'id':'receipt'}, 'controls':[{'id':'stop-control', 'command':{'turnId':'receipt', 'action':'stop'}}]}
        worker.api = api
        def wait(seconds):
            shutdown.waits.append(seconds)
            clock[0] = 115.0 if len(shutdown.waits) == 1 else 115.01
        shutdown.wait = wait
        with patch.object(host.time, 'monotonic', side_effect=lambda:clock[0]), contextlib.redirect_stdout(io.StringIO()) as logs:
            worker.run(shutdown)
        self.assertEqual(shutdown.waits, [1, 1])
        self.assertEqual(len(calls), 4)
        self.assertEqual(worker.stop_requested, 100.0)  # Repeated control did not restart the deadline.
        self.assert_guard_failure(worker, calls, logs, host.StopConfirmationTimedOut)
        print('Verified: a real stop control preserves the >15s confirmation guard, fails closed with safe guidance and does not retry or redispatch.')

    def test_revocation_guard_keeps_15_second_deadline_and_emits_safe_failure(self):
        worker, shutdown, calls, clock = recovery_worker(), ShutdownDouble(), [], [100.0]
        worker.current, worker.turn_id, worker.started = 'receipt', 'model-turn', 100.0
        worker.transcript = host.Transcript()
        def api(path, payload=None):
            calls.append(payload)
            self.assertLessEqual(len(calls), 2)
            return {'work':None, 'controls':[]}
        worker.api = api
        def empty_queue(timeout=None, block=True):
            if timeout is not None:
                self.assertEqual(timeout, 1)
                clock[0] += 15
            raise host.queue.Empty()
        with patch.object(host.time, 'monotonic', side_effect=lambda:clock[0]), \
             patch.object(worker.rpc.events, 'get', side_effect=empty_queue), contextlib.redirect_stdout(io.StringIO()) as logs:
            worker.run(shutdown)
        self.assertEqual(clock[0], 115.0)
        self.assertEqual(shutdown.waits, [])
        self.assertEqual(len(calls), 2)
        self.assert_guard_failure(worker, calls, logs, host.StopConfirmationTimedOut)
        print('Verified: revoked work reaches its existing 15s confirmation deadline through the run loop, reports safe guidance, closes RPC and accepts no further work.')

    def test_stopped_worker_reports_actual_stage_and_redacts_failure_snapshot(self):
        for stage in ('startup','idle','active'):
            for code in (401,403,409):
                worker, shutdown, calls = recovery_worker(), ShutdownDouble(), []
                error = host.urllib.error.HTTPError('https://private/secret-token',code,'private-command',{'Authorization':'secret-token'},io.BytesIO(b'private body'))
                def fail(*args): raise error
                if stage == 'startup': worker.connect = fail
                if stage == 'active':
                    worker.current, worker.turn_id, worker.started = 'receipt', 'model-turn', host.time.monotonic()
                    worker.transcript = host.Transcript()
                def api(path, payload=None):
                    calls.append(payload)
                    if stage == 'active' and len(calls) == 2: return {}
                    raise error
                worker.api = api
                with contextlib.redirect_stdout(io.StringIO()) as logs: worker.run(shutdown)
                text = logs.getvalue()
                self.assertIn('during ' + stage + ': HTTP ' + str(code), text)
                self.assertNotIn('private', text)
                self.assertNotIn('secret-token', text)
                self.assertEqual(shutdown.waits, [])
                self.assertNotIn('turn/start', worker.rpc.calls)
                self.assertTrue(worker.rpc.closed)
                if stage == 'active':
                    self.assertEqual(calls[-1]['state']['error'], host.failure_diagnostic(error, 'active'))
                    self.assertEqual(calls[-1]['state']['status'], 'failed')
        print('Verified: startup, idle and active authorization/conflict stops report safe stage-specific diagnostics without retry or model replay.')

    def test_exhausted_recovery_reports_safe_guidance_without_expanding_retries(self):
        for stage in ('startup','idle'):
            for error in (TimeoutError('private-command secret-token'), host.urllib.error.HTTPError('https://private',503,'secret-token',{},None)):
                worker, shutdown, attempts = recovery_worker(), ShutdownDouble(), []
                def api(*args):
                    attempts.append(1)
                    raise error
                worker.api = api
                if stage == 'startup': worker.connect = lambda shutdown: worker.idle_board_api('whoami', None, shutdown)
                with contextlib.redirect_stdout(io.StringIO()) as logs: worker.run(shutdown)
                text = logs.getvalue()
                self.assertIn('during ' + stage, text)
                self.assertIn('Bounded idle/startup retries exhausted', text)
                self.assertNotIn('private', text)
                self.assertNotIn('secret-token', text)
                self.assertEqual(shutdown.waits, list(host.IDLE_RETRY_DELAYS))
                self.assertEqual(len(attempts), len(host.IDLE_RETRY_DELAYS)+1)
                self.assertNotIn('turn/start', worker.rpc.calls)
        print('Verified: exhausted startup/idle recovery reports fixed guidance and retains exactly the existing bounded retry policy.')

    def test_approval_history_preserves_sanitized_context_and_exact_decision_once(self):
        for action, decision, label in [('approve', 'accept', 'Approved once.'), ('decline', 'decline', 'Declined.')]:
            for method in ('item/commandExecution/requestApproval', 'item/fileChange/requestApproval'):
                with self.subTest(action=action, method=method):
                    transcript, rpc = host.Transcript(('private-token',)), RpcDouble()
                    request = {'id':42,'method':method,'params':{'threadId':'thread','turnId':'turn',
                        'command':'run tests private-token','cwd':'repo','grantRoot':'repo/tests',
                        'networkApprovalContext':{'host':'example.test'},'additionalPermissions':{'reason':'Bearer abcdefghijklmnopqrstuvwxyz123456'},
                        'rawEnvelopeSecret':'never-copy-this'}}
                    transcript.event(request, 'thread', 'turn')
                    transcript.answer({'promptId':'wrong','action':action}, rpc)
                    transcript.answer({'promptId':'42','action':'answer','text':'wrong action'}, rpc)
                    self.assertEqual(rpc.sent, [])
                    transcript.answer({'promptId':'42','action':action}, rpc)
                    expected = transcript.snapshot()
                    transcript.answer({'promptId':'42','action':'decline' if action == 'approve' else 'approve'}, rpc)
                    transcript.event({'method':'serverRequest/resolved','params':{'threadId':'thread','turnId':'turn','requestId':42}}, 'thread', 'turn')
                    transcript.event(request, 'thread', 'turn')
                    self.assertEqual(transcript.snapshot(), expected)
                    self.assertEqual(rpc.sent, [{'id':42,'result':{'decision':decision}}])
                    item = expected['items'][0]
                    self.assertEqual(item['kind'], 'activity')
                    self.assertIsNone(item['promptId'])
                    self.assertTrue(item['text'].startswith(label + '\n\nrun tests'))
                    for text in ('Workspace: repo','Requested root: repo/tests','example.test','Requested permissions:'):
                        self.assertIn(text, item['text'])
                    for secret in ('private-token','abcdefghijklmnopqrstuvwxyz123456','never-copy-this'):
                        self.assertNotIn(secret, str(expected))
        print('Verified: approval history retains sanitized context and exact once-only decisions across late resolutions and duplicate requests/controls.')

    def test_questions_keep_context_without_answers_and_other_prompts_stay_waiting(self):
        transcript, rpc = host.Transcript(), RpcDouble()
        for key in ('first','second'):
            transcript.event({'id':key,'method':'tool/requestUserInput','params':{'threadId':'thread','turnId':'turn',
                'questions':[{'id':'choice','question':'Which file?','options':[{'label':'README'},{'label':'Guide'}]}]}}, 'thread', 'turn')
        transcript.answer({'promptId':'first','action':'answer','text':'private-answer'}, rpc)
        self.assertEqual(transcript.status, 'waiting')
        self.assertEqual(transcript.items['request:first']['text'], 'Answer sent.\n\nWhich file?\nREADME\nGuide')
        self.assertNotIn('private-answer', str(transcript.snapshot()))
        for params in ({'threadId':'wrong','turnId':'turn'}, {'threadId':'thread','turnId':'wrong'}):
            transcript.event({'method':'serverRequest/resolved','params':{**params,'requestId':'second'}}, 'thread', 'turn')
            transcript.event({'id':'third','method':'item/commandExecution/requestApproval','params':{**params,'command':'wrong identity'}}, 'thread', 'turn')
        self.assertEqual(list(transcript.requests), ['second'])
        self.assertEqual(len(transcript.items), 2)
        for key in ('unknown','first'):
            transcript.event({'method':'serverRequest/resolved','params':{'threadId':'thread','requestId':key}}, 'thread', 'turn')
            self.assertEqual(transcript.status, 'waiting')
        transcript.event({'method':'serverRequest/resolved','params':{'threadId':'thread','requestId':'second'}}, 'thread', 'turn')
        self.assertEqual(transcript.items['request:second']['text'], 'Resolved externally.\n\nWhich file?\nREADME\nGuide')
        self.assertEqual(transcript.status, 'running')
        expected = transcript.snapshot()
        transcript.answer({'promptId':'second','action':'answer','text':'late-answer'}, rpc)
        transcript.event({'method':'serverRequest/resolved','params':{'threadId':'thread','requestId':'second'}}, 'thread', 'turn')
        self.assertEqual(transcript.snapshot(), expected)
        self.assertEqual(len(rpc.sent), 1)
        print('Verified: question history omits raw answers, isolates thread/turn identity, and waits until every prompt resolves.')

    def test_external_approval_resolution_never_invents_a_decision(self):
        transcript = host.Transcript()
        transcript.event({'id':42,'method':'item/commandExecution/requestApproval','params':{'threadId':'thread','command':'run tests'}}, 'thread', 'turn')
        transcript.event({'method':'serverRequest/resolved','params':{'threadId':'thread','requestId':42}}, 'thread', 'turn')
        self.assertEqual(transcript.items['request:42']['text'], 'Resolved externally.\n\nrun tests')
        self.assertEqual(transcript.requests, {})
        print('Verified: an external approval resolution retains its request without guessing approval or decline.')

    def test_failed_control_send_keeps_pending_prompt_without_false_delivery_history(self):
        for action, method, params in [('approve','item/commandExecution/requestApproval',{'command':'run tests'}),
                                      ('decline','item/fileChange/requestApproval',{'reason':'edit file'}),
                                      ('answer','tool/requestUserInput',{'questions':[{'id':'q','question':'Which file?'}]})]:
            transcript, rpc = host.Transcript(), RpcDouble()
            request = {'id':42,'method':method,'params':{'threadId':'thread',**params}}
            transcript.event(request, 'thread', 'turn')
            expected = transcript.snapshot()
            rpc.send = lambda message: (_ for _ in ()).throw(OSError('connection lost'))
            with self.assertRaises(OSError): transcript.answer({'promptId':'42','action':action,'text':'private-answer'}, rpc)
            self.assertEqual(transcript.snapshot(), expected)
            self.assertEqual(transcript.requests, {'42':request})
        print('Verified: failed approval, decline and answer delivery retain pending context without claiming a sent decision.')

    def test_resolution_context_is_bounded_and_budgets_fail_before_granting_access(self):
        transcript, rpc = host.Transcript(), RpcDouble()
        transcript.event({'id':42,'method':'item/commandExecution/requestApproval','params':{'threadId':'thread','command':'x'*6000}}, 'thread', 'turn')
        transcript.answer({'promptId':'42','action':'approve'}, rpc)
        self.assertEqual(transcript.items['request:42']['text'], 'Approved once.\n\n' + 'x'*1999 + '…')
        for filler, message in [('x', 'saved transcript limit'), ('<', 'saved transcript byte limit')]:
            for external in (False, True):
                with self.subTest(budget=message, external=external):
                    transcript, rpc = host.Transcript(), RpcDouble()
                    transcript.event({'id':42,'method':'item/commandExecution/requestApproval','params':{'threadId':'thread','command':'x'}}, 'thread', 'turn')
                    transcript.item('filler1','text','')
                    transcript.item('filler2','text','')
                    overhead = len(host.json.dumps(transcript.snapshot()['items'], ensure_ascii=True))
                    size = 99999 if filler == 'x' else (450000 - overhead) // 6
                    transcript.item('filler1','text',filler*(size//2))
                    transcript.item('filler2','text',filler*(size-size//2))
                    expected = transcript.snapshot()
                    with self.assertRaisesRegex(RuntimeError, message):
                        if external:
                            transcript.event({'method':'serverRequest/resolved','params':{'threadId':'thread','requestId':42}}, 'thread', 'turn')
                        else:
                            transcript.answer({'promptId':'42','action':'approve'}, rpc)
                    self.assertEqual(rpc.sent, [])
                    self.assertEqual(transcript.snapshot(), expected)
                    self.assertIn('42', transcript.requests)
        print('Verified: retained resolution context is bounded; character and escaped-byte limits preserve the last snapshot and prevent unrecordable grants.')

    def test_idle_outage_recovers_and_dispatches_new_work_only_once(self):
        worker, shutdown, calls = recovery_worker(), ShutdownDouble(), []
        def api(path, payload=None):
            calls.append(payload)
            if len(calls) == 1: raise host.urllib.error.URLError(ConnectionRefusedError('secret-token'))
            if len(calls) == 3: shutdown.set()
            return {'work':{'id':'receipt','prompt':'work','newlyClaimed':True},'controls':[]}
        worker.api = api
        with contextlib.redirect_stdout(io.StringIO()) as logs: worker.run(shutdown)
        self.assertEqual(shutdown.waits[0], 1)
        self.assertEqual(worker.rpc.calls.count('turn/start'), 1)
        self.assertEqual(calls[0], calls[1])
        self.assertTrue(worker.rpc.closed)
        self.assertNotIn('secret-token', logs.getvalue())
        self.assertIn('connection recovered', logs.getvalue())
        print('Verified: idle transport recovery keeps the same request and starts new work once without leaking failure details.')

    def test_response_lost_after_server_claim_never_replays_the_model_turn(self):
        worker, shutdown, calls = recovery_worker(), ShutdownDouble(), []
        def api(path, payload=None):
            calls.append(payload)
            if len(calls) == 1: raise host.urllib.error.URLError(ConnectionResetError('response lost after commit'))
            if len(calls) == 2:
                return {'work':{'id':'claimed-before-disconnect','prompt':'uncertain','newlyClaimed':False},'controls':[]}
            shutdown.set()
            return {'work':None,'controls':[]}
        worker.api = api
        with contextlib.redirect_stdout(io.StringIO()): worker.run(shutdown)
        self.assertEqual(calls[0], calls[1])
        self.assertEqual(calls[2]['instanceId'], 'same-instance')
        self.assertEqual(calls[2]['turnId'], 'claimed-before-disconnect')
        self.assertEqual(calls[2]['state']['status'], 'interrupted')
        self.assertIn('No automatic replay', calls[2]['state']['error'])
        self.assertNotIn('turn/start', worker.rpc.calls)
        print('Verified: a lost idle-exchange claim response is reconciled as interrupted, never submitted to the model.')

    def test_active_exchange_failure_stops_without_backoff_or_restarting_work(self):
        worker, shutdown, calls = recovery_worker(), ShutdownDouble(), []
        worker.current, worker.turn_id, worker.started = 'active', 'model-turn', host.time.monotonic()
        worker.transcript = host.Transcript((worker.token,))
        def api(path, payload=None):
            calls.append(payload)
            raise host.urllib.error.URLError(ConnectionResetError('active transport loss'))
        worker.api = api
        with contextlib.redirect_stdout(io.StringIO()): worker.run(shutdown)
        self.assertEqual(shutdown.waits, [])
        self.assertEqual(len(calls), 2)  # Initial exchange and one best-effort failure report.
        self.assertEqual(calls[-1]['state']['status'], 'failed')
        self.assertNotIn('turn/start', worker.rpc.calls)
        self.assertTrue(worker.rpc.closed)
        print('Verified: an active exchange failure terminates the model process without retrying dispatch.')

    def test_permanent_auth_fencing_tls_and_protocol_failures_never_retry(self):
        failures = [host.urllib.error.HTTPError('https://private', status, 'private', {}, None) for status in (400,401,403,404,409)]
        failures += [host.urllib.error.URLError(host.ssl.SSLCertVerificationError('private certificate')), ValueError('bad protocol')]
        for error in failures:
            with self.subTest(error=type(error).__name__):
                worker, shutdown = recovery_worker(), ShutdownDouble()
                worker.api = lambda *args: (_ for _ in ()).throw(error)
                with self.assertRaises(type(error)): worker.idle_board_api('whoami', None, shutdown)
                self.assertEqual(shutdown.waits, [])
        print('Verified: authorization, host fencing, TLS and protocol failures require inspection, never automatic retry.')

    def test_recovery_obeys_server_revocation_and_stops_if_another_host_owns_the_identity(self):
        for final in ({'work':None,'controls':[]}, host.urllib.error.HTTPError('https://private',409,'host fenced',{},None)):
            worker, shutdown, calls = recovery_worker(), ShutdownDouble(), []
            def api(path, payload=None):
                calls.append(payload)
                if len(calls) == 1: raise host.urllib.error.HTTPError('https://private',503,'board restarting',{},None)
                if isinstance(final, Exception): raise final
                shutdown.set()
                return final
            worker.api = api
            with contextlib.redirect_stdout(io.StringIO()): worker.run(shutdown)
            self.assertEqual(len(calls), 2)
            self.assertNotIn('turn/start', worker.rpc.calls)
            self.assertEqual(shutdown.waits.count(1), 2 if isinstance(final, dict) else 1)
        print('Verified: recovery cannot bypass server permission revocation or a replacement host fence.')

    def test_idle_retries_are_bounded_and_shutdown_cancels_backoff(self):
        worker, shutdown, attempts = recovery_worker(), ShutdownDouble(), []
        def api(*args):
            attempts.append(1)
            raise TimeoutError('private timeout detail')
        worker.api = api
        with contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(TimeoutError): worker.idle_board_api('whoami', None, shutdown)
        self.assertEqual(shutdown.waits, list(host.IDLE_RETRY_DELAYS))
        self.assertEqual(len(attempts), len(host.IDLE_RETRY_DELAYS)+1)
        shutdown = ShutdownDouble(cancel_on_wait=True); attempts.clear()
        with contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(host.RecoveryCancelled): worker.idle_board_api('whoami', None, shutdown)
        self.assertEqual(len(attempts), 1)
        self.assertEqual(shutdown.waits, [1])
        print('Verified: idle retry delays are bounded and shutdown cancels the wait before any further request.')

    def test_dns_recovery_retries_only_temporary_resolution_failures(self):
        for code in (host.socket.EAI_NONAME, host.socket.EAI_FAIL):
            worker, shutdown, attempts = recovery_worker(), ShutdownDouble(), []
            error = host.urllib.error.URLError(host.socket.gaierror(code, 'private hostname'))
            def api(*args):
                attempts.append(1)
                raise error
            worker.api = api
            with self.assertRaises(host.urllib.error.URLError): worker.idle_board_api('whoami', None, shutdown)
            self.assertEqual(len(attempts), 1)
            self.assertEqual(shutdown.waits, [])
        worker, shutdown, attempts = recovery_worker(), ShutdownDouble(), []
        def temporary_dns(*args):
            attempts.append(1)
            if len(attempts) == 1:
                raise host.urllib.error.URLError(host.socket.gaierror(host.socket.EAI_AGAIN, 'temporary resolution failure'))
            return {'agentId':'worker'}
        worker.api = temporary_dns
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(worker.idle_board_api('whoami', None, shutdown), {'agentId':'worker'})
        self.assertEqual(len(attempts), 2)
        self.assertEqual(shutdown.waits, [1])
        print('Verified: temporary DNS failure recovers, but invalid or permanently unresolvable hostnames never retry.')

    def test_startup_retries_only_identity_read_not_uncertain_app_server_initialization(self):
        worker, shutdown, calls = recovery_worker(), ShutdownDouble(), []
        worker.command, worker.home = [], pathlib.Path('.')
        worker.rpc = None
        def api(*args):
            calls.append(1)
            if len(calls) == 1: raise ConnectionRefusedError('board not ready')
            return {'agentId':'worker'}
        worker.api = api
        rpc = RecoveryRpc()
        rpc.call = lambda *args, **kwargs: (_ for _ in ()).throw(TimeoutError('uncertain initialize'))
        with patch.object(host, 'Rpc', return_value=rpc) as factory, contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(TimeoutError): host.Worker.connect(worker, shutdown)
        self.assertEqual(len(calls), 2)
        self.assertEqual(shutdown.waits, [1])
        factory.assert_called_once()
        print('Verified: startup retries board identity only; uncertain App Server initialization is never repeated.')

    def test_revoked_turn_is_drained_before_host_can_accept_more_work(self):
        worker = object.__new__(host.Worker)
        worker.current, worker.task_id, worker.thread_id, worker.turn_id = 'receipt', 42, 'thread', 'turn'
        worker.transcript = host.Transcript()
        worker.rpc = RpcDouble(); worker.rpc.events = host.queue.Queue()
        worker.rpc.events.put({'method':'turn/completed','params':{'threadId':'thread','turn':{'id':'turn','status':'interrupted'}}})
        worker.interrupt = lambda: None
        worker.finish_revoked_turn()
        self.assertIsNone(worker.current); self.assertIsNone(worker.task_id)
        self.assertIsNone(worker.transcript)
        print('Verified: confirmed cancellation clears the old run before accepting another assignment without replaying its snapshot.')

    def test_automatic_task_heartbeat_is_bounded_and_does_not_renew_completed_or_lost_work(self):
        worker = object.__new__(host.Worker)
        worker.task_id, worker.task_heartbeat_at, worker.agent = 42, 0, 'worker'
        calls = []
        task = {'state':'claimed','assignee':'worker'}
        def api(path, payload=None):
            calls.append((path,payload)); return task
        worker.api = api
        worker.heartbeat_task(); worker.heartbeat_task()
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[1], ('tasks/42/heartbeat', {'agent':'worker','leaseSeconds':1800}))
        worker.task_heartbeat_at = 0; task.update(state='done',closedBy='worker')
        worker.heartbeat_task(); self.assertEqual(len(calls),3)
        worker.task_heartbeat_at = 0; task.update(state='claimed',assignee='other')
        with self.assertRaises(RuntimeError): worker.heartbeat_task()
        self.assertEqual(len(calls),4)
        print('Verified: active task leases are renewed at most once per minute, never for completed or lost work.')

    def test_board_tools_use_only_explicit_adapter_and_worker_credential_path(self):
        value = host.board_mcp_settings({'image':'board:test','network':'board-local','url':'http://app:8080'}, 'C:/private/worker-1.env')
        config = host.tomllib.loads(value)['mcp_servers']['agentboard_direct']
        self.assertTrue(config['required'])
        self.assertEqual(config['args'][config['args'].index('--env-file')+1], 'C:/private/worker-1.env')
        self.assertNotIn('env', config)
        self.assertIn('read_task', config['enabled_tools'])
        self.assertNotIn('create_agent', config['enabled_tools'])
        with self.assertRaises(ValueError): host.board_mcp_settings({}, 'credential.env')
        print('Verified: dedicated board tools use the worker credential file without embedding secrets or enabling administrative tools.')

    def test_quota_reports_only_valid_windows_and_never_provider_secrets(self):
        value = host.quota_snapshot({"rateLimitsByLimitId":{"codex":{"primary":{"usedPercent":25,"windowDurationMins":300,"resetsAt":2000000000},"secondary":{"usedPercent":float('nan'),"windowDurationMins":10080}}},"accessToken":"private","email":"private@example.com"})
        self.assertEqual(value['status'], 'available')
        self.assertEqual(len(value['windows']), 1)
        self.assertEqual(value['windows'][0]['usedPercent'], 25)
        self.assertNotIn('private', str(value))
        self.assertEqual(host.quota_snapshot({})['status'], 'unavailable')
        print('Verified: quota reports preserve valid reset windows and exclude provider secrets and invalid capacity.')

    def test_stream_uses_only_matching_public_text_and_preserves_unicode(self):
        transcript = host.Transcript()
        def emit(method, params): transcript.event({"method": method, "params": params}, "thread", "turn")
        emit("item/agentMessage/delta", {"threadId":"other", "itemId":"a", "delta":"private"})
        emit("item/reasoning/textDelta", {"threadId":"thread", "itemId":"a", "delta":"private reasoning"})
        emit("item/agentMessage/delta", {"threadId":"thread", "turnId":"wrong", "itemId":"a", "delta":"wrong turn"})
        for delta in ["Grüß ", "dich 🌿"]:
            emit("item/agentMessage/delta", {"threadId":"thread", "turnId":"turn", "itemId":"a", "delta":delta})
        self.assertEqual(transcript.snapshot()["items"][0]["text"], "Grüß dich 🌿")
        self.assertEqual(len(transcript.items), 1)
        print("Verified: only matching public text enters the transcript; Unicode survives streaming.")

    def test_approval_is_bound_to_one_request_and_never_grants_session_permission(self):
        transcript, rpc = host.Transcript(), RpcDouble()
        transcript.event({"id":42,"method":"item/commandExecution/requestApproval","params":{"threadId":"thread","turnId":"turn","command":"run tests"}}, "thread", "turn")
        self.assertEqual(transcript.status, "waiting")
        transcript.answer({"promptId":"wrong","action":"approve"}, rpc)
        self.assertEqual(rpc.sent, [])
        transcript.answer({"promptId":"42","action":"approve"}, rpc)
        transcript.answer({"promptId":"42","action":"approve"}, rpc)
        self.assertEqual(rpc.sent, [{"id":42,"result":{"decision":"accept"}}])
        self.assertEqual(transcript.status, "running")
        print("Verified: stale and duplicate answers cannot approve another request or grant session-wide permissions.")

    def test_question_answers_use_original_ids_and_unknown_requests_fail_closed(self):
        transcript, rpc = host.Transcript(), RpcDouble()
        transcript.event({"id":"q1","method":"item/tool/requestUserInput","params":{"threadId":"thread","questions":[{"id":"choice","question":"Which file?"}]}}, "thread", "turn")
        transcript.answer({"promptId":"q1","action":"answer","text":"README.md"}, rpc)
        self.assertEqual(rpc.sent[0]["result"], {"answers":{"choice":{"answers":["README.md"]}}})
        with self.assertRaises(RuntimeError):
            transcript.event({"id":7,"method":"item/permissions/requestApproval","params":{"threadId":"thread"}}, "thread", "turn")
        print("Verified: user answers retain exact request IDs; unsupported permission requests never grant access.")

    def test_disconnect_and_interrupt_are_not_reported_as_success(self):
        transcript = host.Transcript()
        transcript.event({"method":"turn/completed","params":{"threadId":"thread","turn":{"status":"interrupted"}}}, "thread", "turn")
        self.assertEqual(transcript.status, "interrupted")
        with self.assertRaises(RuntimeError): transcript.event({"method":"host/disconnected"}, "thread", "turn")
        print("Verified: disconnect and cancellation cannot become a completed response.")

    def test_known_board_secret_and_bearer_tokens_are_redacted(self):
        transcript = host.Transcript(("secret-known",))
        transcript.item("text", "text", "secret-known Bearer abcdefghijklmnopqrstuvwxyz123456")
        self.assertNotIn("secret-known", transcript.items["text"]["text"])
        self.assertNotIn("abcdefghijklmnopqrstuvwxyz123456", transcript.items["text"]["text"])
        print("Verified: host credential and bearer tokens are removed from public output.")


if __name__ == "__main__": unittest.main()
