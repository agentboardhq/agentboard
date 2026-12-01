import unittest
from client import Client, ImportError, client_task_id

class Tests(unittest.TestCase):
    def test_pages_require_explicit_completion_and_scope_is_checked_locally(self):
        c=Client('https://example.teamwork.com','fixture-only',[3]); calls=[]
        def page(n):
            calls.append(n)
            return {'meta':{'page':{'pageOffset':n-1,'hasMore':n==1}},'tasks':[{'id':n,'projectId':3,'isPrivate':False}]}
        c.page=page
        self.assertEqual(len(c.snapshot()['tasks']),2); self.assertEqual(calls,[1,2])
        c.projects=frozenset([4])
        with self.assertRaises(ImportError): c.snapshot()
        print('Verified: all pages consumed and every returned project checked locally.')

    def test_missing_paging_or_privacy_never_means_complete_or_public(self):
        c=Client('https://example.teamwork.com','fixture-only',[3])
        c.page=lambda n:{'tasks':[]}
        with self.assertRaises(ImportError): c.snapshot()
        c.page=lambda n:{'meta':{'page':{'pageOffset':0,'hasMore':False}},'tasks':[{'id':1,'projectId':3}]}
        self.assertEqual(c.snapshot()['tasks'],[])
        print('Verified: missing pagination fails; unknown task privacy excludes the task.')

    def test_identity_is_stable_and_tenant_scoped_and_configuration_fails_closed(self):
        self.assertEqual(client_task_id('https://a.teamwork.com',1),client_task_id('https://a.teamwork.com',1))
        self.assertNotEqual(client_task_id('https://a.teamwork.com',1),client_task_id('https://b.teamwork.com',1))
        with self.assertRaises(ImportError): Client('http://a.teamwork.com','fixture', [1])
        with self.assertRaises(ImportError): Client('https://a.teamwork.com','fixture', [])
        print('Verified: deterministic IDs include the tenant and unsafe origins/empty allowlists fail closed.')

    def test_repeated_identity_fails_even_when_privacy_changes_in_either_direction(self):
        c = Client('https://example.teamwork.com', 'fixture', [3])
        for privacy in [(False, True), (True, False), (False, None), (None, False), (True, True)]:
            with self.subTest(privacy=privacy):
                c.page = lambda n: {'meta': {'page': {'pageOffset': n-1, 'hasMore': n == 1}},
                    'tasks': [{'id': 7, 'projectId': 3, 'isPrivate': privacy[n-1]}]}
                with self.assertRaisesRegex(ImportError, 'repeated'):
                    c.snapshot()
        print('Verified: duplicate IDs invalidate the entire snapshot before privacy filtering in either direction.')

    def test_malformed_envelopes_and_records_fail_explicitly_without_a_snapshot(self):
        c = Client('https://example.teamwork.com', 'fixture', [3])
        good = {'meta': {'page': {'pageOffset': 0, 'hasMore': False}},
            'tasks': [{'id': 1, 'projectId': 3, 'isPrivate': False}]}
        cases = [None, [], {'meta': None}, {'meta': {'page': None}},
            {**good, 'tasks': [None]}, {**good, 'included': []},
            {**good, 'included': {'tasklists': []}},
            {**good, 'included': {'users': None}},
            {**good, 'included': {'tasklists': {'None': None}}},
            {**good, 'meta': {'page': {'pageOffset': False, 'hasMore': False}}}]
        for payload in cases:
            with self.subTest(payload=payload):
                c.page = lambda n: payload
                with self.assertRaises(ImportError):
                    c.snapshot()
        print('Verified: malformed upstream envelopes, records and offsets fail with explicit acquisition errors.')

    def test_partial_failure_never_returns_the_successful_first_page(self):
        c = Client('https://example.teamwork.com', 'fixture', [3])
        def page(n):
            if n == 2:
                raise ImportError('Synthetic rate limit')
            return {'meta': {'page': {'pageOffset': 0, 'hasMore': True}},
                'tasks': [{'id': 1, 'projectId': 3, 'isPrivate': False}]}
        c.page = page
        with self.assertRaisesRegex(ImportError, 'rate limit'):
            c.snapshot()
        with self.assertRaisesRegex(ImportError, 'Page budget'):
            c.snapshot(max_pages=1)
        print('Verified: interrupted paging and exhausted budgets never expose a partial successful snapshot.')

if __name__=='__main__': unittest.main()
