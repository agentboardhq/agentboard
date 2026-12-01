import unittest
from codex_runner import CodexRunner

class ProgressiveTextTests(unittest.TestCase):
    def setUp(self):
        self.runner = CodexRunner.__new__(CodexRunner)
        self.runner.live = dict(items=[], answer='', status='running')
        self.published = []
        self.runner.publish_live = lambda: self.published.append(self.runner.live['answer'])

    def event(self, method, **params):
        self.runner.observe(dict(method=method, params=params))

    def start(self, **extra):
        self.event('item/started', item=dict(type='agentMessage', id='a', **extra))

    def delta(self, value):
        self.event('item/agentMessage/delta', itemId='a', delta=value)

    def test_public_lines_arrive_before_completion_without_publishing_incomplete_credentials(self):
        self.start()
        self.delta('Working on it.\nAuthorization: Bear')
        self.assertEqual(self.runner.live['answer'], 'Working on it.\n')
        self.delta('er sensitive-value\nNext line')
        self.assertNotIn('sensitive-value', ''.join(self.published))
        self.assertNotIn('Next line', self.runner.live['answer'])
        self.assertIn('[REDACTED HEADER]', self.runner.live['answer'])
        self.event('item/completed', item=dict(type='agentMessage',id='a',text='Finished without newline'))
        self.assertEqual(self.runner.live['answer'], 'Finished without newline')
        self.delta('late event\n')
        self.assertEqual(self.runner.live['answer'], 'Finished without newline')
        print('Verified: public lines progress before completion; split credentials and late deltas are withheld.')

    def test_private_and_unknown_items_never_stream(self):
        self.delta('unknown\n')
        self.start(channel='analysis')
        self.delta('private\n')
        self.assertEqual(self.runner.live['answer'], '')
        print('Verified: private reasoning and unrecognized item deltas never enter public output.')

    def test_multiline_key_is_redacted_as_one_accumulated_prefix_and_memory_is_bounded(self):
        self.start()
        self.delta('-----BEGIN PRIVATE KEY-----\n')
        self.delta('private-key-body\n')
        self.assertNotIn('private-key-body', ''.join(self.published))
        self.delta('x' * 100000)
        self.assertLessEqual(len(self.runner.visible_text['a']),64000)
        print('Verified: multiline keys stay redacted and partial text buffers are bounded.')

if __name__ == '__main__': unittest.main()
