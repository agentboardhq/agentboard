import importlib.util
from pathlib import Path
import tempfile
import unittest

source = Path(__file__).resolve().parents[1] / "agentboard/skills/agentboard-check-in/thread_title.py"
spec = importlib.util.spec_from_file_location("thread_title", source)
titles = importlib.util.module_from_spec(spec)
spec.loader.exec_module(titles)

class ThreadTitleTests(unittest.TestCase):
    def request(self, **changes):
        return {"threadId": "01a0b443-6a42-7391-879a-2760a6a87dbb", "title": "[Roadmap] Demo", "agentId": "alpha", "isAdmin": False, "canRename": True, **changes}

    def test_managed_prefix_is_idempotent_and_identity_switch_preserves_user_brackets(self):
        with tempfile.TemporaryDirectory() as root:
            state = Path(root)
            request = self.request()
            first = titles.process(request, state)
            self.assertEqual(first["title"], "[alpha] [Roadmap] Demo")
            self.assertEqual(list(state.iterdir()), [])
            titles.process({**request, "confirmedTitle": first["title"]}, state, True)
            again = titles.process(self.request(title=first["title"]), state)
            self.assertEqual(again["action"], "unchanged")
            switched = titles.process(self.request(title=first["title"], agentId="beta"), state)
            self.assertEqual(switched["title"], "[beta] [Roadmap] Demo")
        print("Verified: confirmed identity labels are idempotent and switches preserve user brackets.")

    def test_unknown_bracket_labels_are_never_claimed_or_removed(self):
        result = titles.plan(self.request(title="[alpha] Demo"))
        self.assertEqual(result["action"], "unchanged")
        self.assertFalse(result["managed"])
        result = titles.plan(self.request(title="[someone-else] Demo"))
        self.assertEqual(result["title"], "[alpha] [someone-else] Demo")
        print("Verified: user-written bracket labels are not treated as managed identity.")

    def test_unsupported_identity_preferences_and_failed_confirmation_do_not_mutate_state(self):
        with tempfile.TemporaryDirectory() as root:
            state = Path(root)
            for change in ({"isAdmin": True}, {"agentId": None}, {"canRename": False}, {"title": None}, {"respectUserTitle": True}, {"threadId": "../other"}):
                self.assertEqual(titles.process(self.request(**change), state)["action"], "skip")
            with self.assertRaises(ValueError):
                titles.process(self.request(confirmedTitle="app changed the title"), state, True)
            self.assertEqual(list(state.iterdir()), [])
        print("Verified: unsupported or unconfirmed changes leave title ownership untouched.")

if __name__ == "__main__": unittest.main()
