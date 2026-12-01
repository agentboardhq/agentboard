"""Attach the adapter to an existing reviewed host; never replace its approval guard."""
from .runner import AntigravityRunner


class GuardedRunner:
    def __init__(self, cfg, runtime, *, before_start, factory=AntigravityRunner):
        if not callable(before_start):
            raise ValueError('A fresh runtime-approval guard is required.')
        self.runner = factory(cfg, runtime)
        self.before_start = before_start

    def start(self, message, attempt, saved_thread=None):
        self.before_start(attempt)
        return self.runner.start(message, attempt, saved_thread)

    def status(self):
        return self.runner.status()

    def close(self):
        self.runner.close()

    def interrupt(self):
        self.runner.interrupt()

    @property
    def attempt(self):
        return self.runner.attempt

    @property
    def answer(self):
        return self.runner.answer

    @property
    def metadata(self):
        return self.runner.metadata

    @property
    def pending_question(self):
        return None

    @property
    def permission_requested(self):
        return False
