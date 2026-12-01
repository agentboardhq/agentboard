"""Productive child-review cycle with real durable journals and no model calls."""
import copy
import json
import unittest
from datetime import datetime, timezone
from test_task_policy import TaskPolicyTests
from child_reviews import ChildReviews
from board_listener import ListenerError

ATTEMPT = '11111111-2222-3333-4444-555555555555'

class ChildReviewTests(unittest.TestCase):
    setUp = TaskPolicyTests.setUp
    tearDown = TaskPolicyTests.tearDown
    add = TaskPolicyTests.add
    post = TaskPolicyTests.post

    def prepare(self):
        self.add(7)
        self.child = dict(id=8,parentId=7,assignee='gemma',assignedBy='agent:worker',revision=1,pathPrefixes=['docs/a'])
        self.board.get = lambda path: copy.deepcopy(self.child)
        self.receipt = dict(id=101, principal='agent:gemma', recipient='worker', channel='test', kind='update',
            meta=dict(workerResultVersion=1,taskId=8,dispatchCorrelation=ATTEMPT,taskState='review'))
        self.board.fresh = lambda id: copy.deepcopy(self.receipt)
        self.reviews = ChildReviews(self.tasks)
        attempt = self.tasks.reserve(7)
        self.reviews.register(self.board,7,attempt,dict(child_task=8,child_attempt=ATTEMPT))

    def test_wait_restart_and_duplicate_receipt_cost_only_one_review_turn(self):
        self.prepare()
        for _ in range(10): self.reviews.receive(self.board,{'items':[]})
        self.assertEqual(self.tasks.row(7)['used'],1)
        self.assertIsNone(self.tasks.next())
        self.reviews = ChildReviews(self.tasks)
        for _ in range(3): self.reviews.receive(self.board,{'items':[self.receipt]})
        self.assertEqual(self.tasks.row(7)['state'],'ready')
        self.assertEqual(self.reviews.context(self.board,7)['attempt'],ATTEMPT)
        with self.store.db:
            self.tasks.reserve(7); self.reviews.consume(7)
        self.reviews.receive(self.board,{'items':[self.receipt]})
        self.assertEqual(self.tasks.row(7)['used'],2)
        self.assertEqual(self.tasks.row(7)['state'],'running')
        with self.assertRaises(ListenerError):
            self.reviews.register(self.board,7,'unused',dict(child_task=8,child_attempt=ATTEMPT))
        print('Verified: idle child waiting consumes no turns; duplicate receipts reserve only one review.')

    def test_real_loop_waits_then_reviews_once_without_polling_turns(self):
        from board_listener import run
        self.prepare()
        child=copy.deepcopy(self.child)
        self.board.get=lambda path: copy.deepcopy(child) if path=='/tasks/8' else dict(items=[],hasMore=False)
        polls, calls=[0],[]
        def poll(cursor,seconds):
            polls[0]+=1
            return dict(items=[self.receipt] if polls[0]==3 else [],nextCursor=101 if polls[0]>=3 else cursor)
        self.board.poll=poll
        class Runner:
            permission_requested=False
            def start(inner,message,attempt,saved):
                calls.append(message)
                return 'thread',attempt
            def status(inner):
                inner.answer='{"outcome":"complete"}'
                return 'completed'
            def close(inner):pass
        run(self.cfg,self.store,self.board,60,True,lambda cfg:Runner(),lambda:polls[0]>=6)
        self.assertEqual(len(calls),1)
        self.assertEqual(calls[0]['child_result']['attempt'],ATTEMPT)
        self.assertEqual(self.tasks.row(7)['used'],2)
        self.assertEqual(self.tasks.row(7)['state'],'review')
        print('Verified: real listener polls without model turns, then dispatches one evidence-bearing review.')

    def test_result_before_wait_is_retained(self):
        self.prepare()
        with self.store.db:
            self.store.db.execute("DELETE FROM child_review_waits")
        self.reviews.receive(self.board,{'items':[self.receipt]})
        with self.store.db:
            self.store.db.execute("UPDATE task_work SET state='ready' WHERE task=7")
        attempt=self.tasks.reserve(7)
        self.reviews.register(self.board,7,attempt,dict(child_task=8,child_attempt=ATTEMPT))
        self.reviews.refresh(self.board)
        self.assertEqual(self.tasks.row(7)['state'],'ready')
        print('Verified: receipt arriving before registration survives and satisfies the exact wait.')

    def test_wrong_principal_attempt_and_changed_assignment_do_not_wake(self):
        self.prepare()
        self.receipt['principal']='agent:impostor'
        self.reviews.receive(self.board,{'items':[self.receipt]})
        self.assertEqual(self.tasks.row(7)['state'],'waiting_child')
        self.receipt['id']=102; self.receipt['principal']='agent:gemma'
        self.receipt['meta']['dispatchCorrelation']='aaaaaaaa-2222-3333-4444-555555555555'
        self.reviews.receive(self.board,{'items':[self.receipt]})
        self.child['revision']=2
        self.receipt['id']=103;self.receipt['meta']['dispatchCorrelation']=ATTEMPT
        self.reviews.receive(self.board,{'items':[self.receipt]})
        self.assertEqual(self.tasks.row(7)['state'],'waiting_child')
        print('Verified: forged, stale and reassigned child evidence cannot wake the parent.')

    def test_permission_and_exhaustion_never_wake(self):
        self.prepare()
        for state in ('permission','exhausted','stopped','quarantined'):
            with self.store.db:self.store.db.execute('UPDATE task_work SET state=? WHERE task=7',(state,))
            self.reviews.receive(self.board,{'items':[self.receipt]})
            self.assertEqual(self.tasks.row(7)['state'],state)
        print('Verified: child receipts cannot override protected parent states.')

    def test_revoked_parent_gate_and_changed_receipt_before_dispatch_block(self):
        self.prepare()
        self.messages[7]['givesWork']=False
        self.reviews.receive(self.board,{'items':[self.receipt]})
        self.assertEqual(self.tasks.row(7)['state'],'waiting_child')
        self.messages[7]['givesWork']=True
        self.reviews.refresh(self.board)
        self.receipt['meta']['taskState']='quarantined'
        with self.assertRaises(ListenerError):self.reviews.context(self.board,7)
        print('Verified: fresh parent gate and pre-dispatch receipt validation prevent stale review.')

    def test_exact_revision_command_preserves_budget_and_is_idempotent(self):
        self.add(7)
        attempt=self.tasks.reserve(7);self.tasks.finish(7,attempt,'{"outcome":"complete"}')
        self.tasks.policy['revision_principals']=['agent:coordinator']
        reviews=ChildReviews(self.tasks)
        message=dict(id=201,body=f'/revise #7 {attempt} Fix the wording',principal='agent:coordinator',
            givesWork=True,recipient='worker',channel='test')
        self.board.fresh=lambda id:copy.deepcopy(message)
        for _ in range(2):reviews.revisions(self.board,{'items':[message]},lambda:False)
        self.assertEqual(self.tasks.row(7)['state'],'ready')
        self.assertEqual(self.tasks.row(7)['used'],1)
        self.assertEqual(self.tasks.row(7)['answer'],'Fix the wording')
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM task_decisions').fetchone()[0],1)
        print('Verified: authorized exact-attempt revision queues once without refunding spent turns.')

    def test_revision_without_host_capability_or_fresh_board_permission_is_ignored(self):
        self.add(7);attempt=self.tasks.reserve(7);self.tasks.finish(7,attempt,'{"outcome":"complete"}')
        reviews=ChildReviews(self.tasks)
        message=dict(id=201,body=f'/revise #7 {attempt} Fix it',principal='agent:coordinator',
            givesWork=True,recipient='worker',channel='test')
        self.board.fresh=lambda id:copy.deepcopy(message)
        reviews.revisions(self.board,{'items':[message]},lambda:False)
        self.tasks.policy['revision_principals']=['agent:coordinator'];message['givesWork']=False
        reviews.revisions(self.board,{'items':[message]},lambda:False)
        self.assertEqual(self.tasks.row(7)['state'],'review')
        print('Verified: board and explicit local revision gates are both required.')

    def initial_wait(self, receipt_first=False):
        self.add(7)
        attempt = self.tasks.reserve(7)
        now = datetime.now(timezone.utc).isoformat()
        self.child = dict(id=8, parentId=7, assignee='gemma', assignedBy='agent:worker',
                          revision=1, pathPrefixes=['docs/a'], createdAt=now)
        self.board.get = lambda path: copy.deepcopy(self.child)
        self.start = dict(id=101, principal='agent:gemma', recipient='worker', channel='test',
                          kind='update', createdAt=now, meta=dict(workerResultVersion=1,
                          taskId=8, dispatchCorrelation=ATTEMPT, taskState='running'))
        self.result = copy.deepcopy(self.start)
        self.result['id'] = 102
        self.result['meta']['taskState'] = 'review'
        self.receipts = {101:self.start, 102:self.result}
        self.board.fresh = lambda id: copy.deepcopy(self.receipts[id])
        self.reviews = ChildReviews(self.tasks)
        if receipt_first:
            self.reviews.receive(self.board, {'items':[self.start, self.result]})
        self.reviews.register(self.board, 7, attempt, dict(child_task=8))
        return attempt

    def test_initial_wait_binds_start_before_or_after_registration_without_extra_turn(self):
        for early in (False, True):
            with self.subTest(early=early):
                if early:
                    self.tearDown(); self.setUp()
                self.initial_wait(early)
                self.reviews = ChildReviews(self.tasks)
                self.reviews.receive(self.board, {'items':[self.start, self.result]})
                self.assertEqual(self.tasks.row(7)['state'], 'ready')
                self.assertEqual(self.tasks.row(7)['used'], 1)
                self.assertEqual(self.reviews.context(self.board, 7)['attempt'], ATTEMPT)
                self.tasks.reserve(7); self.reviews.consume(7)
                self.reviews.receive(self.board, {'items':[self.start, self.result]})
                self.assertEqual(self.tasks.row(7)['used'], 2)
        print('Verified: initial child start races and restarts require no UUID-copy model turn; results wake once.')

    def test_initial_wait_rejects_terminal_only_stale_and_forged_start_receipts(self):
        self.initial_wait()
        self.reviews.receive(self.board, {'items':[self.result]})
        self.assertEqual(self.tasks.row(7)['state'], 'waiting_child')
        self.start['createdAt'] = '2000-01-01T00:00:00Z'
        self.reviews.receive(self.board, {'items':[self.start]})
        self.assertEqual(self.tasks.row(7)['state'], 'waiting_child')
        self.start['id'] = 103; self.start['createdAt'] = self.child['createdAt']
        self.start['principal'] = 'agent:impostor'; self.receipts[103] = self.start
        self.reviews.receive(self.board, {'items':[self.start]})
        self.assertEqual(self.tasks.row(7)['state'], 'waiting_child')
        print('Verified: only a fresh authenticated start can bind an initial wait, never terminal-only or stale evidence.')

    def test_initial_wait_cannot_bind_historical_child_or_omit_revision_attempt(self):
        attempt = self.initial_wait()
        with self.assertRaises(ListenerError):
            self.reviews.register(self.board, 7, attempt, dict(child_task=8))
        self.store.db.execute('DELETE FROM child_review_waits')
        self.child['createdAt'] = '2000-01-01T00:00:00Z'
        with self.assertRaises(ListenerError):
            self.reviews.register(self.board, 7, attempt, dict(child_task=8))
        print('Verified: old children and repeat waits require an explicit attempt; no revision is auto-selected.')

    def test_initial_binding_never_follows_a_later_child_attempt(self):
        self.initial_wait()
        self.reviews.receive(self.board, {'items':[self.start]})
        newer = copy.deepcopy(self.start)
        newer['id'] = 103
        newer['meta']['dispatchCorrelation'] = 'aaaaaaaa-2222-3333-4444-555555555555'
        result = copy.deepcopy(newer)
        result['id'] = 104; result['meta']['taskState'] = 'review'
        self.receipts.update({103:newer, 104:result})
        self.reviews = ChildReviews(self.tasks)
        self.reviews.receive(self.board, {'items':[newer, result]})
        self.assertEqual(self.tasks.row(7)['state'], 'waiting_child')
        self.assertEqual(self.store.db.execute('SELECT attempt FROM child_review_waits').fetchone()[0], ATTEMPT)
        print('Verified: a persisted initial binding never follows another attempt across restart.')

    def test_old_journal_upgrade_preserves_exact_wait_and_spent_turns(self):
        self.prepare()
        with self.store.db:
            self.store.db.execute('ALTER TABLE task_attempts DROP COLUMN reserved_at')
            self.store.db.execute('ALTER TABLE child_review_waits DROP COLUMN not_before')
        self.tasks = type(self.tasks)(self.store)
        self.reviews = ChildReviews(self.tasks)
        self.reviews.receive(self.board, {'items':[self.receipt]})
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.assertEqual(self.tasks.row(7)['state'], 'ready')
        self.assertEqual(self.reviews.context(self.board, 7)['attempt'], ATTEMPT)
        print('Verified: old journal migration preserves exact waits and does not refund spent turns.')

if __name__ == '__main__':unittest.main()
