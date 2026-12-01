"""Which runner a worker starts, kept as data so the listener never names a harness.

The wake-up listener polls, persists, dispatches and reports without caring which model actually
runs the turn; only three facts about a harness ever reach it. Keeping those three facts in a table
here means adding a second harness is one entry below, not another branch inside
board_listener.py. The obvious alternative was to leave the Codex import where it was and copy the
whole listener for the next harness, which is exactly how two intake loops drift apart until one of
them quietly stops honouring the stop file or the lifetime turn limit.

A runner registered here must provide:

  * ``Runner(runner_cfg)`` -- constructed from the ``runner`` block of worker.json, raising if the
    harness cannot be started at all. The listener treats construction failure as a dispatch that
    needs human attention, never as something to retry.
  * ``start(message, attempt, saved_thread=None) -> (thread_id, turn_id)`` -- begins exactly one
    turn and returns identifiers durable enough to find it again after a crash.
  * ``status() -> 'running' | 'completed' | <any other string>`` -- anything that is not
    ``'running'`` ends the turn, and anything that is not ``'completed'`` is recorded verbatim as
    the note on a needs-attention row, so the string has to be safe to persist.
  * ``close()`` -- idempotent; the listener calls it in a finally block and suppresses failures.
  * ``metadata`` (optional attribute) -- a flat dict of operational labels for task events and
    result reports. It must not carry model output, since those values are published to the board.

A harness may also declare ``fields``: runner keys only it reads, each required or optional, each with a
check. They are validated with the rest of worker.json, before any polling, so a Claude worker with no
spending cap fails at startup instead of at its first dispatch -- and the listener still names no harness.
"""
import re


class Harness:
    """One harness's listener-visible facts. Everything else stays inside the runner itself."""

    def __init__(self, home_field, module, factory, fields=None, capabilities=()):
        # Every harness needs a dedicated private home directory that is disjoint from the writable
        # workspace, and the listener validates that the same way for all of them; only the config
        # key's name differs, because 'codex_home' was already written into worker.json files on
        # disk and renaming it would invalidate them for no gain.
        self.home_field = home_field
        self.module = module
        self.factory = factory
        # name -> (required, check). A check returns None, or the end of a sentence saying what is wrong.
        self.fields = dict(fields or {})
        self.capabilities = frozenset(capabilities)

    def required(self):
        return {name for name, (needed, _) in self.fields.items() if needed}

    def optional(self):
        return {name for name, (needed, _) in self.fields.items() if not needed}

    def load(self):
        # Imported by name at run time rather than at listener import time. The shared runtime is
        # installed next to whichever plugins an operator actually has, so importing every runner
        # eagerly would make a Codex-only install fail on a Claude module it will never use -- and
        # would break `--status`, which must stay readable when no harness is installed at all.
        import importlib
        return getattr(importlib.import_module(self.module), self.factory)


REGISTRY = {}


def register(name, home_field, module, factory, fields=None, capabilities=()):
    """Add a harness. Plugins shipping out of tree call this before loading a configuration."""
    REGISTRY[name] = Harness(home_field, module, factory, fields, capabilities)


def number_between(low, high, kind=(int, float)):
    def check(value):
        # type(), not isinstance(): bool is an int to Python, and true is not a budget.
        if type(value) not in kind or not low <= value <= high:
            return f'must be a number from {low} to {high}'
        return None
    return check


# A permission-rule tool name as Claude Code writes them: Read, Edit, Bash(git diff *), mcp__server__tool.
# No commas, because the runner joins the list with them, and no newlines, because it ends up in argv.
TOOL_RULE = re.compile(r'^(?:[A-Z][A-Za-z0-9]{0,63}|mcp__[a-z0-9_-]{1,64}__[A-Za-z0-9_-]{1,64})(?:\([^,()\r\n]{1,200}\))?$')


def tool_rules(value):
    if not isinstance(value, list) or not 1 <= len(value) <= 20 or any(
            not isinstance(v, str) or not TOOL_RULE.match(v) for v in value):
        return 'must list 1 to 20 tool names in permission-rule form, such as Read or Edit'
    return None


# codex_runner.py stays in the Codex plugin: it speaks the Codex App Server protocol and has no
# business in a shared runtime. Only its module name lives here, and only as a lazy import target.
register('codex', home_field='codex_home', module='codex_runner', factory='CodexRunner',
         capabilities=('task_scheduler', 'board_stop', 'live_steering'))

# claude_runner.py lives in the Claude plugin for the same reason (#444). A headless turn spends money or
# subscription quota with nobody watching, so its two caps are REQUIRED: the CLI's own --max-budget-usd and
# --max-turns, beside the listener's wall-clock timeout, which bounds time and not spend. allowed_tools is
# optional; the runner's defaults read in review mode and edit in execute mode, and never run a shell.
register('claude', home_field='claude_home', module='claude_runner', factory='ClaudeRunner', fields={
    'max_budget_usd': (True, number_between(0.01, 100)),
    'max_model_turns': (True, number_between(1, 200, kind=(int,))),
    'allowed_tools': (False, tool_rules),
})

# Configurations written before harnesses were selectable name none, and there are worker state
# files in the wild bound to those configurations. Codex therefore stays the default forever
# instead of 'harness' becoming required: requiring it would reject every existing worker.json,
# and would change the binding hash derived from one, which reads as "state belongs to another
# binding" and strands the operator's inbox.
DEFAULT = 'codex'


def resolve(name):
    """The descriptor for a harness name, or None so the caller raises its own ListenerError.

    Deliberately returns None rather than raising: this module is imported by the listener, so
    importing the listener's exception type back would be circular, and duplicating the exception
    here would give operators two error types meaning the same thing.
    """
    return REGISTRY.get(name) if isinstance(name, str) else None
