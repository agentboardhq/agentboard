import json
import unittest
import test_listener
from board_listener import ListenerError

class AttentionReviewTests(unittest.TestCase):
    setUp = test_listener.ListenerTests.setUp
    tearDown = test_listener.ListenerTests.tearDown
    message = test_listener.ListenerTests.message
    def test_review_preserves_failed_record_attempt_budget_and_prevents_replay(self):
        self.store.ingest({'items':[self.message()], 'nextCursor':1})
        self.store.update(1, 'starting', attempt='attempt-one')
        self.store.update(1, 'needs-attention', note='turn-timeout')
        before = dict(self.store.db.execute('SELECT * FROM inbox WHERE id=1').fetchone())
        self.assertEqual(self.store.attention(), 1)
        self.store.review_attention(1, 'Reviewed changes; send a distinct follow-up.')
        self.assertEqual(self.store.attention(), 0)
        self.assertEqual(self.store.attempts(), 1)
        self.assertIsNone(self.store.pending())
        self.assertEqual(dict(self.store.db.execute('SELECT * FROM inbox WHERE id=1').fetchone()), before)
        self.assertEqual(json.loads(self.store.get('attention-review:1'))['attempt'], 'attempt-one')
        self.store.db.execute("UPDATE inbox SET attempt='new-attempt' WHERE id=1")
        self.assertEqual(self.store.attention(), 1)
        print('Verified: review preserves failed history and budget, does not replay, and cannot cover a different attempt.')

    def test_pending_or_unexplained_reviews_are_refused(self):
        self.store.ingest({'items':[self.message()], 'nextCursor':1})
        with self.assertRaises(ListenerError): self.store.review_attention(1, 'Not finished')
        self.store.update(1, 'needs-attention', attempt='one')
        with self.assertRaises(ListenerError): self.store.review_attention(1, '')
        print('Verified: pending requests and reviews without a note cannot clear attention.')
